import { describe, expect, it } from 'vitest';

import type { ActionPlan, PlanRepeat, PlanStep, PlanTask } from '../api';
import {
  REPEAT_KINDS,
  describeRepeat,
  newPlanTask,
  planDay,
  planProgress,
  previewDates,
  repeatKind,
  repeatsWith,
  stepState,
  taskError,
  templateDraft,
  templateProblem,
  waitsFor,
  withRepeatKind,
  withoutPlanTask,
} from './actionPlans';

const task = (id: string, extra: Partial<PlanTask> = {}): PlanTask => ({ ...newPlanTask([]), id, subject: id, ...extra });
const step = (id: string, state: PlanStep['state'], after: string[] = []): PlanStep => ({
  task: id, subject: id, after, repeat: null, required: false, state, number: 0, record_id: null, due_date: null, error: null,
});

describe('action plans', () => {
  it('puts a repeat into words', () => {
    const cases: [PlanRepeat, string][] = [
      [{ unit: 'month', every: 1, nth: 1, weekday: 4 }, 'Every month on the first Thursday'],
      [{ unit: 'month', every: 3, nth: 'last', weekday: 5, count: 4 }, 'Every 3 months on the last Friday, 4 times'],
      [{ unit: 'month', every: 1, day: 15 }, 'Every month on day 15'],
      [{ unit: 'month', every: 12, day: 'last' }, 'Every 12 months on the last day'],
      [{ unit: 'week', every: 2, weekdays: [1, 7] }, 'Every 2 weeks on Monday, Sunday'],
      [{ unit: 'day', every: 1, count: 1 }, 'Every day, once'],
      [{ unit: 'completion', every: 30 }, '30 days after it is done'],
      [{ unit: 'completion', every: 1 }, '1 day after it is done'],
    ];
    for (const [repeat, text] of cases) expect(describeRepeat(repeat)).toBe(text);
  });

  it('changes the kind of a repeat and keeps how many times', () => {
    for (const { value: kind } of REPEAT_KINDS) {
      const next = withRepeatKind({ unit: 'day', every: 5, count: 3 }, kind);
      expect(repeatKind(next)).toBe(kind);
      if (next) expect(next.count).toBe(3);
    }
    expect(withRepeatKind(null, 'day')).toEqual({ unit: 'day', every: 1 });
  });

  it('follows the order of tasks', () => {
    const weekly: PlanRepeat = { unit: 'week', every: 1, weekdays: [1] };
    const tasks = [task('a', { repeat: weekly }), task('b', { after: ['a'] }), task('c', { after: ['b'], days_from: 'previous' }), task('d')];
    expect(repeatsWith(tasks, tasks[2]!)?.id).toBe('a');
    expect(repeatsWith(tasks, tasks[0]!)).toBeNull();
    expect(repeatsWith(tasks, tasks[3]!)).toBeNull();
    expect(waitsFor(tasks, tasks[2]!, 'a')).toBe(true);
    expect(waitsFor(tasks, tasks[0]!, 'c')).toBe(false);
    // Круг, если он уже есть, обходы не вешает.
    const loop = [task('a', { after: ['b'] }), task('b', { after: ['a'] })];
    expect(repeatsWith(loop, loop[0]!)).toBeNull();
    expect(waitsFor(loop, loop[0]!, 'z')).toBe(false);
    // Удалённую больше не ждут, и срок «от предыдущих» считать не от чего.
    expect(withoutPlanTask(tasks, 'b').map((t) => [t.id, t.after, t.days_from])).toEqual([['a', [], 'start'], ['c', [], 'start'], ['d', [], 'start']]);
    expect(withoutPlanTask([task('b'), task('d'), task('c', { after: ['b', 'd'], days_from: 'previous' })], 'b')[1]).toMatchObject({ after: ['d'], days_from: 'previous' });
  });

  it('gives a new task a free id', () => {
    expect(newPlanTask([]).id).toBe('t1');
    expect(newPlanTask([task('t2')]).id).toBe('t3');
    expect(newPlanTask([task('t1'), task('x')]).id).toBe('t3');
  });

  it('says what is missing before saving', () => {
    const draft = { ...templateDraft(null), label: 'Care' };
    expect(templateProblem({ ...draft, label: ' ' })).toBe('Name the template.');
    expect(templateProblem(draft)).toBe('Task 1: say what to do.');
    const of = (extra: Partial<PlanTask>) => templateProblem({ ...draft, tasks: [task('a'), task('b', extra)] });
    expect(of({})).toBeNull();
    expect(of({ assignee: { kind: 'user', id: '' } })).toBe('Task 2: choose a person.');
    expect(of({ repeat: { unit: 'week', every: 1, weekdays: [] } })).toBe('Task 2: choose a day of the week.');
  });

  it('finds the task that the server refused', () => {
    expect(taskError('tasks.12.repeat')).toEqual({ index: 12, property: 'repeat' });
    expect(taskError('tasks')).toBeNull();
    expect(taskError(null)).toBeNull();
  });

  it('tells how a plan is going', () => {
    const steps = [step('Call', 'done'), step('Visit', 'open'), step('Mail', 'skipped'), step('Report', 'waiting', ['Call', 'Visit']), step('Sum', 'failed')];
    expect(steps.map((s) => stepState(s, steps))).toEqual(['Done', 'Open', 'Skipped', 'After Visit', 'Not created']);
    // Повторяющаяся предыдущая уже выполнена, а план ещё не продвинулся.
    expect(stepState(step('Next', 'waiting', ['Call']), steps)).toBe('Waiting');
    expect(planProgress({ steps } as ActionPlan)).toBe('2 of 5 done');
  });

  it('shows dates without shifting the day', () => {
    expect(planDay('2027-01-07', 'en-US')).toBe('Thu, Jan 7, 2027');
    expect(planDay('?')).toBe('?');
    const every = { repeat: { unit: 'day', every: 1 } as PlanRepeat };
    expect(previewDates({ repeat: null }, ['2027-01-07'], 'en-US')).toBe('Thu, Jan 7, 2027');
    expect(previewDates(every, ['2027-01-07', '2027-01-08'], 'en-US')).toBe('Thu, Jan 7, 2027 · Fri, Jan 8, 2027 · …');
    expect(previewDates({ repeat: { unit: 'day', every: 1, count: 1 } }, ['2027-01-07'], 'en-US')).toBe('Thu, Jan 7, 2027');
    expect(previewDates(every, [])).toBe('When the tasks before it are done');
  });
});
