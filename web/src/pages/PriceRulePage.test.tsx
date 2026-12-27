// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type FieldMeta, type FieldType, type ObjectDescribe, type PriceRule } from '../api';
import { closingWarns } from '../test/dom';
import { PriceRulePage } from './PriceRulePage';
import { PriceRules } from './PriceRules';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  names: vi.fn(),
  listRecords: vi.fn(),
  listPriceRules: vi.fn(),
  createPriceRule: vi.fn(),
  replacePriceRule: vi.fn(),
  deletePriceRule: vi.fn(),
  orderPriceRules: vi.fn(),
  priceRows: vi.fn(),
  tryPriceRule: vi.fn(),
}));

// Только то, что страницы зовут: другой метод упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const OBJECTS = ['quote_line', 'quote', 'product'].map((name) => ({ name, label: name }));
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: null, reload: () => {} }) }));

const field = (name: string, label: string, type: FieldType, references: string | null = null) =>
  ({ name, label, type, references, system: false, read_only: false, picklist_values: null, formula: null }) as FieldMeta;
const DESCRIBES: Record<string, Partial<ObjectDescribe>> = {
  quote_line: {
    name: 'quote_line',
    label: 'Quote Line',
    fields: [field('quote_id', 'Quote', 'masterdetail', 'quote'), field('product_id', 'Product', 'lookup', 'product'), field('quantity', 'Quantity', 'decimal')],
  },
  quote: { name: 'quote', label: 'Quote', fields: [field('status', 'Status', 'text')] },
  product: { name: 'product', label: 'Product', fields: [field('family', 'Family', 'text')] },
};

const rule = (extra: Partial<PriceRule> = {}): PriceRule => ({
  id: 'R1',
  label: 'Volume',
  position: 1,
  active: true,
  valid_from: null,
  valid_to: null,
  condition: { conditions: [] },
  effect: 'discount_percent',
  base: 'current',
  value: { kind: 'table', keys: ['product_id'], measure: 'quantity', scope: 'line', tiers: 'whole' },
  best_of: null,
  last: false,
  set: null,
  locked: false,
  row_count: 1,
  last_modified_by: 'Ann',
  last_modified_date: '2026-12-01T10:00:00Z',
  ...extra,
});

function open(path: string) {
  const router = createMemoryRouter(
    [
      { path: '/price-rules', element: <PriceRules /> },
      { path: '/price-rules/:id', element: <PriceRulePage /> },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

const type = (label: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  mocks.describe.mockImplementation(async (name: string) => DESCRIBES[name]);
  mocks.names.mockResolvedValue({});
  mocks.listPriceRules.mockResolvedValue([rule()]);
  mocks.priceRows.mockResolvedValue({ rows: [{ keys: ['P1'], from: '10', value: '5' }], names: { P1: 'Seat' }, by_id: [] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('PriceRulePage', () => {
  it('keeps the set of a rule when something else is saved', async () => {
    mocks.listPriceRules.mockResolvedValue([rule({ set: 'Indexation' })]);
    mocks.replacePriceRule.mockResolvedValue(rule({ set: 'Indexation', label: 'New' }));
    open('/price-rules/R1');
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'New' } });
    click('Save');
    await waitFor(() => expect(mocks.replacePriceRule).toHaveBeenCalledOnce());
    expect(mocks.replacePriceRule.mock.calls[0]![1]).toMatchObject({ label: 'New', set: 'Indexation' });
  });

  it('creates a rule and goes to its page without asking about unsaved changes', async () => {
    mocks.createPriceRule.mockResolvedValue(rule({ id: 'R2' }));
    const router = open('/price-rules/new');
    type(await screen.findByLabelText('Name').then(() => 'Name'), ' Ten off ');
    type('Discount, %', '10');
    type('Best of', 'Promo');
    type('Set', ' Indexation ');
    expect(closingWarns()).toBe(true);
    click('Save');
    await waitFor(() => expect(router.state.location.pathname).toBe('/price-rules/R2'));
    expect(mocks.createPriceRule).toHaveBeenCalledWith({
      label: 'Ten off',
      active: false,
      valid_from: null,
      valid_to: null,
      condition: { conditions: [] },
      effect: 'discount_percent',
      base: 'current',
      value: { kind: 'number', value: '10' },
      best_of: 'Promo',
      last: false,
      set: 'Indexation',
    });
  });

  it('counts the lines of the quote: a finished condition goes as it is, an unfinished one stops the save', async () => {
    mocks.listPriceRules.mockResolvedValue([rule({ value: { kind: 'number', value: '5' }, counts: [{ within: 'bundle', condition: { conditions: [] }, sum: null, op: 'gte', value: 2 }] })]);
    mocks.replacePriceRule.mockResolvedValue(rule({ value: { kind: 'number', value: '5' } }));
    open('/price-rules/R1');
    expect(((await screen.findByLabelText('In')) as HTMLSelectElement).value).toBe('bundle');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    type('of', 'quantity');
    click('Use a field');
    const group = within(screen.getByRole('group', { name: 'Lines condition 1' }));
    fireEvent.change(group.getByLabelText('Field'), { target: { value: 'product_id.family' } });
    click('Save');
    await screen.findByText(/no usable value/);
    expect(mocks.replacePriceRule).not.toHaveBeenCalled();
    fireEvent.change(group.getByLabelText('Value'), { target: { value: 'Cables' } });
    click('Save');
    await screen.findByText('Saved');
    const [count] = mocks.replacePriceRule.mock.calls[0]![1].counts;
    expect(count).toMatchObject({ within: 'bundle', sum: 'quantity', op: 'gte', value: { field: 'quantity' } });
    expect(count.condition.conditions).toMatchObject([{ field: 'product_id.family', value: 'Cables' }]);
  });

  it('edits the rows of a table: untouched keys go as ids, typed ones as text', async () => {
    open('/price-rules/R1');
    const cell = (await screen.findByLabelText('Product, row 1')) as HTMLInputElement;
    expect(cell.value).toBe('Seat');
    click('Add row');
    type('Product, row 2', 'Setup');
    type('Discount, %, row 2', '7');
    click('Add row');
    mocks.replacePriceRule.mockResolvedValue(rule({ row_count: 2 }));
    mocks.priceRows.mockResolvedValue({
      rows: [{ keys: ['P1'], from: '10', value: '5' }, { keys: ['P2'], from: '0', value: '7' }],
      names: { P1: 'Seat', P2: 'Setup' },
      by_id: [],
    });
    click('Save');
    await screen.findByText('Saved');
    expect(mocks.replacePriceRule.mock.calls[0]?.[1].rows).toEqual([
      { keys: ['P1'], from: '10', value: '5' },
      { keys: ['Setup'], from: '', value: '7' },
    ]);
    expect(screen.queryByLabelText('Product, row 3')).toBeNull();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('does not send rows nobody touched, and takes no edits while saving', async () => {
    open('/price-rules/R1');
    await screen.findByLabelText('Product, row 1');
    fireEvent.click(screen.getByLabelText('Active'));
    let answer: (rule: PriceRule) => void = () => {};
    mocks.replacePriceRule.mockReturnValue(new Promise<PriceRule>((resolve) => (answer = resolve)));
    click('Save');
    expect(mocks.replacePriceRule.mock.calls[0]?.[1]).not.toHaveProperty('rows');
    expect(screen.getByLabelText('Name').matches(':disabled')).toBe(true);
    answer(rule({ active: false }));
    await screen.findByText('Saved');
    expect(screen.getByLabelText('Name').matches(':disabled')).toBe(false);
    expect((screen.getByLabelText('Active') as HTMLInputElement).checked).toBe(false);
  });

  it('shows every refused row and keeps what was typed', async () => {
    open('/price-rules/R1');
    await screen.findByLabelText('Product, row 1');
    type('Product, row 1', 'Nothing');
    const errors = ['row 1: "Nothing" is not a value of product_id', 'row 2: it repeats row 1'].map((message) => ({ message, field: 'rows' }));
    mocks.replacePriceRule.mockRejectedValue(new ApiError(400, 'validation_failed', 'both', 'rows', errors));
    click('Save');
    const alert = await screen.findByRole('alert');
    expect(within(alert).getAllByRole('listitem').map((li) => li.textContent)).toEqual(errors.map((e) => e.message));
    expect((screen.getByLabelText('Product, row 1') as HTMLInputElement).value).toBe('Nothing');
  });

  it('loads a table from a file', async () => {
    open('/price-rules/R1');
    await screen.findByLabelText('Product, row 1');
    const choose = (text: string) => {
      const file = new File([text], 'a.csv', { type: 'text/csv' });
      Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode(text).buffer });
      fireEvent.change(screen.getByLabelText('Load CSV…'), { target: { files: [file] } });
    };
    choose('region,value\nEU,1');
    expect((await screen.findByRole('alert')).textContent).toBe('The file has no column "product_id".');
    choose('product_id,from,value\nSeat,1,2\nSetup,5,3\n');
    await screen.findByText(/^2 rows read from a.csv/);
    expect((screen.getByLabelText('Discount, %, row 2') as HTMLInputElement).value).toBe('3');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('asks before leaving with changes', async () => {
    const router = open('/price-rules/R1');
    await screen.findByLabelText('Product, row 1');
    type('Name', 'Other');
    fireEvent.click(screen.getByRole('link', { name: 'Price rules' }));
    await screen.findByRole('alertdialog');
    expect(router.state.location.pathname).toBe('/price-rules/R1');
    click('Discard them');
    await waitFor(() => expect(router.state.location.pathname).toBe('/price-rules'));
  });

  it('tries the unsaved rule on chosen quotes', async () => {
    mocks.listRecords.mockResolvedValue({ records: [{ id: 'Q1', name: 'Q-1' }], total: 1 });
    const price = (unit_price: string) => ({ unit_price, total_price: unit_price, steps: [] });
    mocks.tryPriceRule.mockResolvedValue([
      {
        id: 'Q1', name: 'Q-1', status: 'Draft', currency: 'EUR', before: '150', after: null,
        lines: [
          { id: 'L1', name: 'QL-1', product: 'Seat', quantity: '1200.00', term: null, list_price: '100', before: price('100'), after: price('90') },
          { id: 'L2', name: 'QL-2', product: 'Setup', quantity: '1.00', term: null, list_price: '50', before: price('50'), after: { error: 'below zero' } },
          { id: 'L3', name: 'QL-3', product: 'Same', quantity: '1.00', term: null, list_price: '0', before: price('0'), after: price('0') },
        ],
      },
    ]);
    open('/price-rules/R1');
    await screen.findByLabelText('Product, row 1');
    type('Discount, %, row 1', '9');
    fireEvent.focus(screen.getByLabelText('Add a quote'));
    type('Add a quote', 'Q');
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Q-1/ }));
    fireEvent.click(screen.queryByRole('option', { name: /Q-1/ }) ?? document.body);
    await screen.findByRole('button', { name: 'Do not try Q-1' });
    click('Try');
    await screen.findByText(/Q-1 \(Draft\): 150.00 EUR → no price/);
    expect(screen.getByRole('cell', { name: '1,200' })).toBeTruthy();
    expect(mocks.tryPriceRule).toHaveBeenCalledWith('R1', expect.objectContaining({ rows: [{ keys: ['P1'], from: '10', value: '9' }] }), ['Q1']);
    expect(screen.getByText('below zero')).toBeTruthy();
    expect(screen.queryByText('Same')).toBeNull();
    // Правило изменили — показанный итог уже не о нём.
    type('Discount, %, row 1', '8');
    expect(screen.queryByText('below zero')).toBeNull();
  });

  it('is not saved with a condition that has no value: it would apply to every line', async () => {
    mocks.listPriceRules.mockResolvedValue([rule({ value: { kind: 'number', value: '5' } })]);
    open('/price-rules/R1');
    fireEvent.change(await screen.findByLabelText('Field'), { target: { value: 'quantity' } });
    click('Save');
    expect((await screen.findByText(/^Condition 1 has no usable value/)).textContent).toBeTruthy();
    expect(mocks.replacePriceRule).not.toHaveBeenCalled();
    mocks.replacePriceRule.mockResolvedValue(rule());
    fireEvent.change(document.querySelector('.condition-row input')!, { target: { value: '3' } });
    click('Save');
    await waitFor(() => expect(mocks.replacePriceRule).toHaveBeenCalledTimes(1));
    expect(mocks.replacePriceRule.mock.calls[0]?.[1].condition.conditions).toHaveLength(1);
  });

  it('does not open a rule with hidden fields', async () => {
    mocks.listPriceRules.mockResolvedValue([rule({ locked: true, condition: null, value: null })]);
    open('/price-rules/R1');
    await screen.findByText(/hidden from you/);
  });
});

describe('PriceRules', () => {
  it('changes the order', async () => {
    const rules = [rule(), rule({ id: 'R2', label: 'Promo', value: { kind: 'number', value: '3' } })];
    mocks.listPriceRules.mockResolvedValue(rules);
    mocks.orderPriceRules.mockResolvedValue([rules[1], rules[0]]);
    open('/price-rules');
    fireEvent.click(await screen.findByRole('button', { name: 'Move Promo up' }));
    await screen.findByText('Promo is now number 1 of 2');
    expect(mocks.orderPriceRules).toHaveBeenCalledWith(['R2', 'R1']);
    expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual(['New price rule', 'Promo', 'Volume']);
    // Крайнее правило дальше не двигается, но кнопка остаётся в фокусе.
    click('Move Promo up');
    expect(mocks.orderPriceRules).toHaveBeenCalledTimes(1);
  });
});
