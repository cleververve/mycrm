// Планы действий (docs/action-plans.md): слова для повторений и состояний, черновик шаблона.

import type { ActionPlan, PlanAssignee, PlanRepeat, PlanStep, PlanTask, PlanTemplate, PlanTemplateInput } from '../api';
import { locale as shownLocale, t } from './i18n';

export const NEW_TEMPLATE = 'new';
export const MAX_PLAN_TASKS = 100;
export const MAX_AFTER = 10;

export const WEEKDAYS = [t('Monday'), t('Tuesday'), t('Wednesday'), t('Thursday'), t('Friday'), t('Saturday'), t('Sunday')];
export const NTH: { value: number | 'last'; label: string }[] = [
  { value: 1, label: t('first', {}, 'ordinal') },
  { value: 2, label: t('second', {}, 'ordinal') },
  { value: 3, label: t('third', {}, 'ordinal') },
  { value: 4, label: t('fourth', {}, 'ordinal') },
  { value: 'last', label: t('last', {}, 'ordinal') },
];
export const ASSIGNEE_KINDS: { value: PlanAssignee['kind']; label: string }[] = [
  { value: 'record_owner', label: t('Owner of the record') },
  { value: 'plan_owner', label: t('Whoever starts the plan') },
  { value: 'user', label: t('A certain person') },
];

/** Вид повторения в форме: у месяца их два. */
export type RepeatKind = 'none' | 'day' | 'week' | 'month_day' | 'month_nth' | 'completion';
export const REPEAT_KINDS: { value: RepeatKind; label: string }[] = [
  { value: 'none', label: t('Does not repeat') },
  { value: 'day', label: t('Every few days') },
  { value: 'week', label: t('On days of the week') },
  { value: 'month_nth', label: t('On a weekday of the month (first Thursday)') },
  { value: 'month_day', label: t('On a day of the month (the 15th)') },
  { value: 'completion', label: t('Some days after it is done') },
];

export function repeatKind(repeat: PlanRepeat | null): RepeatKind {
  if (repeat === null) return 'none';
  if (repeat.unit === 'month') return 'nth' in repeat ? 'month_nth' : 'month_day';
  return repeat.unit;
}

/** Повторение другого вида; сколько раз — прежнее. */
export function withRepeatKind(old: PlanRepeat | null, kind: RepeatKind): PlanRepeat | null {
  const count = old?.count === undefined ? {} : { count: old.count };
  switch (kind) {
    case 'none':
      return null;
    case 'day':
      return { unit: 'day', every: 1, ...count };
    case 'completion':
      return { unit: 'completion', every: 30, ...count };
    case 'week':
      return { unit: 'week', every: 1, weekdays: [1], ...count };
    case 'month_day':
      return { unit: 'month', every: 1, day: 1, ...count };
    case 'month_nth':
      return { unit: 'month', every: 1, nth: 1, weekday: 1, ...count };
  }
}

const day = (n: number) => WEEKDAYS[n - 1] ?? String(n);

/** «Every month on the first Thursday, 12 times». */
export function describeRepeat(repeat: PlanRepeat): string {
  const text = () => {
    switch (repeat.unit) {
      case 'day':
        return t('{count, plural, one {Every day} other {Every # days}}', { count: repeat.every });
      case 'completion':
        return t('{count, plural, one {# day after it is done} other {# days after it is done}}', { count: repeat.every });
      case 'week':
        return t('{count, plural, one {Every week on {days}} other {Every # weeks on {days}}}', { count: repeat.every, days: repeat.weekdays.map(day).join(', ') });
      case 'month':
        if ('nth' in repeat) {
          const nth = NTH.find((n) => n.value === repeat.nth)?.label ?? repeat.nth;
          return t('{count, plural, one {Every month on the {nth} {day}} other {Every # months on the {nth} {day}}}', { count: repeat.every, nth, day: day(repeat.weekday) });
        }
        if (repeat.day === 'last') return t('{count, plural, one {Every month on the last day} other {Every # months on the last day}}', { count: repeat.every });
        return t('{count, plural, one {Every month on day {day}} other {Every # months on day {day}}}', { count: repeat.every, day: repeat.day });
    }
  };
  if (repeat.count === undefined) return text();
  return t('{rule}, {count, plural, one {once} other {# times}}', { rule: text(), count: repeat.count });
}

/** Повторяющаяся задача, вместе с которой повторяется эта: одна из тех, кого она ждёт, хотя бы через другие. */
export function repeatsWith(tasks: PlanTask[], task: PlanTask): PlanTask | null {
  const seen = new Set<string>();
  const queue = [...task.after];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    const before = tasks.find((one) => one.id === id);
    if (!before || seen.has(id)) continue;
    if (before.repeat) return before;
    seen.add(id);
    queue.push(...before.after);
  }
  return null;
}

/** Ждёт ли `task` задачу `id`, хотя бы через другие: выбрать её предшественницей `id` — замкнуть круг. */
export function waitsFor(tasks: PlanTask[], task: PlanTask, id: string): boolean {
  const seen = new Set<string>();
  const queue = [...task.after];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (next === id) return true;
    if (seen.has(next)) continue;
    seen.add(next);
    queue.push(...(tasks.find((one) => one.id === next)?.after ?? []));
  }
  return false;
}

/** Новая задача: Id — первый свободный номер. */
export function newPlanTask(tasks: PlanTask[]): PlanTask {
  let n = tasks.length + 1;
  while (tasks.some((one) => one.id === `t${n}`)) n += 1;
  return {
    id: `t${n}`,
    subject: '',
    description: null,
    priority: null,
    after: [],
    days: 0,
    days_from: 'start',
    assignee: { kind: 'record_owner' },
    required: false,
    repeat: null,
  };
}

/** Без задачи `id`: её больше никто не ждёт. */
export function withoutPlanTask(tasks: PlanTask[], id: string): PlanTask[] {
  return tasks.filter((one) => one.id !== id).map((one) => (one.after.includes(id) ? withAfter(one, one.after.filter((a) => a !== id)) : one));
}

/** Другие предшественники; без них считать срок от выполнения предыдущих не от чего. */
export function withAfter(task: PlanTask, after: string[]): PlanTask {
  return { ...task, after, days_from: after.length === 0 ? 'start' : task.days_from };
}

export function templateDraft(template: PlanTemplate | null): PlanTemplateInput {
  if (!template) return { label: '', description: null, active: true, skip_weekends: false, tasks: [newPlanTask([])] };
  const { label, description, active, skip_weekends, tasks } = template;
  return { label, description, active, skip_weekends, tasks };
}

/** Чего не хватает, прежде чем отправлять. */
export function templateProblem(draft: PlanTemplateInput): string | null {
  if (draft.label.trim() === '') return t('Name the template.');
  for (const [index, task] of draft.tasks.entries()) {
    const number = index + 1;
    if (task.subject.trim() === '') return t('Task {number}: say what to do.', { number });
    if (task.assignee.kind === 'user' && task.assignee.id === '') return t('Task {number}: choose a person.', { number });
    if (task.repeat?.unit === 'week' && task.repeat.weekdays.length === 0) return t('Task {number}: choose a day of the week.', { number });
  }
  return null;
}

/** Где ошибка сервера: `tasks.2.repeat` — задача с номером 2 и её свойство. */
export function taskError(field: string | null): { index: number; property: string } | null {
  const match = /^tasks\.(\d+)\.(\w+)$/.exec(field ?? '');
  return match ? { index: Number(match[1]), property: match[2]! } : null;
}

export const PLAN_STATUS: Record<ActionPlan['status'], string> = {
  active: t('In progress'),
  completed: t('Completed'),
  stopped: t('Stopped'),
};

/** «2 of 5 done»: у повторяющихся счёт — по последнему повторению. */
export function planProgress(plan: ActionPlan): string {
  const done = plan.steps.filter((s) => s.state === 'done' || s.state === 'skipped').length;
  return t('{done} of {total} done', { done, total: plan.steps.length });
}

/** Состояние шага словами; ждущий называет, чего ждёт. */
export function stepState(step: PlanStep, steps: PlanStep[]): string {
  switch (step.state) {
    case 'open':
      return t('Open', {}, 'status');
    case 'done':
      return t('Done', {}, 'status');
    case 'skipped':
      return t('Skipped');
    case 'failed':
      return t('Not created');
    case 'waiting': {
      const names = step.after.flatMap((id) => steps.find((s) => s.task === id && s.state !== 'done' && s.state !== 'skipped')?.subject ?? []);
      return names.length > 0 ? t('After {tasks}', { tasks: names.join(', ') }) : t('Waiting');
    }
  }
}

/** День без времени: `2027-01-07` → «Thu, Jan 7, 2027». */
export function planDay(value: string, locale: string | undefined = shownLocale()): string {
  const [y, m, d] = value.split('-').map(Number);
  if (!y || !m || !d) return value;
  return new Date(y, m - 1, d).toLocaleDateString(locale, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
}

/** Даты предпросмотра словами. */
export function previewDates(task: Pick<PlanTask, 'repeat'>, dates: string[], locale?: string): string {
  if (dates.length === 0) return t('When the tasks before it are done');
  const text = dates.map((d) => planDay(d, locale)).join(' · ');
  // Дат показано не больше трёх, а «через N дней после выполнения» знает только первую.
  const more = task.repeat !== null && (task.repeat.count === undefined || task.repeat.count > dates.length);
  return more ? `${text} · …` : text;
}
