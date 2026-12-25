// @vitest-environment jsdom
// Мастер нового поля (MC-25): переходы по шагам, что уходит на сервер и куда возвращает отказ.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type SavedLayout } from '../api';
import { testField, testInvoice } from '../test/describe';
import { closingWarns } from '../test/dom';
import { NewFieldPage } from './NewFieldPage';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  getLayout: vi.fn(),
  listObjectRoles: vi.fn(),
  createField: vi.fn(),
  checkFormula: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const OBJECTS = [
  { name: 'invoice', label: 'Invoice' },
  { name: 'account', label: 'Account' },
];
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: null, reload: () => {} }) }));

const ROLES = [
  { id: 'W', name: 'Writer', edit: true, access: 'none' },
  { id: 'R', name: 'Reader', edit: false, access: 'none' },
];
const LAYOUT = {
  page: {
    template: 'one_column',
    regions: { main: [{ type: 'section', label: 'Main', columns: 2, visibility: null, fields: [] }] },
  },
} as unknown as SavedLayout;

beforeEach(() => {
  mocks.describe.mockResolvedValue(testInvoice([testField('name', 'text')]));
  mocks.getLayout.mockResolvedValue(LAYOUT);
  mocks.listObjectRoles.mockResolvedValue(ROLES);
  mocks.createField.mockResolvedValue(testInvoice([]));
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

async function open() {
  const router = createMemoryRouter(
    [
      { path: '/setup/:object/new-field', element: <NewFieldPage /> },
      { path: '/setup/:object', element: <p>object page</p> },
    ],
    { initialEntries: ['/setup/invoice/new-field'] },
  );
  render(<RouterProvider router={router} />);
  await screen.findByRole('heading', { name: 'New field' });
}
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const pick = (type: string) => fireEvent.click(screen.getByRole('radio', { name: type }));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const radio = (name: string) => screen.getByRole<HTMLInputElement>('radio', { name });

describe('NewFieldPage', () => {
  it('goes through the four steps and sends everything at once', async () => {
    await open();
    press('Next');
    expect(screen.getByText('Choose a type.')).toBeTruthy();
    pick('Text');
    press('Next');
    const heading = screen.getByRole('heading', { name: 'Details: Text' });
    expect(document.activeElement).toBe(heading);

    // Без подписи дальше нельзя — ни кнопкой, ни по шагам.
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '3. Role access' }).disabled).toBe(true);
    press('Next');
    expect(screen.getByText('Enter a label.')).toBeTruthy();
    type('Label', 'Purchase Order');
    expect(screen.queryByText('Enter a label.')).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>('API name').value).toBe('purchase_order');
    fireEvent.click(screen.getByLabelText('External ID'));
    press('Next');

    expect(radio('Writer: Read and edit').checked).toBe(true);
    expect(radio('Reader: Read').checked).toBe(true);
    expect(radio('Reader: Read and edit').disabled).toBe(true);
    fireEvent.click(radio('Reader: Hidden'));
    press('Next');

    expect(screen.getByText(/end of the first section, “Main”/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Add to the record form'));
    press('Back');
    // Выбранное не теряется.
    expect(radio('Reader: Hidden').checked).toBe(true);
    press('Next');
    expect(screen.getByLabelText<HTMLInputElement>('Add to the record form').checked).toBe(false);
    expect(mocks.createField).not.toHaveBeenCalled();
    press('Create field');
    await screen.findByText('object page');
    expect(mocks.createField).toHaveBeenCalledExactlyOnceWith('invoice', {
      name: 'purchase_order',
      type: 'text',
      label: 'Purchase Order',
      length: 255,
      external_id: true,
      access: { W: 'edit' },
      on_form: false,
    });
  });

  it('gives a level to all roles, within what a role can do', async () => {
    await open();
    pick('Date');
    press('Next');
    type('Label', 'Due');
    press('Next');
    press('Hidden for all roles');
    expect([radio('Writer: Hidden').checked, radio('Reader: Hidden').checked]).toEqual([true, true]);
    press('Read and edit for all roles');
    expect([radio('Writer: Read and edit').checked, radio('Reader: Read').checked]).toEqual([true, true]);
  });

  it('asks nothing where there is nothing to choose', async () => {
    mocks.getLayout.mockResolvedValue(null);
    await open();
    pick('Master-detail relationship');
    press('Next');
    type('Label', 'Account');
    const objects = screen.getByLabelText<HTMLSelectElement>('Master object');
    expect([...objects.options].map((o) => o.text)).toEqual(['— Select —', 'Account']);
    type('Master object', 'account');
    press('Next');
    expect(screen.getByText(/A required field is open to every role/)).toBeTruthy();
    expect(screen.queryByRole('radio')).toBeNull();
    press('Next');
    expect(screen.getByText(/uses the standard record form/)).toBeTruthy();
    press('Create field');
    await screen.findByText('object page');
    expect(mocks.createField.mock.calls[0]![1]).toEqual({
      name: 'account_id', type: 'masterdetail', label: 'Account', references: 'account',
    });
  });

  async function refusedWith(error: Error) {
    mocks.createField.mockRejectedValue(error);
    await open();
    pick('Text');
    press('Next');
    type('Label', 'Code');
    press('Next');
    press('Next');
    press('Create field');
    await screen.findByText(error.message);
  }

  it('returns to the details when the server refuses the field', async () => {
    await refusedWith(new ApiError(400, 'rejected', 'the object has records', null));
    expect(screen.getByRole('heading', { name: 'Details: Text' })).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Label').value).toBe('Code');
  });

  it('returns to the roles and reads them again when a role is gone', async () => {
    await refusedWith(new ApiError(400, 'invalid_reference', 'role "R" not found', 'access'));
    expect(screen.getByRole('heading', { name: 'Role access: Text' })).toBeTruthy();
    await waitFor(() => expect(mocks.listObjectRoles).toHaveBeenCalledTimes(2));
  });

  it('keeps the draft when the roles cannot be read again', async () => {
    mocks.listObjectRoles.mockResolvedValueOnce(ROLES).mockRejectedValue(new Error('Failed to fetch'));
    await refusedWith(new ApiError(400, 'invalid_reference', 'role "R" not found', 'access'));
    expect(await screen.findByText('Failed to fetch')).toBeTruthy();
    expect(radio('Writer: Read and edit').checked).toBe(true);
    press('Back');
    expect(screen.getByLabelText<HTMLInputElement>('Label').value).toBe('Code');
  });

  it('stays on the last step when the server fails', async () => {
    await refusedWith(new ApiError(500, 'internal', 'internal error', null));
    expect(screen.getByRole('button', { name: 'Create field' })).toBeTruthy();
  });

  it('warns about closing the tab once a type is chosen', async () => {
    await open();
    expect(closingWarns()).toBe(false);
    pick('Text');
    expect(closingWarns()).toBe(true);
  });

  it('tells when the form has no section for the field', async () => {
    mocks.getLayout.mockResolvedValue({ page: { template: 'one_column', regions: { main: [] } } });
    await open();
    pick('Date');
    press('Next');
    type('Label', 'Due');
    press('Next');
    press('Next');
    expect(screen.getByText(/has no section to put the field in/)).toBeTruthy();
    expect(screen.queryByLabelText('Add to the record form')).toBeNull();
  });

  it('stays on the last step when the connection fails', async () => {
    await refusedWith(new Error('Failed to fetch'));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create field' }).disabled).toBe(false);
  });

  describe('formula', () => {
    const REVEALS = [{ object: 'invoice', object_label: 'Invoice', field: 'cost', label: 'Cost', roles: ['Reader'] }];
    const openFormula = async () => {
      mocks.describe.mockResolvedValue(
        testInvoice([testField('name', 'text', { label: 'Name' }), testField('account_id', 'lookup', { label: 'Account', references: 'account' })]),
      );
      await open();
      pick('Formula');
      press('Next');
      type('Label', 'Total');
    };

    it('sends the formula, its result type and at most read access', async () => {
      mocks.checkFormula.mockResolvedValue(REVEALS);
      await openFormula();
      type('Result type', 'decimal');
      type('Decimal places', '1');
      press('Next');
      expect(screen.getByText('Enter a formula.')).toBeTruthy();
      type('Formula', 'cost * 2');
      press('Next');
      await screen.findByRole('heading', { name: 'Role access: Formula' });
      expect(mocks.checkFormula).toHaveBeenCalledExactlyOnceWith('invoice', { expression: 'cost * 2', result: 'decimal', scale: 1 });
      // Кому формула раскроет скрытое — рядом с правами на неё.
      expect(screen.getByText('Cost (hidden from Reader)')).toBeTruthy();
      expect(radio('Writer: Read').checked).toBe(true);
      expect(screen.queryByRole('radio', { name: 'Writer: Read and edit' })).toBeNull();
      press('Next');
      press('Create field');
      await screen.findByText('object page');
      expect(mocks.createField).toHaveBeenCalledExactlyOnceWith('invoice', {
        name: 'total',
        type: 'formula',
        label: 'Total',
        scale: 1,
        formula: { expression: 'cost * 2', result: 'decimal' },
        access: { W: 'read', R: 'read' },
      });
    });

    it('does not go on with a wrong formula', async () => {
      mocks.checkFormula.mockRejectedValue(new ApiError(400, 'invalid_formula', 'line 1, column 7: a value is expected', 'formula'));
      await openFormula();
      type('Formula', 'cost *');
      press('Next');
      await screen.findByText('line 1, column 7: a value is expected');
      expect(screen.getByRole('heading', { name: 'Details: Formula' })).toBeTruthy();
      expect(screen.getByLabelText('Formula').getAttribute('aria-invalid')).toBe('true');
      expect(screen.getByRole<HTMLButtonElement>('button', { name: '3. Role access' }).disabled).toBe(true);
      press('Next');
      expect(screen.getByRole('heading', { name: 'Details: Formula' })).toBeTruthy();
      // Исправленная проверяется заново.
      mocks.checkFormula.mockResolvedValue([]);
      type('Formula', 'cost');
      expect(screen.queryByText('line 1, column 7: a value is expected')).toBeNull();
      await screen.findByText('The formula is correct.', {}, { timeout: 2000 });
      press('Next');
      expect(screen.getByRole('heading', { name: 'Role access: Formula' })).toBeTruthy();
      expect(mocks.checkFormula).toHaveBeenCalledTimes(2);
    });

    it('checks again after a connection failure', async () => {
      mocks.checkFormula.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      mocks.checkFormula.mockResolvedValue([]);
      await openFormula();
      type('Formula', 'cost');
      press('Next');
      await screen.findByText(/^Could not check the formula: Failed to fetch/);
      // Предупреждение о скрытых полях — из проверки: без неё к правам не пройти и по шагам.
      expect(screen.getByRole<HTMLButtonElement>('button', { name: '3. Role access' }).disabled).toBe(true);
      expect(screen.getByLabelText('Formula').getAttribute('aria-invalid')).toBeNull();
      press('Next');
      await screen.findByRole('heading', { name: 'Role access: Formula' });
    });

    it('stays with a formula changed while the check was on its way', async () => {
      let answer: (reveals: never[]) => void = () => {};
      mocks.checkFormula.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
      await openFormula();
      type('Formula', 'cost');
      press('Next');
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Back' }).disabled).toBe(true);
      type('Formula', 'cost *');
      mocks.checkFormula.mockRejectedValue(new ApiError(400, 'invalid_formula', 'a value is expected', 'formula'));
      answer([]);
      await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Back' }).disabled).toBe(false));
      expect(screen.getByRole('heading', { name: 'Details: Formula' })).toBeTruthy();
      expect(screen.queryByText('The formula is correct.')).toBeNull();
      await screen.findByText('a value is expected', {}, { timeout: 2000 });
    });

    it('inserts fields at the cursor, its own and of a related record', async () => {
      mocks.checkFormula.mockResolvedValue([]);
      await openFormula();
      const area = screen.getByLabelText<HTMLTextAreaElement>('Formula');
      type('Formula', 'LEN()');
      area.setSelectionRange(4, 4);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Insert field' }).disabled).toBe(true);
      type('Field', 'name');
      expect(area.value).toBe('LEN()');
      press('Insert field');
      expect(area.value).toBe('LEN(name)');
      expect([area.selectionStart, document.activeElement]).toEqual([8, area]);
      mocks.describe.mockResolvedValue({ ...testInvoice([testField('industry', 'text', { label: 'Industry' })]), name: 'account' });
      type('Fields of', 'account_id');
      await screen.findByRole('option', { name: 'Industry (industry)' });
      area.setSelectionRange(4, 8);
      type('Field', 'industry');
      press('Insert field');
      expect(area.value).toBe('LEN(account_id.industry)');
    });
  });

  it('marks a total of amounts as money until told otherwise', async () => {
    const line = testInvoice([testField('amount', 'decimal', { money: true }), testField('hours', 'decimal')]);
    mocks.describe.mockImplementation(async (name: string) =>
      name === 'line'
        ? { ...line, name: 'line', label: 'Line' }
        : { ...testInvoice([testField('name', 'text')]), child_relationships: [{ object: 'line', field: 'invoice_id', label: 'Lines', type: 'lookup' }] },
    );
    await open();
    pick('Roll-up summary');
    press('Next');
    type('Label', 'Total');
    type('Summarized object', 'line.invoice_id');
    type('Function', 'sum');
    await screen.findByRole('option', { name: 'amount' });
    const money = () => screen.getByLabelText<HTMLInputElement>('Money').checked;
    type('Field to summarize', 'amount');
    expect(money()).toBe(true);
    type('Field to summarize', 'hours');
    expect(money()).toBe(false);
    type('Field to summarize', 'amount');
    fireEvent.click(screen.getByLabelText('Money'));
    press('Next');
    press('Next');
    press('Create field');
    await screen.findByText('object page');
    expect(mocks.createField.mock.calls[0]?.[1]).toMatchObject({ rollup: { field: 'amount' }, money: false });
  });
});
