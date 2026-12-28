// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type Report, type ReportDefinition, type ReportResult } from '../api';
import { testField, testInvoice } from '../test/describe';
import { closingWarns, installDomStubs, restoreDomStubs } from '../test/dom';
import { ReportPage } from './ReportPage';
import { Reports } from './Reports';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  names: vi.fn(),
  reports: vi.fn(),
  report: vi.fn(),
  runReport: vi.fn(),
  createReport: vi.fn(),
  replaceReport: vi.fn(),
  deleteReport: vi.fn(),
}));
const user = vi.hoisted(() => ({ is_admin: false, currency: null, company_currency: 'USD' }));

vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const OBJECTS = [
  { name: 'invoice', label: 'Invoice' },
  { name: 'visit', label: 'Visit' },
  { name: 'opportunity', label: 'Opportunity' },
];
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: user, reload: () => {} }) }));

const FIELDS = [
  testField('stage', 'picklist', { label: 'Stage' }),
  testField('amount', 'decimal', { label: 'Amount', money: true }),
  testField('paid', 'checkbox', { label: 'Paid' }),
  testField('due', 'date', { label: 'Due' }),
];
const DEFINITION: ReportDefinition = {
  object: 'invoice',
  chart: 'bar',
  measure: { function: 'sum', field: 'amount' },
  group: { field: 'stage' },
  split: null,
  filter: { conditions: [{ field: 'paid', op: 'eq', value: true }] },
  order: 'natural',
};
const RESULT: ReportResult = {
  total: { value: '15.50', count: 5 },
  rest: null,
  group_count: 2,
  groups: [
    { key: 'new', label: 'New', value: '10.50', count: 3, cells: { 1: { value: '10.50', count: 3 } } },
    { key: 'sent', label: 'Sent', value: '5.00', count: 2, cells: { 1: { value: '5.00', count: 2 } } },
  ],
  series: [],
};
const saved = (extra: Partial<Report> = {}): Report => ({
  id: 'R1',
  label: 'By stage',
  shared: false,
  editable: true,
  object: 'invoice',
  available: true,
  definition: DEFINITION,
  last_modified_date: '2026-12-01T10:00:00Z',
  ...extra,
});

function open(path: string) {
  const router = createMemoryRouter(
    [
      { path: '/reports', element: <Reports /> },
      { path: '/reports/:id', element: <ReportPage /> },
      { path: '/o/:object', element: <p>The list</p> },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}

const choose = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const lastRun = () => mocks.runReport.mock.lastCall![0] as ReportDefinition;

beforeEach(() => {
  installDomStubs();
  user.is_admin = false;
  mocks.describe.mockImplementation(async (name: string) => ({ ...testInvoice(name === 'invoice' ? FIELDS : [testField('kind', 'picklist', { label: 'Kind' })]), name }));
  mocks.names.mockResolvedValue({});
  mocks.runReport.mockResolvedValue(RESULT);
  mocks.report.mockResolvedValue(saved());
});
afterEach(() => {
  cleanup();
  restoreDomStubs();
  vi.resetAllMocks();
});

describe('ReportPage', () => {
  it('shows the numbers of a saved report, each with its records', async () => {
    const router = open('/reports/R1');
    const table = within(await screen.findByRole('table'));
    expect(lastRun()).toEqual(DEFINITION);
    expect(table.getAllByRole('row').map((row) => row.textContent)).toEqual([
      'StageSum of AmountRecords',
      'New10.503',
      'Sent5.002',
      'All records15.505',
    ]);
    expect(screen.getByRole('heading', { name: 'Sum of Amount by Stage' })).toBeTruthy();
    fireEvent.click(table.getByRole('link', { name: 'New' }));
    await screen.findByText('The list');
    expect(router.state.location.pathname).toBe('/o/invoice');
    expect(JSON.parse(new URLSearchParams(router.state.location.search).get('filter')!).conditions).toEqual([
      { field: 'paid', op: 'eq', value: true },
      { field: 'stage', op: 'eq', value: 'new' },
    ]);
  });

  it('names the currency of the plan next to a number that is not money', async () => {
    const deals: ReportDefinition = { ...DEFINITION, object: 'opportunity', group: { field: 'close_date', by: 'quarter' }, filter: { conditions: [] }, plan: true };
    const answer = {
      ...RESULT,
      groups: [{ key: '2027-01-01', label: null, value: '10.50', count: 1, cells: {} }],
      plan: { '2027-01-01': '21.00' },
      plan_currency: 'USD',
    };
    const shown = async (money: boolean) => {
      const fields = [...FIELDS.filter((f) => f.name !== 'amount'), testField('amount', 'decimal', { label: 'Amount', money }), testField('close_date', 'date', { label: 'Close Date' })];
      mocks.describe.mockResolvedValue({ ...testInvoice(fields), name: 'opportunity' });
      mocks.report.mockResolvedValue(saved({ object: 'opportunity', definition: deals }));
      mocks.runReport.mockResolvedValue(money ? { ...answer, currency: 'USD', company_currency: 'USD', own_currency: null } : answer);
      open('/reports/R1');
      const table = await screen.findByRole('table');
      const heads = [...table.querySelectorAll('thead th')].map((th) => th.textContent).join('|');
      cleanup();
      return heads;
    };
    expect(await shown(false)).toBe('Close Date (quarter)|Sum of Amount|Plan (USD)|% of plan|Records');
    expect(await shown(true)).toBe('Close Date (quarter)|Sum of Amount (USD)|Plan|% of plan|Records');
  });

  it('shows as many decimals as the currency of the totals has', async () => {
    const fields = [...FIELDS.filter((f) => f.name !== 'amount'), ...['amount', 'expected'].map((name) => testField(name, 'decimal', { label: name, scale: 2, money: true })), testField('qty', 'decimal', { label: 'qty', scale: 2 }), testField('close_date', 'date')];
    mocks.describe.mockResolvedValue({ ...testInvoice(fields), name: 'opportunity' });
    const yen = { currency: 'JPY', company_currency: 'KWD', own_currency: 'JPY' };
    const rows = async (measure: string, compare: string | null, extra: object) => {
      const definition: ReportDefinition = { ...DEFINITION, object: 'opportunity', measure: { function: 'sum', field: measure }, group: { field: 'close_date', by: 'quarter' }, filter: { conditions: [] }, plan: true, ...(compare ? { compare: { function: 'sum', field: compare } } : {}) };
      mocks.report.mockResolvedValue(saved({ object: 'opportunity', definition }));
      const groups = [{ key: '2027-01-01', label: null, value: '1200.00', compare: '300.50', count: 1, cells: {} }];
      mocks.runReport.mockResolvedValue({ ...RESULT, total: { value: '1200.00', compare: '300.50', count: 1 }, groups, plan: { '2027-01-01': '2400.00' }, ...extra });
      open('/reports/R1');
      const found = within(await screen.findByRole('table')).getAllByRole('row').slice(1).map((row) => [...row.children].slice(1).map((c) => c.textContent));
      cleanup();
      return found;
    };
    expect(await rows('amount', 'expected', { ...yen, plan_currency: 'JPY' })).toEqual([['1,200', '300.5', '2,400', '50%', '1'], ['1,200', '300.5', '', '1']]);
    // Первое число — не деньги: план рядом с ним — в валюте компании.
    expect(await rows('qty', 'amount', { ...yen, plan_currency: 'KWD' })).toEqual([['1,200.00', '300.5', '2,400.000', '50%', '1'], ['1,200.00', '300.5', '', '1']]);
    // На графике — так же.
    mocks.report.mockResolvedValue(saved({ object: 'opportunity', definition: { ...DEFINITION, object: 'opportunity', chart: 'number', group: null, filter: { conditions: [{ field: 'close_date', op: 'eq', value: 'this_quarter' }] }, plan: true } }));
    mocks.runReport.mockResolvedValue({ ...RESULT, ...yen, total: { value: '1200.00', count: 1 }, groups: [], group_count: 0, plan: '2400.00', plan_currency: 'JPY' });
    open('/reports/R1');
    expect(await screen.findByText('1,200')).toBeTruthy();
    expect(screen.getByText('50% of the plan 2,400')).toBeTruthy();
  });

  it('shows a second number and the sales plan next to the first', async () => {
    const deals: ReportDefinition = { ...DEFINITION, object: 'opportunity', group: { field: 'close_date', by: 'quarter' }, filter: { conditions: [] } };
    const fields = [...FIELDS, testField('expected', 'decimal', { label: 'Expected' }), testField('close_date', 'date', { label: 'Close Date' })];
    mocks.describe.mockResolvedValue({ ...testInvoice(fields), name: 'opportunity' });
    mocks.report.mockResolvedValue(saved({ object: 'opportunity', definition: deals }));
    const quarter = (key: string, value: string, compare: string) => ({ key, label: null, value, compare, count: 1, cells: {} });
    mocks.runReport.mockImplementation(async (d: ReportDefinition) => ({
      ...RESULT,
      total: { value: '15.50', compare: '7.00', count: 2 },
      groups: [quarter('2027-01-01', '10.50', '4.00'), quarter('2027-04-01', '5.00', '3.00')],
      ...(d.plan ? { plan: { '2027-01-01': '21.00', '2027-07-01': '9.00' } } : {}),
    }));
    open('/reports/R1');
    await screen.findByRole('table');
    fireEvent.click(screen.getByLabelText('Show the sales plan'));
    const compare = screen.getByLabelText<HTMLSelectElement>('Compare with');
    expect([...compare.options].map((o) => o.text)).toEqual(['— Nothing —', 'Number of records', 'Sum of Expected']);
    fireEvent.change(compare, { target: { value: '1' } });
    await screen.findByRole('columnheader', { name: '% of plan' });
    expect(lastRun()).toEqual({ ...deals, plan: true, compare: { function: 'sum', field: 'expected' } });
    expect(screen.getAllByRole('row').map((row) => [...row.children].map((c) => c.textContent).join('|'))).toEqual([
      'Close Date (quarter)|Sum of Amount|Sum of Expected|Plan|% of plan|Records',
      'Q1 2027|10.50|4.00|21.00|50%|1',
      'Q2 2027|5.00|3.00|–|–|1',
      'Q3 2027|0|0|9.00|0%|0',
      'All records|15.50|7.00||2',
    ]);
    // Разбитому на ряды второе число некуда поставить, а план остаётся.
    choose('Split into series by', 'stage');
    expect(screen.queryByLabelText('Compare with')).toBeNull();
    await waitFor(() => expect(lastRun()).toEqual({ ...deals, plan: true, split: { field: 'stage' } }));
    choose('Records', 'invoice');
    await waitFor(() => expect(screen.queryByLabelText('Show the sales plan')).toBeNull());
  });

  it('says in which currency it is, what is missing, and changes it on demand', async () => {
    user.is_admin = true;
    mocks.runReport.mockImplementation(async (_: unknown, __: unknown, currency: string | null) => ({
      ...RESULT,
      currency: currency ?? 'EUR',
      company_currency: 'USD',
      own_currency: 'EUR',
      converted: true,
      left_out: [{ currency: 'GBP', count: 1, first_rate: null }],
      plans_without_rate: ['2027-02-01'],
    }));
    const router = open('/reports/R1');
    await screen.findByRole('heading', { name: 'Sum of Amount (EUR) by Stage' });
    expect(screen.getByText(/^Each amount is converted at the exchange rate of its date/)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toMatch(/^1 record is not included: there is no exchange rate of GBP on its date\.The plan is not shown where it covers Feb/);
    expect(screen.getByRole('link', { name: 'Enter exchange rates' }).getAttribute('href')).toBe('/currencies');
    const select = screen.getByLabelText<HTMLSelectElement>('In');
    expect([...select.options].map((o) => o.text)).toEqual(['EUR, my currency', 'USD, company currency']);
    choose('Name', 'Changed');
    choose('In', 'USD');
    await screen.findByRole('heading', { name: 'Sum of Amount (USD) by Stage' });
    expect(router.state.location.search).toBe('?currency=USD');
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('lets a wrong currency of the address go', async () => {
    mocks.runReport.mockImplementation(async (_: unknown, __: unknown, currency: string | null) => {
      if (currency) throw new ApiError(400, 'validation_failed', 'there is no currency "XXX"', 'currency');
      return RESULT;
    });
    const router = open('/reports/R1?currency=XXX');
    await screen.findByText(/there is no currency/);
    choose('In', 'USD');
    await screen.findByRole('table');
    expect(router.state.location.search).toBe('');
  });

  it('calculates again after a change and saves it', async () => {
    mocks.replaceReport.mockImplementation(async (_: string, body: object) => saved(body));
    open('/reports/R1');
    await screen.findByRole('table');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(closingWarns()).toBe(false);
    choose('By', 'due');
    choose('By: period', 'quarter');
    await waitFor(() => expect(lastRun().group).toEqual({ field: 'due', by: 'quarter' }));
    expect(closingWarns()).toBe(true);
    click('Save');
    await waitFor(() => expect(mocks.replaceReport).toHaveBeenCalledOnce());
    expect(mocks.replaceReport.mock.calls[0]).toEqual([
      'R1',
      { label: 'By stage', shared: false, definition: { ...DEFINITION, group: { field: 'due', by: 'quarter' } } },
    ]);
    await waitFor(() => expect(closingWarns()).toBe(false));
  });

  it('creates a report and opens its page', async () => {
    mocks.createReport.mockImplementation(async (body: object) => saved({ id: 'R2', ...body }));
    const router = open('/reports/new');
    await screen.findByRole('table');
    expect(lastRun()).toMatchObject({ object: 'invoice', measure: { function: 'count' }, group: { field: 'stage' } });
    choose('Name', ' Mine ');
    click('Save');
    await waitFor(() => expect(router.state.location.pathname).toBe('/reports/R2'));
    expect(mocks.createReport.mock.calls[0]![0]).toMatchObject({ label: 'Mine', shared: false });
  });

  it('starts again with the fields of another object', async () => {
    open('/reports/R1');
    await screen.findByRole('table');
    choose('Records', 'visit');
    await waitFor(() => expect(lastRun()).toMatchObject({ object: 'visit', group: { field: 'kind' }, filter: { conditions: [] } }));
  });

  it('saves a shared report of the administrator as an own one', async () => {
    mocks.report.mockResolvedValue(saved({ shared: true, editable: false }));
    mocks.createReport.mockImplementation(async (body: object) => saved({ id: 'R2', ...body }));
    open('/reports/R1');
    await screen.findByRole('table');
    expect(screen.queryByRole('button', { name: 'Delete…' })).toBeNull();
    expect(screen.queryByLabelText('Everyone sees this report')).toBeNull();
    click('Save as my report');
    await waitFor(() => expect(mocks.createReport).toHaveBeenCalledOnce());
    expect(mocks.createReport.mock.calls[0]![0]).toMatchObject({ label: 'By stage', shared: false });
  });

  it('gives a copy a name of its own', async () => {
    user.is_admin = true;
    mocks.report.mockResolvedValue(saved({ shared: true }));
    mocks.createReport.mockImplementation(async (body: object) => saved({ id: 'R2', ...body }));
    open('/reports/R1');
    await screen.findByRole('table');
    click('Save a copy');
    await waitFor(() => expect(mocks.createReport).toHaveBeenCalledOnce());
    expect(mocks.createReport.mock.calls[0]![0]).toMatchObject({ label: 'By stage (copy)', shared: true });
  });

  it('does not save without an unfinished condition', async () => {
    open('/reports/R1');
    await screen.findByRole('table');
    click('Add condition');
    const row = within(screen.getByRole('group', { name: 'Condition 2' }));
    fireEvent.change(row.getByLabelText('Field'), { target: { value: 'amount' } });
    expect(closingWarns()).toBe(true);
    click('Save');
    await screen.findByText(/Condition 2 has no usable value/);
    expect(mocks.replaceReport).not.toHaveBeenCalled();
  });

  it('keeps the number of groups that cannot be used out of the report', async () => {
    open('/reports/R1');
    await screen.findByRole('table');
    choose('At most, groups', '7');
    await waitFor(() => expect(lastRun().limit).toBe(7));
    choose('At most, groups', '0');
    await screen.findByText('A whole number from 1 to 400.');
    choose('At most, groups', '');
    await waitFor(() => expect('limit' in lastRun()).toBe(false));
  });

  it('shows an error of the calculation and one of the save', async () => {
    mocks.runReport.mockRejectedValue(new ApiError(400, 'report_too_slow', 'the report takes too long', null));
    mocks.replaceReport.mockRejectedValue(new ApiError(409, 'duplicate_value', 'a report named "X" already exists', 'label'));
    open('/reports/R1');
    await screen.findByText(/takes too long/);
    choose('Name', 'X');
    click('Save');
    await screen.findByText(/already exists/);
    expect(screen.getByLabelText('Name').getAttribute('aria-invalid')).toBe('true');
  });

  it('does not open a report on hidden data', async () => {
    const closed = saved({ available: false, definition: null, shared: true, editable: false });
    mocks.report.mockResolvedValue(closed);
    mocks.reports.mockResolvedValue([closed, saved({ id: 'R3', label: 'Open one' })]);
    open('/reports/R1');
    await screen.findByText(/uses data you do not have access to/);
    expect(mocks.runReport).not.toHaveBeenCalled();
    cleanup();
    open('/reports');
    expect(await screen.findByRole('link', { name: 'Open one' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'By stage' })).toBeNull();
  });

  it('deletes a report after a question', async () => {
    mocks.deleteReport.mockResolvedValue(undefined);
    mocks.reports.mockResolvedValue([]);
    const router = open('/reports/R1');
    await screen.findByRole('table');
    click('Delete…');
    expect(mocks.deleteReport).not.toHaveBeenCalled();
    click('Delete');
    await waitFor(() => expect(router.state.location.pathname).toBe('/reports'));
    expect(mocks.deleteReport).toHaveBeenCalledWith('R1');
  });

  it('keeps what was saved when the object is changed and changed back', async () => {
    mocks.replaceReport.mockImplementation(async (_: string, body: object) => saved(body));
    open('/reports/R1');
    await screen.findByRole('table');
    choose('Name', 'Renamed');
    choose('By', 'paid');
    click('Save');
    await waitFor(() => expect(closingWarns()).toBe(false));
    expect(screen.getByRole('heading', { name: 'Renamed' })).toBeTruthy();
    choose('Records', 'visit');
    await waitFor(() => expect(lastRun().object).toBe('visit'));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Renamed');
    choose('Records', 'invoice');
    await waitFor(() => expect(lastRun().object).toBe('invoice'));
    expect(lastRun().group).toEqual({ field: 'paid' });
  });

  it('gives back what was typed for an object when it is chosen again', async () => {
    open('/reports/new');
    await screen.findByLabelText('Chart');
    choose('Records', 'invoice');
    choose('Chart', 'line');
    choose('Records', 'visit');
    await waitFor(() => expect((screen.getByLabelText('Records') as HTMLSelectElement).value).toBe('visit'));
    expect(document.activeElement).toBe(await screen.findByLabelText('Records'));
    expect((screen.getByLabelText('Chart') as HTMLSelectElement).value).not.toBe('line');
    choose('Records', 'invoice');
    await waitFor(() => expect((screen.getByLabelText('Chart') as HTMLSelectElement).value).toBe('line'));
  });

  it('asks before it leaves what was typed for another object, and forgets what was discarded', async () => {
    const router = open('/reports/R1');
    await screen.findByRole('table');
    choose('By', 'paid');
    choose('Records', 'visit');
    await waitFor(() => expect(lastRun().object).toBe('visit'));
    void router.navigate('/reports/new');
    fireEvent.click(await screen.findByRole('button', { name: 'Discard them' }));
    await screen.findByRole('heading', { name: 'New report' });
    choose('Chart', 'line');
    await waitFor(() => expect(lastRun().chart).toBe('line'));
    choose('Records', 'visit');
    await waitFor(() => expect((screen.getByLabelText('Chart') as HTMLSelectElement).value).not.toBe('line'));
    await waitFor(() => expect(lastRun().object).toBe('visit'));
    expect(closingWarns()).toBe(true);
    void router.navigate('/reports/R1');
    fireEvent.click(await screen.findByRole('button', { name: 'Discard them' }));
    await waitFor(() => expect((screen.getByLabelText('Records') as HTMLSelectElement).value).toBe('invoice'));
    await waitFor(() => expect(lastRun().group).toEqual({ field: 'stage' }));
  });

  it('does not take the object chosen in one report to another', async () => {
    mocks.report.mockImplementation(async (id: string) => saved({ id, label: id }));
    const router = open('/reports/R2');
    await screen.findByRole('table');
    choose('Records', 'visit');
    await waitFor(() => expect(lastRun().object).toBe('visit'));
    void router.navigate('/reports/R1');
    fireEvent.click(await screen.findByRole('button', { name: 'Discard them' }));
    await screen.findByRole('heading', { name: 'R1' });
    await waitFor(() => expect(lastRun()).toEqual(DEFINITION));
    expect(closingWarns()).toBe(false);
    // Новый отчёт не начинается с прежнего.
    void router.navigate('/reports/new');
    await screen.findByRole('heading', { name: 'New report' });
    await waitFor(() => expect(lastRun().filter).toEqual({ conditions: [] }));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('');
  });

  it('asks before it leaves unsaved changes, and only then', async () => {
    const router = open('/reports/R1');
    fireEvent.click(within(await screen.findByRole('table')).getByRole('link', { name: 'New' }));
    await screen.findByText('The list');
    await router.navigate(-1);
    await screen.findByRole('table');
    choose('Name', 'Changed');
    fireEvent.click(screen.getByRole('link', { name: 'New' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stay' }));
    expect(router.state.location.pathname).toBe('/reports/R1');
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Changed');
  });

  it('does not take changes while it is saving', async () => {
    mocks.replaceReport.mockReturnValue(new Promise(() => {}));
    open('/reports/R1');
    await screen.findByRole('table');
    choose('Name', 'Changed');
    click('Save');
    await screen.findByRole('button', { name: 'Saving…' });
    expect(screen.getByLabelText('Name').matches(':disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Remove condition 1' }).matches(':disabled')).toBe(true);
  });

  it('lets the owner delete a report on hidden data', async () => {
    mocks.report.mockResolvedValue(saved({ available: false, definition: null }));
    mocks.reports.mockResolvedValue([]);
    mocks.deleteReport.mockResolvedValue(undefined);
    const router = open('/reports/R1');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete this report' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/reports'));
    expect(mocks.deleteReport).toHaveBeenCalledWith('R1');
  });
});
