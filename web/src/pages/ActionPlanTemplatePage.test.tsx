// @vitest-environment jsdom
// Проводка шаблонов планов действий (docs/action-plans.md, MC-45). Сервер подменён на уровне `../api`.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type PlanTemplate, type PlanTemplateInput } from '../api';
import { ActionPlanTemplateList } from '../components/ActionPlanTemplateList';
import { planDay } from '../lib/actionPlans';
import { testField, testInvoice } from '../test/describe';
import { addFrom, closingWarns } from '../test/dom';
import { ActionPlanTemplatePage } from './ActionPlanTemplatePage';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  listRecords: vi.fn(),
  listPlanTemplates: vi.fn(),
  createPlanTemplate: vi.fn(),
  replacePlanTemplate: vi.fn(),
  deletePlanTemplate: vi.fn(),
  previewPlanTemplate: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const PRIORITY = testField('priority', 'picklist', { picklist_values: [{ value: 'High', label: 'Urgent' }] as never });
const template = (extra: Partial<PlanTemplate> = {}): PlanTemplate => ({
  id: 'P1',
  label: 'Care',
  description: null,
  active: true,
  skip_weekends: false,
  running: 2,
  users: { U1: 'Ann' },
  tasks: [
    { id: 'c', subject: 'Call', description: null, priority: 'High', after: [], days: 0, days_from: 'start', assignee: { kind: 'user', id: 'U1' }, required: true, repeat: { unit: 'month', every: 1, nth: 1, weekday: 4 } },
    { id: 'r', subject: 'Report', description: null, priority: null, after: ['c'], days: 2, days_from: 'previous', assignee: { kind: 'record_owner' }, required: false, repeat: null },
  ],
  ...extra,
});

function open(id: string) {
  const router = createMemoryRouter(
    [
      { path: '/setup/:object', element: <ActionPlanTemplateList object="invoice" /> },
      { path: '/setup/:object/action-plans/:id', element: <ActionPlanTemplatePage /> },
    ],
    { initialEntries: [id === '' ? '/setup/invoice' : `/setup/invoice/action-plans/${id}`] },
  );
  render(<RouterProvider router={router} />);
  return router;
}
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const card = (n: number) => within(screen.getByRole('region', { name: `Task ${n}` }));
const choose = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });

beforeEach(() => {
  mocks.describe.mockResolvedValue(testInvoice([PRIORITY]));
  mocks.listPlanTemplates.mockResolvedValue({ available: true, templates: [template()] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('action plan templates', () => {
  it('lists the templates of an object', async () => {
    open('');
    expect((await screen.findByRole('link', { name: 'Care' })).getAttribute('href')).toBe('/setup/invoice/action-plans/P1');
    screen.getByRole('link', { name: 'New action plan template' });
  });

  it('has no section when a task cannot refer to the object', async () => {
    mocks.listPlanTemplates.mockResolvedValue({ available: false, templates: [] });
    open('');
    await waitFor(() => expect(screen.queryByText('Action plans')).toBeNull());
  });

  it('builds a template: order, first Thursday, tasks that repeat together', async () => {
    mocks.createPlanTemplate.mockResolvedValue(template());
    const router = open('new');
    choose(await screen.findByLabelText('Name'), 'Care');
    click('Save');
    await screen.findByText('Task 1: say what to do.');
    expect(mocks.createPlanTemplate).not.toHaveBeenCalled();
    choose(card(1).getByLabelText('Subject'), 'Call');
    choose(card(1).getByLabelText('Repeats'), 'month_nth');
    choose(card(1).getByLabelText('Day of the week'), '4');
    choose(card(1).getByLabelText('How many times'), '12');
    card(1).getByText('Every month on the first Thursday, 12 times');
    expect(card(1).queryByRole('combobox', { name: 'Task that task 1 waits for' })).toBeNull();
    click('Add a task');
    await waitFor(() => expect(document.activeElement).toBe(card(2).getByLabelText('Subject')));
    choose(card(2).getByLabelText('Subject'), 'Report');
    expect(within(card(2).getByLabelText('Counted from')).queryByText('the day the tasks before it are done')).toBeNull();
    addFrom(card(2).getByRole('combobox', { name: 'Task that task 2 waits for' }), 't1');
    card(2).getByText(/Repeats together with “Call”/);
    card(2).getByText('the due date of “Call”');
    expect(card(2).queryByLabelText('Repeats')).toBeNull();
    // Предшественнице ждать её саму нельзя: был бы круг.
    expect(card(1).queryByRole('combobox', { name: 'Task that task 1 waits for' })).toBeNull();
    choose(card(2).getByLabelText('Counted from'), 'previous');
    choose(card(2).getByLabelText('Days'), '2');
    choose(card(2).getByLabelText('Priority'), 'High');
    fireEvent.click(card(2).getByLabelText('Required'));
    click('Save');
    await waitFor(() => expect(router.state.location.pathname).toBe('/setup/invoice/action-plans/P1'));
    expect(mocks.createPlanTemplate).toHaveBeenCalledWith('invoice', {
      label: 'Care',
      description: null,
      active: true,
      skip_weekends: false,
      tasks: [
        { id: 't1', subject: 'Call', description: null, priority: null, after: [], days: 0, days_from: 'start', assignee: { kind: 'record_owner' }, required: false, repeat: { unit: 'month', every: 1, nth: 1, weekday: 4, count: 12 } },
        { id: 't2', subject: 'Report', description: null, priority: 'High', after: ['t1'], days: 2, days_from: 'previous', assignee: { kind: 'record_owner' }, required: true, repeat: null },
      ],
    });
  });

  it('sends a saved template back the way the server accepts it', async () => {
    mocks.replacePlanTemplate.mockImplementation(async (_o: string, _id: string, body: PlanTemplateInput) => template(body));
    open('P1');
    fireEvent.click(await screen.findByLabelText('Skip weekends'));
    expect(closingWarns()).toBe(true);
    click('Save');
    await screen.findByText(/^Saved/);
    const { id: _id, running: _running, users: _users, ...input } = template();
    expect(mocks.replacePlanTemplate).toHaveBeenCalledWith('invoice', 'P1', { ...input, skip_weekends: true });
    expect(closingWarns()).toBe(false);
  });

  it('points at the task the server refused', async () => {
    mocks.replacePlanTemplate.mockRejectedValue(new ApiError(400, 'validation_failed', 'days must be from 0 to 3650', 'tasks.1.days'));
    open('P1');
    fireEvent.click(await screen.findByLabelText('Skip weekends'));
    click('Save');
    await screen.findByText('Task 2: days must be from 0 to 3650');
    expect([1, 2].map((n) => card(n).getByLabelText('Days').getAttribute('aria-invalid'))).toEqual(['false', 'true']);
  });

  it('shows the dates until the tasks change', async () => {
    mocks.previewPlanTemplate.mockResolvedValue([{ task: 'c', dates: ['2027-01-07', '2027-02-04', '2027-03-04'] }, { task: 'r', dates: [] }]);
    open('P1');
    await screen.findByLabelText('Skip weekends');
    click('Preview dates');
    await card(1).findByText(new RegExp(planDay('2027-02-04')));
    card(2).getByText(/When the tasks before it are done/);
    // Стёртое число дописывают, а не получают вместо него единицу.
    const every = card(1).getByLabelText('Every how many months') as HTMLInputElement;
    choose(every, '');
    expect(every.value).toBe('');
    card(1).getByText('Every month on the first Thursday');
    choose(every, '99');
    fireEvent.blur(every);
    // Больше предела — предел, а не «9», набранное по пути к «99».
    expect(every.value).toBe('60');
    choose(every, '2');
    card(1).getByText('Every 2 months on the first Thursday');
    expect(screen.queryByText(/When the tasks before it are done/)).toBeNull();
  });

  it('removes a task and the wait for it', async () => {
    open('P1');
    await screen.findByLabelText('Skip weekends');
    click('Remove task 1');
    expect(screen.queryByRole('region', { name: 'Task 2' })).toBeNull();
    expect((card(1).getByLabelText('Counted from') as HTMLSelectElement).value).toBe('start');
    card(1).getByText(/created as soon as the plan starts/);
    await waitFor(() => expect(document.activeElement?.id).toBe('task-r-subject'));
  });

  it('deletes a template after a question', async () => {
    mocks.deletePlanTemplate.mockResolvedValue(undefined);
    const router = open('P1');
    fireEvent.click(await screen.findByRole('button', { name: 'Delete…' }));
    expect(mocks.deletePlanTemplate).not.toHaveBeenCalled();
    click('Delete');
    await waitFor(() => expect(router.state.location.pathname).toBe('/setup/invoice'));
    expect(mocks.deletePlanTemplate).toHaveBeenCalledWith('invoice', 'P1');
  });
});
