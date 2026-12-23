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
const user = vi.hoisted(() => ({ is_admin: false }));

vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const OBJECTS = [
  { name: 'invoice', label: 'Invoice' },
  { name: 'visit', label: 'Visit' },
];
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: user, reload: () => {} }) }));

const FIELDS = [
  testField('stage', 'picklist', { label: 'Stage' }),
  testField('amount', 'decimal', { label: 'Amount' }),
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
    choose('Name', 'Other');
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
});
