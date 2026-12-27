// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { ApiError, type OverdueAccount } from '../api';
import { OverduePage } from './OverduePage';

const mocks = vi.hoisted(() => ({ overdue: vi.fn(), reminder: vi.fn(), sendReminder: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

vi.mock('../App', () => ({ useObjects: () => ({ me: { id: 'U1' } }) }));

const account = (name: string, extra: Partial<OverdueAccount> = {}): OverdueAccount => ({
  id: name, name, debts: [{ currency: 'EUR', amount: '10' }], since: '2026-12-01', days: 26, invoices: 2, paused: 0, paused_until: null, last: null, to: `pay@${name}.test`, has_credit: false, remindable: 2, letter: [{ id: 'X1', balance: '10.0' }], next_step: 1, remind_on: '2026-12-04', is_due: true, ...extra,
});
const last = (status: 'sent' | 'failed' | 'unknown' | 'sending', step: 1 | 2 | 3 = 1) => ({ id: 7, step, status, created_date: '2026-12-10T10:00:00Z' });
const show = (accounts: OverdueAccount[], extra = {}) => mocks.overdue.mockResolvedValue({ from: 'Us <billing@us.test>', is_partial: false, may_remind: true, accounts, total: accounts.length, ...extra });
const open = () => render(<RouterProvider router={createMemoryRouter([{ path: '/overdue', element: <OverduePage /> }], { initialEntries: ['/overdue'] })} />);
const check = (name: string) => screen.findByRole<HTMLInputElement>('checkbox', { name: `Send a reminder to ${name}` });
const row = (name: string) => screen.getByRole('link', { name }).closest('tr')!.textContent;
const send = async (count: number) => {
  fireEvent.click(await screen.findByRole('button', { name: `Send reminders (${count})` }));
  fireEvent.click(screen.getByRole('button', { name: count === 1 ? 'Send 1 letter' : `Send ${count} letters` }));
};
const draft = (extra = {}) => ({
  step: 1, chosen: ['X1'], offered: ['X1'], is_due: true, credit: [], subject: 'Reminder', body: 'Please pay', emails: [{ id: 99 }], invoices: [{ id: 'X1', balance: '10.0' }, { id: 'X2', balance: '5.0' }], ...extra,
});

beforeEach(() => {
  mocks.reminder.mockImplementation(async (id: string) => draft({ to: `pay@${id}.test`, is_due: id !== 'Globex' }));
  mocks.sendReminder.mockResolvedValue({ id: 8, status: 'sent' });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test('those who are due are chosen, and the others say what is in the way', async () => {
  show([
    account('Due', { next_step: 2, last: last('failed') }),
    account('Early', { is_due: false, remind_on: '2027-01-05' }),
    account('Final', { next_step: null, remind_on: null, is_due: false, last: last('sent', 3) }),
    account('Credit', { has_credit: true }),
    account('Silent', { to: '' }),
    account('Hidden', { to: null }),
    account('Unknown', { last: last('unknown') }),
    account('Sending', { last: last('sending') }),
    account('Closed', { remindable: 0, next_step: null, remind_on: null, is_due: false }),
    account('Many', { remindable: 25 }),
    account('Paused', { paused: 2, remindable: 0, next_step: null, remind_on: null, is_due: false }),
  ]);
  open();
  const states: Record<string, string> = {};
  for (const name of ['Due', 'Early', 'Final', 'Credit', 'Silent', 'Hidden', 'Unknown', 'Sending', 'Closed', 'Many']) {
    const box = await check(name);
    states[name] = box.disabled ? 'never' : box.checked ? 'yes' : 'no';
  }
  expect(states).toEqual({ Due: 'yes', Early: 'no', Final: 'no', Credit: 'no', Silent: 'never', Hidden: 'never', Unknown: 'never', Sending: 'never', Closed: 'never', Many: 'yes' });
  expect(screen.queryByRole('checkbox', { name: 'Send a reminder to Paused' })).toBeNull();
  expect(row('Due')).toMatch(/Not sent.*Second reminder: due since 12\/4\/2026/);
  expect(row('Early')).toContain('First reminder: due on 1/5/2027');
  expect(row('Final')).toContain('Final reminder sent');
  expect(row('Credit')).toContain('apply them to the invoices first');
  expect(screen.getByRole('link', { name: 'add Invoice Email' }).getAttribute('href')).toBe('/o/account/Silent');
  expect(row('Unknown')).toMatch(/Not known whether it was sent.*First find out/);
  expect(row('Closed')).toContain('You may not change these invoices');
  expect(row('Many')).toContain('The letter is about the 20 oldest invoices out of 25.');
  // Шапка — о тех, кому пора.
  fireEvent.click(screen.getByRole('checkbox', { name: 'Remind everybody who is due' }));
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send reminders (0)' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Remind everybody who is due' }));
  fireEvent.click(await check('Early'));
  expect(screen.getByRole('button', { name: 'Send reminders (3)' })).toBeTruthy();
});

test('each customer gets the letter CRM prepared, and the list learns of it', async () => {
  show([account('Acme', { last: last('failed') }), account('Globex', { is_due: false }), account('Third')]);
  open();
  fireEvent.click(await check('Globex'));
  mocks.sendReminder.mockResolvedValueOnce({}).mockResolvedValueOnce({}).mockRejectedValueOnce(new ApiError(409, 'already_reminded', 'this account has been reminded', null));
  const button = screen.getByRole('button', { name: 'Send reminders (3)' });
  fireEvent.click(button);
  expect(screen.getByRole('alertdialog').textContent).toContain('3 letters to 3 customers');
  show([account('Acme', { is_due: false, next_step: 2, last: last('sent') }), account('Globex', { is_due: false, next_step: 2, last: last('sent') }), account('Third')]);
  fireEvent.click(screen.getByRole('button', { name: 'Send 3 letters' }));
  await screen.findByText('Sent 2 of 3. 1 letter was not sent.');
  expect(mocks.reminder).toHaveBeenCalledWith('Acme', { step: null, invoices: ['X1'] });
  expect(mocks.sendReminder.mock.calls.slice(0, 2)).toEqual([
    ['Acme', { to: 'pay@Acme.test', subject: 'Reminder', body: 'Please pay', step: 1, invoices: [{ id: 'X1', balance: '10.0' }], after: 7, sender: 'U1' }],
    ['Globex', expect.objectContaining({ after: null })],
  ]);
  expect(row('Third')).toContain('Another letter has been sent since');
  await waitFor(() => expect(row('Acme')).toContain('Second reminder'));
  // Отмеченному вручную второе письмо по той же отметке не уйдёт.
  await send(1);
  await screen.findByText('Sent 1 of 1.');
  expect(mocks.sendReminder.mock.lastCall![0]).toBe('Third');
  expect((await check('Globex')).checked).toBe(false);
});

test('why a reminder was not sent is said once', async () => {
  const before = [account('Acme', { last: last('sent') }), account('Globex', { last: last('sent') }), account('Late', { last: last('sent') }), account('Third', { last: last('failed') })];
  show(before);
  open();
  await check('Acme');
  mocks.sendReminder.mockRejectedValueOnce(new ApiError(400, 'mail_failed', 'the reminder was not sent: 550 no such user', null));
  mocks.reminder.mockImplementation(async (id: string) => {
    if (id === 'Late') throw new ApiError(409, 'already_reminded', 'see below', null);
    if (id === 'Third') throw new TypeError('Failed to fetch');
    return draft({ to: `pay@${id}.test`, is_due: id !== 'Globex' });
  });
  // Последнее у первого — это письмо, у третьего — прежнее, у остальных — письма коллеги.
  show(before.map((one, n) => ({ ...one, last: { ...last('failed'), id: n === 3 ? 7 : 8 } })));
  await send(4);
  await screen.findByText('Sent 0 of 4. 4 letters were not sent.');
  await waitFor(() => expect(row('Globex')).toMatch(/Not sent.*Not sent: What this customer owes has changed/));
  expect(row('Acme')).toContain('the reminder was not sent: 550 no such user');
  expect(row('Acme').match(/not sent/gi)).toHaveLength(1);
  expect(row('Late')).toMatch(/Not sent.*Another letter has been sent/);
  expect(row('Third')).toMatch(/Not sent.*The server did not answer, and the letter was not sent\./);
});

test('a letter whose end is unknown is told about once, unless it is a colleague’s', async () => {
  show([account('Acme'), account('Initech')]);
  open();
  mocks.sendReminder.mockRejectedValueOnce(new ApiError(409, 'already_reminded', 'see below', null)).mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await check('Acme');
  show([account('Acme', { last: last('unknown') }), account('Initech', { last: last('unknown') })]);
  await send(2);
  await waitFor(() => expect(row('Acme')).toMatch(/Not known whether it was sent.*Another letter has been sent/));
  expect(row('Initech').match(/Not known whether it was sent/g)).toHaveLength(1);
});

test('a letter that is no longer the one that was agreed to is not sent', async () => {
  const changes: [string, object][] = [
    ['Paid', { offered: [], chosen: [], invoices: [] }],
    ['Moved', { to: 'new@Moved.test' }],
    ['Step', { step: 2 }],
    ['Early', { is_due: false }],
    ['Credit', { credit: [{ currency: 'EUR', amount: '5' }] }],
    // Часть оплатили; один счёт оплатили целиком; просрочен ещё один.
    ['Less', { invoices: [{ id: 'X1', balance: '4.0' }] }],
    ['Fewer', { chosen: [], offered: ['X2'], invoices: [{ id: 'X2', balance: '5.0' }] }],
    ['More', { offered: ['X1', 'X2'] }],
  ];
  show([...changes.map(([name]) => account(name)), account('Final', { next_step: null })]);
  const drafts = new Map(changes);
  mocks.reminder.mockImplementation(async (id: string) => draft({ to: `pay@${id}.test`, ...(id === 'Final' ? { step: 3 } : drafts.get(id)) }));
  open();
  await send(9);
  await screen.findByText('Sent 1 of 9. 8 letters were not sent.');
  expect(mocks.sendReminder.mock.calls.map(([id, body]) => [id, body.step])).toEqual([['Final', 3]]);
  expect(row('Paid')).toContain('nothing left to remind');
  expect(row('Moved')).toContain('The address of this customer has changed');
  for (const name of ['Step', 'Early', 'Credit', 'Less', 'Fewer', 'More']) expect(row(name), name).toContain('has changed since this page was loaded');
});

test('a mark is for what the row said, and does not outlive it', async () => {
  show([account('Acme'), account('Globex'), account('Hold', { is_due: false }), account('Off')]);
  open();
  const all = screen.findByRole('checkbox', { name: 'Remind everybody who is due' });
  fireEvent.click(await all);
  fireEvent.click(await all);
  fireEvent.click(await check('Globex'));
  fireEvent.click(await check('Globex'));
  fireEvent.click(await check('Hold'));
  fireEvent.click(await check('Off'));
  // Globex тем временем напомнил коллега: вторая ступень ему ещё не пора. У Hold сменился долг, у Off — тоже.
  mocks.sendReminder.mockImplementation(async (id: string) => {
    if (id === 'Globex') throw new ApiError(409, 'already_reminded', 'see below', null);
  });
  mocks.reminder.mockImplementation(async (id: string) => draft({ to: `pay@${id}.test`, is_due: id !== 'Hold' }));
  const later = { is_due: false, next_step: 2 as const, last: last('sent') };
  const debt = { letter: [{ id: 'X1', balance: '3.0' }] };
  show([account('Acme', later), account('Globex', later), account('Hold', { is_due: false, ...debt }), account('Off', debt)]);
  await send(3);
  await screen.findByText('Sent 2 of 3. 1 letter was not sent.');
  await waitFor(() => expect(row('Globex')).toContain('Second reminder'));
  const states: Record<string, boolean> = {};
  for (const name of ['Globex', 'Hold', 'Off']) states[name] = (await check(name)).checked;
  // Снятое пользователем остаётся снятым, что бы ни сменилось.
  expect(states).toEqual({ Globex: false, Hold: false, Off: false });
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send reminders (0)' }).disabled).toBe(true);
});

test('without mail or a part of the invoices nothing can be sent', async () => {
  show([account('Acme')], { from: null });
  open();
  await screen.findByText(/Email is not set up yet/);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send reminders (1)' }).disabled).toBe(true);
  cleanup();
  show([account('Acme')], { is_partial: true });
  open();
  await screen.findByText(/do not show you all of an invoice/);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send reminders (1)' }).disabled).toBe(true);
});
