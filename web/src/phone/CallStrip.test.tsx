// @vitest-environment jsdom
// Звонок на карточках: полоса идущего звонка на его записи, перечитывание после сохранения и связь номеров самой записи.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { RecordData } from '../api';
import { RecordPage } from '../pages/RecordPage';
import { testField, testInvoice } from '../test/describe';
import { DialContext, PhoneContext, type Phone } from './context';
import type { CallSnapshot } from './protocol';

const mocks = vi.hoisted(() => ({ describe: vi.fn(), getLayout: vi.fn(), getRecord: vi.fn(), names: vi.fn(), recordFlows: vi.fn(), updateRecord: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
vi.mock('../App', () => ({ useObjects: () => ({ objects: [], me: { id: 'U1', name: 'Ann', username: 'ann', is_admin: false }, reload: () => {} }) }));

const TALKING: CallSnapshot = {
  key: 'k1', direction: 'inbound', from: '+380441234567', to: '', state: 'active',
  startedAt: '2026-12-28T10:00:00Z', answeredAt: '2026-12-28T10:00:07Z', endedAt: null, muted: false, reason: null,
};
const at = (second: number) => `2026-12-28T10:00:${String(second).padStart(2, '0')}+00:00`;
const phoneField = (name: string) => testField(name, 'text', { text_format: 'phone' });

const dial = vi.fn();
const actions = { setOpen: vi.fn(), dial, act: vi.fn(), write: vi.fn(), done: vi.fn(), discard: vi.fn() };
const phone = (call: Partial<CallSnapshot> | null, savedAt: string | null = null, recordId = 'R1'): Phone => ({
  ...actions,
  channel: { key: 'practice', kind: 'phone', label: 'Practice phone', adapter: 'practice', settings: {} },
  partner: null,
  describe: null,
  can: ['hold', 'mute'],
  error: null,
  open: false,
  saved: new Map(savedAt === null ? [] : [['R1', Date.parse(savedAt)]]),
  calls: call === null ? [] : [{
    call: { ...TALKING, ...call }, recordId, notes: { description: '', outcome: '' }, callers: null, finishing: false, unsaved: false, errors: [],
  }],
});

const open = async (object: string, record: Partial<RecordData>, now: Phone | null) => {
  mocks.describe.mockResolvedValue({ ...testInvoice([testField('name', 'text'), testField('status', 'text'), phoneField('phone'), phoneField('from_number')]), name: object });
  mocks.getRecord.mockResolvedValue({ id: 'R1', name: 'Card', system_modstamp: at(5), _access: { read: true, edit: true, delete: false, share: false }, ...record });
  const router = createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], { initialEntries: [`/o/${object}/R1`] });
  const view = (value: Phone | null) => (
    <DialContext.Provider value={value && dial}>
      <PhoneContext.Provider value={value}><RouterProvider router={router} /></PhoneContext.Provider>
    </DialContext.Provider>
  );
  const { rerender } = render(<div className="content-body" tabIndex={-1}>{view(now)}</div>);
  await screen.findByRole('heading', { name: 'Card' });
  return (value: Phone) => act(async () => rerender(<div className="content-body" tabIndex={-1}>{view(value)}</div>));
};
const strip = () => screen.queryByRole('group', { name: 'Phone' });
const buttons = () => within(strip()!).getAllByRole('button').map((b) => b.textContent);

beforeEach(() => {
  mocks.getLayout.mockResolvedValue(null);
  mocks.names.mockResolvedValue({ A1: { name: 'Acme', object: 'account' } });
  mocks.recordFlows.mockResolvedValue({ buttons: [], runs: [] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('gives the buttons of a call on its own record, while it goes on', async () => {
  const show = await open('voice_call', {}, phone({ state: 'ringing', answeredAt: null }));
  expect(strip()!.textContent).toContain('+380441234567');
  expect(buttons()).toEqual(['Answer', 'Decline']);
  const answer = within(strip()!).getByRole('button', { name: 'Answer' });
  answer.focus();
  fireEvent.click(answer);
  expect(actions.act).toHaveBeenCalledWith('answer', 'k1');
  await show(phone({}));
  expect([buttons(), document.activeElement!.textContent]).toEqual([['Hold', 'Mute', 'Hang up'], 'Hold']);
  fireEvent.click(within(strip()!).getByRole('button', { name: 'Hang up' }));
  await show(phone({ state: 'ended', reason: 'completed' }));
  expect([strip(), document.activeElement!.className]).toEqual([null, 'content-body']);
});

it('is not on other records, nor on the record of another call', async () => {
  await open('voice_call', {}, phone({}, null, 'R2'));
  expect(strip()).toBeNull();
  cleanup();
  await open('voice_call', {}, null);
  expect(strip()).toBeNull();
  cleanup();
  await open('lead', {}, phone({}));
  expect(strip()).toBeNull();
});

it('shows the record as the phone has saved it, but not under the hands of who edits it', async () => {
  const show = await open('voice_call', { status: 'Ringing' }, phone({}, at(5)));
  expect(mocks.getRecord).toHaveBeenCalledTimes(1);
  mocks.getRecord.mockResolvedValue({ id: 'R1', name: 'Card', status: 'In Progress', system_modstamp: at(9), _access: { read: true, edit: true, delete: false, share: false } });
  await show(phone({}, at(9)));
  expect(await screen.findByText('In Progress')).toBeTruthy();
  expect(mocks.getRecord).toHaveBeenCalledTimes(2);

  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  fireEvent.change(screen.getByLabelText('name'), { target: { value: 'Mine' } });
  await show(phone({ state: 'ended', reason: 'completed' }, at(12)));
  expect(mocks.getRecord).toHaveBeenCalledTimes(2);
  expect(screen.getByLabelText<HTMLInputElement>('name').value).toBe('Mine');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(mocks.getRecord).toHaveBeenCalledTimes(3));
});

it('ties a call to the record whose own number was clicked', async () => {
  const number = { phone: '+380441234567', from_number: '+380441234567' };
  const dialled = async (object: string, record: Partial<RecordData>) => {
    await open(object, { ...number, ...record }, phone(null));
    fireEvent.click(screen.getAllByRole('link', { name: '+380441234567' })[0]!);
    cleanup();
    return dial.mock.lastCall;
  };
  expect(await dialled('contact', { account_id: 'A1' })).toEqual(['+380441234567', { contact_id: 'R1', account_id: 'A1' }]);
  expect(await dialled('contact', { account_id: 'A9' })).toEqual(['+380441234567', { contact_id: 'R1' }]);
  expect(await dialled('lead', {})).toEqual(['+380441234567', { lead_id: 'R1' }]);
  expect(await dialled('account', {})).toEqual(['+380441234567', { account_id: 'R1' }]);
  expect(await dialled('voice_call', { account_id: 'A1' })).toEqual(['+380441234567', undefined]);
});
