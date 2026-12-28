// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ApiError, type RecordData } from '../api';
import { localToday } from '../lib/invoices';
import { BillingSettingsPage } from '../pages/BillingSettingsPage';
import { AccountBilling } from './AccountBilling';
import { InvoiceActions } from './InvoiceActions';
import { InvoiceLines } from './InvoiceLines';
import { useUnsaved } from './LeaveGuard';
import { UnsavedPage } from './UnsavedPage.testing';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  listRecords: vi.fn(),
  createRecord: vi.fn(),
  issueInvoice: vi.fn(),
  deleteRecord: vi.fn(),
  creditInvoice: vi.fn(),
  applyCredit: vi.fn(),
  accountBilling: vi.fn(),
  billingSettings: vi.fn(),
  saveBillingSettings: vi.fn(),
  mailSettings: vi.fn(),
  checkMail: vi.fn(),
  invoiceEmail: vi.fn(),
  sendInvoice: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const invoice = (extra = {}): RecordData => ({
  id: 'I1', name: 'INV-1', kind: 'Invoice', status: 'Issued', account_id: 'A1', currency: 'EUR', total: 100, balance: 60, last_modified_date: '1', ...extra,
});
const line = (id: string, extra = {}) => ({ id, name: id, description: id, quantity: 2, unit_price: 5, amount: 10, is_generated: true, ...extra });
const onChanged = vi.fn(async () => {});
const show = (element: ReactNode, at = '/') => {
  const router = createMemoryRouter([{ path: '/', element: <UnsavedPage>{element}</UnsavedPage> }, { path: '*', element: <p>elsewhere</p> }], { initialEntries: [at] });
  render(<RouterProvider router={router} />);
  return router;
};
const actions = (extra = {}, at = '/') => show(<InvoiceActions invoice={invoice(extra)} canCreate onChanged={onChanged} />, at);
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  const method = { name: 'method', picklist_values: ['Card', 'Credit note'].map((value) => ({ value, label: value, active: true, default: false })) };
  mocks.describe.mockResolvedValue({ permissions: { create: true, delete: true }, fields: [method] });
  mocks.listRecords.mockResolvedValue({ records: [], total: 0 });
  mocks.mailSettings.mockResolvedValue({ configured: false });
  onChanged.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('issues a draft only after a question', async () => {
  mocks.issueInvoice.mockRejectedValueOnce(new ApiError(409, 'invoice_changed', 'recalculated since you opened it', null));
  actions({ status: 'Draft', name: 'DRAFT-1', balance: 0 });
  await screen.findByText(/owes nothing yet/);
  expect(screen.queryByRole('button', { name: /payment/ })).toBeNull();
  click('Issue…');
  expect(mocks.issueInvoice).not.toHaveBeenCalled();
  expect(screen.getByText(/for 100.00 EUR/)).toBeTruthy();
  click('Issue');
  // Пересчитан с тех пор: карточка показывает новый, а выставляют ещё раз.
  expect(await screen.findByText(/recalculated since/)).toBeTruthy();
  expect(onChanged).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Issue' })).toHaveProperty('disabled', false));
  click('Issue');
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
  expect(mocks.issueInvoice).toHaveBeenLastCalledWith('I1', 100);
});

it('records a payment of what is left', async () => {
  actions();
  fireEvent.click(await screen.findByRole('button', { name: 'Record a payment…' }));
  expect(screen.getByLabelText('Amount')).toHaveProperty('value', '60');
  expect(screen.queryByRole('option', { name: 'Credit note' })).toBeNull();
  const unsaved = () => screen.getByTestId('unsaved').textContent;
  expect(unsaved()).toBe('');
  type('Method', 'Card');
  expect(unsaved()).toBe('the payment');
  mocks.createRecord.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'at most 60', 'amount'));
  click('Record');
  expect(await screen.findByText(/at most 60/)).toBeTruthy();
  type('Amount', '20.5');
  click('Record');
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(unsaved()).toBe(''));
  expect(mocks.createRecord).toHaveBeenLastCalledWith('payment', { invoice_id: 'I1', amount: 20.5, paid_on: localToday(), method: 'Card', reference: null });
});

it('asks what a credited invoice was wrong about', async () => {
  mocks.creditInvoice.mockResolvedValue({ id: 'C1' });
  const router = actions({ balance: 0, status: 'Paid' });
  fireEvent.click(await screen.findByRole('button', { name: 'Credit this invoice…' }));
  fireEvent.click(screen.getByLabelText(/Do not invoice it again/));
  type('Reason', ' Goodwill ');
  // Уйти, не дописав, — только подтвердив; к выписанной кредит-ноте переход свой.
  void router.navigate('/elsewhere');
  fireEvent.click(await screen.findByText('Keep editing'));
  await waitFor(() => expect(screen.queryByText('Keep editing')).toBeNull());
  click('Issue the credit note');
  await waitFor(() => expect(router.state.location.pathname).toBe('/o/invoice/C1'));
  expect(mocks.creditInvoice).toHaveBeenCalledWith('I1', { again: false, reason: 'Goodwill' });
  // Прежний счёт, прочитанный заново, встал бы на место новой карточки.
  expect(onChanged).not.toHaveBeenCalled();
  cleanup();
  mocks.listRecords.mockResolvedValue({ records: [invoice({ id: 'C1', name: 'CN-1' })], total: 1 });
  actions({ balance: 0, status: 'Paid' });
  expect(await screen.findByRole('link', { name: 'CN-1' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Credit this invoice…' })).toBeNull();
});

it('applies a credit note and refunds one', async () => {
  mocks.listRecords.mockResolvedValue({ records: [invoice({ id: 'C1', name: 'CN-1', balance: -40 })], total: 1 });
  actions();
  fireEvent.click(await screen.findByRole('button', { name: 'Apply a credit note…' }));
  click('Apply');
  await waitFor(() => expect(mocks.applyCredit).toHaveBeenCalledWith('I1', { credit_note_id: 'C1', amount: null }));
  cleanup();
  actions({ kind: 'Credit note', balance: -40 });
  fireEvent.click(await screen.findByRole('button', { name: 'Record a refund…' }));
  expect(screen.getByLabelText('Amount')).toHaveProperty('value', '-40');
  expect(screen.queryByRole('button', { name: /Credit this/ })).toBeNull();
});

it('adds lines to a draft and deletes only own ones', async () => {
  mocks.listRecords.mockResolvedValue({ records: [line('Seat'), line('Travel', { is_generated: false })], total: 2 });
  show(<InvoiceLines invoice={invoice({ status: 'Draft' })} canEdit onChanged={onChanged} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Delete the line: Travel' }));
  await waitFor(() => expect(mocks.deleteRecord).toHaveBeenCalledWith('invoice_line', 'Travel'));
  expect(screen.queryByRole('button', { name: 'Delete the line: Seat' })).toBeNull();
  await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
  fireEvent.click(await screen.findByRole('button', { name: 'Add a line' }));
  type('Description', 'Discount');
  type('Price', '-5');
  expect(screen.getByTestId('unsaved').textContent).toBe('the new line');
  click('Add');
  await waitFor(() => expect(mocks.createRecord).toHaveBeenCalledWith('invoice_line', { invoice_id: 'I1', description: 'Discount', quantity: 1, unit_price: -5 }));
  cleanup();
  show(<InvoiceLines invoice={invoice()} canEdit onChanged={onChanged} />);
  await screen.findByText('Travel');
  expect(screen.queryByRole('button')).toBeNull();
});

it('asks for the lines without waiting for their description', async () => {
  mocks.describe.mockReturnValue(new Promise(() => {}));
  show(<InvoiceLines invoice={invoice()} canEdit onChanged={onChanged} />);
  await waitFor(() => expect(mocks.listRecords).toHaveBeenCalled());
});

it('keeps a line being added when the lines cannot be read again', async () => {
  mocks.listRecords.mockResolvedValue({ records: [line('Seat')], total: 1 });
  function Host() {
    const [draft, setDraft] = useState(() => invoice({ status: 'Draft' }));
    return (
      <>
        <button type="button" onClick={() => setDraft({ ...draft })}>
          Changed elsewhere
        </button>
        <InvoiceLines invoice={draft} canEdit onChanged={onChanged} />
      </>
    );
  }
  show(<Host />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add a line' }));
  type('Description', 'Discount');
  mocks.listRecords.mockRejectedValue(new Error('no network'));
  click('Changed elsewhere');
  expect(await screen.findByText(/out of date/)).toBeTruthy();
  expect([screen.getByText('Seat').tagName, screen.getByLabelText<HTMLInputElement>('Description').value]).toEqual(['A', 'Discount']);
});

it('says what the account owes, and nothing when invoices are closed', async () => {
  const billing = {
    on_hold: true,
    balances: [{ currency: 'EUR', due: '100.00', overdue: '40.00', credit: '0' }],
    upcoming: [{ date: '2027-01-01', currency: 'EUR', amount: '30.00' }],
    awaiting: [{ currency: 'EUR', amount: '150.00' }],
    may_remind: true,
  };
  mocks.accountBilling.mockResolvedValue(billing);
  show(<AccountBilling id="A1" version="1" />);
  expect((await screen.findByLabelText('Billing')).textContent).toMatch(/on hold.*Owes.*100.*40.*overdue.*150.*once fulfilled.*Next invoice: 1\/1\/2027/);
  expect(screen.getByRole('link', { name: 'Remind of the debt…' }).getAttribute('href')).toBe('/overdue/A1');
  cleanup();
  mocks.accountBilling.mockRejectedValue(new ApiError(403, 'forbidden', 'no', null));
  show(<AccountBilling id="A1" version="1" />);
  await waitFor(() => expect(mocks.accountBilling).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('saves the settings and shows which one is wrong', async () => {
  const settings = { invoice_format: 'INV-{0000}', credit_format: 'CN-{0000}', next_invoice: 5, next_credit: 1, payment_days: 30, time_zone: null, reminder_days: [3, 14, 30] };
  mocks.billingSettings.mockResolvedValue(settings);
  show(<BillingSettingsPage />);
  fireEvent.change(await screen.findByLabelText('Next invoice'), { target: { value: '3' } });
  mocks.saveBillingSettings.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'numbers up to 4 are already used', 'next_invoice'));
  click('Save');
  expect(await screen.findByText(/numbers up to 4/)).toBeTruthy();
  expect(screen.getByLabelText('Next invoice').getAttribute('aria-invalid')).toBe('true');
  type('Next invoice', '9');
  mocks.saveBillingSettings.mockImplementation(async (body: unknown) => body);
  click('Save');
  expect(await screen.findByText('Saved')).toBeTruthy();
  expect(mocks.saveBillingSettings).toHaveBeenLastCalledWith({ ...settings, next_invoice: 9 });
});

it('says how invoices are emailed and checks the mail server', async () => {
  mocks.billingSettings.mockResolvedValue({ invoice_format: '', credit_format: '', next_invoice: 1, next_credit: 1, payment_days: 30, time_zone: null, reminder_days: [3, 14, 30] });
  show(<BillingSettingsPage />);
  await screen.findByText(/^CRM_SMTP_HOST=/);
  expect(screen.queryByRole('button', { name: 'Check the connection' })).toBeNull();
  cleanup();
  mocks.mailSettings.mockResolvedValue({ configured: true, server: 'smtp.us.test:465', user: 'billing', from: 'billing@us.test' });
  show(<BillingSettingsPage />);
  await screen.findByText('Invoices are sent from billing@us.test through smtp.us.test:465, signed in as billing.');
  mocks.checkMail.mockRejectedValueOnce(new ApiError(400, 'mail_failed', 'the mail server cannot be used: 535 bad password', null));
  click('Check the connection');
  await screen.findByText(/535 bad password/);
  mocks.checkMail.mockResolvedValue(undefined);
  click('Check the connection');
  await screen.findByText('The mail server let CRM in.');
});

it('sends an issued invoice by email, and a draft not', async () => {
  actions({ status: 'Draft', balance: 0 });
  await screen.findByRole('button', { name: 'Issue…' });
  expect(screen.queryByRole('button', { name: 'Email…' })).toBeNull();
  cleanup();
  mocks.invoiceEmail.mockResolvedValue({ from: 'us@us.test', to: 'pay@acme.test', subject: 'S', body: 'B', file: 'INV-1.pdf', contacts: [], template: 'T1', template_version: 'v1', templates: [], emails: [] });
  mocks.sendInvoice.mockResolvedValue({ status: 'sent' });
  actions();
  fireEvent.click(await screen.findByRole('button', { name: 'Email…' }));
  fireEvent.change(await screen.findByLabelText('To'), { target: { value: 'a@acme.test' } });
  expect(screen.getByTestId('unsaved').textContent).toBe('the letter');
  click('Send');
  await screen.findByText('The invoice is on its way to the customer.');
  expect(onChanged).toHaveBeenCalled();
});

it('opens the letter by a link, unless the invoice is a draft', async () => {
  mocks.invoiceEmail.mockResolvedValue({ from: 'us@us.test', to: 'pay@acme.test', subject: 'S', body: 'B', file: 'INV-1.pdf', contacts: [], template: 'T1', template_version: 'v1', templates: [], emails: [] });
  actions({ status: 'Draft', balance: 0 }, '/#email');
  await screen.findByRole('button', { name: 'Issue…' });
  cleanup();
  actions({}, '/#email');
  await screen.findByLabelText('To');
});

it('still asks about the other panels when a credit note is issued', async () => {
  mocks.creditInvoice.mockResolvedValue({ id: 'C1' });
  const Other = () => {
    useUnsaved('the activity', true);
    return null;
  };
  const router = show(<><Other /><InvoiceActions invoice={invoice({ balance: 0, status: 'Paid' })} canCreate onChanged={onChanged} /></>);
  fireEvent.click(await screen.findByRole('button', { name: 'Credit this invoice…' }));
  fireEvent.click(screen.getByLabelText(/Do not invoice it again/));
  click('Issue the credit note');
  await screen.findByText('Keep editing');
  expect([router.state.location.pathname, screen.getByTestId('unsaved').textContent]).toEqual(['/', 'the activity']);
});

it('does not offer to repeat a payment until the invoice is read again', async () => {
  mocks.createRecord.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  onChanged.mockRejectedValueOnce(new Error('no network'));
  actions();
  fireEvent.click(await screen.findByRole('button', { name: 'Record a payment…' }));
  type('Amount', '25');
  click('Record');
  // Остаток на экране — прежний: по нему решать нельзя.
  expect(await screen.findByText(/may be out of date/)).toBeTruthy();
  expect(screen.queryByText(/The customer owes/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Record again' })).toHaveProperty('disabled', true);
  click('Try again');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Record again' })).toHaveProperty('disabled', false));
  expect(screen.getByText(/The customer owes 60.00 EUR/)).toBeTruthy();
});

it('says that a payment is recorded even when the invoice cannot be read again', async () => {
  mocks.createRecord.mockResolvedValueOnce({ id: 'P1' });
  onChanged.mockRejectedValueOnce(new Error('no network'));
  actions();
  fireEvent.click(await screen.findByRole('button', { name: 'Record a payment…' }));
  click('Record');
  expect(await screen.findByText('no network')).toBeTruthy();
  expect(screen.getByText('The payment is recorded.').className).toBe('');
  expect(screen.queryByText(/may be recorded already/)).toBeNull();
});

it('does not repeat a payment blindly when the answer is lost', async () => {
  mocks.createRecord.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'more than is left to pay', 'amount'));
  actions();
  fireEvent.click(await screen.findByRole('button', { name: 'Record a payment…' }));
  type('Amount', '25');
  click('Record');
  // Карточка перечитана, набранное на месте, а кнопка называет вещи своими именами.
  expect(await screen.findByText(/may be recorded already: the payment/)).toBeTruthy();
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/The customer owes 60.00 EUR/)).toBeTruthy();
  expect((screen.getByLabelText('Amount') as HTMLInputElement).value).toBe('25');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Record again' })).toHaveProperty('disabled', false));
  click('Record again');
  expect(await screen.findByText('more than is left to pay')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Record' })).toBeTruthy();
});
