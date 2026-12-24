// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api';
import type { HomeChartInput, HomeLayout, HomeSection, Report, ReportChart, SavedHome } from '../api';
import { testField, testInvoice } from '../test/describe';
import { closingWarns, installDomStubs, restoreDomStubs } from '../test/dom';
import { HomePage } from './HomePage';
import { HomeSetup } from './HomeSetup';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  reports: vi.fn(),
  runReport: vi.fn(),
  home: vi.fn(),
  homeSetup: vi.fn(),
  app: vi.fn(),
  replaceHome: vi.fn(),
  deleteHome: vi.fn(),
}));
const user = vi.hoisted(() => ({ is_admin: false }));
const objects = vi.hoisted(() => ({
  list: [] as { name: string; label: string }[],
  app: null as { id: string; label: string } | null,
  menu: [] as { path: string }[],
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
vi.mock('../App', () => ({ useObjects: () => ({ objects: objects.list, me: user, app: objects.app, menu: objects.menu, reload: () => {} }) }));
const OBJECTS = [
  { name: 'role', label: 'Role' },
  { name: 'invoice', label: 'Invoice' },
];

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
const LATE = report('R3', 'Late', 'bar');
const MINE = report('R4', 'Mine', 'bar', { shared: false });
const ALL = [STAGES, PLAN, LATE, MINE];
const section = (label: string, charts: Report[], goal: string | null = null): HomeSection => ({
  type: 'section',
  label,
  columns: 2,
  charts: charts.map((r) => ({ report_id: r.id, report: r, goal: r.id === 'R2' ? goal : null })),
});
const PAGE: HomeLayout = {
  template: 'main_side',
  regions: {
    main: [
      section('Now', [PLAN], '200'),
      { type: 'tabs', default: 'late', tabs: [
        { id: 'stages', label: 'By stage', blocks: [section('Stages now', [STAGES])] },
        { id: 'late', label: 'Overdue', blocks: [section('Late now', [LATE])] },
      ] },
    ],
    side: [],
  },
};
const saved = (page: HomeLayout): SavedHome => ({ page, last_modified_by: 'Ann', last_modified_date: '2026-12-01T10:00:00Z' });

function open(path: string) {
  const router = createMemoryRouter(
    [
      { path: '/', element: <HomePage /> },
      { path: '/home/setup', element: <HomeSetup /> },
      { path: '/o/:object', element: <p>The list</p> },
      { path: '/reports', element: <p>The reports</p> },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const calculated = () => mocks.runReport.mock.calls.map(([d]) => d.chart);

beforeEach(() => {
  installDomStubs();
  user.is_admin = false;
  objects.list = OBJECTS;
  objects.app = null;
  objects.menu = [{ path: '/' }, { path: '/o/role' }, { path: '/o/invoice' }];
  mocks.describe.mockResolvedValue(testInvoice([testField('stage', 'picklist', { label: 'Stage' }), testField('amount', 'decimal', { label: 'Amount', scale: 0 })]));
  mocks.reports.mockResolvedValue(ALL);
  mocks.runReport.mockResolvedValue({ total: { value: '50', count: 5 }, rest: null, group_count: 1, groups: [{ key: 'new', label: 'New', value: '50', count: 5, cells: {} }], series: [] });
  mocks.home.mockResolvedValue({ page: PAGE, common: true });
});
afterEach(() => {
  cleanup();
  restoreDomStubs();
  vi.resetAllMocks();
});

describe('HomePage', () => {
  it('shows the charts of the open tab, and the others when their tab is opened', async () => {
    const router = open('/');
    await screen.findByText('25% of the goal 200');
    await screen.findByRole('region', { name: 'Late' });
    await waitFor(() => expect(calculated()).toEqual(['number', 'bar']));
    expect(screen.queryByRole('region', { name: 'Stages' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'By stage' }));
    await screen.findByRole('region', { name: 'Stages' });
    expect(router.state.location.search).toBe('?tab=stages');
    await waitFor(() => expect(mocks.runReport).toHaveBeenCalledTimes(3));
    // Открытое раньше осталось на странице и заново не считается.
    fireEvent.click(screen.getByRole('tab', { name: 'Overdue' }));
    expect(screen.getByRole('region', { name: 'Late' })).toBeTruthy();
    expect(mocks.runReport).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('link', { name: 'Edit page' })).toBeNull();
  });

  it('calculates everything again on demand and offers the setup to an administrator', async () => {
    user.is_admin = true;
    open('/');
    await screen.findByText('25% of the goal 200');
    await waitFor(() => expect(mocks.runReport).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('link', { name: 'Edit page' }).getAttribute('href')).toBe('/home/setup');
    mocks.home.mockResolvedValue({ common: true, page: { template: 'one_column', regions: { main: [section('Now', [PLAN], '100')] } } });
    click('Refresh');
    // Новая цель видна сразу, на прежнем итоге, — расчёт уходит следом.
    await screen.findByText('50% of the goal 100');
    await waitFor(() => expect(mocks.runReport).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole('tab', { name: 'Overdue' })).toBeNull();
  });

  it('opens the tabs named in the address and keeps those of the other sets', async () => {
    const tab = (id: string, r: Report) => ({ id, label: id, blocks: [{ ...section(`About ${id}`, [r]), columns: 3 }] });
    mocks.home.mockResolvedValue({ common: true, page: { template: 'header_two_columns', regions: { header: [], main: [
      { type: 'tabs', default: null, tabs: [tab('a', STAGES), tab('b', LATE)] },
    ], side: [{ type: 'tabs', default: null, tabs: [tab('c', PLAN), tab('d', { ...LATE, id: 'R5', label: 'Fifth' })] }] } } });
    const router = open('/?tab=b,d');
    await screen.findByRole('region', { name: 'Fifth' });
    expect(screen.getByRole('region', { name: 'Late' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Stages' })).toBeNull();
    const grid = screen.getByRole('region', { name: 'About b' }).querySelector<HTMLElement>('.dashboard')!;
    expect(grid.style.getPropertyValue('--columns')).toBe('3');
    expect(document.querySelector('.record-layout')!.className).toContain('split-even');
    fireEvent.click(screen.getByRole('tab', { name: 'a' }));
    expect(decodeURIComponent(router.state.location.search)).toBe('?tab=d,a');
  });

  it('stays on the screen when it cannot be read again', async () => {
    open('/');
    await screen.findByText('25% of the goal 200');
    mocks.home.mockRejectedValueOnce(new Error('No connection'));
    click('Refresh');
    await screen.findByText('No connection');
    expect(screen.getByText('25% of the goal 200')).toBeTruthy();
    click('Refresh');
    await waitFor(() => expect(screen.queryByText('No connection')).toBeNull());
    cleanup();
    mocks.home.mockRejectedValueOnce(new Error('No connection'));
    open('/');
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await screen.findByText('25% of the goal 200');
  });

  it('is the list of the first object while there is no page', async () => {
    mocks.home.mockResolvedValue({ page: null, common: true });
    const router = open('/');
    await screen.findByText('The list');
    expect(router.state.location.pathname).toBe('/o/invoice');
    cleanup();
    // В приложении — первая его вкладка с записями, а нет таких — просто первая.
    objects.list = [...OBJECTS, { name: 'lead', label: 'Lead' }];
    objects.menu = [{ path: '/' }, { path: '/reports' }, { path: '/o/lead' }, { path: '/o/invoice' }];
    expect(open('/').state.location.pathname).toBe('/');
    await screen.findByText('The list');
    cleanup();
    objects.app = { id: 'A1', label: 'Analytics' };
    objects.menu = [{ path: '/' }, { path: '/reports' }];
    const other = open('/');
    await screen.findByText('The reports');
    expect(other.state.location.pathname).toBe('/reports');
    objects.app = null;
    cleanup();
    objects.list = [OBJECTS[0]!];
    open('/');
    await screen.findByText(/do not have access to any records yet/);
  });

  it('is the first tab of an app that has no Home tab', async () => {
    objects.menu = [{ path: '/o/invoice' }, { path: '/reports' }];
    const router = open('/');
    await screen.findByText('The list');
    expect(router.state.location.pathname).toBe('/o/invoice');
    expect(mocks.home).not.toHaveBeenCalled();
  });

  it('belongs to the open app, and an administrator sets up either page', async () => {
    user.is_admin = true;
    objects.app = { id: 'A1', label: 'Sales' };
    mocks.home.mockResolvedValue({ page: PAGE, common: false });
    open('/');
    expect((await screen.findByRole('link', { name: 'Edit page' })).getAttribute('href')).toBe('/home/setup?app=A1');
    expect(mocks.home.mock.calls[0]![0]).toBe('A1');
    expect(screen.queryByRole('link', { name: 'Own page for Sales' })).toBeNull();
    cleanup();
    mocks.home.mockResolvedValue({ page: PAGE, common: true });
    open('/');
    expect((await screen.findByRole('link', { name: 'Edit common page' })).getAttribute('href')).toBe('/home/setup');
    expect(screen.getByRole('link', { name: 'Own page for Sales' }).getAttribute('href')).toBe('/home/setup?app=A1');
  });

  it('tells an administrator how to set it up while there is none', async () => {
    user.is_admin = true;
    objects.app = { id: 'A1', label: 'Sales' };
    mocks.home.mockResolvedValue({ page: null, common: true });
    const router = open('/');
    expect((await screen.findByRole('link', { name: 'Set up the home page' })).getAttribute('href')).toBe('/home/setup?app=A1');
    expect(screen.getByRole('link', { name: 'Reports' }).getAttribute('href')).toBe('/reports');
    expect(router.state.location.pathname).toBe('/');
  });
});

describe('HomeSetup', () => {
  beforeEach(() => {
    mocks.homeSetup.mockResolvedValue(null);
    mocks.replaceHome.mockImplementation(async (_app: string | null, page: HomeLayout<HomeChartInput>) =>
      saved(JSON.parse(JSON.stringify(page), (_, v) => (v?.report_id ? { ...v, report: ALL.find((r) => r.id === v.report_id) } : v))),
    );
  });
  const palette = () => within(screen.getByRole('region', { name: 'Not on the page' }));

  it('puts shared reports on the page with sections, tabs and goals', async () => {
    open('/home/setup');
    await screen.findByText(/There is no common home page yet/);
    expect(palette().queryByText('+ Mine')).toBeNull();
    // Условия видимости — о записи; здесь записи нет.
    expect(screen.queryByRole('button', { name: /^Visibility of/ })).toBeNull();
    click('Add Plan to the page');
    fireEvent.change(screen.getByLabelText('Goal of Plan'), { target: { value: '50,000' } });
    expect(screen.getByText(/Cannot be saved yet: The goal of “Plan” must be a number/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Goal of Plan'), { target: { value: '50 000' } });
    fireEvent.click(screen.getByLabelText('Main and side'));
    click('Add a tab set to Side');
    fireEvent.change(screen.getByLabelText('Tab name'), { target: { value: 'By stage' } });
    expect(screen.getByText(/Cannot be saved yet: Tab “By stage” is empty: add a section to it/)).toBeTruthy();
    click('Add a section to Side › By stage');
    click('Add Stages to the page');
    expect(screen.queryByLabelText('Goal of Stages')).toBeNull();
    fireEvent.change(screen.getByLabelText('Section of Stages'), { target: { value: '1' } });
    click('Save');
    await screen.findByText('The page is saved.');
    expect(mocks.replaceHome).toHaveBeenCalledWith(null, {
      template: 'main_side',
      regions: {
        main: [{ type: 'section', label: 'Overview', columns: 2, charts: [{ report_id: 'R2', goal: '50000' }] }],
        side: [
          { type: 'tabs', default: null, tabs: [
            { id: 'by-stage', label: 'By stage', blocks: [{ type: 'section', label: 'New Section', columns: 2, charts: [{ report_id: 'R1', goal: null }] }] },
          ] },
        ],
      },
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Goal of Plan').value).toBe('50000');
  });

  it('keeps a report that is no longer shared, and brings a goal back with the other changes', async () => {
    mocks.homeSetup.mockResolvedValue(saved({ template: 'one_column', regions: { main: [
      { ...section('Now', [PLAN], '200') },
      { type: 'section', label: 'Rest', columns: 1, charts: [{ report_id: 'R4', report: MINE, goal: null }, { report_id: 'R9', report: null, goal: null }, { report_id: 'R3', report: { ...LATE, available: false, definition: null }, goal: null }] },
    ] } }));
    mocks.reports.mockResolvedValue([STAGES, PLAN, MINE]);
    open('/home/setup');
    await screen.findByText('Unavailable report');
    expect(screen.getAllByText('Personal: not shown')).toHaveLength(2);
    expect(screen.getAllByText('Not available')).toHaveLength(1);
    const goal = () => screen.getByLabelText<HTMLInputElement>('Goal of Plan');
    fireEvent.change(goal(), { target: { value: '300' } });
    click('Discard changes');
    expect(goal().value).toBe('200');
    fireEvent.change(goal(), { target: { value: '300' } });
    click('Save');
    await screen.findByText('The page is saved.');
    const { main } = mocks.replaceHome.mock.calls[0]![1].regions;
    expect(main[0].charts).toEqual([{ report_id: 'R2', goal: '300' }]);
    expect(main[1].charts).toEqual([{ report_id: 'R4', goal: null }, { report_id: 'R9', goal: null }, { report_id: 'R3', goal: null }]);
    click('Remove the page…');
    click('Remove');
    await screen.findByText('The home page is removed.');
    expect(mocks.deleteHome).toHaveBeenCalledOnce();
    expect(palette().getByText('Plan', { exact: false })).toBeTruthy();
  });

  it('says what is saved and what is not', async () => {
    mocks.homeSetup.mockResolvedValue(saved({ template: 'one_column', regions: { main: [section('Now', [PLAN, STAGES], '200')] } }));
    const router = open('/home/setup');
    const goal = () => screen.getByLabelText<HTMLInputElement>('Goal of Plan');
    await screen.findByText(/Customized page/);
    const set = (value: string) => fireEvent.change(goal(), { target: { value } });
    set('abc');
    click('Save');
    await waitFor(() => expect(document.querySelector('.error-banner')).toBeTruthy());
    set('300');
    expect(document.querySelector('.error-banner')).toBeNull();
    // Пока ответа нет, менять нечего: он заменил бы правку.
    let answer: (home: SavedHome) => void = () => {};
    mocks.replaceHome.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    click('Save');
    await waitFor(() => expect(goal().closest('fieldset')!.disabled).toBe(true));
    answer(saved({ template: 'one_column', regions: { main: [section('Now', [PLAN, STAGES], '300')] } }));
    await screen.findByText('The page is saved.');
    set('400');
    expect(screen.queryByText('The page is saved.')).toBeNull();
    expect(screen.getByText('There are unsaved changes.')).toBeTruthy();

    // Отказ называет отчёт по имени.
    mocks.replaceHome.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'a report on the home page is not available', 'R1'));
    click('Save');
    await screen.findByText(/Stages: a report on the home page is not available/);

    await act(() => router.navigate('/o/invoice'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Stay' }));
    expect(goal().value).toBe('400');
    expect(closingWarns()).toBe(true);
    // Цель графика, которого на странице уже нет, — не изменение.
    click('Discard changes');
    click('Add a section to Main');
    click('Remove section New Section');
    expect(screen.queryByText('There are unsaved changes.')).toBeNull();
  });

  it('does not count the goal of a chart taken off the page, nor more than 20 charts', async () => {
    const many = Array.from({ length: 21 }, (_, n) => report(`M${n}`, `Chart ${n}`, 'number'));
    mocks.reports.mockResolvedValue(many);
    open('/home/setup');
    await screen.findByText(/There is no common home page yet/);
    click('Add Chart 0 to the page');
    fireEvent.change(screen.getByLabelText('Goal of Chart 0'), { target: { value: '5' } });
    click('Remove Chart 0 from the page');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
    for (const r of many) click(`Add ${r.label} to the page`);
    expect(screen.getByText(/The page has at most 20 charts/)).toBeTruthy();
    expect(palette().getByText('Every chart is on the page.')).toBeTruthy();
  });

  it('sets up the page of an app apart from the common one', async () => {
    mocks.app.mockResolvedValue({ id: 'A1', label: 'Sales', tabs: [] });
    open('/home/setup?app=A1');
    await screen.findByRole('heading', { name: 'Home page of Sales' });
    expect(screen.getByText(/Nobody will see this page/)).toBeTruthy();
    cleanup();
    mocks.homeSetup.mockClear();
    mocks.app.mockResolvedValue({ id: 'A1', label: 'Sales', tabs: [{ type: 'page', name: 'home' }] });
    open('/home/setup?app=A1');
    await screen.findByRole('heading', { name: 'Home page of Sales' });
    expect(screen.queryByText(/Nobody will see this page/)).toBeNull();
    expect(screen.getByText(/it shows the common one/)).toBeTruthy();
    expect(mocks.homeSetup.mock.calls[0]![0]).toBe('A1');
    click('Add Stages to the page');
    click('Save');
    await screen.findByText('The page is saved.');
    expect(mocks.replaceHome.mock.calls[0]![0]).toBe('A1');
    click('Remove the page…');
    click('Remove');
    await screen.findByText('The home page is removed.');
    expect(mocks.deleteHome).toHaveBeenCalledWith('A1');
  });

  it('says where charts come from when there are no shared reports', async () => {
    mocks.reports.mockResolvedValue([MINE]);
    open('/home/setup');
    await screen.findByText(/There are no shared reports yet/);
  });
});
