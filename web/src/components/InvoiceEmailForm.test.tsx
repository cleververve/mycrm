// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { ApiError, type InvoiceEmail, type InvoiceEmailDraft } from '../api';
import { addFrom } from '../test/dom';
import { InvoiceEmailForm } from './InvoiceEmailForm';

const mocks = vi.hoisted(() => ({ invoiceEmail: vi.fn(), sendInvoice: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const email = (extra: Partial<InvoiceEmail> = {}): InvoiceEmail => ({
  id: 7, status: 'sent', sent_by: 'Ann', created_date: '2026-12-01T10:00:00Z', recipients: ['pay@acme.test'], subject: 'Invoice INV-1', body: 'Hello', error: null, ...extra,
});
const draft = (extra: Partial<InvoiceEmailDraft> = {}): InvoiceEmailDraft => ({
  from: 'Us <billing@us.test>', to: 'pay@acme.test', subject: 'Invoice INV-1', body: 'Hello', is_partial: false, skip_email: false, credited_by: null, credits: null, is_paid: false, file: 'INV-1.pdf', contacts: [{ name: 'Bob', email: 'bob@acme.test' }], templates: [{ id: 'T1', label: 'Standard', is_default: true }], emails: [], ...extra,
});
const onSent = vi.fn();
const onTouched = vi.fn();
const open = () => render(<InvoiceEmailForm invoice={{ id: 'I1' } as never} onTouched={onTouched} onSent={onSent} onCancel={vi.fn()} />);
const to = () => screen.findByLabelText<HTMLInputElement>('To');

beforeEach(() => {
  mocks.invoiceEmail.mockResolvedValue(draft());
  mocks.sendInvoice.mockResolvedValue(email());
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test('the letter CRM prepared is sent as it was corrected', async () => {
  open();
  fireEvent.change(await to(), { target: { value: 'pay@acme.test,' } });
  const contacts = screen.getByLabelText('Add a contact', { selector: 'select' });
  // Выбрали и не добавили: письмо ушло бы без него.
  fireEvent.change(contacts, { target: { value: 'bob@acme.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  expect((contacts as HTMLSelectElement).validationMessage).toBe('Add this contact first, or choose none.');
  expect(mocks.sendInvoice).not.toHaveBeenCalled();
  addFrom(contacts, 'bob@acme.test');
  addFrom(contacts, 'bob@acme.test');
  expect((await to()).value).toBe('pay@acme.test, bob@acme.test');
  fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Dear Bob' } });
  expect(onTouched).toHaveBeenLastCalledWith(true);
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(onSent).toHaveBeenCalled());
  expect(mocks.sendInvoice).toHaveBeenCalledWith('I1', { to: 'pay@acme.test, bob@acme.test', subject: 'Invoice INV-1', body: 'Dear Bob', after: null });
  expect(onTouched).toHaveBeenLastCalledWith(false);
});

test('an invoice that is not to be emailed says so', async () => {
  mocks.invoiceEmail.mockResolvedValue(draft({ skip_email: true }));
  open();
  await to();
  expect(screen.getByText('This invoice is marked Do Not Email.')).toBeTruthy();
});

test('a letter that was refused stays in the form, and the attempt is listed', async () => {
  open();
  fireEvent.change(await to(), { target: { value: 'nobody@acme.test' } });
  mocks.sendInvoice.mockRejectedValue(new ApiError(400, 'mail_failed', 'the invoice was not sent: 550 no such user', null));
  mocks.invoiceEmail.mockResolvedValue(draft({ emails: [email({ id: 9, status: 'failed', error: '550 no such user' }), email()] }));
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await screen.findByText('Not sent: 550 no such user');
  expect(screen.getByRole('alert').textContent).toContain('the invoice was not sent');
  expect((await to()).value).toBe('nobody@acme.test');
  expect(screen.getByText(/^Already sent on .* to pay@acme\.test\.$/)).toBeTruthy();
  // Вторая попытка называет последнее письмо, которое видно.
  fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
  await waitFor(() => expect(mocks.sendInvoice).toHaveBeenLastCalledWith('I1', expect.objectContaining({ after: 9 })));
  expect(onSent).not.toHaveBeenCalled();
});

test('without a mail server the letter is shown but not sent; an account without an address says so', async () => {
  mocks.invoiceEmail.mockResolvedValue(draft({ from: null, to: '' }));
  open();
  await to();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(true);
  expect(screen.getByText(/Email is not set up yet/)).toBeTruthy();
  expect(screen.getByText(/The account has no address for invoices/)).toBeTruthy();
});

test('while a letter is being sent there is no second one', async () => {
  mocks.invoiceEmail.mockResolvedValue(draft({ emails: [email({ status: 'sending' })] }));
  open();
  await screen.findByText(/A letter is being sent right now/);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send again' }).disabled).toBe(true);
  mocks.invoiceEmail.mockResolvedValue(draft({ emails: [email()] }));
  fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send again' }).disabled).toBe(false));
});

test('what is hidden from the sender is said', async () => {
  mocks.invoiceEmail.mockResolvedValue(draft({ to: null, is_partial: true, emails: [email({ subject: null, body: null, recipients: [] })] }));
  open();
  expect((await to()).value).toBe('');
  expect(screen.getByText(/the customer would get it without what is hidden/)).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send again' }).disabled).toBe(true);
  expect(screen.getByText(/You do not see the address/)).toBeTruthy();
  expect(screen.getByText(/^Already sent on [^@]*\.$/)).toBeTruthy();
  expect(screen.getByText(/The text is not shown/)).toBeTruthy();
});

test('an answer that did not arrive sends the reader to the list', async () => {
  mocks.sendInvoice.mockRejectedValue(new TypeError('Failed to fetch'));
  open();
  await to();
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('see below whether the letter was sent'));
  await waitFor(() => expect(mocks.invoiceEmail).toHaveBeenCalledTimes(2));
});

const TEMPLATES = [{ id: 'T1', label: 'Standard', is_default: true }, { id: 'T2', label: 'Short', is_default: false }];
const lettersOfTemplates = () =>
  mocks.invoiceEmail.mockImplementation(async (_id: string, template: string | null) =>
    draft({ templates: TEMPLATES, ...(template === 'T2' && { subject: 'Short INV-1', body: 'In short' }) }));
const subject = () => screen.getByLabelText<HTMLInputElement>('Subject').value;
const text = () => screen.getByLabelText<HTMLTextAreaElement>('Text').value;

test('the chosen template gives the letter and the document', async () => {
  lettersOfTemplates();
  open();
  fireEvent.change(await to(), { target: { value: 'ann@acme.test' } });
  const select = screen.getByLabelText<HTMLSelectElement>('Template');
  expect(select.value).toBe('T1');
  fireEvent.change(select, { target: { value: 'T2' } });
  // Пока письмо прежнего шаблона, его не отправить.
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(true);
  fireEvent.submit(screen.getByRole('form'));
  await waitFor(() => expect([subject(), text(), select.value]).toEqual(['Short INV-1', 'In short', 'T2']));
  expect(mocks.sendInvoice).not.toHaveBeenCalled();
  expect(screen.queryByText(/you corrected stay/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(onSent).toHaveBeenCalled());
  expect(mocks.sendInvoice).toHaveBeenCalledWith('I1', { to: 'ann@acme.test', subject: 'Short INV-1', body: 'In short', after: null, template: 'T2' });
});

test('what was corrected by hand outlives another template until its text is asked for', async () => {
  lettersOfTemplates();
  open();
  await to();
  fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'Dear Bob' } });
  expect(screen.queryByText(/you corrected stay/)).toBeNull();
  fireEvent.change(screen.getByLabelText('Template'), { target: { value: 'T2' } });
  const notice = await screen.findByText(/you corrected stay/);
  expect(notice.closest('[role=status]')).toBeTruthy();
  expect([subject(), text()]).toEqual(['Short INV-1', 'Dear Bob']);
  fireEvent.click(screen.getByRole('button', { name: 'Use the text of the template' }));
  expect([subject(), text()]).toEqual(['Short INV-1', 'In short']);
  expect(screen.queryByText(/you corrected stay/)).toBeNull();
  expect(onTouched).toHaveBeenLastCalledWith(false);
});

test('a template that is gone does not let the letter of the previous one go under its name', async () => {
  lettersOfTemplates();
  open();
  await to();
  mocks.invoiceEmail.mockRejectedValue(new ApiError(404, 'not_found', 'quote template not found', null));
  fireEvent.change(screen.getByLabelText('Template'), { target: { value: 'T2' } });
  await screen.findByText(/quote template not found/);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(true);
  lettersOfTemplates();
  fireEvent.change(screen.getByLabelText('Template'), { target: { value: 'T1' } });
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send' }).disabled).toBe(false));
});

test('one template leaves nothing to choose; the journal names the one a letter went with', async () => {
  mocks.invoiceEmail.mockResolvedValue(draft({ emails: [email({ id: 9, template: 'Short' }), email({ template: null })] }));
  open();
  await to();
  expect(screen.queryByLabelText('Template')).toBeNull();
  expect(screen.getAllByText(/^Template: /).map((line) => line.textContent)).toEqual(['Template: Short']);
});
