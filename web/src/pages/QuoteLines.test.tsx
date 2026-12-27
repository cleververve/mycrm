// @vitest-environment jsdom
// Проводка редактора строк квоты (MC-30): правка уходит предпросмотром, ответ находит свою строку, отказ
// показан у неё, Save шлёт то же без preview. Сервер подменён на уровне модуля `../api`.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type CalculateRequest, type FieldMeta, type LineAttribute, type QuoteCalculation, type QuoteRules, type RecordData, type RuleMessage } from '../api';
import { QuoteLines } from './QuoteLines';

const mocks = vi.hoisted(() => ({
  getRecord: vi.fn(),
  quoteLines: vi.fn(),
  calculateQuote: vi.fn(),
  describe: vi.fn(),
  names: vi.fn(),
  listRecords: vi.fn(),
}));

vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

/** Нарисованные строки таблицы: `surprising` зовёт только сама строка. */
const drawn: unknown[] = [];
vi.mock('../lib/quoteLines', async (importOriginal) => {
  const real = await importOriginal<typeof import('../lib/quoteLines')>();
  return { ...real, surprising: (line: RecordData | undefined) => (drawn.push(line?.id), real.surprising(line)) };
});

const line = (id: string, quantity: number, more: Partial<RecordData> = {}): RecordData => ({
  id,
  name: id,
  pricebook_entry_id: 'E1',
  selling_model: 'Term',
  billing_period: 'Year',
  quantity,
  term: 1,
  list_price: 1000,
  discount_percent: null,
  discount_amount: null,
  unit_price: 1000,
  total_price: quantity * 1000,
  last_modified_date: 'before', ...more,
});

const answer = (lines: RecordData[], line_ids: string[] = [], pricing: QuoteCalculation['pricing'] = {}): QuoteCalculation => ({
  quote: { id: 'Q1', name: 'Q-1', currency: 'EUR', total: lines.reduce((sum, l) => sum + Number(l.total_price), 0) },
  lines,
  line_ids,
  pricing,
  withdrawn: [],
});

const FIELDS = ['quantity', 'term', 'list_price', 'discount_percent', 'discount_amount', 'unit_price', 'total_price'];

const RIGHTS = { read: true, create: true, edit: true, delete: true };

const CUT_FIELDS = ['discount_percent', 'discount_amount', 'target_total', 'discount_split'];

function open(edit = true, rights = RIGHTS, quote: Partial<RecordData> = {}, fields = FIELDS) {
  const own: Record<string, string[]> = { quote: CUT_FIELDS, quote_group: ['name', 'start_date', 'end_date', ...CUT_FIELDS] };
  mocks.describe.mockImplementation(async (name: string) => ({
    name,
    label: name,
    permissions: rights,
    fields: (own[name] ?? fields).map((field) => ({ name: field, read_only: false }) as FieldMeta),
  }));
  mocks.getRecord.mockResolvedValue({ id: 'Q1', name: 'Q-1', pricebook_id: 'B1', _access: { read: true, edit, delete: edit, share: false }, ...quote });
  const router = createMemoryRouter(
    [
      { path: '/o/quote/:id/lines', element: <QuoteLines /> },
      { path: '/o/quote/:id', element: <p>the quote</p> },
    ],
    { initialEntries: ['/o/quote/Q1/lines'] },
  );
  render(<RouterProvider router={router} />);
}

const bodies = (): CalculateRequest[] => mocks.calculateQuote.mock.calls.map((call) => call[1] as CalculateRequest);

beforeEach(() => {
  mocks.names.mockResolvedValue({ E1: { object: 'pricebook_entry', name: 'Seat' } });
  mocks.quoteLines.mockResolvedValue(answer([line('L1', 2)]));
  mocks.listRecords.mockResolvedValue({ records: [{ id: 'E2', name: 'Setup' }], total: 1 });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('quote lines', () => {
  it('previews an edit, then saves the same request', async () => {
    const priced = line('L1', 2, { discount_percent: 10, unit_price: 900, total_price: 1800 });
    const steps = [{ label: 'List price', before: null, after: '1000' }, { label: 'Manual discount', before: '1000', after: '900' }];
    mocks.calculateQuote.mockResolvedValue(answer([priced], ['L1'], { L1: steps }));
    open();
    fireEvent.change(await screen.findByLabelText('Discount, Seat'), { target: { value: '10,0' } });
    await screen.findByText('1,800.00 EUR');
    expect(bodies()).toEqual([{ lines: [{ id: 'L1', discount_percent: '10.0' }], delete: [], reprice: false, preview: true }]);
    fireEvent.click(screen.getByRole('button', { name: /how it was calculated/ }));
    expect(screen.getByText(/Manual discount: 1,000\.00 → 900\.00/)).toBeTruthy();

    mocks.quoteLines.mockResolvedValue(answer([priced]));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved');
    expect(bodies()[1]).toEqual({ lines: [{ id: 'L1', discount_percent: '10.0' }], delete: [], reprice: false, seen: { L1: 'before' } });
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('draws only the line that is typed in, and only what the answer changed', async () => {
    const lines = [line('L1', 1), line('L2', 2, { attributes: { color: 'Red' } }), line('L3', 3)];
    mocks.quoteLines.mockResolvedValue(answer(lines, [], { L2: [{ label: 'List price', before: null, after: '1000' }] }));
    let send: (fresh: QuoteCalculation) => void = () => {};
    mocks.calculateQuote.mockImplementation(() => new Promise((resolve) => (send = resolve)));
    open();
    const [first] = await screen.findAllByLabelText<HTMLInputElement>('Quantity, Seat');
    first!.focus();
    const onlyDrawn = async (ids: string[], act: () => Promise<void>) => {
      drawn.length = 0;
      await act();
      expect([...new Set(drawn)]).toEqual(ids);
    };
    await onlyDrawn(['L1'], async () => {
      fireEvent.change(first!, { target: { value: '4' } });
      expect(document.querySelector('table.stale')).toBeTruthy();
      await waitFor(() => expect(bodies()).toHaveLength(1));
    });
    // Ответ пришёл по сети: все объекты в нём новые, а другая только первая строка — и третья, которой цену сменило правило.
    const priced = [line('L1', 4), lines[1]!, line('L3', 3, { unit_price: 900, total_price: 2700 })];
    await onlyDrawn(['L1', 'L3'], async () => {
      send(structuredClone(answer(priced, ['L1'], { L2: [{ label: 'List price', before: null, after: '1000' }] })));
      await screen.findByText('2,700.00');
      expect(document.querySelector('.stale')).toBeNull();
    });
    expect(document.activeElement).toBe(first);
  });

  it('does not draw the lines again while a discount of their group is typed', async () => {
    const group = { id: 'G1', name: 'Year 1', start_date: null, end_date: null, total: 2000, last_modified_date: 'before' } as RecordData;
    const priced = { ...answer([line('L1', 2, { quote_group_id: 'G1' })]), groups: [group] };
    mocks.quoteLines.mockResolvedValue(priced);
    mocks.calculateQuote.mockResolvedValue(priced);
    open(true, RIGHTS, {}, [...FIELDS, 'quote_group_id']);
    const name = await screen.findByLabelText<HTMLInputElement>('Name of the group Year 1');
    drawn.length = 0;
    fireEvent.change(screen.getByLabelText('Discount of Year 1', { selector: 'input' }), { target: { value: '5' } });
    await waitFor(() => expect(bodies()).toHaveLength(1));
    expect(drawn).toEqual([]);
    fireEvent.change(name, { target: { value: 'Year one' } });
    expect(screen.getAllByRole('option', { name: 'Year one' })[0]!.closest('tbody')).toBeTruthy();
  });

  it('shows amounts with the decimals of the currency of the quote', async () => {
    const yen = answer([line('L1', 2, { margin: 300, derived_percent: 20, derived_base: 5000 })]);
    yen.quote = { ...yen.quote!, currency: 'JPY', margin: 600 };
    mocks.quoteLines.mockResolvedValue(yen);
    open(true, RIGHTS, {}, [...FIELDS, 'margin']);
    expect(await screen.findByText('2,000 JPY')).toBeTruthy();
    expect([...document.querySelectorAll('tbody td.number')].map((cell) => cell.textContent)).toEqual(['1,00020% of 5,000', '1,000', '2,000', '300']);
    expect(document.querySelector('tfoot .number:nth-last-child(2)')!.textContent).toBe('600');
  });

  it('adds a product of the price book and shows a refusal at its line', async () => {
    mocks.calculateQuote.mockRejectedValue(new ApiError(400, 'validation_failed', 'the quote is frozen', null, [], 0));
    open();
    fireEvent.focus(await screen.findByLabelText('Add a product'));
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Setup' }));
    expect(mocks.listRecords.mock.calls[0]![1].filter.conditions[0]).toEqual({ field: 'pricebook_id', op: 'eq', value: 'B1' });
    const alert = await screen.findByText('the quote is frozen');
    expect(alert.closest('tr')!.textContent).toContain('Setup');
    expect(bodies()[0]!.lines).toEqual([{ pricebook_entry_id: 'E2', quantity: '1' }]);
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows what updating prices changes', async () => {
    mocks.calculateQuote.mockResolvedValue(answer([line('L1', 2, { list_price: 1100, unit_price: 1100, total_price: 2200 })]));
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Update prices' }));
    // И прайсовая, и чистая цена.
    expect(await screen.findAllByText('was 1,000.00')).toHaveLength(2);
    expect(bodies()).toEqual([{ lines: [], delete: [], reprice: true, preview: true }]);
  });

  it('tells where a derived price comes from, what is wrong with it and what is earned', async () => {
    const derived = { derived_percent: 1020.5, derived_base: 4500, list_price: 900, unit_price: 900, total_price: 900 };
    const lines = [line('L1', 1, { ...derived, margin: 450, margin_percent: 1050.5 }), line('L2', 1, { price_error: 'Nothing to take a percent of.', total_price: 0, margin: null })];
    mocks.quoteLines.mockResolvedValue(answer(lines));
    open(true, RIGHTS, {}, [...FIELDS, 'margin']);
    expect((await screen.findByText('1,020.5% of 4,500.00')).closest('td')!.textContent).toContain('900.00');
    expect(screen.getByText('Nothing to take a percent of.')).toBeTruthy();
    expect(screen.getByText('1,050.5%').closest('td')!.textContent).toBe('450.001,050.5%');
    // У строки — неизвестна; маржа самой квоты роли закрыта, и про неё ничего не сказано.
    expect(screen.getAllByText('Cost unknown')).toHaveLength(1);
    cleanup();
    // Кому маржа закрыта или нет ни одной себестоимости — колонки нет.
    mocks.quoteLines.mockResolvedValue(answer([line('L1', 1)]));
    open(true, RIGHTS, {}, [...FIELDS, 'margin']);
    await screen.findByLabelText('Quantity, Seat');
    expect(screen.queryByText('Margin')).toBeNull();
  });

  it('discounts the whole quote and tells what came of it', async () => {
    const cut = answer([line('L1', 2, { unit_price: 900, total_price: 1800 })]);
    cut.quote = { ...cut.quote!, discount_given: 200, discount_error: 'Only 200.00 of 300.00 could be given.' };
    mocks.calculateQuote.mockResolvedValue(cut);
    open();
    fireEvent.change(await screen.findByLabelText('Quote discount: type'), { target: { value: 'discount_amount' } });
    fireEvent.change(screen.getByLabelText('Quote discount'), { target: { value: '300' } });
    expect(await screen.findByText('Only 200.00 of 300.00 could be given.')).toBeTruthy();
    expect(screen.getByText('−200.00')).toBeTruthy();
    expect(bodies()).toEqual([{ lines: [], delete: [], reprice: false, quote: { discount_amount: '300' }, preview: true }]);
    fireEvent.change(screen.getByLabelText('Quote discount: how it is split'), { target: { value: 'Equally' } });
    await waitFor(() => expect(bodies()[1]?.quote).toEqual({ discount_amount: '300', discount_split: 'Equally' }));
    // Негодную скидку не посылают.
    fireEvent.change(screen.getByLabelText('Quote discount'), { target: { value: 'x' } });
    expect(await screen.findByText(/must be a number, zero or greater/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('groups lines and adds the next period', async () => {
    const group = { id: 'G1', name: 'Year 1', start_date: '2027-01-01', end_date: '2027-12-31', total: 2000, last_modified_date: 'before' } as RecordData;
    const first = line('L1', 2, { quote_group_id: 'G1', start_date: '2027-01-01', end_date: '2027-12-31', term: null });
    const fee = line('L2', 1, { quote_group_id: 'G1', selling_model: 'One-time', billing_period: null });
    mocks.quoteLines.mockResolvedValue({ ...answer([first, fee]), groups: [group] });
    mocks.calculateQuote.mockResolvedValue({
      ...answer([first, fee, line('L3', 2, { quote_group_id: 'G2' })], ['L3']), groups: [group, { ...group, id: 'G2', name: 'Year 2', total: 777, discount_error: 'Year 2: too much.' }], group_ids: ['G2'],
    });
    open(true, RIGHTS, {}, [...FIELDS, 'start_date', 'end_date', 'quote_group_id']);
    // Даты строки задаёт группа.
    await screen.findByLabelText('Name of the group Year 1');
    expect(screen.queryByLabelText('First day, Seat')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add the next period after Year 1' }));
    expect((await screen.findByText('Year 2: too much.')).closest('tr')!.textContent).toContain('777.00');
    // Разовое второй раз не продают.
    expect(bodies()[0]!.groups).toEqual([{ key: 'new-1', name: 'Year 2', start_date: '2028-01-01', end_date: '2028-12-31' }]);
    expect(bodies()[0]!.lines).toEqual([expect.objectContaining({ continues: 'L1', group: 'new-1', quantity: '2' })]);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Year 2 with its lines' }));
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Year 1 with its lines' }));
    await waitFor(() => expect(bodies().at(-1)).toEqual({ lines: [], delete: ['L1', 'L2'], reprice: false, delete_groups: ['G1'], preview: true }));
    // Отказ о группе — у неё.
    cleanup();
    mocks.calculateQuote.mockRejectedValue(new ApiError(400, 'validation_failed', 'no such name', 'name', [], null, 0));
    open(true, RIGHTS, {}, [...FIELDS, 'quote_group_id']);
    fireEvent.change(await screen.findByLabelText('Name of the group Year 1'), { target: { value: 'Berlin' } });
    expect((await screen.findByText('no such name')).closest('tr')!.className).toContain('line-group');
  });

  it('asks before leaving with changes and is read-only without the right to edit', async () => {
    mocks.calculateQuote.mockResolvedValue(answer([]));
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Seat' }));
    fireEvent.click(screen.getByRole('link', { name: 'Quote Q-1' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Leave' }));
    await screen.findByText('the quote');
    cleanup();
    open(false);
    await waitFor(() => expect((screen.getByLabelText('Quantity, Seat') as HTMLInputElement).disabled).toBe(true));
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  });

  it('shows what a line does to a subscription and changes its dates', async () => {
    const dates = [...FIELDS, 'start_date', 'end_date'];
    const amended = line('L1', 9, { term: null, start_date: '2027-08-08', end_date: '2027-12-31', change_type: 'No change', prior_quantity: 9, prior_price: 900, unit_price: 900, total_price: 0 });
    const sold = line('L2', 1, { pricebook_entry_id: 'E2', start_date: '2027-01-01', change_type: 'New' });
    mocks.names.mockResolvedValue({ E1: { object: 'pricebook_entry', name: 'Seat' }, E2: { object: 'pricebook_entry', name: 'Desk' } });
    mocks.quoteLines.mockResolvedValue(answer([amended, sold]));
    mocks.calculateQuote.mockResolvedValue(answer([{ ...amended, quantity: 10, change_type: 'Increase', unit_price: 800, total_price: -40 }, sold], ['L1', 'L2']));
    open(true, RIGHTS, {}, dates);
    await screen.findByText('No change, was 9 × 900.00');
    // У изменения подписки свой конец: срока у него не выбирают.
    expect(screen.queryByLabelText('Periods, Seat')).toBeNull();
    screen.getByText('until 12/31/2027');
    fireEvent.change(screen.getByLabelText('Quantity, Seat'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('Term type, Desk'), { target: { value: 'end' } });
    await screen.findByText('Enter the first and the last day');
    fireEvent.change(screen.getByLabelText('Last day, Desk'), { target: { value: '2027-06-30' } });
    await screen.findByText('Increase, was 9 × 900.00');
    screen.getByText('The new price applies to every unit');
    expect(bodies().at(-1)!.lines).toEqual([{ id: 'L1', quantity: '10' }, { id: 'L2', term: null, end_date: '2027-06-30' }]);
  });

  it('keeps the dates of a new line when the server refuses them, and names the procedure', async () => {
    const dates = [...FIELDS, 'start_date', 'end_date'];
    const added = line('N1', 1, { pricebook_entry_id: 'E2' });
    const steps = [{ procedure: 'Own', label: 'List price', before: null, after: '1000' }, { label: 'Volume', before: '1000', after: '900' }];
    mocks.calculateQuote.mockResolvedValueOnce(answer([line('L1', 2), added], ['N1'], { L1: steps }));
    mocks.calculateQuote.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'too early', 'start_date', [], 0));
    open(true, RIGHTS, {}, dates);
    fireEvent.focus(await screen.findByLabelText('Add a product'));
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Setup' }));
    fireEvent.change(await screen.findByLabelText('First day, Setup'), { target: { value: '2020-01-01' } });
    await screen.findByText('too early');
    expect((screen.getByLabelText('First day, Setup') as HTMLInputElement).value).toBe('2020-01-01');
    fireEvent.click(screen.getByRole('button', { name: /how it was calculated/ }));
    screen.getByText('By the price procedure “Own”');
  });

  it('does not mind untouched lines whose fields are hidden', async () => {
    // Отмена и срок до даты: ни вида строки, ни первого дня роль не видит.
    const cancelled = line('L1', 0, { term: null, end_date: '2027-12-31', subscription_id: 'S1' });
    const dated = line('L2', 1, { pricebook_entry_id: 'E2', term: null, end_date: '2027-06-30' });
    mocks.names.mockResolvedValue({ E1: { object: 'pricebook_entry', name: 'Seat' }, E2: { object: 'pricebook_entry', name: 'Desk' } });
    mocks.quoteLines.mockResolvedValue(answer([cancelled, dated]));
    mocks.calculateQuote.mockResolvedValue(answer([cancelled, { ...dated, quantity: 3 }], ['L2']));
    open(true, RIGHTS, {}, [...FIELDS, 'end_date']);
    fireEvent.change(await screen.findByLabelText('Quantity, Desk'), { target: { value: '3' } });
    await waitFor(() => expect(bodies()).toHaveLength(1));
    expect(bodies()[0]!.lines).toEqual([{ id: 'L2', quantity: '3' }]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByLabelText('Term type, Desk')).toBeNull();
  });

  it('closes the lines of an accepted quote', async () => {
    open(true, RIGHTS, { accepted_date: '2026-12-23T10:00:00Z' });
    await screen.findByText(/This quote is accepted/);
    expect((screen.getByLabelText('Quantity, Seat') as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Update prices' })).toBeNull();
    expect(screen.queryByLabelText('Add a product')).toBeNull();
  });

  const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
  const edit = async (value: string) => fireEvent.change(await screen.findByLabelText('Quantity, Seat'), { target: { value } });

  it('repeats a preview that collided, with the same changes', async () => {
    mocks.calculateQuote.mockRejectedValueOnce(new ApiError(409, 'conflict', 'try again', null));
    mocks.calculateQuote.mockResolvedValue(answer([line('L1', 3)]));
    open();
    await edit('3');
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await screen.findByText('3,000.00 EUR');
    expect(bodies()[1]).toEqual(bodies()[0]);
    expect(screen.queryByText('try again')).toBeNull();
  });

  it('does not add lines twice when the answer to Save was lost', async () => {
    mocks.calculateQuote.mockResolvedValueOnce(answer([line('L1', 3)]));
    mocks.calculateQuote.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    open();
    await edit('3');
    await screen.findByText('3,000.00 EUR');
    fireEvent.click(save());
    await screen.findByText('Failed to fetch');
    // Сервер успел сохранить и второй раз то же не примет.
    mocks.quoteLines.mockResolvedValue(answer([line('L1', 3, { last_modified_date: 'later' })]));
    mocks.calculateQuote.mockRejectedValueOnce(new ApiError(409, 'lines_changed', 'changed', null));
    expect(save().disabled).toBe(false);
    fireEvent.click(save());
    await screen.findByText('Saved');
    expect(bodies()[2]?.seen).toEqual(bodies()[1]?.seen);
    expect(save().disabled).toBe(true);
  });

  it('keeps what was typed when somebody else changed the lines', async () => {
    mocks.calculateQuote.mockResolvedValueOnce(answer([line('L1', 3)]));
    mocks.calculateQuote.mockRejectedValueOnce(new ApiError(409, 'lines_changed', 'changed', null));
    mocks.calculateQuote.mockResolvedValue(answer([line('L1', 3), line('L2', 1)]));
    open();
    await edit('3');
    await screen.findByText('3,000.00 EUR');
    mocks.quoteLines.mockResolvedValue(answer([line('L1', 2), line('L2', 1)]));
    fireEvent.click(save());
    await screen.findByText(/Your changes are still here/);
    expect(screen.getAllByLabelText('Quantity, Seat').map((input) => (input as HTMLInputElement).value)).toEqual(['3', '1']);
  });

  it('says which edited line somebody else has deleted', async () => {
    mocks.quoteLines.mockResolvedValue(answer([line('L1', 2), line('L2', 1)]));
    mocks.calculateQuote.mockResolvedValueOnce(answer([line('L1', 3), line('L2', 1)]));
    mocks.calculateQuote.mockRejectedValueOnce(new ApiError(409, 'lines_changed', 'changed', null));
    open();
    fireEvent.change((await screen.findAllByLabelText('Quantity, Seat'))[0]!, { target: { value: '3' } });
    await screen.findByText('4,000.00 EUR');
    mocks.quoteLines.mockResolvedValue(answer([line('L2', 1)]));
    fireEvent.click(save());
    await screen.findByText(/Deleted on the server together with your changes: Seat/);
    expect(screen.queryByText('Saved')).toBeNull();
  });

  it('offers to read the lines again when the changes were undone after a lost Save', async () => {
    mocks.calculateQuote.mockResolvedValueOnce(answer([line('L1', 3)]));
    mocks.calculateQuote.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    open();
    await edit('3');
    await screen.findByText('3,000.00 EUR');
    fireEvent.click(save());
    await screen.findByText('Failed to fetch');
    await edit('2');
    await screen.findByText(/may have reached the server/);
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(false);
    mocks.quoteLines.mockRejectedValueOnce(new TypeError('Still offline'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await screen.findByText(/could not be read: Still offline/);
  });

  it('reads the lines again on Cancel after a lost Save', async () => {
    mocks.calculateQuote.mockResolvedValueOnce(answer([line('L1', 3)]));
    mocks.calculateQuote.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    open();
    await edit('3');
    await screen.findByText('3,000.00 EUR');
    fireEvent.click(save());
    await screen.findByText('Failed to fetch');
    mocks.quoteLines.mockResolvedValue(answer([line('L1', 3)]));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await screen.findByText(/read from the server again/);
    expect((screen.getByLabelText('Quantity, Seat') as HTMLInputElement).value).toBe('3');
  });

  it('saves again when the lost request had not arrived', async () => {
    mocks.calculateQuote.mockResolvedValueOnce(answer([line('L1', 3)]));
    mocks.calculateQuote.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    mocks.calculateQuote.mockResolvedValue(answer([line('L1', 3)]));
    open();
    await edit('3');
    await screen.findByText('3,000.00 EUR');
    fireEvent.click(save());
    await screen.findByText('Failed to fetch');
    fireEvent.click(save());
    await screen.findByText('Saved');
    expect(bodies()).toHaveLength(3);
  });

  it('follows the rights on lines, not only on the quote', async () => {
    open(true, { read: true, create: false, edit: false, delete: false });
    await waitFor(() => expect((screen.getByLabelText('Quantity, Seat') as HTMLInputElement).disabled).toBe(true));
    for (const name of ['Save', 'Update prices', 'Remove Seat']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByLabelText('Add a product')).toBeNull();
  });

  it('moves the focus to the next line after removing one', async () => {
    mocks.quoteLines.mockResolvedValue(answer([line('L1', 2), line('L2', 1)]));
    mocks.calculateQuote.mockResolvedValue(answer([line('L2', 1)]));
    open();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Remove Seat' }))[0]!);
    expect(document.activeElement?.id).toBe('remove-L2');
    fireEvent.click(document.activeElement!);
    expect(document.activeElement?.id).toBe('add-line');
  });

  it('previews a cancelled change again and marks the withdrawn price', async () => {
    mocks.calculateQuote.mockResolvedValueOnce(answer([line('L1', 2)]));
    mocks.calculateQuote.mockResolvedValue({ ...answer([line('L1', 2)]), withdrawn: ['L1'] });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Update prices' }));
    await waitFor(() => expect(bodies()).toHaveLength(1));
    await waitFor(() => expect(document.querySelector('.stale')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update prices' }));
    await screen.findByText('No longer sold at this price');
    expect(bodies()).toHaveLength(2);
  });
});

describe('attributes of the product', () => {
  const ram = { code: 'ram', label: 'RAM', type: 'List' as const, values: ['16', '32'], default: '16', required: true, read_only: false };
  const seats = { code: 'seats', label: 'Seats', type: 'Number' as const, values: null, default: null, required: false, read_only: false };
  const tier = { code: 'tier', label: 'Tier', type: 'Text' as const, values: null, default: 'Gold', required: false, read_only: true };
  const withClass = (lines: RecordData[], ids: string[] = []) => ({ ...answer(lines, ids), classes: { P1: [ram, seats, tier] } });
  const laptop = (id: string, attributes: Record<string, unknown>, more: Partial<RecordData> = {}) => line(id, 1, { product_id: 'P1', attributes, ...more });
  const FULL = [...FIELDS, 'attributes'];

  it('sends only the changed attribute and shows the refusal at it', async () => {
    mocks.quoteLines.mockResolvedValue(withClass([laptop('L1', { ram: '16', seats: 5, tier: 'Gold' })]));
    mocks.calculateQuote.mockRejectedValue(new ApiError(400, 'invalid_value', 'Seats must be a number', 'attr.seats', [], 0));
    open(true, RIGHTS, {}, FULL);
    const field = await screen.findByLabelText('Seats, Seat');
    expect((screen.getByLabelText('Tier, Seat') as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(field, { target: { value: 'many' } });
    await screen.findByText('Seats must be a number');
    expect(bodies()[0]?.lines).toEqual([{ id: 'L1', attributes: { seats: 'many' } }]);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByLabelText('RAM, Seat').getAttribute('aria-invalid')).toBe('false');
  });

  it('keeps a draft with a missing attribute savable', async () => {
    mocks.quoteLines.mockResolvedValue(withClass([laptop('L1', { ram: '32' })]));
    mocks.calculateQuote.mockResolvedValue(
      withClass([laptop('L1', { ram: null }, { configuration_error: 'Enter RAM' })]),
    );
    open(true, RIGHTS, {}, FULL);
    const field = (await screen.findByLabelText('RAM, Seat')) as HTMLSelectElement;
    expect(field.value).toBe('32');
    fireEvent.change(field, { target: { value: '' } });
    await screen.findByText('Enter RAM');
    expect(bodies()[0]?.lines).toEqual([{ id: 'L1', attributes: { ram: null } }]);
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('bundles', () => {
  const FULL = [...FIELDS, 'parent_line_id', 'bundle_component_id', 'component_quantity', 'attributes'];
  const entry = (id: string, unit_price: number) => ({ id, selling_model: 'Term', billing_period: 'Year', unit_price });
  const product = (id: string, name: string, ...entries: ReturnType<typeof entry>[]) => ({ id, name, entries, is_bundle: false });
  const component = (id: string, group_id: string | null, products: ReturnType<typeof product>[], more: object = {}) => ({
    id, group_id, name: products[0]!.name, product_id: products[0]!.id, quantity: 1, quantity_rule: 'Per bundle', is_quantity_editable: false,
    min_quantity: null, max_quantity: null, is_required: false, is_default: false, is_included: false, products, ...more,
  });
  const offers = (screens: object = {}) => ({
    P1: {
      name: 'Station',
      groups: [{ id: 'G1', name: 'Screens', description: null, min_count: 1, max_count: 1 }],
      components: [
        component('C1', null, [product('P2', 'Keyboard', entry('E2', 50))], { is_required: true, is_included: true }),
        component('C2', 'G1', [product('P3', 'Small', entry('E3', 200)), product('P4', 'Large', entry('E4', 300))], { product_id: null, quantity: 2, is_quantity_editable: true, ...screens }),
      ],
    },
  });
  const withBundles = (lines: RecordData[], ids: string[] = [], bundles = offers()): QuoteCalculation => ({ ...answer(lines, ids), bundles });
  const station = (more: Partial<RecordData> = {}) => line('L1', 2, { product_id: 'P1', bundle_error: 'Screens: choose at least 1', ...more });
  const part = (id: string, productId: string, entryId: string, componentId: string, more: Partial<RecordData> = {}) =>
    line(id, 2, { product_id: productId, pricebook_entry_id: entryId, parent_line_id: 'L1', bundle_component_id: componentId, component_quantity: 1, quantity_rule: 'Per bundle', ...more });
  const keyboard = part('L2', 'P2', 'E2', 'C1', { is_included: true, unit_price: 0, total_price: 0 });

  beforeEach(() => {
    mocks.names.mockResolvedValue({
      E1: { object: 'pricebook_entry', name: 'Station' }, E2: { object: 'pricebook_entry', name: 'Keyboard' }, E3: { object: 'pricebook_entry', name: 'Small' },
    });
  });

  it('chooses one of a group and swaps it', async () => {
    mocks.quoteLines.mockResolvedValue(withBundles([station(), keyboard]));
    mocks.calculateQuote.mockResolvedValue(withBundles([station({ bundle_error: null }), keyboard]));
    open(true, RIGHTS, {}, FULL);
    await screen.findByText('Screens: choose at least 1');
    // Обязательный не убрать, его количество твёрдое, скидывать с него нечего.
    expect(screen.queryByRole('button', { name: 'Remove Keyboard' })).toBeNull();
    expect(screen.queryByLabelText('Quantity, Keyboard')).toBeNull();
    expect(screen.queryByLabelText('Discount, Keyboard')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Configure Station' }));
    expect((screen.getByRole('checkbox', { name: /Keyboard/ }) as HTMLInputElement).disabled).toBe(true);
    screen.getByText('Choose 1');
    fireEvent.click(screen.getByRole('radio', { name: 'Small' }));
    fireEvent.change(screen.getByLabelText('Quantity, Small'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Large' }));
    expect(screen.queryByLabelText('Quantity, Small')).toBeNull();
    await waitFor(() => expect(bodies()).toHaveLength(1));
    expect(bodies()[0]!.lines).toEqual([{ parent: 'L1', bundle_component_id: 'C2', pricebook_entry_id: 'E4', component_quantity: '2' }]);
  });

  it('groups the digits of what is shown, and not of what is typed', async () => {
    const parts = { ...keyboard, quantity: 2400000, component_quantity: 2000 };
    mocks.quoteLines.mockResolvedValue(withBundles([station({ quantity: 1200 }), parts]));
    open(true, RIGHTS, {}, FULL);
    expect(((await screen.findByLabelText('Quantity, Station')) as HTMLInputElement).value).toBe('1200');
    expect(screen.getByRole('cell', { name: '2,000 × 1,200 = 2,400,000' })).toBeTruthy();
  });

  it('shows the components of a new bundle and does not add a removed one again', async () => {
    const small = part('X3', 'P3', 'E3', 'C2', { parent_line_id: 'X1', component_quantity: 2 });
    const made = [station({ id: 'X1' }), { ...keyboard, id: 'X2', parent_line_id: 'X1' }];
    mocks.quoteLines.mockResolvedValue(withBundles([]));
    const bundles = offers({ product_id: 'P3', is_default: true });
    mocks.calculateQuote.mockResolvedValueOnce(withBundles([...made, small], ['X1'], bundles));
    mocks.calculateQuote.mockImplementation((_id, body: CalculateRequest) =>
      Promise.resolve(withBundles(body.lines!.length === 3 ? [...made, small] : made, ['X1', 'X2', 'X3'].slice(0, body.lines!.length), bundles)));
    open(true, RIGHTS, {}, FULL);
    fireEvent.focus(await screen.findByLabelText('Add a product'));
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Setup' }));
    const quantity = (await screen.findByLabelText('Quantity, Small')) as HTMLInputElement;
    expect([quantity.value, quantity.disabled]).toEqual(['2', false]);
    // Повторный предпросмотр называет компоненты сам; цены на экране тем временем действительны.
    expect(document.querySelector('.stale')).toBeNull();
    await waitFor(() => expect(bodies()).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Small' }));
    await waitFor(() => expect(bodies()).toHaveLength(3));
    expect(bodies()[2]!.lines).toEqual([
      { key: 'new-1', defaults: false, pricebook_entry_id: 'E2', quantity: '1' },
      { parent: 'new-1', bundle_component_id: 'C1', pricebook_entry_id: 'E2', component_quantity: '1' },
    ]);
  });

  it('gives up a bought component with zero and takes it back', async () => {
    const bought = { change_type: 'No change', subscription_id: 'S1' };
    const lines = [station({ ...bought, bundle_error: null }), part('L3', 'P3', 'E3', 'C2', { ...bought, component_quantity: 2, prior_quantity: 4 })];
    mocks.quoteLines.mockResolvedValue(withBundles(lines));
    mocks.calculateQuote.mockResolvedValue(withBundles(lines));
    open(true, RIGHTS, {}, FULL);
    fireEvent.click(await screen.findByRole('button', { name: 'Configure Station' }));
    expect(screen.queryByRole('button', { name: 'Remove Small' })).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: 'Large' }));
    await waitFor(() => expect(bodies()).toHaveLength(1));
    expect(bodies()[0]!.lines).toEqual([
      { id: 'L3', component_quantity: '0' }, { parent: 'L1', bundle_component_id: 'C2', pricebook_entry_id: 'E4', component_quantity: '2' },
    ]);
    fireEvent.click(screen.getByRole('radio', { name: 'Small' }));
    expect((screen.getByLabelText('Quantity, Small') as HTMLInputElement).value).toBe('2');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('leaves the total empty for a role that may not see it', async () => {
    mocks.quoteLines.mockResolvedValue({ ...withBundles([station()]), quote: { id: 'Q1', name: 'Q-1' } });
    open(true, RIGHTS, {}, FULL);
    await screen.findByText('Station');
    expect(document.querySelector('tfoot td')!.textContent).toBe('');
  });

  it('saves a new bundle for a role that may not choose its components', async () => {
    const made = [station({ id: 'X1' }), { ...keyboard, id: 'X2', parent_line_id: 'X1' }];
    mocks.quoteLines.mockResolvedValue(withBundles([]));
    mocks.calculateQuote.mockResolvedValue({ ...withBundles(made, ['X1']), bundles: {} });
    open(true, RIGHTS, {}, FULL);
    fireEvent.focus(await screen.findByLabelText('Add a product'));
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Setup' }));
    await screen.findByText('Comes with 1 more, shown after saving');
    await new Promise((done) => setTimeout(done, 400));
    expect(bodies()).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved');
    expect(bodies()[1]!.lines).toEqual([{ pricebook_entry_id: 'E2', quantity: '1' }]);
  });
});

describe('configuration rules', () => {
  const FULL = [...FIELDS, 'parent_line_id', 'bundle_component_id', 'component_quantity', 'attributes'];
  const withRules = (lines: RecordData[], rules: Partial<QuoteRules>, ids: string[] = []): QuoteCalculation => ({
    ...answer(lines, ids),
    classes: { P1: [attribute('color', 'Color', ['Red', 'Blue']), attribute('size', 'Size', ['S', 'M'])] },
    rules: { messages: [], choices: {}, hidden: {}, unavailable: { products: [], classes: [] }, added: {}, ...rules },
  });
  const attribute = (code: string, label: string, values: string[]): LineAttribute => ({ code, label, type: 'List', values, required: false, read_only: false }) as LineAttribute;
  const chair = (more: Partial<RecordData> = {}) => line('L1', 2, { product_id: 'P1', attributes: { color: 'Red' }, ...more });

  it('shows what the rules say, narrows the values and hides what is not needed', async () => {
    mocks.quoteLines.mockResolvedValue(withRules([chair()], {
      messages: [{ line_id: null, level: 'info', text: 'Read the manual', rule: 'A' }, { line_id: 'L1', level: 'error', text: 'No red here', rule: 'B' }],
      choices: { L1: { color: ['Blue'] } }, hidden: { L1: ['size'] }, unavailable: { products: ['P9'], classes: ['C9'] },
    }));
    open(true, RIGHTS, {}, FULL);
    expect((await screen.findByText('No red here')).closest('tr')!.textContent).toContain('Seat');
    expect(screen.getByText('Read the manual').closest('table')).toBeNull();
    const options = [...(screen.getByLabelText('Color, Seat') as HTMLSelectElement).options].map((o) => o.textContent);
    expect(options).toEqual(['—', 'Blue', 'Red (not available)']);
    expect(screen.queryByLabelText('Size, Seat')).toBeNull();
    fireEvent.focus(screen.getByLabelText('Add a product'));
    await waitFor(() => expect(mocks.listRecords).toHaveBeenCalled());
    expect(mocks.listRecords.mock.calls[0]![1].filter.conditions.slice(2)).toEqual([
      { field: 'product_id.product_class_id', op: 'ne', value: 'C9' }, { field: 'product_id', op: 'ne', value: 'P9' },
    ]);
  });

  it('shows the lines a rule will add, and what it will change, before they are saved', async () => {
    mocks.names.mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { object: 'pricebook_entry', name: id === 'E2' ? 'Dock' : 'Seat' }])));
    mocks.quoteLines.mockResolvedValue(withRules([chair()], {}));
    const dock = line('X9', 1200, { pricebook_entry_id: 'E2', product_id: 'P2', unit_price: 80, total_price: 320 });
    mocks.calculateQuote.mockResolvedValue(withRules([chair({ quantity: 4, attributes: { color: 'Blue' } }), dock], { added: { X9: 'Dock for a seat' } }, ['L1']));
    open(true, RIGHTS, {}, FULL);
    fireEvent.change(await screen.findByLabelText('Quantity, Seat'), { target: { value: '3' } });
    expect((await screen.findByText('Dock')).closest('tr')!.textContent).toContain('Added by the rule “Dock for a seat” when you save');
    expect(screen.queryByLabelText('Quantity, Dock')).toBeNull();
    expect(screen.getByRole('cell', { name: '1,200' })).toBeTruthy();
    expect(screen.getByText('will be 4')).toBeTruthy();
    expect(screen.getByText('will be Blue')).toBeTruthy();
    // Добавляет её правило, а не запрос.
    mocks.quoteLines.mockResolvedValue(withRules([chair({ quantity: 4 }), { ...dock, id: 'L2' }], { added: { L2: 'Dock for a seat' } }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Added by the rule “Dock for a seat”');
    expect(bodies().at(-1)!.lines).toEqual([{ id: 'L1', quantity: '3' }]);
    expect(screen.getByLabelText('Quantity, Dock')).toBeTruthy();
  });

  it.each([
    ['quantity', { quantity: 1200 }, 'will be 1,200'],
    ['attribute', { quantity: 3, attributes: { color: 'Blue' } }, 'will be Blue'],
    ['number', { quantity: 3, attributes: { color: 1200.5 } }, 'will be 1,200.5'],
  ])('says what a rule makes of the line, if only its %s, until the next edit', async (_, made, text) => {
    mocks.quoteLines.mockResolvedValue(withRules([chair()], {}));
    mocks.calculateQuote.mockResolvedValue(withRules([chair(made)], {}, ['L1']));
    open(true, RIGHTS, {}, FULL);
    const quantity = await screen.findByLabelText('Quantity, Seat');
    fireEvent.change(quantity, { target: { value: '3' } });
    await screen.findByText(text);
    fireEvent.change(quantity, { target: { value: '7' } });
    expect(screen.queryByText(/^will be/)).toBeNull();
  });

  it('adds what a rule asks for, at the place it names', async () => {
    mocks.names.mockResolvedValue({ E1: { object: 'pricebook_entry', name: 'Seat' }, E2: { object: 'pricebook_entry', name: 'Dock' } });
    const add = { product_id: 'P2', pricebook_entry_id: 'E2', quantity: '2', parent: 'L1', bundle_component_id: 'C1' };
    const asked = withRules([chair()], { messages: [{ line_id: 'L1', level: 'warning', text: '"Dock" is recommended', rule: 'A', add }] });
    mocks.quoteLines.mockResolvedValue(asked);
    mocks.calculateQuote.mockResolvedValue(withRules([chair(), line('X1', 4, { parent_line_id: 'L1' })], {}, ['X1']));
    open(true, RIGHTS, {}, FULL);
    fireEvent.click(await screen.findByRole('button', { name: 'Add: "Dock" is recommended' }));
    await waitFor(() => expect(bodies()).toHaveLength(1));
    expect(bodies()[0]!.lines).toEqual([{ parent: 'L1', bundle_component_id: 'C1', pricebook_entry_id: 'E2', component_quantity: '2' }]);
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Add:/ })).toBeNull());
  });

  it('does not bring back a line of a rule that was just deleted', async () => {
    mocks.names.mockResolvedValue({ E1: { object: 'pricebook_entry', name: 'Seat' }, E2: { object: 'pricebook_entry', name: 'Dock' } });
    const dock = line('L2', 1, { pricebook_entry_id: 'E2', product_id: 'P2' });
    mocks.quoteLines.mockResolvedValue(withRules([chair(), dock], { added: { L2: 'Dock for a seat' } }));
    mocks.calculateQuote.mockRejectedValue(new ApiError(400, 'validation_failed', 'no', null, [], null));
    open(true, RIGHTS, {}, FULL);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Dock' }));
    expect(screen.queryByText('Dock')).toBeNull();
    await screen.findByText('no');
    expect(screen.queryByText('Dock')).toBeNull();
  });

  it('shows what is said about a line to come, and Add takes the term the rule would', async () => {
    mocks.names.mockResolvedValue({ E1: { object: 'pricebook_entry', name: 'Seat' }, E2: { object: 'pricebook_entry', name: 'Dock' } });
    const add = { product_id: 'P2', pricebook_entry_id: 'E2', quantity: '1', parent: null, bundle_component_id: null, start_date: '2027-01-01', term: 12, end_date: null };
    const asked: RuleMessage = { line_id: 'L1', level: 'info', text: 'Offer a dock', rule: 'A', add };
    mocks.quoteLines.mockResolvedValue(withRules([chair()], { messages: [asked] }));
    const coming = line('X1', 1, { pricebook_entry_id: 'E2' });
    mocks.calculateQuote.mockResolvedValue(withRules([chair(), coming], { added: { X1: 'B' }, messages: [asked, { line_id: 'X1', level: 'error', text: 'Not sold here', rule: 'C' }] }, ['L1']));
    open(true, RIGHTS, {}, FULL);
    fireEvent.change(await screen.findByLabelText('Quantity, Seat'), { target: { value: '3' } });
    expect((await screen.findByText('Not sold here')).closest('tr')!.textContent).toContain('Added by the rule “B”');
    const button = screen.getByRole('button', { name: 'Add: Offer a dock' });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Remove Dock');
    await waitFor(() => expect(bodies()).toHaveLength(2));
    expect(bodies()[1]!.lines).toEqual([{ id: 'L1', quantity: '3' }, { pricebook_entry_id: 'E2', quantity: '1', start_date: '2027-01-01', term: '12' }]);
  });

  it('says when a rule takes a new line away', async () => {
    const text = '"Setup" was removed: not in this country';
    mocks.calculateQuote.mockResolvedValue(withRules([line('L1', 2)], { messages: [{ line_id: null, level: 'warning', text, rule: 'A' }] }, ['X1']));
    open();
    fireEvent.focus(await screen.findByLabelText('Add a product'));
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Setup' }));
    await screen.findByText(text);
    expect(screen.getByText('A rule removes this line').closest('tr')!.textContent).toContain('Setup');
  });
});
