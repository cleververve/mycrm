// @vitest-environment jsdom
// Деньги — с кодом валюты и столькими знаками, сколько у неё принято: карточка, список, доска и связанный список (docs/currencies.md).
import { readFileSync } from 'node:fs';

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { ApiError, type FieldMeta, type ListQuery, type ListView, type RecordData } from '../api';
import { NO_FILTER } from '../lib/filters';
import { buildColumns } from '../lib/gridColumns';
import { ALL_VIEW } from '../lib/views';
import { installDomStubs, restoreDomStubs } from '../test/dom';
import { RecordList } from './RecordList';
import { RecordPage } from './RecordPage';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(), getLayout: vi.fn(), getRecord: vi.fn(), names: vi.fn(), listRecords: vi.fn(), listViews: vi.fn(), countColumns: vi.fn(), listColumn: vi.fn(),
  recordFlows: vi.fn(), recordHistory: vi.fn(), updateRecord: vi.fn(),
}));
/** Валюта компании и те, кому сказать, что её сменили. */
const session = vi.hoisted(() => ({ company: 'JPY', listeners: new Set<() => void>() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

/** Решение по согласованию: карточку после него перечитывают. */
vi.mock('../components/RecordApproval', () => ({ RecordApproval: ({ onChanged }: { onChanged: () => void }) => <button onClick={onChanged}>Approve</button> }));

const PERMISSIONS = { read: true, create: false, edit: false, delete: false, view_all: false, modify_all: false };
const OBJECTS = ['gizmo', 'payment', 'invoice', 'contracted_price', 'pricebook_entry', 'pricebook', 'order_line', 'note', 'visit', 'usage_tier', 'place', 'opportunity', 'opportunity_product', 'quote'].map((name) => ({ name, label: name, permissions: PERMISSIONS }));
vi.mock('../App', async () => {
  const { useSyncExternalStore } = await import('react');
  const listen = (listener: () => void) => (session.listeners.add(listener), () => session.listeners.delete(listener));
  return {
    useObjects: () => {
      const company_currency = useSyncExternalStore(listen, () => session.company);
      return { objects: OBJECTS, me: { id: 'U1', name: 'Ann', username: 'ann', is_admin: false, company_currency }, reload: () => {} };
    },
  };
});

const field = (name: string, type = 'text', extra: object = {}) =>
  ({ name, label: name, type, required: false, read_only: false, system: false, custom: false, scale: null, references: null, controlling_field: null, picklist_values: null, dependencies: null, rollup: null, formula: null, track_history: false, money: false, ...extra }) as unknown as FieldMeta;
const money = (name: string) => field(name, 'decimal', { scale: 2, money: true });
const FIELDS: Record<string, FieldMeta[]> = {
  payment: [money('amount'), field('invoice_id', 'masterdetail', { references: 'invoice' }), field('status', 'picklist', { picklist_values: [{ value: 'Open', label: 'Open', active: true, default: false }] })],
  invoice: [field('currency')],
  contracted_price: [{ ...money('unit_price'), track_history: true }, field('currency')],
  pricebook_entry: [money('unit_price'), field('pricebook_id', 'masterdetail', { references: 'pricebook' }), field('gizmo_id', 'lookup', { references: 'gizmo' })],
  pricebook: [field('currency')],
  visit: [money('annual_revenue'), field('place_id', 'lookup', { references: 'place' }), field('score', 'decimal', { scale: 2 }), field('kind', 'picklist', { picklist_values: [{ value: 'Bank', label: 'Bank', active: true, default: false }] })],
  usage_tier: [money('unit_price'), field('pricebook_entry_id', 'masterdetail', { references: 'pricebook_entry' })],
  order_line: [field('status'), field('note_id', 'lookup', { references: 'note' }), field('visit_id', 'lookup', { references: 'visit' })],
};
const related: Record<string, string> = { pricebook: 'pricebook_entry.pricebook_id', gizmo: 'pricebook_entry.gizmo_id', note: 'order_line.note_id', place: 'visit.place_id' };
const show = (path: string) => {
  const routes = [{ path: '/o/:object', element: <RecordList /> }, { path: '/o/:object/:id', element: <RecordPage /> }];
  render(<RouterProvider router={createMemoryRouter(routes, { initialEntries: [path] })} />);
};
const view = (extra: Partial<ListView>) => mocks.listViews.mockResolvedValue([{ ...ALL_VIEW, id: 'v1', label: 'Mine', default: true, ...extra }]);
const listed = (...records: object[]) => ({ records: records.map((r, n) => ({ id: `R${n}`, name: `Row ${n}`, ...r }) as RecordData), total: records.length, limit: 50, offset: 0 });

beforeEach(() => {
  installDomStubs();
  mocks.describe.mockImplementation(async (name: string) => ({
    name, label: name, permissions: PERMISSIONS, custom: false, sharing: 'read', closing: null,
    fields: [field('id', 'id', { system: true, read_only: true }), field('name'), ...(FIELDS[name] ?? [])],
    child_relationships: [related[name] ?? ''].filter(Boolean).map((key) => ({ object: key.split('.')[0], field: key.split('.')[1], type: 'lookup' })),
  }));
  mocks.getLayout.mockResolvedValue(null);
  mocks.names.mockResolvedValue({});
  mocks.recordFlows.mockResolvedValue({ buttons: [], runs: [] });
});
afterEach(() => {
  cleanup();
  restoreDomStubs();
  vi.resetAllMocks();
});

/** Ячейки колонки таблицы, как их видно. */
const cells = (field: string) => [...document.querySelectorAll(`.dg-cell[data-field="${field}"]`)].map((cell) => cell.textContent);
/** То же в связанном списке. */
const column = (field: string) => {
  const at = [...document.querySelectorAll('.related-list th')].findIndex((head) => head.textContent === field);
  return [...document.querySelectorAll<HTMLTableRowElement>('.related-list tbody tr')].map((row) => row.cells[at]!.textContent);
};
const shown = (label: string) => screen.getAllByText(label).find((e) => e.tagName === 'DT')!.parentElement!.querySelector('dd')!.textContent;

test('the page of a record', async () => {
  mocks.getRecord.mockResolvedValue({ id: 'C1', name: 'Deal', unit_price: 1200, currency: 'JPY' });
  show('/o/contracted_price/C1');
  await screen.findByRole('heading', { name: 'Deal' });
  expect(shown('unit_price')).toBe('1,200 JPY');
  cleanup();
  // Валюта закрыта ролью — одно число, пуста — валюта компании; без числа нет и кода.
  for (const [more, text] of [[{ unit_price: 1200 }, '1,200.00'], [{ unit_price: 1200, currency: null }, '1,200 JPY'], [{ unit_price: null, currency: 'EUR' }, ''], [{ unit_price: 0, currency: 'EUR' }, '0.00 EUR'], [{ unit_price: -900, currency: 'EUR' }, '-900.00 EUR']] as const) {
    mocks.getRecord.mockResolvedValue({ id: 'C1', name: 'Deal', ...more });
    show('/o/contracted_price/C1');
    await screen.findByRole('heading', { name: 'Deal' });
    expect(shown('unit_price')).toBe(text);
    cleanup();
  }
});

test('the history of a record names no currency: it may have been another one then', async () => {
  mocks.getRecord.mockResolvedValue({ id: 'C1', name: 'Deal', unit_price: 1200, currency: 'JPY' });
  mocks.recordHistory.mockResolvedValue({ total: 1, rows: [{ id: 1, date: '2027-01-01T00:00:00Z', event: 'changed', field: 'unit_price', old: 1100, new: 1200, by: null }] });
  show('/o/contracted_price/C1?tab=related');
  expect(await screen.findByRole('cell', { name: '1,100' })).toBeTruthy();
  expect(screen.getByRole('cell', { name: '1,200' })).toBeTruthy();
});

test('the page of a part of a document asks the document', async () => {
  const records: Record<string, object> = { P1: { invoice_id: 'I1', amount: 1200 }, I1: { currency: 'JPY' } };
  mocks.getRecord.mockImplementation(async (_: string, id: string) => ({ id, name: id, ...records[id] }));
  show('/o/payment/P1');
  await screen.findByRole('heading', { name: 'P1' });
  expect(shown('amount')).toBe('1,200 JPY');
  expect(mocks.getRecord).toHaveBeenCalledWith('invoice', 'I1', expect.anything());
  cleanup();
  // Документ закрыт — карточка открывается, а сумма — как задано полем.
  mocks.getRecord.mockImplementation(async (object: string, id: string) => {
    if (object === 'invoice') throw new ApiError(404, 'not_found', 'no', null);
    return { id, name: id, ...records[id] };
  });
  show('/o/payment/P1');
  await screen.findByRole('heading', { name: 'P1' });
  expect(shown('amount')).toBe('1,200.00');
});

test('a related list of the parts of this document', async () => {
  mocks.getRecord.mockResolvedValue({ id: 'B1', name: 'Japan', currency: 'JPY' });
  mocks.listRecords.mockResolvedValue(listed({ unit_price: 1200 }));
  show('/o/pricebook/B1?tab=related');
  await screen.findByText('Row 0');
  expect(column('unit_price')).toEqual(['1,200 JPY']);
  // Валюта уже на карточке: просить её у сервера незачем.
  expect(mocks.listRecords.mock.calls.every(([, query]) => query.include === undefined)).toBe(true);
});

test('a related list whose rows have currencies of their own', async () => {
  mocks.getRecord.mockResolvedValue({ id: 'X1', name: 'Gizmo' });
  mocks.listRecords.mockImplementation(async (_: string, { include }: ListQuery) => {
    expect(include).toEqual(['pricebook_id.currency', 'pricebook_id.id']);
    return listed({ unit_price: 1200, 'pricebook_id.currency': 'JPY' }, { unit_price: 1300, 'pricebook_id.currency': 'EUR' });
  });
  show('/o/gizmo/X1?tab=related');
  await screen.findByText('Row 0');
  expect(column('unit_price')).toEqual(['1,200 JPY', '1,300.00 EUR']);
  cleanup();
  // Валюта закрыта ролью: сервер откажет из-за неё одной, а список нужен.
  mocks.listRecords.mockImplementation(async (_: string, { include }: ListQuery) => {
    if (include) throw new ApiError(400, 'unknown_field', 'unknown field', 'pricebook_id.currency');
    return listed({ unit_price: 1200 });
  });
  show('/o/gizmo/X1?tab=related');
  await screen.findByText('1,200.00');
  expect(column('unit_price')).toEqual(['1,200.00']);
  expect(mocks.listRecords.mock.calls.filter(([, { include }]) => include)).toHaveLength(2);
  cleanup();
  // Второй раз закрытое не спрашивают.
  show('/o/gizmo/X1?tab=related');
  await screen.findByText('1,200.00');
  expect(column('unit_price')).toEqual(['1,200.00']);
  expect(mocks.listRecords.mock.calls.filter(([, { include }]) => include)).toHaveLength(2);
});

test('a related list without amounts does not ask for the currency', async () => {
  mocks.getRecord.mockResolvedValue({ id: 'I1', name: 'Mixed' });
  mocks.listRecords.mockResolvedValue(listed({ status: 'Open' }));
  show('/o/note/I1?tab=related');
  await screen.findByText('Row 0');
  expect(mocks.listRecords.mock.calls.map(([object, { include }]) => [object, include])).toEqual([['order_line', undefined]]);
});

test('a list asks for the currency of the document together with the amounts', async () => {
  view({ columns: ['name', 'amount'] });
  mocks.listRecords.mockResolvedValue(listed({ amount: 1200, 'invoice_id.currency': 'JPY' }, { amount: 1300, 'invoice_id.currency': 'KWD' }));
  show('/o/payment');
  await screen.findByText('1,200');
  expect(cells('amount')).toEqual(['1,200 JPY', '1,300.000 KWD']);
  expect(mocks.listRecords.mock.calls.at(-1)![1].include).toEqual(['invoice_id.currency', 'invoice_id.id']);
  cleanup();
  // Сумму не показывают — и валюта не нужна.
  view({ columns: ['name'] });
  show('/o/payment');
  await screen.findByText('Row 0');
  expect(mocks.listRecords.mock.calls.at(-1)![1].include).toEqual([]);
});

test('a board of the parts of documents', async () => {
  view({ board: { column: 'status', lane: null, fields: ['amount'], closed_days: 14 }, filter: NO_FILTER });
  mocks.countColumns.mockResolvedValue({ columns: [{ value: 'Open', total: 1, older: 0 }] });
  mocks.listColumn.mockResolvedValue(listed({ amount: 1200, 'invoice_id.currency': 'JPY', status: 'Open' }));
  show('/o/payment');
  await waitFor(() => expect(shown('amount')).toBe('1,200 JPY'));
  expect(mocks.listColumn.mock.calls[0]![3].include).toEqual(['invoice_id.currency', 'invoice_id.id']);
});

test('amounts of records without a currency are in that of the company', async () => {
  const row = { annual_revenue: 1200, score: 7, kind: 'Bank' };
  mocks.getRecord.mockResolvedValue({ id: 'A1', name: 'Acme', ...row });
  show('/o/visit/A1');
  await screen.findByRole('heading', { name: 'Acme' });
  expect([shown('annual_revenue'), shown('score')]).toEqual(['1,200 JPY', '7.00']);
  cleanup();
  view({ columns: ['name', 'annual_revenue', 'score'] });
  mocks.listRecords.mockResolvedValue(listed(row));
  show('/o/visit');
  await screen.findByText('1,200');
  expect([cells('annual_revenue'), cells('score')]).toEqual([['1,200 JPY'], ['7.00']]);
  cleanup();
  // Колонка записи за ссылкой.
  view({ columns: ['name', 'visit_id.annual_revenue'] });
  mocks.listRecords.mockResolvedValue(listed({ 'visit_id.annual_revenue': 1200 }));
  show('/o/order_line');
  await screen.findByText('1,200');
  expect(cells('visit_id.annual_revenue')).toEqual(['1,200 JPY']);
  cleanup();
  view({ board: { column: 'kind', lane: null, fields: ['annual_revenue'], closed_days: null }, filter: NO_FILTER });
  mocks.countColumns.mockResolvedValue({ columns: [{ value: 'Bank', total: 1, older: 0 }] });
  mocks.listColumn.mockResolvedValue(listed(row));
  show('/o/visit');
  await waitFor(() => expect(shown('annual_revenue')).toBe('1,200 JPY'));
  cleanup();
  mocks.getRecord.mockResolvedValue({ id: 'P1', name: 'Office' });
  mocks.listRecords.mockResolvedValue(listed(row));
  show('/o/place/P1?tab=related');
  await screen.findByText('Row 0');
  expect([column('annual_revenue'), column('score')]).toEqual([['1,200 JPY'], ['7.00']]);
});

test('a list of usage tiers asks for the currency of the price book, two links away', async () => {
  const path = 'pricebook_entry_id.pricebook_id.currency';
  view({ columns: ['name', 'unit_price'] });
  mocks.listRecords.mockResolvedValue(listed({ unit_price: 1200, [path]: 'JPY' }, { unit_price: 1300, [path]: 'KWD' }));
  show('/o/usage_tier');
  await screen.findByText('1,200');
  expect(cells('unit_price')).toEqual(['1,200 JPY', '1,300.000 KWD']);
  expect(mocks.listRecords.mock.calls.at(-1)![1].include).toEqual([path]);
  // Ни колонкой, ни условием такое поле не предлагают.
  expect(screen.queryByText(/currency/)).toBeNull();
  cleanup();
  // Валюта закрыта ролью: сервер отказал бы всему списку.
  const all = mocks.describe.getMockImplementation()!;
  mocks.describe.mockImplementation(async (name: string) => {
    const found = await all(name);
    return name === 'pricebook' ? { ...found, fields: found.fields.filter((f: FieldMeta) => f.name !== 'currency') } : found;
  });
  mocks.listRecords.mockResolvedValue(listed({ unit_price: 1200 }));
  show('/o/usage_tier');
  await screen.findByText('1,200.00');
  expect(mocks.listRecords.mock.calls.at(-1)![1].include).toEqual([]);
});

test('a list names the currency of every amount, and only a known one', async () => {
  view({ columns: ['name', 'unit_price', 'currency'] });
  mocks.listRecords.mockResolvedValue(
    listed({ unit_price: 900, currency: 'USD' }, { unit_price: -900, currency: 'UAH' }, { unit_price: 0, currency: 'JPY' }, { unit_price: null, currency: 'USD' }, { unit_price: 900, currency: null }, { unit_price: 900 }),
  );
  show('/o/contracted_price');
  await screen.findByText('Row 5');
  // Пустая валюта — валюта компании, закрытая — без кода.
  expect(cells('unit_price')).toEqual(['900.00 USD', '-900.00 UAH', '0 JPY', '', '900 JPY', '900.00']);
  // Диктору — и число, и код; справа налево они местами не меняются.
  const amount = screen.getAllByText('900.00')[0]!;
  expect([amount.tagName, amount.getAttribute('dir'), amount.textContent, amount.closest('[aria-hidden], [aria-label]')]).toEqual(['BDI', 'ltr', '900.00 USD', null]);
});

test('an amount behind a link is in the currency of that record', async () => {
  view({ columns: ['name', 'amount', 'invoice_id.total'] });
  FIELDS.invoice!.push(money('total'));
  try {
    mocks.listRecords.mockResolvedValue(listed({ amount: 1, 'invoice_id.total': 1200, 'invoice_id.currency': 'JPY' }));
    show('/o/payment');
    await screen.findByText('1,200');
    expect(cells('invoice_id.total')).toEqual(['1,200 JPY']);
    expect(mocks.listRecords.mock.calls.at(-1)![1].include).toEqual(['invoice_id.currency', 'invoice_id.id', 'invoice_id.total']);
  } finally {
    FIELDS.invoice!.pop();
  }
});

test('a copied cell is a number, without the currency', async () => {
  const writeText = vi.fn(async (_: string) => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    view({ columns: ['name', 'unit_price'] });
    mocks.listRecords.mockResolvedValue(listed({ unit_price: 1200, currency: 'USD' }));
    show('/o/contracted_price');
    const cell = (await screen.findByText('1,200.00')).closest<HTMLElement>('.dg-cell')!;
    expect(cell.textContent).toBe('1,200.00 USD');
    fireEvent.mouseUp(cell);
    fireEvent.click(cell);
    fireEvent.keyDown(cell, { key: 'c', keyCode: 67, ctrlKey: true });
    expect(writeText.mock.calls).toEqual([['1,200.00']]);
  } finally {
    delete (navigator as { clipboard?: unknown }).clipboard;
  }
});

test('a cell that can be edited shows the amount like any other and opens with the number alone', async () => {
  const all = mocks.describe.getMockImplementation()!;
  mocks.describe.mockImplementation(async (name: string) => ({ ...(await all(name)), permissions: { ...PERMISSIONS, edit: true, modify_all: true } }));
  view({ columns: ['name', 'unit_price', 'currency'] });
  mocks.listRecords.mockResolvedValue(listed({ unit_price: 1200, currency: 'USD', _access: { edit: true, delete: true, share: true } }));
  show('/o/contracted_price');
  const cell = (await screen.findByText('1,200.00')).closest<HTMLElement>('.dg-cell')!;
  expect(cell.textContent).toContain('1,200.00 USD');
  // Число — у правого края, как и без правки: карандаш, место под который занято всегда, стоит до него.
  const style = document.head.appendChild(document.createElement('style'));
  style.textContent = readFileSync('src/styles.css', 'utf8');
  const place = (field: string) => {
    const { order, marginInlineStart, marginInlineEnd } = getComputedStyle(document.querySelector(`.dg-cell[data-field="${field}"] .cell-pencil`)!);
    return [order, marginInlineStart, marginInlineEnd];
  };
  try {
    expect([place('unit_price'), place('currency')]).toEqual([['-1', '0px', 'auto'], ['0', 'auto', '0']]);
  } finally {
    style.remove();
  }
  fireEvent.doubleClick(cell);
  await waitFor(() => expect(document.querySelector<HTMLInputElement>('.dg-cell--editing input')!.value).toBe('1200'));
});

test('a column of amounts is wider by the code, so the number has the room it had', () => {
  const describe = { name: 'visit', fields: [] } as never;
  const [amounts, numbers] = buildColumns(describe, [money('a'), field('b', 'decimal', { scale: 2 })], {}, { items: [] }, () => true);
  expect([numbers!.width, amounts!.width]).toEqual([140, 180]);
});

test('an opportunity without a currency is in that of the company, and so is what is in it', async () => {
  const link = field('opportunity_id', 'masterdetail', { references: 'opportunity' });
  const status = field('status', 'picklist', { picklist_values: [{ value: 'Open', label: 'Open', active: true, default: false }] });
  Object.assign(FIELDS, { opportunity: [money('amount'), field('currency'), status], opportunity_product: [money('total_price'), link], quote: [field('opportunity_id', 'lookup', { references: 'opportunity' })] });
  related.opportunity = 'opportunity_product.opportunity_id';
  try {
    const deal = { id: 'O1', name: 'Deal', amount: 900, currency: null };
    mocks.getRecord.mockImplementation(async (object: string, id: string) => (object === 'opportunity' ? deal : { id, name: id, total_price: 900, opportunity_id: 'O1' }));
    mocks.listRecords.mockResolvedValue(listed({ total_price: 900 }));
    show('/o/opportunity/O1');
    await screen.findByRole('heading', { name: 'Deal' });
    expect(shown('amount')).toBe('900 JPY');
    cleanup();
    show('/o/opportunity/O1?tab=related');
    await screen.findByText('Row 0');
    expect(column('total_price')).toEqual(['900 JPY']);
    cleanup();
    // Карточка продукта читает сделку, и только её.
    mocks.getRecord.mockClear();
    show('/o/opportunity_product/P1');
    await screen.findByRole('heading', { name: 'P1' });
    expect(shown('total_price')).toBe('900 JPY');
    expect(mocks.getRecord.mock.calls.map(([object]) => object)).toEqual(['opportunity_product', 'opportunity']);
    cleanup();
    view({ columns: ['name', 'amount'] });
    mocks.listRecords.mockResolvedValue(listed(deal));
    show('/o/opportunity');
    await screen.findByText('900');
    expect(cells('amount')).toEqual(['900 JPY']);
    cleanup();
    for (const [object, name] of [['opportunity_product', 'total_price'], ['quote', 'opportunity_id.amount']] as const) {
      view({ columns: ['name', name] });
      // Во второй строке сделки не видно: о её валюте ничего не известно, как и на карточке.
      mocks.listRecords.mockResolvedValue(listed({ [name]: 900, 'opportunity_id.currency': null, 'opportunity_id.id': 'O1' }, { [name]: 900, 'opportunity_id.currency': null, 'opportunity_id.id': null }));
      show(`/o/${object}`);
      await screen.findByText('900');
      expect(cells(name)).toEqual(['900 JPY', '900.00']);
      cleanup();
    }
    view({ board: { column: 'status', lane: null, fields: ['amount'], closed_days: null }, filter: NO_FILTER });
    mocks.countColumns.mockResolvedValue({ columns: [{ value: 'Open', total: 1, older: 0 }] });
    mocks.listColumn.mockResolvedValue(listed({ ...deal, status: 'Open' }));
    show('/o/opportunity');
    await waitFor(() => expect(shown('amount')).toBe('900 JPY'));
  } finally {
    for (const name of ['opportunity', 'opportunity_product', 'quote']) delete FIELDS[name];
    delete related.opportunity;
  }
});

test('a board and a related list tell a document without a currency from one that is not seen', async () => {
  view({ board: { column: 'status', lane: null, fields: ['amount'], closed_days: 14 }, filter: NO_FILTER });
  mocks.countColumns.mockResolvedValue({ columns: [{ value: 'Open', total: 1, older: 0 }] });
  for (const [id, text] of [['I1', '1,200 JPY'], [null, '1,200.00']] as const) {
    mocks.listColumn.mockResolvedValue(listed({ amount: 1200, 'invoice_id.currency': null, 'invoice_id.id': id, status: 'Open' }));
    show('/o/payment');
    await waitFor(() => expect(shown('amount')).toBe(text));
    cleanup();
  }
  mocks.getRecord.mockResolvedValue({ id: 'X1', name: 'Gizmo' });
  // Другой объект: у `pricebook_entry` валюту этому человеку уже закрыли выше, и её больше не спрашивают.
  related.gizmo = 'payment.gizmo_id';
  FIELDS.payment!.push(field('gizmo_id', 'lookup', { references: 'gizmo' }));
  try {
    mocks.listRecords.mockResolvedValue(listed({ amount: 1200, 'invoice_id.currency': null, 'invoice_id.id': 'I1' }, { amount: 1200, 'invoice_id.currency': null, 'invoice_id.id': null }));
    show('/o/gizmo/X1?tab=related');
    await screen.findByText('Row 0');
    expect(column('amount')).toEqual(['1,200 JPY', '1,200.00']);
    expect(mocks.listRecords.mock.calls.at(-1)![1].include).toEqual(['invoice_id.currency', 'invoice_id.id']);
  } finally {
    FIELDS.payment!.pop();
    related.gizmo = 'pricebook_entry.gizmo_id';
  }
});

describe('the page of a product of a deal', () => {
  const PRODUCT = { id: 'P1', name: 'P1', total_price: 900, note: 'a', opportunity_id: 'O1', pricebook_entry_id: 'E1', _access: { read: true, edit: true, delete: true, share: true } };
  /** Чтения сделки: сколько их было и какой она станет. */
  const deals = () => mocks.getRecord.mock.calls.filter(([object]) => object === 'opportunity').length;
  beforeEach(() => {
    Object.assign(FIELDS, {
      opportunity: [field('currency')],
      opportunity_product: [money('total_price'), field('note'), field('opportunity_id', 'masterdetail', { references: 'opportunity' }), field('pricebook_entry_id', 'lookup', { references: 'pricebook_entry' })],
    });
    const all = mocks.describe.getMockImplementation()!;
    mocks.describe.mockImplementation(async (name: string) => ({ ...(await all(name)), permissions: { ...PERMISSIONS, edit: true } }));
  });
  afterEach(() => {
    session.company = 'JPY';
    for (const name of ['opportunity', 'opportunity_product']) delete FIELDS[name];
  });
  const open = async (currency: string | null) => {
    mocks.getRecord.mockImplementation(async (object: string) => (object === 'opportunity' ? { id: 'O1', name: 'Deal', currency } : PRODUCT));
    show('/o/opportunity_product/P1');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(document.querySelector('#field-note')!, { target: { value: 'b' } });
  };
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  test('takes the currency the deal has after another price, and shows no amount before it is known', async () => {
    await open('EUR');
    mocks.updateRecord.mockResolvedValue({ ...PRODUCT, note: 'b', total_price: 1200, pricebook_entry_id: 'E2' });
    let answer = (_: object) => {};
    mocks.getRecord.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    save();
    await waitFor(() => expect(deals()).toBe(2));
    expect(screen.queryByText('1,200.00')).toBeNull();
    await act(async () => answer({ id: 'O1', name: 'Deal', currency: 'JPY' }));
    await screen.findByRole('button', { name: 'Edit' });
    expect(shown('total_price')).toBe('1,200 JPY');
  });

  test('shows the new amount together with the new currency when the page is read again', async () => {
    const all = mocks.describe.getMockImplementation()!;
    mocks.describe.mockImplementation(async (name: string) => ({ ...(await all(name)), approvals: true }));
    mocks.getRecord.mockImplementation(async (object: string) => (object === 'opportunity' ? { id: 'O1', name: 'Deal', currency: 'EUR' } : PRODUCT));
    show('/o/opportunity_product/P1');
    const button = await screen.findByRole('button', { name: 'Approve' });
    let answer = (_: object) => {};
    mocks.getRecord.mockImplementation((object: string) =>
      object === 'opportunity' ? new Promise((resolve) => (answer = resolve)) : Promise.resolve({ ...PRODUCT, total_price: 1200, pricebook_entry_id: 'E2' }),
    );
    fireEvent.click(button);
    await waitFor(() => expect(deals()).toBe(2));
    await act(async () => {});
    expect(shown('total_price')).toBe('900.00 EUR');
    await act(async () => answer({ id: 'O1', name: 'Deal', currency: 'JPY' }));
    expect(shown('total_price')).toBe('1,200 JPY');
  });

  test('names no currency when the deal cannot be read again', async () => {
    await open('EUR');
    mocks.updateRecord.mockResolvedValue({ ...PRODUCT, note: 'b', pricebook_entry_id: 'E2' });
    mocks.getRecord.mockRejectedValue(new ApiError(404, 'not_found', 'no', null));
    save();
    await screen.findByRole('button', { name: 'Edit' });
    expect(shown('total_price')).toBe('900.00');
  });

  test('does not ask for the deal again when no link has changed', async () => {
    await open('EUR');
    mocks.updateRecord.mockResolvedValue({ ...PRODUCT, note: 'b', total_price: 1200 });
    save();
    await screen.findByRole('button', { name: 'Edit' });
    expect([shown('total_price'), deals()]).toEqual(['1,200.00 EUR', 1]);
  });

  test('keeps what is typed when the currency of the company changes', async () => {
    await open(null);
    const reads = mocks.getRecord.mock.calls.length;
    act(() => {
      session.company = 'KWD';
      for (const listener of session.listeners) listener();
    });
    await act(async () => {});
    expect([document.querySelector<HTMLInputElement>('#field-note')!.value, mocks.getRecord.mock.calls.length]).toEqual(['b', reads]);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(shown('total_price')).toBe('900.000 KWD'));
  });
});
