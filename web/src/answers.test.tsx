// @vitest-environment jsdom
// Страницы рисуются по настоящим ответам сервера (MC-90): образцы `tests/answers/*.ts` сверяет с сервером `server/tests/api/answers.rs`,
// а с типами `api.ts` — `tsc`. Подменён только `fetch`: клиент разбирает ответ сам.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import accountBilling from '../../tests/answers/account_billing';
import currentUser from '../../tests/answers/current_user';
import invoiceEmail from '../../tests/answers/invoice_email';
import loginRefused from '../../tests/answers/login_refused';
import objectDescribe from '../../tests/answers/object_describe';
import overdueList from '../../tests/answers/overdue_list';
import quoteCalculation from '../../tests/answers/quote_calculation';
import recordList from '../../tests/answers/record_list';
import recordRefused from '../../tests/answers/record_refused';
import recordSaved from '../../tests/answers/record_saved';
import reportFunnel from '../../tests/answers/report_funnel';
import reportResult from '../../tests/answers/report_result';
import unsentList from '../../tests/answers/unsent_list';
import type { FieldMeta, ObjectInfo, RecordData, Report, ReportDefinition, ReportResult } from './api';
import { AccountBilling } from './components/AccountBilling';
import { InvoiceEmailForm } from './components/InvoiceEmailForm';
import { Login } from './pages/Login';
import { OverduePage } from './pages/OverduePage';
import { QuoteLines } from './pages/QuoteLines';
import { RecordList } from './pages/RecordList';
import { RecordPage } from './pages/RecordPage';
import { ReportPage } from './pages/ReportPage';
import { UnsentPage } from './pages/UnsentPage';
import { testField, testInvoice } from './test/describe';
import { installDomStubs, restoreDomStubs } from './test/dom';

const { objects, me } = vi.hoisted(() => ({ objects: [] as ObjectInfo[], me: {} as { id: string } }));
vi.mock('./App', () => ({ useObjects: () => ({ objects, me, reload: () => {} }) }));

/** Ответы по «метод путь»; без ответа тест назовёт запрос. */
let routes: Record<string, [number, unknown]>;
let unknown: string[];
const asked: { route: string; body: unknown }[] = [];

beforeEach(() => {
  installDomStubs();
  Object.assign(me, currentUser);
  objects.splice(0, objects.length, {
    name: objectDescribe.name, label: objectDescribe.label, key_prefix: 'a00', name_format: null, custom: true, sharing: 'read_write',
    permissions: { read: true, create: true, edit: true, delete: true, view_all: true, modify_all: true },
  });
  routes = { 'POST /names': [200, { names: {} }] };
  unknown = [];
  asked.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const route = `${init.method} ${url.replace(/^\/api|\?.*$/g, '')}`;
    asked.push({ route, body: typeof init.body === 'string' ? JSON.parse(init.body) : null });
    const [status, body] = routes[route] ?? (unknown.push(route), [404, null]);
    return new Response(JSON.stringify(body), { status });
  });
});
afterEach(() => {
  cleanup();
  restoreDomStubs();
  vi.unstubAllGlobals();
  expect(unknown).toEqual([]);
});

const open = (path: string, at: string, element: ReactElement) =>
  render(<RouterProvider router={createMemoryRouter([{ path, element }, { path: '*', element: null }], { initialEntries: [at] })} />);
/** Строка таблицы, в которой стоит этот текст. */
const rowOf = async (text: string) => (await screen.findByText(text)).closest('tr')!.textContent;

it('a quote with groups, a bundle, usage and rules', async () => {
  const id = String(quoteCalculation.quote.id);
  const fields = (row: RecordData) => Object.keys(row).map((name) => ({ name, label: name, type: 'text', read_only: false }) as FieldMeta);
  const describe = (name: string, row: RecordData) => ({ ...objectDescribe, name, label: name, fields: fields(row) });
  routes[`GET /records/quote/${id}`] = [200, { ...quoteCalculation.quote, _access: recordSaved._access }];
  routes[`GET /quotes/${id}/lines`] = [200, quoteCalculation];
  routes['GET /objects/quote'] = [200, describe('quote', quoteCalculation.quote)];
  routes['GET /objects/quote_line'] = [200, describe('quote_line', quoteCalculation.lines[0]!)];
  routes['GET /objects/quote_group'] = [200, describe('quote_group', quoteCalculation.groups[0]!)];
  routes['POST /names'] = [200, { names: { [quoteCalculation.lines[0]!.pricebook_entry_id]: { object: 'pricebook_entry', name: 'Station' } } }];
  open('/o/quote/:id/lines', `/o/quote/${id}/lines`, <QuoteLines />);
  await screen.findByLabelText('Name of the group Year 1');
  const page = document.body.textContent;
  for (const text of ['Screens: choose at least 1', 'consider adding "Dock"', 'COLOR *', 'API calls', '2,591.82 EUR']) expect(page).toContain(text);
  fireEvent.click(screen.getByRole('button', { name: /Configure/ }));
  await screen.findByText(/^Keyboard: nothing to choose/);
});

it('an object with a field of every type: its record and a refusal at each field', async () => {
  const { name } = objectDescribe;
  routes[`GET /objects/${name}`] = [200, objectDescribe];
  routes[`GET /objects/${name}/layout`] = [200, { layout: null }];
  routes[`GET /records/${name}/${recordSaved.id}`] = [200, recordSaved];
  routes[`GET /records/${name}/${recordSaved.id}/flows`] = [200, { buttons: [], runs: [] }];
  routes[`PATCH /records/${name}/${recordSaved.id}`] = [400, recordRefused];
  open('/o/:object/:id', `/o/${name}/${recordSaved.id}`, <RecordPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '9' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect([...document.querySelectorAll('.field-error')].map((e) => e.textContent)).toEqual(['Five at most', 'Too dear']));
});

it('a list of records', async () => {
  const { name } = objectDescribe;
  routes[`GET /objects/${name}`] = [200, objectDescribe];
  routes[`GET /objects/${name}/views`] = [200, { views: [] }];
  routes[`GET /records/${name}`] = [200, recordList];
  open('/o/:object', `/o/${name}`, <RecordList />);
  await screen.findByText(recordList.records[0]!.name);
});

it('a report with rows, and a funnel with a second number', async () => {
  const definition: ReportDefinition = {
    object: 'opportunity', chart: 'bar', measure: { function: 'sum', field: 'amount' }, group: { field: 'stage' }, split: { field: 'close_date', by: 'year' },
    filter: { conditions: [] }, order: 'natural',
  };
  const report: Report = { id: 'R1', label: 'Sales', shared: false, editable: true, object: 'opportunity', available: true, definition, last_modified_date: recordSaved.created_date };
  objects.push({ ...objects[0]!, name: 'opportunity', label: 'Opportunity' });
  const fields = [testField('stage', 'picklist', { label: 'Stage' }), testField('amount', 'decimal', { label: 'Amount', money: true }), testField('close_date', 'date', { label: 'Close Date' })];
  routes['GET /objects/opportunity'] = [200, { ...testInvoice(fields), name: 'opportunity' }];
  const show = async (shown: ReportDefinition, answer: ReportResult) => {
    routes['GET /reports/R1'] = [200, { ...report, definition: shown }];
    routes['POST /reports/run'] = [200, answer];
    open('/reports/:id', '/reports/R1', <ReportPage />);
    const rows = within(await screen.findByRole('table')).getAllByRole('row').map((row) => row.textContent);
    expect(document.body.textContent).toContain('EUR');
    cleanup();
    return rows;
  };
  expect(await show(definition, reportResult)).toEqual([
    'Stage20402041All: Sum of Amount (USD)Records', 'Prospecting1,000.001,050.002,050.003', 'All records2,050.003',
  ]);
  expect(await show({ ...definition, chart: 'funnel', split: null, compare: { function: 'count' } }, reportFunnel)).toEqual([
    'StageSum of Amount (USD)Number of recordsRecords', 'Prospecting2,050.0033', 'All records2,050.0033',
  ]);
});

it('what a client owes, those in debt, and invoices nobody has received', async () => {
  const account = overdueList.accounts[0]!;
  routes[`GET /accounts/${account.id}/billing`] = [200, accountBilling];
  open('/', '/', <AccountBilling id={account.id} version={0} />);
  const billing = (await screen.findByRole('region', { name: 'Billing' })).textContent;
  for (const text of ['Owes 170.00 EUR, 100.00 EUR of it overdue; 30.00 EUR left on credit notes', '150.00 EUR will be invoiced once fulfilled', 'Next invoice: 2/14/2026, 1,000.00 EUR']) {
    expect(billing).toContain(text);
  }
  cleanup();

  routes['GET /overdue'] = [200, overdueList];
  open('/', '/', <OverduePage />);
  expect(await rowOf('Acme')).toContain('100.00');
  cleanup();

  routes['GET /unsent-invoices'] = [200, unsentList];
  open('/', '/', <UnsentPage />);
  expect(await rowOf('INV-000002')).toContain('Acme');
});

it('the letter with an invoice', async () => {
  const invoice = { id: 'I1', name: 'INV-000003' };
  routes['GET /invoices/I1/email'] = [200, invoiceEmail];
  open('/', '/', <InvoiceEmailForm invoice={invoice} onTouched={() => {}} onSent={() => {}} onCancel={() => {}} />);
  await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>('Subject').value).toBe(invoiceEmail.subject));
});

it('signing in', async () => {
  const onSignedIn = vi.fn();
  const signIn = () => {
    fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'root' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  };
  routes['POST /auth/login'] = [401, loginRefused];
  render(<Login onSignedIn={onSignedIn} />);
  signIn();
  expect((await screen.findByRole('alert')).textContent).toContain(loginRefused.error.message);
  routes['POST /auth/login'] = [200, currentUser];
  signIn();
  await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(currentUser));
});
