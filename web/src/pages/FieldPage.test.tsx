// @vitest-environment jsdom
// Страница поля (MC-25): каждая карточка сохраняет своё и показывает ответ сервера.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type FieldMeta } from '../api';
import { testField, testInvoice } from '../test/describe';
import { closingWarns } from '../test/dom';
import { FieldPage } from './FieldPage';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  fieldAccess: vi.fn(),
  changeFieldAccess: vi.fn(),
  updateField: vi.fn(),
  replacePicklistValues: vi.fn(),
  fieldUsage: vi.fn(),
  deleteField: vi.fn(),
  checkFormula: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const roles = (writer: string, other = 'read') => ({
  open: false,
  roles: [
    { id: 'W', name: 'Writer', edit: true, access: writer },
    { id: 'O', name: 'Other', edit: true, access: other },
  ],
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

async function open(field: FieldMeta, access: unknown = roles('edit')) {
  mocks.describe.mockResolvedValue(testInvoice([field]));
  mocks.fieldAccess.mockResolvedValue(access);
  const router = createMemoryRouter(
    [
      { path: '/setup/:object/fields/:field', element: <FieldPage /> },
      { path: '/setup/:object', element: <p>object page</p> },
    ],
    { initialEntries: [`/setup/invoice/fields/${field.name}`] },
  );
  render(<RouterProvider router={router} />);
  await screen.findByRole('heading', { name: field.label, level: 1 });
}
const card = (name: string) => within(screen.getByRole('heading', { name }).closest('section')!);
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

describe('FieldPage', () => {
  it('saves the changed properties and shows what the server stored', async () => {
    const code = testField('code', 'text', { label: 'Code', length: 40 });
    await open(code);
    expect(button('Save properties').disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Number' } });
    fireEvent.change(screen.getByLabelText('Max length'), { target: { value: '50' } });
    mocks.updateField.mockResolvedValue(testInvoice([{ ...code, label: 'Number!', length: 50 }]));
    fireEvent.click(button('Save properties'));
    await screen.findByRole('heading', { name: 'Number!', level: 1 });
    expect(mocks.updateField).toHaveBeenCalledExactlyOnceWith('invoice', 'code', { label: 'Number', length: 50 });
    expect(screen.getByLabelText<HTMLInputElement>('Label').value).toBe('Number!');
    expect(card('Properties').getByRole('status').textContent).toBe('Saved.');
    expect(button('Save properties').disabled).toBe(true);
  });

  it('shows a refusal about a checkbox next to it and once', async () => {
    await open(testField('code', 'text', { length: 40 }));
    fireEvent.click(screen.getByLabelText('External ID'));
    mocks.updateField.mockRejectedValue(new ApiError(409, 'duplicate_value', 'two records have “A”', 'external_id'));
    fireEvent.click(button('Save properties'));
    const message = await screen.findByText('two records have “A”');
    expect(message.closest('[data-external-id]')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('External ID'));
    expect(screen.queryByText('two records have “A”')).toBeNull();
  });

  it('sends which statuses of a quote mean that the client agreed', async () => {
    const value = (name: string, accepted?: boolean) => ({ value: name, label: name, active: true, default: false, ...(accepted === undefined ? {} : { accepted }) });
    const status = testField('status', 'picklist', { picklist_values: [value('Draft', false), value('Accepted', true)] });
    mocks.replacePicklistValues.mockResolvedValue(testInvoice([status]));
    await open(status);
    fireEvent.click(screen.getByLabelText('Accepted: Draft'));
    fireEvent.submit(screen.getByLabelText('Accepted: Draft').closest('form')!);
    await waitFor(() => expect(mocks.replacePicklistValues).toHaveBeenCalledOnce());
    expect(mocks.replacePicklistValues.mock.calls[0]![2]).toEqual([value('Draft', true), value('Accepted', true)]);
    cleanup();
    // У прочих пиклистов такой отметки нет, и на сервер она не уходит.
    await open(testField('status', 'picklist', { picklist_values: [value('Draft')] }));
    expect(screen.queryByLabelText(/^Accepted/)).toBeNull();
  });

  it('sends what every stage of a deal means for the forecast', async () => {
    const value = (name: string, stage?: object) => ({ value: name, label: name, active: true, default: false, ...(stage ? { stage } : {}) });
    const stage = testField('stage', 'picklist', {
      picklist_values: [value('New', { type: 'open', probability: 10, category: 'Pipeline' }), value('Won', { type: 'won', probability: 100, category: 'Closed' })] as FieldMeta['picklist_values'],
    });
    mocks.replacePicklistValues.mockResolvedValue(testInvoice([stage]));
    await open(stage);
    // Каждый флажок и список говорит, о какой он стадии.
    expect(screen.getByLabelText('Type: Won')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Remove New' })).toBeTruthy();
    const inputs = (label: string) => screen.getAllByLabelText<HTMLInputElement>(new RegExp(`^${label}\\b`));
    expect(inputs('Probability').map((i) => [i.value, i.disabled])).toEqual([['10', false], ['100', true]]);
    fireEvent.change(inputs('Probability')[0]!, { target: { value: '' } });
    fireEvent.submit(inputs('Probability')[0]!.closest('form')!);
    await screen.findByText(/The probability of “New” must be/);
    expect(mocks.replacePicklistValues).not.toHaveBeenCalled();
    fireEvent.change(inputs('Probability')[0]!, { target: { value: '35' } });
    fireEvent.change(inputs('Forecast category')[0]!, { target: { value: 'Commit' } });
    fireEvent.click(button('Add value'));
    fireEvent.change(inputs('Value')[2]!, { target: { value: 'Lost' } });
    fireEvent.change(inputs('Type')[2]!, { target: { value: 'lost' } });
    fireEvent.submit(inputs('Probability')[0]!.closest('form')!);
    await waitFor(() => expect(mocks.replacePicklistValues).toHaveBeenCalledOnce());
    expect(mocks.replacePicklistValues.mock.calls[0]![2]).toEqual([
      value('New', { type: 'open', probability: 35, category: 'Commit' }),
      value('Won', { type: 'won' }),
      value('Lost', { type: 'lost' }),
    ]);
    cleanup();
    await open(testField('kind', 'picklist', { picklist_values: [value('A')] as FieldMeta['picklist_values'] }));
    expect(screen.queryByLabelText(/^Probability/)).toBeNull();
  });

  it('changes only the named roles', async () => {
    await open(testField('due', 'date'));
    const level = (name: string) => screen.getByRole<HTMLInputElement>('radio', { name });
    fireEvent.click(await screen.findByRole('radio', { name: 'Writer: Hidden' }));
    mocks.changeFieldAccess.mockResolvedValue(roles('none', 'edit'));
    fireEvent.click(button('Save access'));
    await waitFor(() => expect(card('Role access').getByRole('status')).toBeTruthy());
    expect(mocks.changeFieldAccess).toHaveBeenCalledExactlyOnceWith('invoice', 'due', { W: 'none' });
    expect([level('Writer: Hidden').checked, level('Other: Read and edit').checked]).toEqual([true, true]);
    expect(button('Save access').disabled).toBe(true);
  });

  it('keeps the edits and reads the roles again after a refusal', async () => {
    await open(testField('due', 'date'));
    fireEvent.click(await screen.findByRole('radio', { name: 'Writer: Hidden' }));
    mocks.changeFieldAccess.mockRejectedValue(new ApiError(400, 'invalid_reference', 'role is gone', 'access'));
    fireEvent.click(button('Save access'));
    await screen.findByText('role is gone');
    await waitFor(() => expect(mocks.fieldAccess).toHaveBeenCalledTimes(2));
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Writer: Hidden' }).checked).toBe(true);
  });

  it('reads the access again when the field becomes required', async () => {
    const due = testField('due', 'date');
    await open(due);
    await screen.findByRole('radio', { name: 'Writer: Hidden' });
    mocks.updateField.mockResolvedValue(testInvoice([{ ...due, required: true }]));
    mocks.fieldAccess.mockResolvedValue({ open: true, roles: [] });
    fireEvent.click(screen.getByLabelText('Required'));
    fireEvent.click(button('Save properties'));
    expect(await screen.findByText(/A required field is open to every role/)).toBeTruthy();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('edits the picklist values on the same page', async () => {
    const tier = testField('tier', 'picklist', {
      picklist_values: [{ value: 'Gold', label: 'Gold', active: true, default: false }],
    });
    await open(tier);
    const values = card('Values');
    fireEvent.click(values.getByRole('checkbox', { name: 'Default: Gold' }));
    mocks.replacePicklistValues.mockResolvedValue(testInvoice([tier]));
    fireEvent.click(values.getByRole('button', { name: 'Save values' }));
    expect((await values.findByRole('status')).textContent).toBe('Saved.');
    expect(mocks.replacePicklistValues).toHaveBeenCalledWith('invoice', 'tier', [
      { value: 'Gold', label: 'Gold', active: true, default: true },
    ]);
    expect(closingWarns()).toBe(false);
    // Новая правка — «Saved.» уже неправда.
    fireEvent.click(values.getByRole('button', { name: 'Add value' }));
    // У пустой строки названия ещё нет — её называет номер.
    expect(values.getByRole('checkbox', { name: 'Active: 2' })).toBeTruthy();
    expect(values.getByRole('textbox', { name: 'Value, row 2' })).toBeTruthy();
    expect(closingWarns()).toBe(true);
    expect(values.queryByRole('status')).toBeNull();
  });

  it('does not undo a change of another administrator', async () => {
    const tier = testField('tier', 'picklist', { label: 'Tier', custom: false, picklist_values: [] });
    await open(tier);
    fireEvent.click(screen.getByLabelText('Track history'));
    // Ответ на сохранение значений приносит чужую подпись.
    mocks.replacePicklistValues.mockResolvedValue(testInvoice([{ ...tier, label: 'Level' }]));
    fireEvent.click(button('Save values'));
    await screen.findByRole('heading', { name: 'Level', level: 1 });
    expect(screen.getByLabelText<HTMLInputElement>('Label').value).toBe('Level');
    mocks.updateField.mockResolvedValue(testInvoice([{ ...tier, label: 'Level', track_history: true }]));
    fireEvent.click(button('Save properties'));
    await waitFor(() => expect(mocks.updateField).toHaveBeenCalledWith('invoice', 'tier', { track_history: true }));
  });

  it('warns about closing the tab while there is something to save', async () => {
    await open(testField('due', 'date', { label: 'Due' }));
    expect(closingWarns()).toBe(false);
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Pay by' } });
    expect(closingWarns()).toBe(true);
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'Due' } });
    expect(closingWarns()).toBe(false);
    fireEvent.click(await screen.findByRole('radio', { name: 'Writer: Hidden' }));
    expect(closingWarns()).toBe(true);
  });

  it('offers no editing of a calculated field', async () => {
    const rollup = { object: 'line', relationship: 'invoice_id', function: 'count', field: null } as const;
    await open(testField('lines', 'integer', { read_only: true, rollup }), roles('read'));
    expect(await screen.findByRole('radio', { name: 'Writer: Read' })).toBeTruthy();
    expect(screen.queryByRole('radio', { name: 'Writer: Read and edit' })).toBeNull();
  });

  it('deletes its own field and returns to the object', async () => {
    mocks.fieldUsage.mockResolvedValue({
      records: 0, blockers: [], triggers: [], layout: null, views: [], personal_views: 0, related_lists: [],
    });
    mocks.deleteField.mockResolvedValue(testInvoice([]));
    await open(testField('due', 'date'));
    fireEvent.click(button('Delete field…'));
    await screen.findByText('No record has a value in this field.');
    const panel = document.querySelector<HTMLElement>('.removal')!;
    fireEvent.change(within(panel).getByRole('textbox'), { target: { value: 'due' } });
    fireEvent.click(panel.querySelector<HTMLElement>('button.danger')!);
    await screen.findByText('object page');
    expect(mocks.deleteField).toHaveBeenCalledWith('invoice', 'due');
  });

  it('offers no deletion of a standard field and tells about an unknown one', async () => {
    await open(testField('due', 'date', { custom: false }));
    expect(screen.queryByRole('button', { name: 'Delete field…' })).toBeNull();
    cleanup();
    mocks.describe.mockResolvedValue(testInvoice([]));
    const router = createMemoryRouter([{ path: '/setup/:object/fields/:field', element: <FieldPage /> }], {
      initialEntries: ['/setup/invoice/fields/nope'],
    });
    render(<RouterProvider router={router} />);
    expect(await screen.findByText('Field not found.')).toBeTruthy();
  });

  it('changes a formula and warns whom it reveals fields to', async () => {
    const total = testField('total', 'text', { label: 'Total', read_only: true, formula: 'UPPER(name)' });
    mocks.checkFormula.mockResolvedValue([
      { object: 'account', object_label: 'Account', field: 'industry', label: 'Industry', roles: ['Other'] },
    ]);
    await open(total);
    // Проверяется и сохранённая: права могли измениться.
    await screen.findByText('Account: Industry (hidden from Other)', {}, { timeout: 2000 });
    expect(mocks.checkFormula).toHaveBeenLastCalledWith('invoice', { expression: 'UPPER(name)', result: 'text', field: 'total' });
    expect(button('Save properties').disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Formula'), { target: { value: 'LOWER(name' } });
    expect(screen.queryByText('Account: Industry (hidden from Other)')).toBeNull();
    mocks.updateField.mockRejectedValue(new ApiError(400, 'invalid_formula', '")" is expected', 'formula'));
    fireEvent.click(button('Save properties'));
    expect((await screen.findAllByText('")" is expected')).length).toBe(1);
    fireEvent.change(screen.getByLabelText('Formula'), { target: { value: 'LOWER(name)' } });
    mocks.updateField.mockResolvedValue(testInvoice([{ ...total, formula: 'LOWER(name)' }]));
    fireEvent.click(button('Save properties'));
    await screen.findByText('Saved.');
    expect(mocks.updateField).toHaveBeenLastCalledWith('invoice', 'total', { formula: 'LOWER(name)' });
  });

  it('says that a formula could not be checked and tries again', async () => {
    mocks.checkFormula.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    mocks.checkFormula.mockResolvedValue([]);
    await open(testField('total', 'text', { read_only: true, formula: 'name' }));
    await screen.findByText(/^Could not check the formula: Failed to fetch/, {}, { timeout: 2000 });
    await screen.findByText('The formula is correct.', {}, { timeout: 7000 });
    expect(mocks.checkFormula).toHaveBeenCalledTimes(2);
  }, 10_000);
});
