// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { ListQuery } from '../api';
import { OrderLines } from './OrderLines';
import { ProductPlans } from './ProductPlans';
import { UnsavedPage } from './UnsavedPage.testing';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  listRecords: vi.fn(),
  names: vi.fn(),
  saveRecords: vi.fn(),
  orderPlans: vi.fn(),
  setOrderPlans: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const statuses = ['Not started', 'In progress', 'Completed', 'Cancelled'].map((value) => ({ value, label: value, active: true, default: false }));
const field = (name: string, type: string, extra = {}) => ({ name, label: name, type, read_only: false, references: null, picklist_values: null, ...extra });
const fields = (readOnly: boolean) => [
  field('product_id', 'lookup', { references: 'product' }),
  field('action', 'picklist', { read_only: true, picklist_values: [{ value: 'Add', label: 'Install', active: true, default: false }] }),
  field('status', 'picklist', { picklist_values: statuses, read_only: readOnly }),
  field('fulfilled_quantity', 'decimal', { read_only: readOnly }),
];
const row = (id: string, extra = {}) => ({ id, name: id, product_id: `P${id}`, action: 'Add', quantity: 10, fulfilled_quantity: 0, status: 'Not started', _access: { read: true, edit: true, delete: false, share: false }, ...extra });
const onChanged = vi.fn(async () => {});

const unsaved = () => screen.getByTestId('unsaved').textContent;
const show = async () => {
  const element = <UnsavedPage><OrderLines id="O1" version={0} onChanged={onChanged} /></UnsavedPage>;
  const router = createMemoryRouter([{ path: '/o/sales_order/O1', element }, { path: '*', element: <p>elsewhere</p> }], { initialEntries: ['/o/sales_order/O1'] });
  render(<RouterProvider router={router} />);
  await screen.findByText('Seat');
};
// Права на запись сервер присылает, только если их попросили.
const lines = (records: { _access: unknown }[]) =>
  mocks.listRecords.mockImplementation(async (_: string, query: ListQuery) => ({
    records: query.access ? records : records.map(({ _access, ...rest }) => rest),
    total: records.length,
  }));

beforeEach(() => {
  mocks.describe.mockResolvedValue({ name: 'order_line', fields: fields(false) });
  lines([row('1'), row('2', { quantity: 0, action: 'None', status: 'Completed' }), row('3', { quantity: 1 })]);
  onChanged.mockResolvedValue(undefined);
  mocks.names.mockResolvedValue({ P1: { object: 'product', name: 'Seat' }, P2: { object: 'product', name: 'Support' }, P3: { object: 'product', name: 'Setup' } });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('groups the digits of the quantities', async () => {
  mocks.describe.mockResolvedValue({ name: 'order_line', fields: fields(true) });
  lines([row('1', { quantity: 1200, fulfilled_quantity: 1000.5, status: 'In progress' }), row('2', { quantity: 0 })]);
  await show();
  const cells = [...screen.getByText('Seat').closest('tr')!.cells].map((cell) => cell.textContent);
  expect(cells.slice(2, 4)).toEqual(['1,000.5', '1,200']);
  expect([...screen.getByText('Support').closest('tr')!.cells].map((cell) => cell.textContent).slice(2, 4)).toEqual(['', '']);
});

it('keeps what is typed when the lines cannot be read again', async () => {
  function Host() {
    const [version, setVersion] = useState(0);
    return (
      <>
        <button type="button" onClick={() => setVersion((v) => v + 1)}>
          Changed elsewhere
        </button>
        <UnsavedPage>
          <OrderLines id="O1" version={version} onChanged={onChanged} />
        </UnsavedPage>
      </>
    );
  }
  const read = mocks.listRecords.getMockImplementation()!;
  mocks.listRecords.mockRejectedValue(new Error('no network'));
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <Host /> }])} />);
  // Не загрузилось с первого раза: показывать нечего, но повторить можно.
  expect(await screen.findByText('no network')).toBeTruthy();
  expect(screen.queryByText(/out of date/)).toBeNull();
  mocks.listRecords.mockImplementation(read);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  const typed = () => (screen.getByLabelText('Fulfilled: Seat') as HTMLInputElement).value;
  fireEvent.change(await screen.findByLabelText('Fulfilled: Seat'), { target: { value: '6' } });

  mocks.listRecords.mockRejectedValue(new Error('no network'));
  fireEvent.click(screen.getByText('Changed elsewhere'));
  expect(await screen.findByText(/out of date/)).toBeTruthy();
  expect([typed(), unsaved()]).toEqual(['6', 'the lines']);
  mocks.listRecords.mockImplementation(read);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.queryByText('no network')).toBeNull());
  expect(typed()).toBe('6');
});

it('asks for the lines without waiting for their description', async () => {
  mocks.describe.mockReturnValue(new Promise(() => {}));
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <UnsavedPage><OrderLines id="O1" version={0} onChanged={onChanged} /></UnsavedPage> }])} />);
  await waitFor(() => expect(mocks.listRecords).toHaveBeenCalled());
});

it('saves how much of a line is fulfilled', async () => {
  await show();
  const input = screen.getByLabelText('Fulfilled: Seat') as HTMLInputElement;
  fireEvent.change(input, { target: { value: '6' } });
  expect((screen.getByLabelText('Status: Seat') as HTMLSelectElement).value).toBe('In progress');
  // Где делать нечего, менять нечего.
  expect(screen.queryByLabelText('Status: Support')).toBeNull();
  mocks.saveRecords.mockResolvedValueOnce([{ error: { code: 'validation_failed', message: 'too much', field: null } }]);
  fireEvent.click(screen.getByText('Save'));
  expect(await screen.findByText('Seat: too much')).toBeTruthy();
  expect(input.value).toBe('6');
  onChanged.mockClear();
  // Уйти с несохранённым — только подтвердив.
  expect(unsaved()).toBe('the lines');
  fireEvent.click(screen.getByText('Seat'));
  fireEvent.click(await screen.findByText('Keep editing'));
  await waitFor(() => expect((screen.getByText('Save') as HTMLButtonElement).disabled).toBe(false));
  mocks.saveRecords.mockResolvedValueOnce([{ id: '1', action: 'updated' }]);
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  expect(mocks.saveRecords).toHaveBeenLastCalledWith('order_line', { all_or_none: true, records: [{ id: '1', fulfilled_quantity: '6' }] });
});

it('completes all that is left at once', async () => {
  await show();
  mocks.saveRecords.mockResolvedValueOnce([]);
  fireEvent.click(screen.getByText('Complete all…'));
  expect(screen.getByText(/Mark 2 lines as completed in full/)).toBeTruthy();
  fireEvent.click(screen.getByText('Cancel'));
  expect(mocks.saveRecords).not.toHaveBeenCalled();
  // Правка строки снимает вопрос: сам он не возвращается.
  fireEvent.click(screen.getByText('Complete all…'));
  expect(document.activeElement?.textContent).toBe('Cancel');
  fireEvent.change(screen.getByLabelText('Status: Seat'), { target: { value: 'Completed' } });
  fireEvent.click(screen.getByText('Cancel'));
  expect(screen.queryByText(/Mark 2 lines/)).toBeNull();
  fireEvent.click(screen.getByText('Complete all…'));
  fireEvent.click(screen.getByText('Complete all'));
  await waitFor(() => expect(onChanged).toHaveBeenCalled());
  expect(mocks.saveRecords.mock.calls[0]![1].records).toEqual([{ id: '1', status: 'Completed' }, { id: '3', status: 'Completed' }]);
});

it('only shows the lines to those who cannot change them', async () => {
  mocks.describe.mockResolvedValue({ name: 'order_line', fields: fields(true) });
  await show();
  expect([screen.queryByText('Complete all…'), screen.queryByLabelText('Status: Seat'), screen.queryByLabelText('Fulfilled: Seat')]).toEqual([null, null, null]);
  expect(within(screen.getByText('Seat').closest('tr')!).getByText('Not started')).toBeTruthy();
});

it('chooses the plans of a product', async () => {
  const templates = [{ id: 'T1', label: 'Install', active: true }, { id: 'T2', label: 'Old', active: false }];
  mocks.orderPlans.mockResolvedValue({ templates, plans: { add: null, change: null, remove: 'T2' } });
  render(
    <RouterProvider
      router={createMemoryRouter([{ path: '*', element: <UnsavedPage><ProductPlans id="P1" canEdit isAdmin={false} /></UnsavedPage> }])}
    />,
  );
  const add = (await screen.findByLabelText('When it is added')) as HTMLSelectElement;
  // Выключенный шаблон не выбрать, но выбранный прежде виден.
  expect([...add.options].map((o) => o.text)).toEqual(['No tasks', 'Install']);
  expect((screen.getByLabelText('When it is removed') as HTMLSelectElement).selectedOptions[0]!.text).toContain('Old (inactive');
  fireEvent.change(add, { target: { value: 'T1' } });
  expect(unsaved()).toBe('the tasks of an order');
  const plans = { add: 'T1', change: null, remove: 'T2' };
  mocks.setOrderPlans.mockResolvedValue({ templates, plans });
  fireEvent.click(screen.getByText('Save tasks'));
  await waitFor(() => expect(screen.queryByText('Save tasks')).toBeNull());
  expect(mocks.setOrderPlans).toHaveBeenCalledWith('P1', plans);
  await waitFor(() => expect(unsaved()).toBe(''));
});
