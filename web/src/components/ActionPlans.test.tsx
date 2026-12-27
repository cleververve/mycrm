// @vitest-environment jsdom
// Проводка планов действий на карточке записи (docs/action-plans.md, MC-45). Сервер подменён на уровне `../api`.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type ActionPlan, type PlanStep, type RecordData, type RecordPlans } from '../api';
import { planDay } from '../lib/actionPlans';
import { localDay } from '../lib/periods';
import { ActionPlans } from './ActionPlans';

const mocks = vi.hoisted(() => ({ recordPlans: vi.fn(), previewPlan: vi.fn(), startPlan: vi.fn(), stopPlan: vi.fn(), retryPlan: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const step = (subject: string, state: PlanStep['state'], extra: Partial<PlanStep> = {}): PlanStep => ({
  task: subject, subject, after: [], repeat: null, required: false, state, number: 0, record_id: null, due_date: null, error: null, ...extra,
});
const plan = (extra: Partial<ActionPlan> = {}): ActionPlan => ({
  id: 'P1',
  label: 'Onboarding',
  status: 'active',
  start_date: '2026-12-24',
  finished_date: null,
  owner: { id: 'U1', name: 'Ann' },
  can_stop: true,
  can_retry: true,
  steps: [
    step('Call', 'open', { record_id: 'T1', due_date: '2027-01-07', repeat: { unit: 'month', every: 1, nth: 1, weekday: 4 } }),
    step('Report', 'waiting', { after: ['Call'] }),
  ],
  ...extra,
});
const TEMPLATES: RecordPlans['templates'] = [
  { id: 'A', label: 'Onboarding', description: 'For new clients', tasks: [{ id: 'c', subject: 'Call', after: [], repeat: null, required: false }, { id: 'r', subject: 'Report', after: ['c'], repeat: null, required: false }] },
  { id: 'B', label: 'Care', description: null, tasks: [{ id: 'v', subject: 'Visit', after: [], repeat: null, required: false }] },
];
const ACME = { id: 'A1', name: 'Acme' } as RecordData;
const changed = vi.fn();
const page = (version = 0) => (
  <MemoryRouter>
    <ActionPlans object="account" record={ACME} version={version} onChanged={changed} />
  </MemoryRouter>
);
const server = (data: Partial<RecordPlans>) => mocks.recordPlans.mockResolvedValue({ can_start: true, templates: TEMPLATES, plans: [], ...data });
const button = (name: string | RegExp) => screen.getByRole('button', { name });

beforeEach(() => {
  server({});
  mocks.previewPlan.mockImplementation(async (_o: string, _id: string, template: string) =>
    template === 'A' ? [{ task: 'c', dates: ['2026-12-28'] }, { task: 'r', dates: [] }] : [{ task: 'v', dates: ['2026-12-31'] }],
  );
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('action plans of a record', () => {
  it('starts a plan from the chosen template', async () => {
    render(page());
    fireEvent.click(await screen.findByRole('button', { name: 'Start action plan' }));
    const form = within(screen.getByRole('form', { name: 'Start action plan' }));
    expect((form.getByRole('button', { name: 'Start' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(form.getByLabelText('Template'), { target: { value: 'B' } });
    await form.findByText(planDay('2026-12-31'));
    fireEvent.change(form.getByLabelText('Template'), { target: { value: 'A' } });
    expect(form.queryByText(planDay('2026-12-31'))).toBeNull();
    await form.findByText(planDay('2026-12-28'));
    form.getByText('When the tasks before it are done');
    form.getByText('For new clients');

    mocks.startPlan.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'the plan was not started', null));
    fireEvent.click(form.getByRole('button', { name: 'Start' }));
    await form.findByText('the plan was not started');
    expect(changed).not.toHaveBeenCalled();
    // Ответ не дошёл: планы перечитываются, форма остаётся.
    mocks.startPlan.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fireEvent.click(form.getByRole('button', { name: 'Start' }));
    await form.findByText(/may be recorded already: the plan/);
    expect(changed).toHaveBeenCalledTimes(1);
    mocks.startPlan.mockRejectedValueOnce(new ApiError(503, 'unavailable', 'try again in a minute', null));
    fireEvent.click(form.getByRole('button', { name: 'Start again' }));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    await form.findByText(/may be recorded already: the plan/);
    changed.mockClear();
    mocks.startPlan.mockResolvedValueOnce(plan());
    fireEvent.click(form.getByRole('button', { name: 'Start again' }));
    await screen.findByText('“Onboarding” was started.');
    expect(mocks.startPlan).toHaveBeenLastCalledWith('account', 'A1', { template_id: 'A', start_date: localDay(new Date()) });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('form')).toBeNull();
    expect(document.activeElement).toBe(button('Start action plan'));
  });

  it('offers the only template at once', async () => {
    server({ templates: TEMPLATES.slice(1) });
    render(page());
    fireEvent.click(await screen.findByRole('button', { name: 'Start action plan' }));
    await screen.findByText(planDay('2026-12-31'));
    fireEvent.click(button('Cancel'));
    expect(document.activeElement).toBe(button('Start action plan'));
  });

  it('shows what is done and what each task waits for', async () => {
    server({ plans: [plan(), plan({ id: 'P2', label: 'Old', status: 'stopped', can_stop: false })] });
    const { rerender } = render(page());
    const shown = within(await screen.findByRole('article', { name: 'Onboarding' }));
    expect(shown.getByRole('link', { name: 'Call' }).getAttribute('href')).toBe('/o/task/T1');
    shown.getByText(`Open · due ${planDay('2027-01-07')}`);
    shown.getByText('Every month on the first Thursday');
    shown.getByText('After Call');
    shown.getByText(/0 of 2 done/);
    screen.getByText('Finished plans (1)');
    expect(screen.queryByRole('button', { name: 'Stop Old' })).toBeNull();
    // Ленту перечитали — планы тоже.
    server({ plans: [plan({ steps: [step('Call', 'done'), step('Report', 'open')] })] });
    rerender(page(1));
    await screen.findByText(/1 of 2 done/);
  });

  it('stops a plan with or without its open tasks', async () => {
    server({ plans: [plan()] });
    render(page());
    fireEvent.click(await screen.findByRole('button', { name: 'Stop Onboarding' }));
    fireEvent.click(button('Cancel'));
    expect(mocks.stopPlan).not.toHaveBeenCalled();
    fireEvent.click(button('Stop Onboarding'));
    fireEvent.click(screen.getByLabelText(/^Move its open tasks to the recycle bin/));
    mocks.stopPlan.mockRejectedValueOnce(new Error('no way'));
    fireEvent.click(button('Stop the plan'));
    await screen.findByText('no way');
    mocks.stopPlan.mockResolvedValueOnce(plan({ status: 'stopped' }));
    fireEvent.click(button('Stop the plan'));
    await screen.findByText('“Onboarding” was stopped.');
    expect(mocks.stopPlan).toHaveBeenLastCalledWith('P1', true);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(document.activeElement?.textContent).toBe('Action plans');
  });

  it('says why a task was not created and tries again', async () => {
    server({ plans: [plan({ steps: [step('Call', 'done'), step('Report', 'failed', { error: 'No reports today' })] })] });
    render(page());
    await screen.findByText('No reports today');
    fireEvent.click(button('Try again'));
    await waitFor(() => expect(mocks.retryPlan).toHaveBeenCalledWith('P1'));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  });

  it('offers to try again only to those who may', async () => {
    server({ plans: [plan({ can_retry: false, steps: [step('Report', 'failed', { error: 'No reports today' })] })] });
    render(page());
    await screen.findByText('No reports today');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('does not take room when there is nothing to start or show', async () => {
    server({ can_start: false, templates: [] });
    const { container } = render(page());
    await waitFor(() => expect(mocks.recordPlans).toHaveBeenCalled());
    await Promise.resolve();
    expect(container.innerHTML).toBe('');
  });
});
