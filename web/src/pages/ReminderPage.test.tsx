// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { ApiError, type OverdueAccount, type OverdueInvoice, type PaymentReminder, type ReminderDraft } from '../api';
import { OverduePage } from './OverduePage';
import { ReminderPage } from './ReminderPage';

const mocks = vi.hoisted(() => ({ overdue: vi.fn(), reminder: vi.fn(), sendReminder: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const invoice = (name: string, extra: Partial<OverdueInvoice> = {}): OverdueInvoice => ({
  id: name, name, currency: 'EUR', total: '100', balance: '100.0000', due_date: '2026-12-01', days: 26, is_paused: false, remind_after: null, remind_note: null, reminders: 0, may_remind: true, ...extra,
});
const reminder = (extra: Partial<PaymentReminder> = {}): PaymentReminder => ({
  id: 7, step: 1, status: 'sent', sent_by_id: 'U1', sent_by: 'Ann', created_date: '2026-12-10T10:00:00Z', recipients: ['pay@acme.test'], subject: 'S', body: 'B', error: null, invoices: ['INV-1'], ...extra,
});
const draft = (extra: Partial<ReminderDraft> = {}): ReminderDraft => ({
  account: { id: 'A1', name: 'Acme' }, from: 'Us <billing@us.test>', to: 'pay@acme.test', is_partial: false, step: 1, next_step: 1, remind_on: '2026-12-04', is_due: true, subject: 'Reminder', body: 'Please pay', contacts: [], credit: [], emails: [],
  chosen: ['INV-1', 'INV-2'], offered: ['INV-1', 'INV-2'], invoices: [invoice('INV-1'), invoice('INV-2'), invoice('INV-3', { is_paused: true, remind_after: '2027-02-01', remind_note: 'Disputes it' })], ...extra,
});
const open = (path = '/overdue/A1') => {
  const routes = [{ path: '/overdue', element: <OverduePage /> }, { path: '/overdue/:id', element: <ReminderPage /> }, { path: '*', element: <p>elsewhere</p> }];
  render(<RouterProvider router={createMemoryRouter(routes, { initialEntries: [path] })} />);
};
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const check = (name: string) => screen.findByRole<HTMLInputElement>('checkbox', { name: `Remind of ${name}` });

beforeEach(() => {
  mocks.reminder.mockResolvedValue(draft());
  mocks.sendReminder.mockResolvedValue({ id: 8, status: 'sent' });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test('one letter reminds of the chosen invoices; one on pause is not in it', async () => {
  open();
  expect((await check('INV-3')).disabled).toBe(true);
  expect(screen.getByText('On pause until 2/1/2027: Disputes it')).toBeTruthy();
  mocks.reminder.mockResolvedValue(draft({ chosen: ['INV-1'], body: 'Only one' }));
  fireEvent.click(await check('INV-2'));
  await waitFor(() => expect(mocks.reminder).toHaveBeenLastCalledWith('A1', { step: null, invoices: ['INV-1'] }, expect.anything()));
  await screen.findByDisplayValue('Only one');
  fireEvent.click(button('Send the reminder'));
  await screen.findByText('The reminder is sent to pay@acme.test.');
  expect(mocks.sendReminder).toHaveBeenCalledWith('A1', { to: 'pay@acme.test', subject: 'Reminder', body: 'Only one', step: 1, invoices: [{ id: 'INV-1', balance: '100.0000' }], after: null });
});

test('own words outlive another step until the prepared text is taken', async () => {
  mocks.reminder.mockResolvedValue(draft({ step: 2, next_step: 2, emails: [reminder()] }));
  open();
  const step = await screen.findByLabelText<HTMLSelectElement>('Which reminder');
  expect([step.value, step.selectedOptions[0]?.textContent]).toEqual(['2', 'Second reminder (next)']);
  expect(screen.getByText(/^Last reminded on .*: First reminder\.$/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Mine' } });
  expect(screen.queryByRole('button', { name: 'Take the prepared text' })).toBeNull();
  mocks.reminder.mockResolvedValue(draft({ step: 3, next_step: 2, subject: 'Final', body: 'The last one', emails: [reminder()] }));
  fireEvent.change(step, { target: { value: '3' } });
  await waitFor(() => expect(mocks.reminder).toHaveBeenLastCalledWith('A1', { step: 3, invoices: null }, expect.anything()));
  expect([screen.getByLabelText<HTMLInputElement>('Subject').value, screen.getByLabelText<HTMLTextAreaElement>('Text').value]).toEqual(['Reminder', 'Mine']);
  await waitFor(() => expect(button('Send the reminder').disabled).toBe(false));
  fireEvent.click(await screen.findByRole('button', { name: 'Take the prepared text' }));
  await screen.findByDisplayValue('The last one');
  fireEvent.click(button('Send the reminder'));
  await waitFor(() => expect(mocks.sendReminder).toHaveBeenCalledWith('A1', expect.objectContaining({ step: 3, subject: 'Final', body: 'The last one', after: 7 })));
});

test('the letter says when it is due', async () => {
  open();
  await check('INV-1');
  expect(screen.getByText('First reminder: due since 12/4/2026')).toBeTruthy();
  mocks.reminder.mockResolvedValue(draft({ step: 3, next_step: 3, remind_on: null, is_due: false }));
  cleanup();
  open();
  await screen.findByText('Final reminder sent');
});

test('a paid invoice sends the reader back to the letter', async () => {
  mocks.sendReminder.mockRejectedValue(new ApiError(409, 'reminder_changed', 'these invoices have changed', null));
  open();
  fireEvent.click(await check('INV-2'));
  await waitFor(() => expect(button('Send the reminder').disabled).toBe(false));
  mocks.reminder.mockResolvedValue(draft({ chosen: [], invoices: [invoice('INV-2')] }));
  fireEvent.click(button('Send the reminder'));
  await screen.findByText(/these invoices have changed/);
  await waitFor(() => expect(screen.queryByText('INV-1')).toBeNull());
  // Снятый счёт сам в письмо не возвращается.
  expect((await check('INV-2')).checked).toBe(false);
  expect(button('Send the reminder').disabled).toBe(true);
});

test('it says why the reminder cannot be sent', async () => {
  mocks.reminder.mockResolvedValue(draft({ from: null, is_partial: true, credit: [{ currency: 'EUR', amount: '5' }], emails: [reminder({ status: 'sending' })] }));
  open();
  await check('INV-1');
  expect(button('Send the reminder').disabled).toBe(true);
  for (const text of [/Email is not set up yet/, /do not show you all of these invoices/, /5.00 EUR left on credit notes/, /being sent right now/]) expect(screen.getByText(text)).toBeTruthy();
});

test('debtors are listed, those on pause apart', async () => {
  const account = (name: string, extra: Partial<OverdueAccount> = {}): OverdueAccount => ({
    id: name, name, debts: [{ currency: 'EUR', amount: '10' }, { currency: 'USD', amount: '5' }], since: '2026-12-01', days: 26, invoices: 2, paused: 0, paused_until: null, last: null, to: 'pay@acme.test', has_credit: false, remindable: 2, letter: [], next_step: 1, remind_on: '2026-12-04', is_due: true, ...extra,
  });
  mocks.overdue.mockResolvedValue({
    from: 'Us <billing@us.test>', is_partial: false, accounts: [account('Acme', { paused: 1, paused_until: '2027-02-01', last: { id: 7, status: 'sent', step: 1, created_date: '2026-12-10T10:00:00Z' } }), account('Globex', { paused: 2, paused_until: '2027-03-01' })], total: 700, may_remind: true,
  });
  open('/overdue');
  const paused = await screen.findByRole('region', { name: 'On pause' });
  expect(paused.textContent).toMatch(/Globex.*2, On pause until 3\/1\/2027/);
  expect(paused.textContent).not.toContain('Acme');
  expect(screen.getByText(/1 of them on pause until 2\/1\/2027/)).toBeTruthy();
  expect(screen.getByText(/^First reminder · /)).toBeTruthy();
  expect(screen.getByText(/out of 700/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Remind Acme…' }).getAttribute('href')).toBe('/overdue/Acme');
  mocks.overdue.mockResolvedValue({ from: null, is_partial: false, accounts: [account('Acme', { remindable: 0, next_step: null, remind_on: null, is_due: false })], total: 1, may_remind: false });
  cleanup();
  open('/overdue');
  await screen.findByText('Acme');
  expect(screen.queryByRole('link', { name: 'Remind Acme…' })).toBeNull();
  // Кому писать нельзя, тому и отправлять нечего.
  for (const role of ['button', 'checkbox']) expect(screen.queryAllByRole(role)).toEqual([]);
  expect(screen.queryByText('Next reminder')).toBeNull();
});
