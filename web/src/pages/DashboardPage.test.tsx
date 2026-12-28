// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type Dashboard, type DashboardInput, type Report, type ReportChart, type ReportResult } from '../api';
import { parseGoal, patiently, queue } from '../lib/dashboards';
import { testField, testInvoice } from '../test/describe';
import { addFrom, closingWarns, installDomStubs, restoreDomStubs } from '../test/dom';
import { DashboardPage } from './DashboardPage';
import { Dashboards } from './Dashboards';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  reports: vi.fn(),
  runReport: vi.fn(),
  dashboards: vi.fn(),
  dashboard: vi.fn(),
  createDashboard: vi.fn(),
  replaceDashboard: vi.fn(),
  deleteDashboard: vi.fn(),
}));
const user = vi.hoisted(() => ({ is_admin: false, currency: null as string | null, company_currency: 'USD' }));

vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const OBJECTS = [{ name: 'invoice', label: 'Invoice' }];
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: user, reload: () => {} }) }));

const report = (id: string, label: string, chart: ReportChart, extra: Partial<Report> = {}): Report => ({
  id,
  label,
  shared: true,
  editable: false,
  object: 'invoice',
  available: true,
  definition: {
    object: 'invoice',
    chart,
    measure: { function: 'sum', field: 'amount' },
    group: chart === 'number' ? null : { field: 'stage' },
    split: null,
    filter: { conditions: [] },
    order: 'natural',
  },
  last_modified_date: '2026-12-01T10:00:00Z',
  ...extra,
});
const STAGES = report('R1', 'Stages', 'bar');
const PLAN = report('R2', 'Plan', 'number');
const MINE = report('R3', 'Mine', 'bar', { shared: false, editable: true });
const RESULT: ReportResult = {
  total: { value: '50', count: 5 },
  rest: null,
  group_count: 1,
  groups: [{ key: 'new', label: 'New', value: '50', count: 5, cells: {} }],
  series: [],
};
const saved = (extra: Partial<Dashboard> = {}): Dashboard => ({
  id: 'D1',
  label: 'Sales',
  shared: false,
  editable: true,
  last_modified_date: '2026-12-01T10:00:00Z',
  items: [
    { report_id: 'R1', report: STAGES, width: 2, goal: null },
    { report_id: 'R2', report: PLAN, width: 1, goal: '200' },
  ],
  ...extra,
});

function open(path: string) {
  const router = createMemoryRouter(
    [
      { path: '/dashboards', element: <Dashboards /> },
      { path: '/dashboards/:id', element: <DashboardPage /> },
      { path: '/reports/:id', element: <p>The report</p> },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const tile = (name: string) => within(screen.getByRole('region', { name }));

beforeEach(() => {
  installDomStubs();
  user.is_admin = false;
  user.currency = null;
  mocks.describe.mockResolvedValue(testInvoice([testField('stage', 'picklist', { label: 'Stage' }), testField('amount', 'decimal', { label: 'Amount', scale: 0, money: true })]));
  mocks.reports.mockResolvedValue([STAGES, PLAN, MINE]);
  mocks.runReport.mockResolvedValue(RESULT);
  mocks.dashboard.mockResolvedValue(saved());
});
afterEach(() => {
  cleanup();
  restoreDomStubs();
  vi.resetAllMocks();
});

describe('DashboardPage', () => {
  it('shows a single number against the sales plan unless the tile has a goal', async () => {
    const planned: Report = { ...PLAN, definition: { ...PLAN.definition!, plan: true } };
    const items = (goal: string | null) => saved({ items: [{ report_id: 'R2', report: planned, width: 1, goal }] });
    mocks.dashboard.mockResolvedValue(items(null));
    mocks.runReport.mockResolvedValue({ ...RESULT, plan: '100.00' });
    open('/dashboards/D1');
    await screen.findByText('50% of the plan 100.00');
    cleanup();
    mocks.dashboard.mockResolvedValue(items('200'));
    open('/dashboards/D1');
    await screen.findByText('25% of the goal 200');
    cleanup();
    mocks.dashboard.mockResolvedValue(items(null));
    mocks.runReport.mockResolvedValue({ ...RESULT, plan: null });
    open('/dashboards/D1');
    await screen.findByText('No sales plan is set for this period.');
  });

  it('shows amounts in the currency of the viewer or of the company, and the goal with them', async () => {
    user.currency = 'EUR';
    mocks.runReport.mockImplementation(async (_: unknown, __: unknown, currency: string | null) => ({
      ...RESULT,
      currency: currency ?? 'EUR',
      company_rate: currency ? '1' : '0.5',
      left_out: [{ currency: 'GBP', count: 2, first_rate: '2026-01-01' }],
    }));
    const router = open('/dashboards/D1');
    await screen.findByText('Sum of Amount (EUR) by Stage');
    await screen.findByText('50% of the goal 100.00');
    expect(tile('Stages').getByRole('status').textContent).toBe('2 records are not included: there is no exchange rate of GBP on their dates, the first one is from 1/1/2026.');
    change('In', 'USD');
    await screen.findByText('Sum of Amount (USD) by Stage');
    await screen.findByText('25% of the goal 200.00');
    expect(document.querySelector('.dashboard-goal')!.textContent).toContain('50.00');
    expect(router.state.location.search).toBe('?currency=USD');
    expect(tile('Stages').getByRole('link', { name: 'Stages' }).getAttribute('href')).toBe('/reports/R1?currency=USD');
    // Правка переживает смену валюты, а уход со страницы всё равно переспрашивает.
    click('Edit');
    change('Name', 'Changed');
    change('In', 'EUR');
    await waitFor(() => expect(router.state.location.search).toBe(''));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('Changed');
    expect(screen.getByText('The goal of an amount is in USD, the company currency.')).toBeTruthy();
  });

  it('offers the currencies of the last calculation, not those of the sign-in', async () => {
    user.currency = 'EUR';
    mocks.runReport.mockResolvedValue({ ...RESULT, currency: 'EUR', own_currency: 'EUR', company_currency: 'GBP' });
    open('/dashboards/D1');
    await screen.findByRole('option', { name: 'GBP, company currency' });
    expect(screen.queryByRole('option', { name: /USD/ })).toBeNull();
  });

  it('says why a goal or a plan is not shown', async () => {
    mocks.runReport.mockResolvedValue({ ...RESULT, currency: 'EUR', company_rate: null });
    open('/dashboards/D1');
    await screen.findByText('The goal is not shown: there is no exchange rate of EUR for today.');
    expect(screen.queryByLabelText('In')).toBeNull();
    cleanup();
    const planned: Report = { ...PLAN, definition: { ...PLAN.definition!, plan: true } };
    mocks.dashboard.mockResolvedValue(saved({ items: [{ report_id: 'R2', report: planned, width: 1, goal: null }] }));
    mocks.runReport.mockResolvedValue({ ...RESULT, currency: 'EUR', plan: null, plans_without_rate: ['2026-01-01'] });
    open('/dashboards/D1');
    await screen.findByText('The sales plan is not shown: there is no exchange rate for it.');
    expect(tile('Plan').getByRole('status').textContent).toMatch(/^The plan is not shown where it covers Jan 2026/);
  });

  it('shows every report, a single number against its goal, and calculates again on demand', async () => {
    open('/dashboards/D1');
    await screen.findByText('Sum of Amount by Stage');
    await screen.findByText('25% of the goal 200');
    expect(tile('Stages').getByRole('link', { name: 'Stages' }).getAttribute('href')).toBe('/reports/R1');
    expect(mocks.describe).toHaveBeenCalledOnce();
    expect(mocks.runReport).toHaveBeenCalledTimes(2);
    // Отчёт тем временем изменили: пересчёт берёт новое определение.
    const changed = { ...STAGES, label: 'Counts', definition: { ...STAGES.definition!, measure: { function: 'count' as const } } };
    mocks.dashboard.mockResolvedValue(saved({ items: [{ report_id: 'R1', report: changed, width: 2, goal: null }] }));
    mocks.runReport.mockClear();
    click('Refresh');
    await screen.findByText('Number of records by Stage');
    // Подпись — по новому определению сразу, расчёт встаёт в очередь следом.
    await waitFor(() => expect(mocks.runReport).toHaveBeenCalledOnce());
    expect(mocks.runReport.mock.calls[0]![0].measure).toEqual({ function: 'count' });
    expect(mocks.describe).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('25% of the goal 200')).toBeNull();
  });

  it('keeps the place of a report the viewer cannot see, and one failure to its own tile', async () => {
    mocks.dashboard.mockResolvedValue(
      saved({
        items: [
          { report_id: 'R9', report: null, width: 1, goal: null },
          { report_id: 'R8', report: { ...STAGES, id: 'R8', label: 'Closed', available: false, definition: null }, width: 1, goal: null },
          { report_id: 'R1', report: STAGES, width: 1, goal: null },
          { report_id: 'R2', report: PLAN, width: 1, goal: null },
        ],
      }),
    );
    mocks.runReport.mockImplementation(async ({ chart }) => {
      if (chart === 'bar') throw new Error('too slow');
      return RESULT;
    });
    open('/dashboards/D1');
    await tile2('Stages', 'too slow');
    await tile2('Plan', '50');
    expect(screen.getAllByText(/do not have access to/)).toHaveLength(2);
    expect(mocks.runReport).toHaveBeenCalledTimes(2);
  });

  it('is changed on the same page', async () => {
    mocks.replaceDashboard.mockImplementation(async (_: string, body: DashboardInput) =>
      saved({ label: body.label, items: body.items.map((i) => ({ ...i, report: [STAGES, PLAN, MINE].find((r) => r.id === i.report_id)! })) }),
    );
    const router = open('/dashboards/D1');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(closingWarns()).toBe(false);
    await screen.findByRole('option', { name: 'Mine (personal)' });
    addFrom(screen.getByLabelText('Add a report'), 'R3');
    click('Move Plan up');
    change('Width of Stages', '3');
    change('Goal of Plan', '1 000,5');
    expect(closingWarns()).toBe(true);
    await waitFor(() => expect(mocks.runReport).toHaveBeenCalledTimes(3));
    click('Delete…');
    void router.navigate('/dashboards');
    await screen.findByRole('alertdialog');
    click('Save');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    // Вопросы, на которые не ответили, сохранение закрывает; прежние плитки заново не считаются.
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Keep' })).toBeNull();
    expect(router.state.location.pathname).toBe('/dashboards/D1');
    click('Cancel');
    expect(mocks.runReport).toHaveBeenCalledTimes(3);
    expect(mocks.replaceDashboard).toHaveBeenCalledWith('D1', {
      label: 'Sales',
      shared: false,
      items: [
        { report_id: 'R2', width: 1, goal: '1000.5' },
        { report_id: 'R1', width: 3, goal: null },
        { report_id: 'R3', width: 2, goal: null },
      ],
    });
    expect(closingWarns()).toBe(false);
  });

  it('does not save a goal that is not a number, and forgets it on Cancel', async () => {
    open('/dashboards/D1');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    change('Goal of Plan', 'many');
    click('Save');
    await screen.findByText(/must be a number greater than 0/);
    expect(mocks.replaceDashboard).not.toHaveBeenCalled();
    click('Cancel');
    await screen.findByText('25% of the goal 200');
    expect(closingWarns()).toBe(false);
  });

  it('creates a dashboard, asks before leaving it unsaved', async () => {
    mocks.createDashboard.mockResolvedValue(saved({ id: 'D2' }));
    const router = open('/dashboards/new');
    change('Name', 'Fresh');
    void router.navigate('/dashboards');
    fireEvent.click(await screen.findByRole('button', { name: 'Stay' }));
    await screen.findByRole('option', { name: 'Stages' });
    addFrom(screen.getByLabelText('Add a report'), 'R1');
    mocks.dashboard.mockResolvedValue(saved({ id: 'D2' }));
    click('Save');
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboards/D2'));
    expect(mocks.createDashboard).toHaveBeenCalledWith({ label: 'Fresh', shared: false, items: [{ report_id: 'R1', width: 2, goal: null }] });
    await screen.findByRole('button', { name: 'Edit' });
  });

  it('leaves a new one on Cancel without a question, and is not brought back by a late answer', async () => {
    let answer = (_: Dashboard) => {};
    mocks.createDashboard.mockReturnValue(new Promise<Dashboard>((resolve) => (answer = resolve)));
    mocks.dashboards.mockResolvedValue([]);
    const router = open('/dashboards/new');
    change('Name', 'Fresh');
    click('Save');
    void router.navigate('/dashboards');
    fireEvent.click(await screen.findByRole('button', { name: 'Discard them' }));
    await screen.findByText(/No dashboards yet/);
    answer(saved({ id: 'D2' }));
    await new Promise((r) => setTimeout(r, 20));
    expect(router.state.location.pathname).toBe('/dashboards');
    cleanup();
    const other = open('/dashboards/new');
    change('Name', 'Fresh');
    click('Cancel');
    await screen.findByText(/No dashboards yet/);
    expect(other.state.location.pathname).toBe('/dashboards');
  });

  it('offers only shared reports for a shared dashboard', async () => {
    user.is_admin = true;
    open('/dashboards/new');
    await screen.findByRole('option', { name: 'Mine (personal)' });
    addFrom(screen.getByLabelText('Add a report'), 'R3');
    fireEvent.click(screen.getByLabelText('Everyone sees this dashboard'));
    expect(screen.queryByRole('option', { name: 'Mine (personal)' })).toBeNull();
    expect(screen.getByText(/Personal reports cannot be on it: Mine/)).toBeTruthy();
  });

  it('gives no changes to a viewer of a shared one, and deletes an own one', async () => {
    mocks.dashboard.mockResolvedValue(saved({ shared: true, editable: false }));
    open('/dashboards/D1');
    await screen.findByRole('button', { name: 'Refresh' });
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    cleanup();
    mocks.dashboard.mockResolvedValue(saved());
    mocks.deleteDashboard.mockResolvedValue(undefined);
    mocks.dashboards.mockResolvedValue([]);
    const router = open('/dashboards/D1');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    click('Delete…');
    click('Delete');
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboards'));
    expect(mocks.deleteDashboard).toHaveBeenCalledWith('D1');
  });
});

async function tile2(name: string, text: string) {
  await waitFor(() => expect(tile(name).getByText(text)).toBeTruthy());
}

describe('the queue of calculations', () => {
  it('runs a few at once, skips a cancelled one and goes on after a failure', async () => {
    const run = queue(2);
    const live = new AbortController();
    const gone = new AbortController();
    let now = 0;
    let most = 0;
    const started: number[] = [];
    const task = (n: number) => async () => {
      started.push(n);
      most = Math.max(most, ++now);
      await new Promise((r) => setTimeout(r, 5));
      now -= 1;
      if (n === 0) throw new Error('failed');
      return n;
    };
    const all = Promise.allSettled([0, 1, 2, 3, 4].map((n) => run(task(n), n === 3 ? gone.signal : live.signal)));
    gone.abort();
    const ended = await all;
    expect(ended.map((r) => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'rejected', 'fulfilled']);
    expect([most, started]).toEqual([2, [0, 1, 2, 4]]);
    await expect(run(task(5), live.signal)).resolves.toBe(5);
  });

  it('waits for a place on the server, but not for ever', async () => {
    const busy = new ApiError(400, 'reports_busy', 'busy', null);
    const signal = new AbortController().signal;
    const later = vi.fn().mockRejectedValueOnce(busy).mockResolvedValue(1);
    await expect(patiently(later, signal)).resolves.toBe(1);
    const never = vi.fn().mockRejectedValue(busy);
    await expect(patiently(never, signal)).rejects.toBe(busy);
    const slow = vi.fn().mockRejectedValue(new ApiError(400, 'report_too_slow', 'slow', null));
    await expect(patiently(slow, signal)).rejects.toThrow('slow');
    expect([later, never, slow].map((f) => f.mock.calls.length)).toEqual([2, 3, 1]);
  });

  it('does not guess what a comma means, or take more digits than are kept', () => {
    expect(['50,000', '12,000,000', '1'.repeat(29)].map(parseGoal)).toEqual([undefined, undefined, undefined]);
    expect(['50,5', '0,125', '1'.repeat(28)].map(parseGoal)).toEqual(['50.5', '0.125', '1'.repeat(28)]);
  });

  it('reads a goal as it is typed', () => {
    expect([parseGoal(' 1 000,50 '), parseGoal(''), parseGoal('0'), parseGoal('-5'), parseGoal('1e3')]).toEqual(['1000.50', null, undefined, undefined, undefined]);
  });
});
