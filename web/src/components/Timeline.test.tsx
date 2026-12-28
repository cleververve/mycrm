// @vitest-environment jsdom
// Проводка ленты активностей (docs/activities.md, MC-42): разделы, выполнение, форма, меню, фильтр,
// догрузка. Чистая логика — lib/timeline.test.ts. Сервер подменён на уровне `../api`.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type FieldMeta, type ObjectDescribe, type RecordData, type TimelineInfo, type TimelineRow } from '../api';
import { Timeline } from './Timeline';

const mocks = vi.hoisted(() => ({
  timelineInfo: vi.fn(),
  timeline: vi.fn(),
  describe: vi.fn(),
  names: vi.fn(),
  createRecord: vi.fn(),
  updateRecord: vi.fn(),
  getRecord: vi.fn(),
  deleteRecord: vi.fn(),
  saveTimelineFilter: vi.fn(),
  deleteTimelineFilter: vi.fn(),
}));
// Только то, что лента зовёт; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
vi.mock('../App', () => ({ useObjects: () => ({ objects: [], me: { id: 'U1', name: 'Ann', username: 'ann', is_admin: false, company_currency: 'JPY' }, reload: () => {} }) }));

const field = (name: string, type: FieldMeta['type'], extra: Partial<FieldMeta> = {}) =>
  ({ name, label: name, type, required: false, read_only: false, references: null, picklist_values: null, controlling_field: null, dependencies: null, ...extra }) as FieldMeta;
const TASK = {
  name: 'task',
  label: 'Tasks',
  fields: [
    field('name', 'text', { label: 'Subject', required: true }),
    field('due_date', 'date', { label: 'Due Date' }),
    field('description', 'textarea', { label: 'Description' }),
    field('priority', 'text', { label: 'Priority' }),
    field('budget', 'decimal', { label: 'Budget', scale: 2, money: true }),
    field('status', 'text', { label: 'Status' }),
    field('is_closed', 'checkbox', { read_only: true }),
    field('account_id', 'lookup', { label: 'Account', references: 'account' }),
    field('contact_id', 'lookup', { label: 'Contact', references: 'contact' }),
    field('owner_id', 'lookup', { label: 'Assigned To', references: 'app_user' }),
  ],
} as unknown as ObjectDescribe;

const INFO: TimelineInfo = {
  kinds: [
    { key: 'task', label: 'Task', icon: 'task', object: 'task', date_field: 'due_date', end_field: null, done_field: 'is_closed', done_date_field: null, link_field: 'account_id', create: true, defaults: {}, completion: { status: 'Completed' } },
    { key: 'visit', label: 'Visit', icon: 'pin', object: 'task', date_field: 'due_date', end_field: null, done_field: null, done_date_field: null, link_field: null, create: false, defaults: {}, completion: null },
  ],
  rollup: [{ object: 'contact', field: 'account_id' }],
  default_rollup: [{ object: 'contact', field: 'account_id' }],
  filter: null,
};
const FULL = { read: true, edit: true, delete: true };
const row = (id: string, name: string, more: Record<string, unknown> = {}, at: string | null = null): TimelineRow =>
  ({ kind: 'task', object: 'task', at, record: { id, name, owner_id: 'U1', account_id: 'A1', _access: FULL, ...more } }) as TimelineRow;

const ACCOUNT = { name: 'account', label: 'Accounts', fields: [], child_relationships: [] } as unknown as ObjectDescribe;
const ACME = { id: 'A1', name: 'Acme' } as RecordData;

/** Что отдаёт сервер разделам; `next` — есть ли ещё. */
let server: Record<'upcoming' | 'past', TimelineRow[]>;

const open = async (rollup: { object: string; field: string }[] | null = null, props: Partial<ComponentProps<typeof Timeline>> = {}) => {
  const element = <Timeline block={{ type: 'timeline', label: null, rollup, visibility: null }} describe={ACCOUNT} record={ACME} {...props} />;
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element }])} />);
  await waitFor(() => expect(document.querySelector('[data-section="past"]')).not.toBeNull());
};
const section = (name: string) => document.querySelector<HTMLElement>(`[data-section="${name}"]`)!;
const shown = (name: string) => [...section(name).querySelectorAll('.timeline-name')].map((e) => e.textContent);
const click = (name: string | RegExp, role = 'button') => fireEvent.click(screen.getByRole(role, { name }));
const asked = () => mocks.timeline.mock.calls.map(([, , query]) => query);

beforeEach(() => {
  server = {
    upcoming: [row('T1', 'Tidy', { due_date: '2020-01-01', contact_id: 'C1', description: 'Bring keys' }), row('T2', 'Plan', { contact_id: 'C2', _access: { read: true, edit: false, delete: false } })],
    past: [row('T3', 'Rang', {}, '2026-12-01T08:00:00Z')],
  };
  mocks.timelineInfo.mockResolvedValue(INFO);
  mocks.describe.mockResolvedValue(TASK);
  mocks.names.mockResolvedValue({ C1: { name: 'Lee', object: 'contact' } });
  mocks.timeline.mockImplementation((_o: string, _id: string, query: { section: 'upcoming' | 'past' }) =>
    Promise.resolve({ rows: server[query.section], next: null }),
  );
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('Timeline', () => {
  it('shows what is ahead and history, marks the overdue and never names a record one cannot see', async () => {
    await open();
    expect([shown('upcoming'), shown('past')]).toEqual([['Tidy', 'Plan'], ['Rang']]);
    expect(screen.getByRole('group', { name: 'December 2026' })).toBeTruthy();
    const [tidy, plan] = [...section('upcoming').querySelectorAll('li')];
    expect(tidy?.querySelector('.overdue')).not.toBeNull();
    expect(tidy?.textContent).toContain('You have an overdue task · Lee');
    expect(plan?.textContent).toContain('No due date');
    expect(plan?.textContent).not.toContain('C2');
    // Правка и выполнение — только тому, кто вправе.
    expect(within(plan!).queryByRole('checkbox')).toBeNull();
    expect(within(plan!).queryByRole('button', { name: /^Actions/ })).toBeNull();
    expect(within(section('past')).queryByRole('checkbox')).toBeNull();
    // Кнопка — только у вида, который можно создать.
    expect(screen.getAllByRole('button', { name: /^(New|Log)/ }).map((b) => b.textContent?.trim())).toEqual(['New Task']);
  });

  it('completes a task and reads the timeline again', async () => {
    await open();
    mocks.updateRecord.mockResolvedValue({});
    server = { upcoming: [], past: [row('T1', 'Tidy', {}, '2026-12-24T08:00:00Z')] };
    click('Complete Tidy', 'checkbox');
    await waitFor(() => expect(shown('past')).toEqual(['Tidy']));
    expect(mocks.updateRecord).toHaveBeenCalledWith('task', 'T1', { status: 'Completed' });
    expect(screen.getByRole('status').textContent).toBe('“Tidy” was completed.');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Upcoming/ }));
  });

  it('has nothing to complete in an activity that passes by itself, and lets the next one be completed', async () => {
    server.upcoming.push({ ...row('T4', 'Tour'), kind: 'visit' }, row('T5', 'Pack'));
    await open();
    expect(screen.queryByRole('checkbox', { name: 'Complete Tour' })).toBeNull();
    mocks.updateRecord.mockResolvedValue({});
    // Строка осталась в ленте (её открыли заново): занятой она быть не должна.
    click('Complete Tidy', 'checkbox');
    await waitFor(() => expect(asked()).toHaveLength(4));
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Complete Tidy' }).disabled).toBe(false));
    click('Complete Pack', 'checkbox');
    await waitFor(() => expect(mocks.updateRecord).toHaveBeenLastCalledWith('task', 'T5', { status: 'Completed' }));
    await waitFor(() => expect(asked()).toHaveLength(6));
  });

  it('keeps the task when the server refuses, and says why', async () => {
    await open();
    mocks.updateRecord.mockRejectedValue(new ApiError(400, 'validation_failed', 'Fill in the outcome', null));
    click('Complete Tidy', 'checkbox');
    expect((await screen.findByRole('alert')).textContent).toBe('Fill in the outcome');
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Complete Tidy' }).disabled).toBe(false);
    expect(shown('upcoming')).toEqual(['Tidy', 'Plan']);
  });

  it('adds an activity about this record', async () => {
    await open();
    click('New Task');
    const form = await screen.findByRole('form', { name: 'New Task' });
    expect(document.activeElement).toBe(within(form).getByLabelText(/^Subject/));
    fireEvent.change(within(form).getByLabelText(/^Subject/), { target: { value: 'Call back' } });
    mocks.createRecord.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'Set a priority', 'priority'));
    fireEvent.submit(form);
    // Поле с ошибкой было под «More fields»: теперь его видно.
    expect(await within(form).findByText('Set a priority')).toBeTruthy();
    expect(within(form).getByLabelText('Priority')).toBeTruthy();
    mocks.createRecord.mockResolvedValue({ id: 'T9', name: 'Call back' });
    fireEvent.submit(form);
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
    expect(mocks.createRecord).toHaveBeenLastCalledWith('task', { name: 'Call back', account_id: 'A1', owner_id: 'U1' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'New Task' }));
    await waitFor(() => expect(asked()).toHaveLength(4));
  });

  it('edits and deletes from the menu of a row', async () => {
    await open();
    click('Actions for Tidy');
    click('Edit', 'menuitem');
    const form = await screen.findByRole('form', { name: 'Edit Task' });
    fireEvent.change(within(form).getByLabelText('Due Date'), { target: { value: '2027-01-02' } });
    mocks.updateRecord.mockResolvedValue({ id: 'T1', name: 'Tidy' });
    fireEvent.submit(form);
    await waitFor(() => expect(screen.queryByRole('form')).toBeNull());
    expect(mocks.updateRecord).toHaveBeenCalledWith('task', 'T1', { due_date: '2027-01-02', _seen: expect.anything() });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Actions for Tidy' }));

    click('Actions for Tidy');
    click('Delete', 'menuitem');
    expect(mocks.deleteRecord).not.toHaveBeenCalled();
    server = { ...server, upcoming: [] };
    mocks.deleteRecord.mockResolvedValue(undefined);
    click('Delete');
    // Удаление — не выполнение: флажок занят, но не отмечен.
    const box = screen.getByRole<HTMLInputElement>('checkbox', { name: 'Complete Tidy' });
    expect([box.disabled, box.checked]).toEqual([true, false]);
    await waitFor(() => expect(shown('upcoming')).toEqual([]));
    expect(mocks.deleteRecord).toHaveBeenCalledWith('task', 'T1');
  });

  it('keeps an open edit while the section is folded', async () => {
    await open();
    click('Actions for Tidy');
    click('Edit', 'menuitem');
    const subject = await screen.findByLabelText(/^Subject/);
    fireEvent.change(subject, { target: { value: 'Tidy up' } });
    click(/Upcoming/);
    expect(section('upcoming').hidden).toBe(true);
    click(/Upcoming/);
    expect(screen.getByLabelText<HTMLInputElement>(/^Subject/).value).toBe('Tidy up');
  });

  const editTidy = async () => {
    click('Actions for Tidy');
    click('Edit', 'menuitem');
    fireEvent.change(await screen.findByLabelText(/^Subject/), { target: { value: 'Tidy up' } });
  };
  const subject = () => screen.getByLabelText<HTMLInputElement>(/^Subject/).value;

  it('replaces what another user has saved only after telling about it', async () => {
    await open();
    await editTidy();
    const text = 'Name has changed since you opened it';
    mocks.updateRecord.mockRejectedValueOnce(new ApiError(409, 'record_changed', text, 'name', [{ field: 'name', message: text }]));
    mocks.getRecord.mockResolvedValue({ id: 'T1', name: 'Theirs' });
    fireEvent.submit(screen.getByRole('form'));
    expect(await screen.findByText(text)).toBeTruthy();
    expect(subject()).toBe('Tidy up');
    await waitFor(() => expect(within(screen.getByRole('form')).getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false));
    mocks.updateRecord.mockResolvedValue({ id: 'T1', name: 'Tidy up' });
    fireEvent.submit(screen.getByRole('form'));
    await waitFor(() => expect(mocks.updateRecord).toHaveBeenLastCalledWith('task', 'T1', { name: 'Tidy up', _seen: { name: 'Theirs' } }));
  });

  it('keeps an open edit when its row leaves the timeline or the timeline cannot be read', async () => {
    await open();
    await editTidy();
    server = { upcoming: [], past: [] };
    click('Timeline filters');
    fireEvent.click(screen.getByLabelText('My activities'));
    click('Apply');
    await waitFor(() => expect(shown('past')).toEqual([]));
    expect(subject()).toBe('Tidy up');
    // Фильтр применили с шестерёнки: переехавшая форма фокуса у неё не отнимает.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Timeline filters' }));
    mocks.timeline.mockRejectedValue(new Error('No connection'));
    click('Refresh');
    expect((await screen.findByRole('alert')).textContent).toBe('No connection');
    expect(subject()).toBe('Tidy up');
    // И сохраняется именно введённое.
    mocks.updateRecord.mockResolvedValue({ id: 'T1', name: 'Tidy up' });
    fireEvent.submit(screen.getByRole('form'));
    await waitFor(() => expect(mocks.updateRecord).toHaveBeenCalledWith('task', 'T1', { name: 'Tidy up', _seen: { name: 'Tidy' } }));
  });

  it('does not let the edit of another row replace an open form', async () => {
    await open();
    click('New Task');
    fireEvent.change(await screen.findByLabelText(/^Subject/), { target: { value: 'Call back' } });
    click('Actions for Tidy');
    const edit = screen.getByRole<HTMLButtonElement>('menuitem', { name: 'Edit' });
    expect(edit.disabled).toBe(true);
    fireEvent.click(edit);
    expect(subject()).toBe('Call back');
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Delete' }));
  });

  it('does not drop what was typed on Escape', async () => {
    await open();
    click('New Task');
    fireEvent.keyDown(await screen.findByLabelText(/^Subject/), { key: 'Escape' });
    expect(screen.queryByRole('form')).toBeNull();
    await editTidy();
    fireEvent.keyDown(screen.getByLabelText(/^Subject/), { key: 'Escape' });
    expect(subject()).toBe('Tidy up');
  });

  it('follows a row that an edit has moved, and says when it is out of reach', async () => {
    await open();
    await editTidy();
    server = { upcoming: [], past: [row('T1', 'Tidy up', {}, '2026-12-24T08:00:00Z')] };
    mocks.updateRecord.mockResolvedValue({ id: 'T1', name: 'Tidy up' });
    fireEvent.submit(screen.getByRole('form'));
    await waitFor(() => expect(shown('past')).toEqual(['Tidy up']));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Actions for Tidy up' }));
    expect(screen.getByRole('status').className).toBe('visually-hidden');

    click('New Task');
    await screen.findByLabelText(/^Subject/);
    // Введённое в прежнюю форму в новую не попадает.
    expect(subject()).toBe('');
    fireEvent.change(screen.getByLabelText(/^Subject/), { target: { value: 'Secret' } });
    mocks.createRecord.mockResolvedValue({ id: 'T8', name: 'Secret', _access: { read: false, edit: false, delete: false } });
    fireEvent.submit(screen.getByRole('form'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('“Secret” was saved. It is no longer available to you.'));
    expect(screen.getByRole('status').className).toBe('notice');
  });

  it('asks before deleting: a held Enter does not confirm, Cancel goes back to the menu', async () => {
    await open();
    click('Actions for Tidy');
    click('Delete', 'menuitem');
    const confirm = screen.getByRole('button', { name: 'Delete' });
    expect(fireEvent.keyDown(confirm, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(confirm, { key: 'Enter' })).toBe(true);
    click('Cancel');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Actions for Tidy' }));
    expect(mocks.deleteRecord).not.toHaveBeenCalled();
  });

  it('names the currency of an amount: a task has none of its own, so that of the company', async () => {
    server.upcoming = [row('T9', 'Pay', { budget: 1200 })];
    await open();
    click('Details of Pay');
    expect(screen.getByText('Budget').nextElementSibling!.textContent).toBe('1,200 JPY');
  });

  it('opens rows one by one and all at once', async () => {
    await open();
    click('Details of Tidy');
    expect(screen.getByText('Bring keys')).toBeTruthy();
    click('Expand All');
    expect(document.querySelectorAll('.timeline-details')).toHaveLength(3);
    click('Collapse All');
    expect(document.querySelectorAll('.timeline-details')).toHaveLength(0);
  });

  it('filters for now, or remembers the filter', async () => {
    await open();
    click('Timeline filters');
    const panel = screen.getByRole('dialog');
    fireEvent.click(within(panel).getByLabelText('Last 7 days'));
    fireEvent.click(within(panel).getByLabelText('All types'));
    expect(within(panel).getByRole<HTMLButtonElement>('button', { name: 'Apply' }).disabled).toBe(true);
    fireEvent.click(within(panel).getByLabelText('Task'));
    click('Apply');
    await waitFor(() => expect(asked()).toHaveLength(4));
    const filter = { range: 'last_7', mine: false, kinds: ['task'], sort: 'newest' };
    expect(asked()[3].filter).toEqual(filter);
    expect(mocks.saveTimelineFilter).not.toHaveBeenCalled();
    expect(screen.getByText('Filters: Last 7 days • All activities • Task')).toBeTruthy();

    click('Timeline filters');
    mocks.saveTimelineFilter.mockResolvedValue(filter);
    click('Apply & Save');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mocks.saveTimelineFilter).toHaveBeenCalledWith('account', filter);

    click('Timeline filters');
    mocks.deleteTimelineFilter.mockResolvedValue(undefined);
    click('Restore Defaults');
    await screen.findByText('Filters: All time • All activities • All types');
    expect(mocks.deleteTimelineFilter).toHaveBeenCalledWith('account');
  });

  it('starts from the remembered filter and offers to show everything', async () => {
    mocks.timelineInfo.mockResolvedValue({ ...INFO, filter: { range: 'all', mine: true, kinds: null, sort: 'oldest' } });
    await open([]);
    expect(asked()[0]).toMatchObject({ filter: { mine: true, sort: 'oldest' }, rollup: [] });
    cleanup();
    // Фильтр по «Apply» — до ухода со страницы: он важнее сохранённого, и карточка о нём знает.
    mocks.timeline.mockClear();
    const applied = { range: 'last_7' as const, mine: true, kinds: null, sort: 'oldest' as const };
    const onApplied = vi.fn();
    await open([], { applied, onApplied });
    expect(asked()[0].filter).toEqual(applied);
    click('Show All Activities');
    expect(onApplied).toHaveBeenCalledWith({ range: 'all', mine: false, kinds: null, sort: 'oldest' });
    await waitFor(() => expect(asked()).toHaveLength(4));
    expect(asked()[3].filter).toEqual({ range: 'all', mine: false, kinds: null, sort: 'oldest' });
  });

  it('loads more of a section, and a refresh keeps as many rows', async () => {
    const page = (from: number, count: number, next: string | null) => ({ rows: Array.from({ length: count }, (_, i) => row(`P${from + i}`, `P${from + i}`, {}, '2026-12-01T08:00:00Z')), next });
    mocks.timeline.mockImplementation((_o: string, _id: string, q: { section: string; after?: string; limit: number }) =>
      Promise.resolve(q.section === 'upcoming' ? { rows: [], next: null } : q.after ? page(20, 5, null) : page(0, Math.min(q.limit, 25), q.limit < 25 ? 'k|P19' : null)),
    );
    await open();
    click('Show more history');
    await waitFor(() => expect(shown('past')).toHaveLength(25));
    expect(asked()[2]).toMatchObject({ section: 'past', after: 'k|P19', limit: 20 });
    expect(screen.queryByRole('button', { name: 'Show more history' })).toBeNull();
    click('Refresh');
    await waitFor(() => expect(asked()).toHaveLength(5));
    expect(asked()[4]).toMatchObject({ section: 'past', limit: 25 });
  });

  it('reads again all that was shown, even when it takes several requests', async () => {
    const rows = Array.from({ length: 150 }, (_, i) => row(`P${i}`, `P${i}`, {}, '2026-12-01T08:00:00Z'));
    mocks.timeline.mockImplementation((_o: string, _id: string, q: { section: string; after?: string; limit: number }) => {
      if (q.section === 'upcoming') return Promise.resolve({ rows: [], next: null });
      const from = Number(q.after ?? 0);
      const to = Math.min(rows.length, from + q.limit);
      return Promise.resolve({ rows: rows.slice(from, to), next: to < rows.length ? String(to) : null });
    });
    await open(null, { rows: 60 });
    // По ролям среди сотни строк jsdom ищет секундами: кнопки берутся напрямую.
    const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button.link')].find((b) => b.textContent === text)!;
    fireEvent.click(button('Show more history'));
    await waitFor(() => expect(shown('past')).toHaveLength(120));
    mocks.timeline.mockClear();
    fireEvent.click(button('Refresh'));
    await waitFor(() => expect(asked()).toHaveLength(3));
    await waitFor(() => expect(button('Refresh').disabled).toBe(false));
    expect(asked().filter((q) => q.section === 'past').map((q) => q.limit)).toEqual([100, 20]);
    expect(shown('past')).toHaveLength(120);
  });
});
