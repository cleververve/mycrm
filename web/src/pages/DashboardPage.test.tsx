// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Dashboard, DashboardInput, Report, ReportChart, ReportResult } from '../api';
import { parseGoal, queue } from '../lib/dashboards';
import { testField, testInvoice } from '../test/describe';
import { closingWarns, installDomStubs, restoreDomStubs } from '../test/dom';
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
const user = vi.hoisted(() => ({ is_admin: false }));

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
  mocks.describe.mockResolvedValue(testInvoice([testField('stage', 'picklist', { label: 'Stage' }), testField('amount', 'decimal', { label: 'Amount', scale: 0 })]));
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
  it('shows every report, a single number against its goal, and calculates again on demand', async () => {
    open('/dashboards/D1');
    await screen.findByText('Sum of Amount by Stage');
    await screen.findByText('25% of the goal 200');
    expect(tile('Stages').getByRole('link', { name: 'Stages' }).getAttribute('href')).toBe('/reports/R1');
    expect(mocks.describe).toHaveBeenCalledOnce();
    expect(mocks.runReport).toHaveBeenCalledTimes(2);
    click('Refresh');
    await waitFor(() => expect(mocks.runReport).toHaveBeenCalledTimes(4));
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
    open('/dashboards/D1');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(closingWarns()).toBe(false);
    await screen.findByRole('option', { name: 'Mine (personal)' });
    change('Add a report', 'R3');
    click('Move Plan up');
    change('Width of Stages', '3');
    change('Goal of Plan', '1 000,5');
    expect(closingWarns()).toBe(true);
    click('Save');
    await screen.findByRole('button', { name: 'Edit' });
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
    change('Add a report', 'R1');
    mocks.dashboard.mockResolvedValue(saved({ id: 'D2' }));
    click('Save');
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboards/D2'));
    expect(mocks.createDashboard).toHaveBeenCalledWith({ label: 'Fresh', shared: false, items: [{ report_id: 'R1', width: 2, goal: null }] });
    await screen.findByRole('button', { name: 'Edit' });
  });

  it('offers only shared reports for a shared dashboard', async () => {
    user.is_admin = true;
    open('/dashboards/new');
    await screen.findByRole('option', { name: 'Mine (personal)' });
    change('Add a report', 'R3');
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

  it('reads a goal as it is typed', () => {
    expect([parseGoal(' 1 000,50 '), parseGoal(''), parseGoal('0'), parseGoal('-5'), parseGoal('1e3')]).toEqual(['1000.50', null, undefined, undefined, undefined]);
  });
});
