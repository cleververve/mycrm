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
});
