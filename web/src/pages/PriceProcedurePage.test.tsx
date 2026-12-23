// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type FieldMeta, type FieldType, type ObjectDescribe, type PriceProcedure, type PriceProcedureInput } from '../api';
import { closingWarns } from '../test/dom';
import { PriceProcedurePage } from './PriceProcedurePage';
import { PriceProcedures } from './PriceProcedures';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  names: vi.fn(),
  listRecords: vi.fn(),
  listPriceRules: vi.fn(),
  listPriceProcedures: vi.fn(),
  createPriceProcedure: vi.fn(),
  replacePriceProcedure: vi.fn(),
  deletePriceProcedure: vi.fn(),
  orderPriceProcedures: vi.fn(),
  tryPriceProcedure: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const OBJECTS = ['quote_line', 'quote'].map((name) => ({ name, label: name }));
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: null, reload: () => {} }) }));

const field = (name: string, label: string, type: FieldType, references: string | null = null) =>
  ({ name, label, type, references, system: false, read_only: false, picklist_values: null, formula: null }) as FieldMeta;
const DESCRIBES: Record<string, Partial<ObjectDescribe>> = {
  quote_line: { name: 'quote_line', label: 'Quote Line', fields: [field('quote_id', 'Quote', 'masterdetail', 'quote'), field('quantity', 'Quantity', 'decimal')] },
  quote: { name: 'quote', label: 'Quote', fields: [field('status', 'Status', 'text'), field('total', 'Total', 'decimal')] },
};

const procedure = (extra: Partial<PriceProcedure> = {}): PriceProcedure => ({
  id: 'P1',
  label: 'Own',
  active: true,
  standard: false,
  locked: false,
  condition: { conditions: [] },
  steps: [{ kind: 'price', from: ['list'] }, { kind: 'amendment', mode: 'replace' }, { kind: 'term' }],
  last_modified_by: 'Ann',
  last_modified_date: '2026-12-01T10:00:00Z',
  ...extra,
});
const STANDARD = procedure({ id: 'S', label: 'Standard', standard: true, steps: [{ kind: 'price', from: ['contracted', 'list'] }, { kind: 'rules' }, { kind: 'manual_discount' }, { kind: 'amendment', mode: 'replace' }, { kind: 'term' }] });

function open(path: string) {
  const router = createMemoryRouter(
    [
      { path: '/price-procedures', element: <PriceProcedures /> },
      { path: '/price-procedures/:id', element: <PriceProcedurePage /> },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const step = (n: number) => within(screen.getByRole('region', { name: `Step ${n}` }));
const choose = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });

beforeEach(() => {
  mocks.describe.mockImplementation(async (name: string) => DESCRIBES[name]);
  mocks.names.mockResolvedValue({});
  mocks.listPriceRules.mockResolvedValue([{ set: 'Indexation' }]);
  mocks.listPriceProcedures.mockResolvedValue([procedure(), procedure({ id: 'P2', label: 'Second' }), STANDARD]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('price procedures', () => {
  it('orders its own procedures and leaves the standard one last', async () => {
    mocks.orderPriceProcedures.mockResolvedValue([procedure({ id: 'P2', label: 'Second' }), procedure(), STANDARD]);
    open('/price-procedures');
    fireEvent.click(await screen.findByRole('button', { name: 'Move Own down' }));
    await screen.findByText('Own is now number 2');
    expect(mocks.orderPriceProcedures).toHaveBeenCalledWith(['P2', 'P1']);
    expect(screen.queryByRole('button', { name: 'Move Standard up' })).toBeNull();
    click('Move Own down');
    expect(mocks.orderPriceProcedures).toHaveBeenCalledTimes(1);
  });

  it('shows the standard procedure without a way to change it', async () => {
    open('/price-procedures/S');
    await screen.findByText(/cannot be changed/);
    screen.getByText('Price: the contracted price of the account, then the price book');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByLabelText('Name')).toBeNull();
    expect(closingWarns()).toBe(false);
  });

  it('makes a copy: adds a step where the server accepts it and sends only the settings of each kind', async () => {
    mocks.createPriceProcedure.mockResolvedValue(procedure({ id: 'P3' }));
    const router = open('/price-procedures/new?from=S');
    expect(((await screen.findByLabelText('Name')) as HTMLInputElement).value).toBe('Standard copy');
    // Нетронутую копию терять не жалко, а сохранить её можно.
    expect(closingWarns()).toBe(false);
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false);
    click('Add a step');
    expect(closingWarns()).toBe(true);
    choose(step(4).getByLabelText('Set'), 'Indexation');
    choose(step(1).getByLabelText('From'), 'subscription');
    choose(step(1).getAllByLabelText('If there is none, from')[0]!, '');
    fireEvent.click(step(6).getByLabelText('Charge a part of a period as a whole one'));
    click('Save');
    await waitFor(() => expect(router.state.location.pathname).toBe('/price-procedures/P3'));
    expect(mocks.createPriceProcedure).toHaveBeenCalledWith({
      label: 'Standard copy',
      active: false,
      condition: { conditions: [] },
      steps: [
        { kind: 'price', from: ['subscription'] },
        { kind: 'rules' },
        { kind: 'manual_discount' },
        { kind: 'rules', set: 'Indexation' },
        { kind: 'amendment', mode: 'replace' },
        { kind: 'term', whole_periods: true },
      ],
    });
  });

  it('does not save a step whose condition is not finished', async () => {
    open('/price-procedures/P1');
    await screen.findByLabelText('Name');
    fireEvent.click(step(2).getByLabelText('Only for some lines'));
    expect(closingWarns()).toBe(true);
    click('Save');
    await screen.findByText(/Step 2 has no condition/);
    choose(step(2).getByLabelText('Field'), 'quantity');
    click('Save');
    await screen.findByText(/Condition 1 of step 2 has no usable value/);
    // Передумали: шаг снова для всех строк.
    fireEvent.click(step(2).getByLabelText('Only for some lines'));
    choose(step(2).getByLabelText('When units are added'), 'added_only');
    mocks.replacePriceProcedure.mockImplementation(async (_: string, body: PriceProcedureInput) => procedure(body));
    click('Save');
    await screen.findByText('Saved');
    expect(mocks.replacePriceProcedure.mock.calls[0]![1].steps[1]).toEqual({ kind: 'amendment', mode: 'added_only' });
    expect(closingWarns()).toBe(false);
  });

  it('moves and removes steps together with their settings and conditions', async () => {
    const some = { conditions: [{ field: 'quantity', op: 'gt' as const, value: 5 }] };
    const steps = [{ kind: 'price' as const, from: ['list' as const] }, { kind: 'rules' as const, set: 'A', condition: some }, { kind: 'rules' as const, set: 'B' }, { kind: 'term' as const }];
    mocks.listPriceProcedures.mockResolvedValue([procedure({ steps }), STANDARD]);
    mocks.replacePriceProcedure.mockImplementation(async (_: string, body: PriceProcedureInput) => procedure(body));
    open('/price-procedures/P1');
    await screen.findByLabelText('Name');
    const saved = async () => {
      click('Save');
      await screen.findByText('Saved');
      return mocks.replacePriceProcedure.mock.calls.at(-1)![1].steps;
    };
    click('Move step 2 down');
    // Поле условия едет вместе со своим шагом.
    expect((step(3).getByLabelText('Field') as HTMLSelectElement).value).toBe('quantity');
    const second = JSON.parse(JSON.stringify(steps[1]));
    expect(await saved()).toEqual([steps[0], steps[2], second, steps[3]].map((s) => (s === second ? expect.objectContaining({ set: 'A', condition: expect.anything() }) : s)));
    // Недописанное условие удалённого шага сохранению не мешает.
    fireEvent.click(step(2).getByLabelText('Only for some lines'));
    choose(step(2).getByLabelText('Field'), 'quantity');
    click('Remove step 2');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove step 2' }));
    expect((await saved()).map((s: { set?: string }) => s.set)).toEqual([undefined, 'A', undefined]);
    expect(closingWarns()).toBe(false);
    // Недописанное условие есть только на экране: переезжает и оно.
    fireEvent.click(step(2).getByRole('button', { name: 'Add condition' }));
    const fields = (n: number) => step(n).queryAllByLabelText('Field').map((f) => (f as HTMLSelectElement).value);
    const written = fields(2);
    expect(written).toHaveLength(2);
    click('Move step 2 down');
    expect([fields(2), fields(3)]).toEqual([[], written]);
    click('Move step 1 up');
    expect((step(1).getByLabelText('What it does') as HTMLSelectElement).value).toBe('price');
  });

  it('does not save an unfinished condition on the quote: every quote would use the procedure', async () => {
    open('/price-procedures/P1');
    choose((await screen.findAllByLabelText('Field'))[0]!, 'status');
    click('Save');
    await screen.findByText(/Condition 1 on the quote has no usable value/);
    expect(mocks.replacePriceProcedure).not.toHaveBeenCalled();
  });

  it('tries the draft on quotes and says what the server refused', async () => {
    mocks.listRecords.mockResolvedValue({ records: [{ id: 'Q1', name: 'Q-1' }], total: 1 });
    mocks.tryPriceProcedure.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'step 1: no', 'steps'));
    mocks.tryPriceProcedure.mockResolvedValue([{ id: 'Q1', name: 'Q-1', status: 'Draft', currency: 'EUR', before: '100', after: '90', lines: [] }]);
    open('/price-procedures/P1');
    fireEvent.focus(await screen.findByLabelText('Add a quote'));
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Q-1' }));
    click('Try');
    await screen.findByText('step 1: no');
    click('Try');
    await screen.findByText(/100\.00 EUR → 90\.00 EUR/);
    expect(mocks.tryPriceProcedure.mock.calls[1]!.slice(0, 1)).toEqual(['P1']);
    expect(mocks.tryPriceProcedure.mock.calls[1]![2]).toEqual(['Q1']);
  });
});
