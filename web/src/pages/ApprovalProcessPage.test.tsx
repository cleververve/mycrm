// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApprovalProcess, ApprovalProcessInput } from '../api';
import { ApprovalProcessList } from '../components/ApprovalProcessList';
import { testField, testInvoice } from '../test/describe';
import { addFrom, closingWarns } from '../test/dom';
import { ApprovalProcessPage } from './ApprovalProcessPage';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  names: vi.fn(),
  listRecords: vi.fn(),
  listApprovalProcesses: vi.fn(),
  createApprovalProcess: vi.fn(),
  replaceApprovalProcess: vi.fn(),
  deleteApprovalProcess: vi.fn(),
  orderApprovalProcesses: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const OBJECTS: never[] = [];
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: null, reload: () => {} }) }));

const INVOICE = testInvoice([
  testField('discount', 'decimal', { label: 'Discount' }),
  testField('checked', 'checkbox', { label: 'Checked' }),
  testField('owner_id', 'lookup', { label: 'Owner', references: 'app_user' }),
  testField('approval_status', 'picklist', { label: 'Approval Status', read_only: true, picklist_values: [] }),
]);

const process = (extra: Partial<ApprovalProcess> = {}): ApprovalProcess => ({
  id: 'P1',
  label: 'Discount',
  active: true,
  condition: { conditions: [] },
  levels: [
    { id: 'L1', label: 'Head', condition: { conditions: [{ field: 'discount', op: 'gt', value: '10' }] }, watch: [], approver: { kind: 'manager' }, everyone: false },
    { id: 'L2', label: 'Board', condition: { conditions: [] }, watch: ['discount'], approver: { kind: 'group', id: 'G1', name: 'Directors' }, everyone: true },
  ],
  updates: { approve: { checked: true } },
  last_modified_by: 'Ann',
  last_modified_date: '2026-12-01T10:00:00Z',
  ...extra,
});

function open(id: string) {
  const router = createMemoryRouter(
    [
      { path: '/setup/:object', element: <ApprovalProcessList describe={INVOICE} /> },
      { path: '/setup/:object/approvals/:id', element: <ApprovalProcessPage /> },
    ],
    { initialEntries: [id === '' ? '/setup/invoice' : `/setup/invoice/approvals/${id}`] },
  );
  render(<RouterProvider router={router} />);
  return router;
}
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const level = (n: number) => within(screen.getByRole('region', { name: `Level ${n}` }));
const choose = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });

beforeEach(() => {
  mocks.describe.mockResolvedValue(INVOICE);
  mocks.names.mockResolvedValue({});
  mocks.listApprovalProcesses.mockResolvedValue([process(), process({ id: 'P2', label: 'Second' })]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('approval processes', () => {
  it('lists the processes with their levels and changes the order', async () => {
    mocks.orderApprovalProcesses.mockResolvedValue([process({ id: 'P2', label: 'Second' }), process()]);
    open('');
    fireEvent.click(await screen.findByRole('button', { name: 'Move Discount down' }));
    await screen.findByText('Discount is now number 2');
    expect(mocks.orderApprovalProcesses).toHaveBeenCalledWith('invoice', ['P2', 'P1']);
    expect(screen.getAllByText('Board: everyone in Directors')).toHaveLength(2);
    expect(screen.getAllByText('Head: manager of whoever submits')).toHaveLength(2);
  });

  it('sends a saved process back the way the server accepts it', async () => {
    mocks.replaceApprovalProcess.mockImplementation(async (_o: string, _id: string, body: ApprovalProcessInput) => ({
      ...process(body),
      levels: body.levels.map((l, i) => ({ ...l, id: l.id ?? `N${i}` })),
    }));
    open('P1');
    choose(await screen.findByLabelText('Name'), 'Big discount');
    expect(closingWarns()).toBe(true);
    click('Move level 2 up');
    choose(level(1).getByLabelText('Decisions needed'), 'one');
    click('Add a level');
    choose(level(3).getByLabelText('Level name'), 'Owner');
    choose(level(3).getByLabelText('Who approves'), 'field');
    addFrom(level(3).getByLabelText('Watch a field on level 3', { selector: 'select' }), 'discount');
    click('Save');
    // Поле с согласующим не выбрали: на сервер такое не уходит.
    await screen.findByText('Level 3: choose who approves.');
    expect(mocks.replaceApprovalProcess).not.toHaveBeenCalled();
    choose(level(3).getByLabelText('Field', { selector: '#' + level(3).getAllByLabelText('Field')[0]!.id }), 'owner_id');
    click('Save');
    await screen.findByText('Saved');
    const body = mocks.replaceApprovalProcess.mock.calls[0]![2] as ApprovalProcessInput;
    expect(body).toEqual({
      label: 'Big discount',
      active: true,
      condition: { conditions: [] },
      levels: [
        // Имя группы сервер обратно не принимает.
        { id: 'L2', label: 'Board', condition: { conditions: [] }, watch: ['discount'], approver: { kind: 'group', id: 'G1' }, everyone: false },
        expect.objectContaining({ id: 'L1', approver: { kind: 'manager' } }),
        { label: 'Owner', condition: { conditions: [] }, watch: ['discount'], approver: { kind: 'field', field: 'owner_id' }, everyone: false },
      ],
      updates: { approve: { checked: true } },
    });
    expect(closingWarns()).toBe(false);
    // Новый уровень узнаётся по Id сервера: второе сохранение его не заводит заново.
    choose(screen.getByLabelText('Name'), 'Again');
    click('Save');
    await waitFor(() => expect(mocks.replaceApprovalProcess).toHaveBeenCalledTimes(2));
    expect((mocks.replaceApprovalProcess.mock.calls[1]![2] as ApprovalProcessInput).levels[2]!.id).toBe('N2');
  });

  it('creates a process that sets fields of the record', async () => {
    mocks.createApprovalProcess.mockResolvedValue(process({ id: 'P9' }));
    mocks.listApprovalProcesses.mockResolvedValue([process({ id: 'P9' })]);
    const router = open('new');
    choose(await screen.findByLabelText('Name'), 'Any change');
    choose(level(1).getByLabelText('Level name'), 'Head');
    // Согласование ставит состояние само: ни следить за ним, ни менять его нельзя.
    const watch = level(1).getByLabelText('Watch a field on level 1', { selector: 'select' });
    expect(within(watch).queryByText('Approval Status')).toBeNull();
    addFrom(watch, 'discount');
    const rejected = within(screen.getByRole('group', { name: 'When rejected' }));
    fireEvent.click(rejected.getByRole('button', { name: 'Set a field' }));
    const target = rejected.getByLabelText('Field to set');
    expect(within(target).queryByText('Approval Status')).toBeNull();
    choose(target, 'discount');
    choose(rejected.getByLabelText('Discount: new value'), '0');
    click('Save');
    await waitFor(() => expect(router.state.location.pathname).toBe('/setup/invoice/approvals/P9'));
    expect(mocks.createApprovalProcess).toHaveBeenCalledWith(
      'invoice',
      expect.objectContaining({ label: 'Any change', updates: { reject: { discount: '0' } } }),
    );
  });

  it('does not save a level whose condition is not finished', async () => {
    open('P1');
    await screen.findByLabelText('Name');
    choose(level(1).getByLabelText('Value'), '');
    click('Save');
    await screen.findByText(/Condition 1 of level 1 has no usable value/);
    expect(mocks.replaceApprovalProcess).not.toHaveBeenCalled();
  });
});
