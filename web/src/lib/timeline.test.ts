import { describe, expect, it } from 'vitest';

import type { ActivityKind, FieldMeta, ObjectDescribe, RecordData, TimelineInfo, TimelineRow } from '../api';
import {
  DEFAULT_FILTER,
  activityFields,
  byMonth,
  createLabel,
  filterText,
  hidesActivities,
  isOverdue,
  newActivityValues,
  otherRecords,
  requestedChildren,
  rowDate,
  rowFields,
  rowPhrase,
  toggleChild,
  toggleKind,
  withMoreRows,
} from './timeline';

const field = (name: string, type: FieldMeta['type'], extra: Partial<FieldMeta> = {}) =>
  ({ name, label: name, type, required: false, read_only: false, references: null, picklist_values: null, controlling_field: null, dependencies: null, ...extra }) as FieldMeta;

const TASK = {
  name: 'task',
  fields: [
    field('id', 'id', { read_only: true }),
    field('name', 'text', { required: true }),
    field('owner_id', 'lookup', { references: 'app_user', required: true }),
    field('due_date', 'date'),
    field('status', 'picklist', { required: true }),
    field('priority', 'picklist'),
    field('type', 'picklist', { required: true }),
    field('description', 'textarea'),
    field('is_closed', 'checkbox', { read_only: true }),
    field('completed_at', 'datetime'),
    field('visibility', 'picklist', { required: true }),
    field('account_id', 'lookup', { references: 'account' }),
    field('contact_id', 'lookup', { references: 'contact' }),
    field('created_date', 'datetime', { read_only: true }),
  ],
} as unknown as ObjectDescribe;
const EVENT = {
  name: 'event',
  fields: [field('name', 'text'), field('start_at', 'datetime'), field('end_at', 'datetime'), field('account_id', 'lookup', { references: 'account' })],
} as unknown as ObjectDescribe;

const kind = (key: string, extra: Partial<ActivityKind> = {}): ActivityKind => ({
  key,
  label: key.charAt(0).toUpperCase() + key.slice(1),
  icon: key,
  object: 'task',
  date_field: 'due_date',
  end_field: null,
  done_field: 'is_closed',
  done_date_field: 'completed_at',
  link_field: 'account_id',
  create: true,
  defaults: { type: 'Task' },
  completion: { status: 'Completed' },
  ...extra,
});
const task = kind('task');
const call = kind('call', { defaults: { type: 'Call', status: 'Completed' } });
const event = kind('event', { object: 'event', date_field: 'start_at', end_field: 'end_at', done_field: null, done_date_field: null, defaults: {}, completion: null });
const KINDS = [event, call, task];

const row = (record: Record<string, unknown>, at: string | null = null): TimelineRow =>
  ({ kind: 'task', object: 'task', at, record: { id: 'T1', name: 'Tidy', ...record } }) as TimelineRow;

describe('timeline filter', () => {
  it('stores a full choice of types as “all”, so that a new type is shown too', () => {
    expect(toggleKind(DEFAULT_FILTER, KINDS, 'call', false)).toEqual(['event', 'task']);
    expect(toggleKind({ ...DEFAULT_FILTER, kinds: ['event', 'task'] }, KINDS, 'call', true)).toBeNull();
    expect(toggleKind({ ...DEFAULT_FILTER, kinds: ['task'] }, KINDS, 'task', false)).toEqual([]);
  });

  it('is told in words, and an order hides nothing', () => {
    expect(filterText(DEFAULT_FILTER, KINDS)).toBe('All time • All activities • All types');
    const filter = { range: 'last_30', mine: true, kinds: ['task', 'call'], sort: 'oldest' } as const;
    expect(filterText({ ...filter, kinds: [...filter.kinds] }, KINDS)).toBe('Last 30 days • My activities • Call, Task');
    expect(hidesActivities({ ...DEFAULT_FILTER, sort: 'oldest' })).toBe(false);
    expect(hidesActivities({ ...DEFAULT_FILTER, mine: true })).toBe(true);
  });
});

describe('records whose activities are gathered', () => {
  const c = (object: string) => ({ object, field: 'account_id' });
  const info = { kinds: [], rollup: [c('contact'), c('lead'), c('quote')], default_rollup: [c('contact'), c('quote')], filter: null } as TimelineInfo;

  it('start from the standard set', () => {
    expect(toggleChild({ rollup: null }, info, c('lead'), true)).toEqual(info.rollup);
    expect(toggleChild({ rollup: null }, info, c('contact'), false)).toEqual([c('quote')]);
  });

  it('leave out a relationship that is gone: the server would refuse the timeline', () => {
    expect(requestedChildren({ rollup: null }, info)).toBeNull();
    expect(requestedChildren({ rollup: [c('gone'), c('quote')] }, info)).toEqual([c('quote')]);
    expect(requestedChildren({ rollup: [] }, info)).toEqual([]);
  });
});

describe('timeline rows', () => {
  const now = new Date('2026-12-24T10:00:00Z');

  it('are overdue only when there is something to complete and its day is over', () => {
    expect(isOverdue(row({ due_date: '2026-12-23' }), task, TASK, now)).toBe(true);
    expect(isOverdue(row({ due_date: '2026-12-24' }), task, TASK, now)).toBe(false);
    expect(isOverdue(row({ due_date: null }), task, TASK, now)).toBe(false);
    expect(isOverdue(row({ start_at: '2026-12-01T00:00:00Z' }), event, EVENT, now)).toBe(false);
  });

  it('show when an activity is due, and in history when it was done', () => {
    const done = { due_date: '2026-12-30', completed_at: '2026-12-20T08:00:00Z' };
    expect(rowDate(row(done), task, 'upcoming', TASK)).toBe(new Date(2026, 11, 30).toLocaleDateString());
    expect(rowDate(row(done), task, 'past', TASK)).toMatch(/20/);
    expect(rowDate(row({}), task, 'upcoming', TASK)).toBe('No due date');
    expect(rowDate(row({}, '2026-12-02T08:00:00Z'), task, 'past', TASK)).toMatch(/2026/);
  });

  it('say whose activity it is', () => {
    expect(rowPhrase(task, 'upcoming', false, { name: 'Ann', me: false })).toBe('Ann has an upcoming task');
    expect(rowPhrase(task, 'upcoming', true, { name: 'Ann', me: true })).toBe('You have an overdue task');
    expect(rowPhrase(event, 'past', false, { name: 'Ann', me: false })).toBe('Ann had an event');
    expect(rowPhrase(call, 'past', false, null)).toBe('Someone had a call');
  });

  it('name other records, but neither this one nor people', () => {
    expect(otherRecords(row({ account_id: 'A1', contact_id: 'C1', owner_id: 'U1' }), TASK, 'A1')).toEqual(['C1']);
  });

  it('open to the filled fields', () => {
    const record = { description: 'Hi', due_date: null, is_closed: false, created_date: '2026-01-01T00:00:00Z', status: 'New' };
    expect(rowFields(row(record), TASK).map((f) => f.name)).toEqual(['status', 'description']);
  });

  it('are grouped by month in the order they came', () => {
    const rows = ['2026-12-24T00:00:00Z', '2026-12-01T00:00:00Z', '2026-10-05T00:00:00Z', '2025-10-05T00:00:00Z'].map((at) => row({}, at));
    expect(byMonth(rows, 'en-US').map((m) => [m.label, m.rows.length])).toEqual([
      ['December 2026', 2],
      ['October 2026', 1],
      ['October 2025', 1],
    ]);
  });

  it('are not repeated by “Show more”', () => {
    const other = row({ id: 'T2' });
    expect(withMoreRows({ rows: [row({})], next: 'x' }, { rows: [row({}), other], next: null })).toEqual({ rows: [row({}), other], next: null });
  });
});

describe('the short form', () => {
  const names = (k: ActivityKind, record: RecordData | null, d = TASK) => activityFields(k, d, record).main.map((f) => f.name);

  it('is named after what it does', () => {
    expect(KINDS.map(createLabel)).toEqual(['New Event', 'Log a Call', 'New Task']);
    expect(createLabel(kind('email', { defaults: { status: 'Completed' } }))).toBe('Log an Email');
  });

  it('asks when a call was, and when a task is due', () => {
    expect(names(call, null)).toEqual(['name', 'completed_at', 'owner_id', 'description', 'visibility']);
    // Статус обязателен и видом не задан — виден сразу.
    expect(names(task, null)).toEqual(['name', 'due_date', 'owner_id', 'status', 'description', 'visibility']);
    expect(activityFields(call, TASK, null).more.map((f) => f.name)).toContain('type');
  });

  it('of an existing activity shows its status, and the time it was done', () => {
    expect(names(task, { id: 'T1', name: 'x', is_closed: true })).toContain('completed_at');
    expect(names(task, { id: 'T1', name: 'x', is_closed: false })).toEqual(expect.arrayContaining(['due_date', 'status']));
  });

  it('starts with this record, the values of the type and the next hour for a meeting', () => {
    expect(newActivityValues(call, TASK, 'A1')).toEqual({ type: 'Call', status: 'Completed', account_id: 'A1' });
    const late = new Date(2026, 11, 24, 23, 20);
    expect(newActivityValues(event, EVENT, 'A1', late)).toEqual({ start_at: '2026-12-25T00:00', end_at: '2026-12-25T01:00', account_id: 'A1' });
  });
});
