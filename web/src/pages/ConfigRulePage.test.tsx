// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ConfigRule, FieldMeta, FieldType, ObjectDescribe } from '../api';
import { addFrom } from '../test/dom';
import { ConfigRulePage } from './ConfigRulePage';
import { ConfigRules } from './ConfigRules';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  names: vi.fn(),
  listRecords: vi.fn(),
  listConfigRules: vi.fn(),
  createConfigRule: vi.fn(),
  replaceConfigRule: vi.fn(),
  deleteConfigRule: vi.fn(),
  orderConfigRules: vi.fn(),
  configRows: vi.fn(),
}));

vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const OBJECTS = ['quote_line', 'quote', 'product'].map((name) => ({ name, label: name }));
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: null, reload: () => {} }) }));

const field = (name: string, label: string, type: FieldType, references: string | null = null, values: string[] | null = null) =>
  ({ name, label, type, references, system: false, read_only: false, picklist_values: values?.map((value) => ({ value, label: value })) ?? null, formula: null }) as unknown as FieldMeta;
const DESCRIBES: Record<string, Partial<ObjectDescribe>> = {
  quote_line: {
    name: 'quote_line',
    label: 'Quote Line',
    fields: [
      field('quote_id', 'Quote', 'masterdetail', 'quote'), field('product_id', 'Product', 'lookup', 'product'),
      field('quantity', 'Quantity', 'decimal'), field('rule_error', 'Rule Error', 'textarea'),
    ],
    attributes: [field('attr.color', 'Color', 'picklist', null, ['Red', 'Blue']), field('attr.ports', 'Ports', 'decimal')],
  },
  quote: { name: 'quote', label: 'Quote', fields: [field('status', 'Status', 'text'), field('total', 'Total', 'decimal')] },
  product: { name: 'product', label: 'Product', fields: [field('family', 'Family', 'text')] },
};

const rule = (extra: Partial<ConfigRule> = {}): ConfigRule => ({
  id: 'R1', label: 'Pairs', position: 1, active: true, valid_from: null, valid_to: null, scope: 'line', condition: { conditions: [] }, counts: [],
  action: { kind: 'allow', keys: ['product_id', 'attr.color'] }, message: null, row_count: 1, names: {}, last_modified_by: 'Ann',
  last_modified_date: '2026-12-01T10:00:00Z', ...extra,
});

function open(path: string) {
  const router = createMemoryRouter(
    [{ path: '/config-rules', element: <ConfigRules /> }, { path: '/config-rules/:id', element: <ConfigRulePage /> }],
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
  mocks.listRecords.mockResolvedValue({ records: [{ id: 'P1', name: 'Dock' }], total: 1 });
  mocks.listConfigRules.mockResolvedValue([rule()]);
  mocks.configRows.mockResolvedValue({ rows: [{ keys: ['P1', 'Red'], value: null }], names: { P1: 'Dock' }, by_id: [] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('ConfigRulePage', () => {
  it('creates a rule that needs a product', async () => {
    mocks.createConfigRule.mockResolvedValue(rule({ id: 'R2' }));
    const router = open('/config-rules/new');
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: ' Dock ' } });
    fireEvent.focus(screen.getByLabelText('Product'));
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Dock' }));
    type('For each', 'unit');
    fireEvent.click(screen.getByLabelText(/cannot be sent without it/));
    type('Message', 'A screen needs a dock');
    click('Save');
    await waitFor(() => expect(router.state.location.pathname).toBe('/config-rules/R2'));
    expect(mocks.createConfigRule).toHaveBeenCalledWith({
      label: 'Dock', active: false, valid_from: null, valid_to: null, scope: 'line', condition: { conditions: [] }, counts: [],
      action: { kind: 'require', product_id: 'P1', quantity: '1', per: 'unit', place: 'quote', add: true, must: true },
      message: 'A screen needs a dock',
    });
  });

  it('a rule about the quote offers only what a quote can have', async () => {
    open('/config-rules/new');
    fireEvent.change(await screen.findByLabelText('Looks at'), { target: { value: 'quote' } });
    const actions = within(screen.getByLabelText('Action')).getAllByRole('option').map((o) => o.textContent);
    expect(actions).toEqual(['Require a product', 'Forbid products', 'Show a message']);
    expect(screen.queryByLabelText('For each')).toBeNull();
    const offered = within(screen.getByLabelText('Field')).getAllByRole('option').map((o) => o.textContent);
    expect(offered).toContain('Status');
    expect(offered).not.toContain('Total');
  });

  it('edits a table of keys only, and sends its rows only when they change', async () => {
    mocks.replaceConfigRule.mockImplementation(async (_id: string, body: ConfigRule) => rule(body));
    open('/config-rules/R1');
    expect(((await screen.findByLabelText('Product, row 1')) as HTMLInputElement).value).toBe('Dock');
    expect(screen.queryByText(/ from$/)).toBeNull();
    type('Name', 'Pairs 2');
    click('Save');
    await screen.findByText('Saved');
    expect(mocks.replaceConfigRule.mock.calls[0]![1]).not.toHaveProperty('rows');
    click('Add row');
    type('Attributes › Color, row 2', 'Blue');
    click('Save');
    await waitFor(() => expect(mocks.replaceConfigRule).toHaveBeenCalledTimes(2));
    expect(mocks.replaceConfigRule.mock.calls[1]![1].rows).toEqual([{ keys: ['P1', 'Red'], value: null }, { keys: ['', 'Blue'], value: null }]);
  });

  it('sets an attribute from a table; its values are chosen from the list', async () => {
    mocks.createConfigRule.mockResolvedValue(rule({ id: 'R2' }));
    open('/config-rules/new');
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Usual color' } });
    type('Action', 'set');
    type('Value from', 'table');
    addFrom(screen.getByLabelText('Add a column'), 'product_id');
    click('Add row');
    type('Quantity, row 1', '5');
    // Значения были о количестве.
    type('Field to set', 'attr.color');
    expect((screen.getByLabelText('Attributes › Color, row 1') as HTMLSelectElement).value).toBe('');
    type('Attributes › Color, row 1', 'Blue');
    fireEvent.click(screen.getByLabelText(/Only suggest it/));
    click('Save');
    await waitFor(() => expect(mocks.createConfigRule).toHaveBeenCalledOnce());
    expect(mocks.createConfigRule.mock.calls[0]![0]).toMatchObject({
      action: { kind: 'set', field: 'attr.color', suggest: true, value: { kind: 'table', keys: ['product_id'] } }, rows: [{ keys: [''], value: 'Blue' }],
    });
  });

  it('keeps the table while another action or source is looked at', async () => {
    mocks.replaceConfigRule.mockImplementation(async (_id: string, body: ConfigRule) => rule(body));
    open('/config-rules/R1');
    await screen.findByLabelText('Product, row 1');
    type('Action', 'set');
    type('Value from', 'table');
    expect(screen.queryByLabelText(/, row 1/)).toBeNull();
    type('Action', 'hide');
    type('Action', 'allow');
    expect((screen.getByLabelText('Product, row 1') as HTMLInputElement).value).toBe('Dock');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    type('Name', 'Again');
    click('Save');
    await screen.findByText('Saved');
    expect(mocks.replaceConfigRule.mock.calls[0]![1]).not.toHaveProperty('rows');
  });

  it('keeps the values of a table while its source is switched, and asks to finish the condition of a sum', async () => {
    const set = { kind: 'set', field: 'quantity', suggest: false, value: { kind: 'table', keys: ['product_id'] } } as const;
    mocks.listConfigRules.mockResolvedValue([rule({ action: { ...set, value: { ...set.value, keys: ['product_id'] } } })]);
    mocks.configRows.mockResolvedValue({ rows: [{ keys: ['P1'], value: '5' }], names: { P1: 'Dock' }, by_id: [] });
    open('/config-rules/R1');
    await screen.findByLabelText('Quantity, row 1');
    type('Value from', 'value');
    type('Value from', 'table');
    expect((screen.getByLabelText('Product, row 1') as HTMLInputElement).value).toBe('Dock');
    expect((screen.getByLabelText('Quantity, row 1') as HTMLInputElement).value).toBe('5');
    type('Value from', 'sum');
    const conditions = document.querySelectorAll<HTMLSelectElement>('select[aria-label="Field"]');
    fireEvent.change(conditions[conditions.length - 1]!, { target: { value: 'product_id.family' } });
    type('Over', 'quote');
    click('Save');
    await screen.findByText(/no usable value/);
    expect(mocks.replaceConfigRule).not.toHaveBeenCalled();
    type('Value from', 'value');
    type('Value', '2,5');
    // По нему вставку узнаёт `lib/pastedNumber.ts`.
    expect(screen.getByLabelText('Value').getAttribute('inputmode')).toBe('decimal');
    mocks.replaceConfigRule.mockImplementation(async (_id: string, body: ConfigRule) => rule(body));
    click('Save');
    await screen.findByText('Saved');
    expect(mocks.replaceConfigRule.mock.calls[0]![1].action.value).toEqual({ kind: 'value', value: '2.5' });
  });

  it('knows the rule is saved even when its table cannot be read again', async () => {
    mocks.replaceConfigRule.mockImplementation(async (_id: string, body: ConfigRule) => rule(body));
    open('/config-rules/R1');
    await screen.findByLabelText('Product, row 1');
    mocks.configRows.mockRejectedValue(new Error('offline'));
    type('Name', 'Renamed');
    click('Save');
    await screen.findByText('offline');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Renamed');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows the number a rule sets as a number, and a word as it is', async () => {
    const sets = (id: string, name: string, value: string) => rule({ id, label: id, action: { kind: 'set', field: name, value: { kind: 'value', value }, suggest: false } });
    mocks.listConfigRules.mockResolvedValue([sets('R1', 'attr.ports', '1200.5'), sets('R2', 'attr.color', '1200.5')]);
    open('/config-rules');
    await screen.findByText('Sets attr.ports: 1,200.5');
    expect(screen.getByText('Sets attr.color: 1200.5')).toBeTruthy();
    cleanup();
    mocks.describe.mockRejectedValue(new Error('offline'));
    open('/config-rules');
    await screen.findByText('Sets attr.ports: 1200.5');
    expect(screen.queryByText('offline')).toBeNull();
  });

  it('lists the rules in order and moves them', async () => {
    const second = rule({ id: 'R2', label: 'Hello', action: { kind: 'message', level: 'error' }, scope: 'quote' });
    mocks.listConfigRules.mockResolvedValue([rule(), second]);
    mocks.orderConfigRules.mockResolvedValue([second, rule()]);
    open('/config-rules');
    expect((await screen.findByText('Allowed combinations: table of 1 row')).closest('tr')!.textContent).toContain('Each line');
    click('Move Hello up');
    await screen.findByText('Hello is now number 1 of 2');
    expect(mocks.orderConfigRules).toHaveBeenCalledWith(['R2', 'R1']);
  });
});
