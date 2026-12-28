// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { ApiError, type UnsentInvoice, type UnsentList } from '../api';
import { useSendQueue } from '../lib/sendQueue';
import { closingWarns } from '../test/dom';
import { UnsentPage } from './UnsentPage';

const mocks = vi.hoisted(() => ({ unsentInvoices: vi.fn(), invoiceEmail: vi.fn(), sendInvoice: vi.fn(), saveRecords: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

vi.mock('../App', () => ({ useObjects: () => ({ me: { id: 'U1' } }) }));

const invoice = (n: number, extra: Partial<UnsentInvoice> = {}): UnsentInvoice => ({
  id: `I${n}`, name: `INV-${n}`, kind: 'Invoice', account: { id: 'A1', name: 'Acme' }, to: `pay${n}@acme.test`, total: '100', currency: 'EUR', issue_date: '2026-12-01', due_date: '2026-12-31', last: null, credited_by: null, credits: null, is_paid: false, may_send: true, ...extra,
});
const list = (invoices: UnsentInvoice[], extra: Partial<UnsentList> = {}): UnsentList => ({ from: 'Us <billing@us.test>', is_partial: false, may_skip: true, invoices, total: invoices.length, ...extra });
const draft = (id: string, extra = {}) => ({ subject: `About ${id}`, body: 'Hello', to: ` pay${id.slice(1)}@acme.test `, skip_email: false, template: 'T1', template_version: 'v1', templates: [], credited_by: null, credits: null, is_paid: false, emails: [{ id: 99 }], ...extra });
const open = () => {
  const router = createMemoryRouter([{ path: '/unsent', element: <UnsentPage /> }, { path: '*', element: <p>elsewhere</p> }], { initialEntries: ['/unsent'] });
  render(<RouterProvider router={router} />);
  return router;
};
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const check = (name: string) => screen.findByRole<HTMLInputElement>('checkbox', { name });
/** Флажок строки, письма о которой не будет: отметить её можно только для Do Not Email. */
const checkAside = (name: string) => check(`Select ${name} for Do Not Email`);
const row = (name: string) => screen.getByRole('link', { name }).closest('tr')!;
/** Ответ, которого ждут. */
function later<T>() {
  let give!: (value: T) => void;
  let refuse!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { give = yes; refuse = no; });
  return { promise, give: (value: T) => act(async () => give(value)), refuse: (error: Error) => act(async () => refuse(error)) };
}
const send = async (count: number) => {
  fireEvent.click(await screen.findByRole('button', { name: `Send letters (${count})` }));
  fireEvent.click(button(count === 1 ? 'Send 1 letter' : `Send ${count} letters`));
};

beforeEach(() => {
  mocks.unsentInvoices.mockResolvedValue(list([invoice(1), invoice(2, { account: { id: 'A2', name: 'Globex' } }), invoice(3)]));
  mocks.invoiceEmail.mockImplementation(async (id: string) => draft(id));
  mocks.sendInvoice.mockResolvedValue({ id: 8, status: 'sent' });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test('what can be sent is chosen, and the rest says why not', async () => {
  mocks.unsentInvoices.mockResolvedValue(list([
    invoice(1, { last: { id: 5, status: 'failed', error: '550 no such user' } }),
    invoice(2, { to: '' }),
    invoice(3, { last: { id: 6, status: 'unknown', error: null } }),
    invoice(4, { last: { id: 7, status: 'sending', error: null } }),
    invoice(5, { may_send: false }),
    invoice(6, { to: null }),
    invoice(7, { kind: 'Credit note', total: '-5' }),
  ], { total: 700 }));
  open();
  const states = [];
  for (let n = 1; n <= 7; n++) {
    const box = await ([1, 4, 5, 7].includes(n) ? check(`Send INV-${n}`) : checkAside(`INV-${n}`));
    states.push(`${box.checked} ${box.disabled}`);
  }
  expect(states).toEqual(['true false', 'false false', 'false false', 'false true', 'false true', 'false false', 'true false']);
  expect(row('INV-1').textContent).toContain('Not sent: 550 no such user');
  expect(within(row('INV-2')).getByRole('link', { name: 'add Invoice Email' }).getAttribute('href')).toBe('/o/account/A1');
  expect(row('INV-3').textContent).toContain('Not known whether an earlier letter was sent');
  expect(row('INV-4').textContent).toContain('is being sent right now');
  expect(row('INV-5').textContent).toContain('You may not send this invoice.');
  expect(row('INV-6').textContent).toContain('You do not see the address');
  expect(row('INV-7').textContent).toContain('Credit note');
  expect(screen.getByRole('link', { name: 'See the letter about INV-2' }).getAttribute('href')).toBe('/o/invoice/I2#email');
  expect(screen.queryByRole('link', { name: 'See the letter about INV-5' })).toBeNull();
  expect(screen.getByText(/7 oldest invoices out of 700/)).toBeTruthy();
  // Всё или ничего.
  fireEvent.click(await check('Send every invoice that is neither paid nor cancelled'));
  expect(button('Send letters (0)').disabled).toBe(true);
  fireEvent.click(await check('Send every invoice that is neither paid nor cancelled'));
  expect(button('Send letters (2)').disabled).toBe(false);
});

test('letters go one by one to the address of the row, after a question', async () => {
  mocks.unsentInvoices.mockResolvedValue(list([invoice(1, { last: { id: 5, status: 'failed', error: 'x' } }), invoice(2, { account: { id: 'A2', name: 'Globex' } }), invoice(3), invoice(4)]));
  open();
  fireEvent.click(await check('Send INV-4'));
  fireEvent.click(button('Send letters (3)'));
  expect(screen.getByRole('alertdialog').textContent).toContain('3 letters to 2 customers will be sent. A letter that is sent cannot be taken back.');
  // Удержанный Enter попадёт в Cancel.
  expect(document.activeElement).toBe(button('Cancel'));
  fireEvent.click(button('Cancel'));
  expect(document.activeElement).toBe(button('Send letters (3)'));
  expect(mocks.invoiceEmail).not.toHaveBeenCalled();

  const answers = [later(), later(), later()];
  answers.forEach((answer) => mocks.sendInvoice.mockReturnValueOnce(answer.promise));
  fireEvent.click(button('Send letters (3)'));
  const yes = button('Send 3 letters');
  fireEvent.click(yes);
  fireEvent.click(yes);
  await waitFor(() => expect(mocks.sendInvoice).toHaveBeenCalledTimes(1));
  // `after` — из списка, а не из письма: письмо коллеги, ушедшее с тех пор, остановит это.
  expect(mocks.sendInvoice).toHaveBeenLastCalledWith('I1', { to: 'pay1@acme.test', subject: 'About I1', body: 'Hello', after: 5, template: 'T1', template_version: 'v1', unless_skipped: true, sender: 'U1' });
  expect(document.activeElement).toBe(button('Stop'));
  expect(screen.getByText('Sent 0 of 3.').getAttribute('role')).toBe('status');
  expect((await check('Send INV-4')).disabled).toBe(true);
  expect(closingWarns()).toBe(true);
  await answers[0]!.give(null);
  await waitFor(() => expect(mocks.sendInvoice).toHaveBeenCalledTimes(2));
  expect(mocks.sendInvoice.mock.lastCall![1].after).toBeNull();
  expect(row('INV-1').textContent).toContain('Sent');
  expect(screen.getByText('Sent 1 of 3.')).toBeTruthy();
  await answers[1]!.refuse(new ApiError(409, 'already_emailed', 'this invoice has been emailed', null));
  await waitFor(() => expect(mocks.sendInvoice).toHaveBeenCalledTimes(3));
  // Ушедших счетов в списке больше нет; почему не ушло письмо о пропавшем, говорит итог.
  mocks.unsentInvoices.mockResolvedValue(list([invoice(4)]));
  await answers[2]!.give(null);
  const said = await screen.findByText('Sent 2 of 3. 1 letter was not sent.');
  expect(document.activeElement).toBe(said);
  await waitFor(() => expect(screen.queryByRole('link', { name: 'INV-1' })).toBeNull());
  expect(screen.getByRole('listitem').textContent).toMatch(/^INV-2: Another letter has been sent since/);
  expect((await check('Send INV-4')).checked).toBe(false);
  expect(mocks.unsentInvoices).toHaveBeenCalledTimes(2);
  expect(closingWarns()).toBe(false);
});

test('a queue that is running does not start again', async () => {
  const send = vi.fn(async () => {});
  const { result } = renderHook(() => useSendQueue(async () => send, vi.fn()));
  await act(async () => {
    result.current.start([{ id: '1' }]);
    result.current.start([{ id: '1' }]);
  });
  expect(send).toHaveBeenCalledTimes(1);
});

test('Stop lets the letter in hand go and starts no other', async () => {
  const answer = later();
  mocks.sendInvoice.mockReturnValueOnce(answer.promise);
  open();
  await send(3);
  await waitFor(() => expect(mocks.sendInvoice).toHaveBeenCalled());
  fireEvent.click(button('Stop'));
  expect(button('Stopping after this letter…')).toBeTruthy();
  await answer.give(null);
  await screen.findByText('Sent 1 of 3. 2 letters were not started.');
  expect(mocks.invoiceEmail).toHaveBeenCalledTimes(1);
});

test('leaving is asked about, and then nothing more is sent', async () => {
  const answer = later();
  mocks.sendInvoice.mockReturnValueOnce(answer.promise);
  const router = open();
  await send(3);
  await waitFor(() => expect(mocks.sendInvoice).toHaveBeenCalled());
  await act(async () => router.navigate('/elsewhere'));
  const question = screen.getByRole('alertdialog', { name: 'Letters are being sent' });
  fireEvent.click(within(question).getByRole('button', { name: 'Leave' }));
  await screen.findByText('elsewhere');
  await answer.give(null);
  await act(async () => {});
  expect(mocks.invoiceEmail).toHaveBeenCalledTimes(1);
});

test('a letter whose answer was lost is not offered again', async () => {
  mocks.sendInvoice.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  open();
  await send(3);
  await screen.findByText('Sent 0 of 3. It is not known whether 1 letter was sent. 2 letters were not started.');
  expect(screen.getByText(/^Sending has stopped: The answer did not arrive/)).toBeTruthy();
  const box = await checkAside('INV-1');
  expect([box.checked, box.disabled]).toEqual([false, false]);
  expect(row('INV-1').textContent).toContain('Not known whether it was sent');
  // И после следующей отправки: список о том письме мог ничего не узнать.
  await send(2);
  await screen.findByText('Sent 2 of 2.');
  expect((await checkAside('INV-1')).checked).toBe(false);
  expect(mocks.sendInvoice.mock.calls.map(([id]) => id)).toEqual(['I1', 'I2', 'I3']);
});

test('an invoice marked since then is not sent', async () => {
  mocks.unsentInvoices.mockResolvedValue(list([invoice(1)]));
  mocks.invoiceEmail.mockResolvedValue(draft('I1', { skip_email: true }));
  open();
  await send(1);
  await screen.findByText('Sent 0 of 1. 1 letter was not sent.');
  expect(mocks.sendInvoice).not.toHaveBeenCalled();
  expect(row('INV-1').textContent).toContain('marked Do Not Email since this page was loaded');
});

test('a letter to another address or about a settled invoice is not sent', async () => {
  mocks.invoiceEmail
    .mockResolvedValueOnce(draft('I1', { to: 'new@acme.test' }))
    .mockResolvedValueOnce(draft('I2', { is_paid: true }))
    .mockResolvedValueOnce(draft('I3', { credited_by: { id: null, name: null } }));
  open();
  await send(3);
  await screen.findByText('Sent 0 of 3. 3 letters were not sent.');
  expect(mocks.sendInvoice).not.toHaveBeenCalled();
  expect(row('INV-1').textContent).toContain('The address of this customer has changed');
  for (const name of ['INV-2', 'INV-3']) expect(row(name).textContent).toContain('has been paid or cancelled since');
});

test('a settled invoice says so and waits for the user to choose it', async () => {
  mocks.unsentInvoices.mockResolvedValue(list([
    invoice(1, { credited_by: { id: 'I9', name: 'CN-9' }, is_paid: true }),
    invoice(2, { credited_by: { id: null, name: null } }),
    invoice(3, { kind: 'Credit note', credits: { id: 'I1', name: 'INV-1' } }),
    invoice(4, { is_paid: true }),
    invoice(5, { kind: 'Credit note', is_paid: true }),
    invoice(6, { is_paid: null }),
    invoice(7, { kind: 'Credit note', credits: { id: null, name: null } }),
  ]));
  open();
  const says = ['Cancelled by credit note CN-9', 'Cancelled by a credit note', 'Cancels invoice INV-1', 'Paid', 'Nothing is left on this credit note', '', 'Cancels another invoice'];
  for (const [n, said] of says.entries()) {
    // Номер документа, на который ссылаются, — тоже ссылка: строку ищут по флажку.
    const box = await check(`Send INV-${n + 1}`);
    expect([box.checked, box.disabled], said).toEqual([said === '', false]);
    expect(box.closest('tr')!.textContent).toContain(said);
  }
  expect(screen.getByRole('link', { name: 'CN-9' }).getAttribute('href')).toBe('/o/invoice/I9');
  fireEvent.click(await check('Send INV-4'));
  mocks.invoiceEmail.mockResolvedValue(draft('I4', { is_paid: true }));
  fireEvent.click(await check('Send INV-6'));
  await send(1);
  await screen.findByText('Sent 1 of 1.');
  expect(mocks.sendInvoice).toHaveBeenCalledTimes(1);
});

test('the question keeps its number and closes when what it is about has changed', async () => {
  open();
  fireEvent.click(await check('Send INV-3'));
  fireEvent.click(button('Send letters (2)'));
  // Отмечено после вопроса — не о нём.
  fireEvent.click(await check('Send INV-3'));
  expect(screen.getByRole('alertdialog').textContent).toContain('2 letters to 2 customers');
  fireEvent.click(button('Send 2 letters'));
  await screen.findByText('Sent 2 of 2.');
  await waitFor(() => expect(button('Send letters (1)').disabled).toBe(false));
  fireEvent.click(button('Send letters (1)'));
  fireEvent.click(await check('Send INV-3'));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  // Вернули отметку — вопрос сам не вернулся.
  fireEvent.click(await check('Send INV-3'));
  expect(screen.queryByRole('alertdialog')).toBeNull();
});

test('nothing is sent while the list is being read again', async () => {
  mocks.saveRecords.mockResolvedValue([{ id: 'I3', action: 'updated' }]);
  mocks.unsentInvoices.mockResolvedValueOnce(list([invoice(1), invoice(2), invoice(3, { to: '' })]));
  const again = later<UnsentList>();
  mocks.unsentInvoices.mockReturnValueOnce(again.promise);
  open();
  await check('Send INV-1');
  fireEvent.click(button('Send letters (2)'));
  fireEvent.click(button('Do not email INV-3'));
  await screen.findByText(/is marked Do Not Email and is no longer here/);
  expect(button('Send 2 letters').disabled).toBe(true);
  // У первого счёта сменился адрес: согласие было на прежний.
  await again.give(list([invoice(1, { to: 'new@acme.test' }), invoice(2)]));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  expect(button('Send letters (2)').disabled).toBe(false);
  // Не перечитался — тоже нельзя.
  mocks.unsentInvoices.mockRejectedValue(new ApiError(500, 'internal', 'no luck', null));
  fireEvent.click(button('Undo'));
  await screen.findByText('no luck');
  expect(button('Send letters (2)').disabled).toBe(true);
});

test('invoices that are not emailed leave the list and come back', async () => {
  mocks.unsentInvoices.mockResolvedValue(list([invoice(1), invoice(2), invoice(3, { to: '' })]));
  mocks.saveRecords.mockResolvedValueOnce([{ id: 'I1', action: 'updated' }, { error: { code: 'validation_failed', message: 'a rule forbids it', field: null } }]);
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Do not email (2)' }));
  const said = await screen.findByText('1 invoice is marked Do Not Email and is no longer here.');
  expect(mocks.saveRecords).toHaveBeenCalledWith('invoice', { records: [{ id: 'I1', skip_email: true }, { id: 'I2', skip_email: true }] });
  expect(screen.getByRole('alert').textContent).toBe('1 invoice was not changed: a rule forbids it');
  expect(document.activeElement).toBe(said);
  await waitFor(() => expect(mocks.unsentInvoices).toHaveBeenCalledTimes(2));
  mocks.saveRecords.mockResolvedValue([{ id: 'I1', action: 'updated' }]);
  fireEvent.click(button('Undo'));
  await screen.findByText('1 invoice is back in the list.');
  expect(mocks.saveRecords).toHaveBeenLastCalledWith('invoice', { records: [{ id: 'I1', skip_email: false }] });
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  // Адреса нет — на бумаге отдают как раз такие.
  fireEvent.click(button('Do not email INV-3'));
  await waitFor(() => expect(mocks.saveRecords).toHaveBeenLastCalledWith('invoice', { records: [{ id: 'I3', skip_email: true }] }));
});

test('what cannot be sent can be marked together with the rest, and no letter goes to it', async () => {
  const note = () => screen.queryByText(/^Selected:/)?.textContent;
  mocks.unsentInvoices.mockResolvedValue(list([invoice(1), invoice(2), invoice(3, { to: '' }), invoice(4, { to: null }), invoice(5, { last: { id: 6, status: 'unknown', error: null } })]));
  mocks.saveRecords.mockImplementation(async (_: string, { records }: { records: { id: string }[] }) => records.map(({ id }) => ({ id, action: 'updated' })));
  open();
  fireEvent.click(await checkAside('INV-3'));
  fireEvent.click(await checkAside('INV-5'));
  expect(note()).toBe('Selected: 4. Can be sent: 2. Can only be marked Do Not Email: 2. “Do not email” marks them all.');
  expect(button('Do not email (4)').disabled).toBe(false);
  fireEvent.click(button('Send letters (2)'));
  expect(screen.getByRole('alertdialog').textContent).toContain('2 letters to 1 customer');
  fireEvent.click(button('Send 2 letters'));
  await screen.findByText('Sent 2 of 2.');
  expect(mocks.sendInvoice.mock.calls.map(([id]) => id)).toEqual(['I1', 'I2']);
  // Отмеченные остались отмеченными: их ещё снимать.
  expect([(await checkAside('INV-3')).checked, (await checkAside('INV-5')).checked]).toEqual([true, true]);
  // Адрес INV-4 лишь скрыт от пользователя: вместе с остальными он не отмечается.
  await waitFor(() => expect(button('Select only those that cannot be sent (2)').disabled).toBe(false));
  fireEvent.click(button('Select only those that cannot be sent (2)'));
  expect((await checkAside('INV-4')).checked).toBe(false);
  fireEvent.click(await checkAside('INV-4'));
  expect(button('Send letters (0)').disabled).toBe(true);
  expect(note()).toContain('Selected: 3. Can be sent: 0.');
  await waitFor(() => expect(button('Do not email (3)').disabled).toBe(false));
  fireEvent.click(button('Do not email (3)'));
  await waitFor(() => expect(mocks.saveRecords).toHaveBeenLastCalledWith('invoice', { records: ['I3', 'I4', 'I5'].map((id) => ({ id, skip_email: true })) }));
});

test('after “only those” nothing new is marked until everything is chosen', async () => {
  mocks.saveRecords.mockResolvedValue([{ id: 'I9', action: 'updated' }]);
  mocks.unsentInvoices.mockResolvedValueOnce(list([invoice(1), invoice(2, { to: '' }), invoice(9, { to: '' })]));
  const again = later<UnsentList>();
  mocks.unsentInvoices.mockReturnValueOnce(again.promise);
  open();
  await check('Send INV-1');
  fireEvent.click(button('Select only those that cannot be sent (2)'));
  fireEvent.click(button('Do not email INV-9'));
  await screen.findByText(/is marked Do Not Email and is no longer here/);
  // Список перечитывается: чего ещё нельзя отправить, пока неизвестно.
  expect(button('Select only those that cannot be sent (2)').disabled).toBe(true);
  await again.give(list([invoice(1), invoice(2, { to: '' }), invoice(3)]));
  expect([(await check('Send INV-1')).checked, (await checkAside('INV-2')).checked, (await check('Send INV-3')).checked]).toEqual([false, true, false]);
  expect(button('Send letters (0)').disabled).toBe(true);
  // Свой флажок этого не меняет: новое по-прежнему не отмечается само.
  fireEvent.click(await check('Send INV-1'));
  expect([(await check('Send INV-3')).checked, button('Send letters (1)').disabled]).toEqual([false, false]);
  mocks.unsentInvoices.mockResolvedValueOnce(list([invoice(1), invoice(3), invoice(4)]));
  fireEvent.click(button('Undo'));
  expect([(await check('Send INV-4')).checked, (await check('Send INV-1')).checked]).toEqual([false, true]);
  // Выбрали всё — новое снова отмечается.
  const head = await check('Send every invoice that is neither paid nor cancelled');
  fireEvent.click(head);
  fireEvent.click(head);
  expect(button('Send letters (3)')).toBeTruthy();
});

test('after everything is cleared nothing new is marked, and after one box it is', async () => {
  mocks.saveRecords.mockResolvedValue([{ id: 'I9', action: 'updated' }]);
  const reread = async (invoices: UnsentInvoice[]) => {
    mocks.unsentInvoices.mockResolvedValueOnce(list(invoices));
    fireEvent.click(await screen.findByRole('button', { name: 'Do not email INV-9' }));
  };
  const nine = invoice(9, { to: '' });
  mocks.unsentInvoices.mockResolvedValueOnce(list([invoice(1), invoice(2), nine]));
  open();
  fireEvent.click(await check('Send INV-1'));
  await reread([invoice(1), invoice(2), invoice(3), nine]);
  expect([(await check('Send INV-3')).checked, (await check('Send INV-1')).checked]).toEqual([true, false]);
  await waitFor(() => expect(button('Do not email INV-9').hasAttribute('disabled')).toBe(false));
  fireEvent.click(await check('Send every invoice that is neither paid nor cancelled'));
  await reread([invoice(1), invoice(2), invoice(3), invoice(4), nine]);
  expect((await check('Send INV-4')).checked).toBe(false);
  expect(button('Send letters (0)')).toBeTruthy();
});

test('a mark for Do Not Email never becomes consent to a letter', async () => {
  mocks.saveRecords.mockResolvedValue([{ id: 'I9', action: 'updated' }]);
  const start = [invoice(1), invoice(2, { to: '' }), invoice(3, { to: '' }), invoice(9, { to: '' })];
  mocks.unsentInvoices.mockResolvedValueOnce(list(start));
  open();
  fireEvent.click(await checkAside('INV-2'));
  // Тем временем адреса появились, а у первого счёта пропал.
  mocks.unsentInvoices.mockResolvedValue(list([invoice(1, { to: '' }), invoice(2), invoice(3)]));
  fireEvent.click(button('Do not email INV-9'));
  const [first, second, third] = [await checkAside('INV-1'), await check('Send INV-2'), await check('Send INV-3')];
  expect([first.checked, second.checked, third.checked]).toEqual([false, false, true]);
  await waitFor(() => expect(button('Send letters (1)').disabled).toBe(false));
  // Отметили сами — уже для письма.
  fireEvent.click(second);
  await send(2);
  await screen.findByText('Sent 2 of 2.');
  expect(mocks.sendInvoice.mock.calls.map(([id]) => id)).toEqual(['I2', 'I3']);
});

test('the box in the head clears every mark and gives back only what can be sent', async () => {
  mocks.unsentInvoices.mockResolvedValue(list([invoice(1), invoice(2, { to: '' })]));
  open();
  const head = await check('Send every invoice that is neither paid nor cancelled');
  fireEvent.click(await checkAside('INV-2'));
  fireEvent.click(await check('Send INV-1'));
  expect([head.checked, head.indeterminate, head.disabled]).toEqual([false, true, false]);
  fireEvent.click(head);
  expect(button('Do not email (0)').disabled).toBe(true);
  fireEvent.click(head);
  expect([(await check('Send INV-1')).checked, (await checkAside('INV-2')).checked]).toEqual([true, false]);
  expect(screen.queryByText(/^Selected:/)).toBeNull();
  fireEvent.click(button('Select only those that cannot be sent (1)'));
  expect([(await check('Send INV-1')).checked, (await checkAside('INV-2')).checked]).toEqual([false, true]);
});

test('a mark for a letter whose end is unknown does not turn into Do Not Email', async () => {
  mocks.unsentInvoices.mockResolvedValue(list([invoice(1, { is_paid: true })]));
  mocks.invoiceEmail.mockResolvedValue(draft('I1', { is_paid: true }));
  mocks.sendInvoice.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  open();
  fireEvent.click(await check('Send INV-1'));
  await send(1);
  expect((await checkAside('INV-1')).checked).toBe(false);
});

test('without the right to mark invoices the rest cannot be chosen', async () => {
  mocks.unsentInvoices.mockResolvedValue(list([invoice(1, { to: '' })], { may_skip: false }));
  open();
  expect((await check('Send INV-1')).disabled).toBe(true);
  expect(screen.queryByRole('button', { name: /^Select only/ })).toBeNull();
});

test('why a letter was not sent is said once', async () => {
  mocks.sendInvoice.mockRejectedValueOnce(new ApiError(400, 'mail_failed', 'the invoice was not sent: 550 no such user', null)).mockRejectedValueOnce(new ApiError(409, 'already_emailed', 'see the letters below', null));
  mocks.invoiceEmail.mockImplementation(async (id: string) => draft(id, id === 'I3' ? { is_paid: true } : {}));
  open();
  await send(3);
  await screen.findByText('Sent 0 of 3. 3 letters were not sent.');
  const said = ['INV-1', 'INV-2', 'INV-3'].map((name) => row(name).querySelector('.email-problem')!.parentElement!.firstChild!.textContent);
  expect(said).toEqual([
    'the invoice was not sent: 550 no such user',
    'Another letter has been sent since this page was loaded, or is being sent right now: this one was not sent.',
    'Not sent: This invoice has been paid or cancelled since this page was loaded: look at the row again.',
  ]);
  expect(row('INV-1').textContent!.match(/not sent/gi)).toHaveLength(1);
});

test('more than one batch is marked part by part', async () => {
  mocks.unsentInvoices.mockResolvedValue(list(Array.from({ length: 201 }, (_, n) => invoice(n))));
  mocks.saveRecords.mockImplementation(async (_: string, { records }: { records: { id: string }[] }) => records.map(({ id }) => ({ id, action: 'updated' })));
  open();
  await screen.findByText('INV-1');
  fireEvent.click(screen.getByText('Do not email (201)'));
  await screen.findByText('201 invoices are marked Do Not Email and are no longer here.');
  expect(mocks.saveRecords.mock.calls.map(([, { records }]) => records.length)).toEqual([200, 1]);
});

test('without mail or a part of the invoice there is nothing to press', async () => {
  mocks.unsentInvoices.mockResolvedValue(list([invoice(1)], { from: null, may_skip: false }));
  open();
  await screen.findByText(/Email is not set up yet/);
  expect(button('Send letters (1)').disabled).toBe(true);
  expect(screen.queryByRole('button', { name: /^Do not email/ })).toBeNull();
  cleanup();
  mocks.unsentInvoices.mockResolvedValue(list([invoice(1, { may_send: false })], { is_partial: true }));
  open();
  await screen.findByText(/do not show you all of an invoice/);
  cleanup();
  mocks.unsentInvoices.mockResolvedValue(list([]));
  open();
  await screen.findByText('Every issued invoice is emailed or marked Do Not Email.');
  expect(screen.queryByRole('table')).toBeNull();
});
