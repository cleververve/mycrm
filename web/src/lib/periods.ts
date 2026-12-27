// Относительные даты в условиях фильтра: «этот месяц», «последние 30 дней».
//
// Период хранится словом (`this_month`, `last_n_days:30`) там же, где обычная
// дата, а в дни его при каждом запросе превращает сервер (`filter.rs`). Условия
// видимости полей формы считает клиент, для них то же делает `periodBounds`.

import { t } from './i18n';

/** Периоды без числа: значение и подпись, по группам списка выбора. */
export const PERIOD_GROUPS: { label: string; options: { value: string; label: string }[] }[] = [
  {
    label: t('Day'),
    options: [
      { value: 'today', label: t('Today') },
      { value: 'yesterday', label: t('Yesterday') },
      { value: 'tomorrow', label: t('Tomorrow') },
    ],
  },
  {
    label: t('Week'),
    options: [
      { value: 'this_week', label: t('This week') },
      { value: 'last_week', label: t('Last week') },
      { value: 'next_week', label: t('Next week') },
    ],
  },
  {
    label: t('Month'),
    options: [
      { value: 'this_month', label: t('This month') },
      { value: 'last_month', label: t('Last month') },
      { value: 'next_month', label: t('Next month') },
    ],
  },
  {
    label: t('Quarter'),
    options: [
      { value: 'this_quarter', label: t('This quarter') },
      { value: 'last_quarter', label: t('Last quarter') },
      { value: 'next_quarter', label: t('Next quarter') },
    ],
  },
  {
    label: t('Year'),
    options: [
      { value: 'this_year', label: t('This year') },
      { value: 'last_year', label: t('Last year') },
      { value: 'next_year', label: t('Next year') },
    ],
  },
];

/** Периоды, которым нужно число дней. */
export const DAY_COUNT_PERIODS = [
  { value: 'last_n_days', label: t('Last … days') },
  { value: 'next_n_days', label: t('Next … days') },
];

const DEFAULT_DAYS = '30';
/** Предел сервера. */
export const MAX_DAYS = 9999;

/** Что выбрано для даты: точный день (`period` пуст) или период, возможно с числом дней. */
export interface DateChoice {
  period: string;
  days: string;
}

/** В условии сам выбор лежит, только пока число дней не готово: такое условие ещё не отбирает. */
const isUnfinished = (value: unknown): value is DateChoice =>
  typeof value === 'object' && value !== null && 'period' in value && 'days' in value;

export const needsDays = (period: string) => DAY_COUNT_PERIODS.some((p) => p.value === period);

/** Выбор по значению условия. Дата начинается с цифры, период — с буквы. */
export function toDateChoice(value: unknown): DateChoice {
  if (isUnfinished(value)) return value;
  if (typeof value !== 'string' || !/^[a-z]/i.test(value)) return { period: '', days: '' };
  const [period = '', days = ''] = value.split(':');
  return { period, days };
}

/** Значение условия по выбору; `undefined` — точный день, который ещё предстоит указать. */
export function fromDateChoice({ period, days }: DateChoice): string | DateChoice | undefined {
  if (period === '') return undefined;
  if (!needsDays(period)) return period;
  const count = /^\d+$/.test(days) ? Number(days) : 0;
  return count >= 1 && count <= MAX_DAYS ? `${period}:${count}` : { period, days };
}

/** Другой период; введённое число дней сохраняется. */
export function changePeriod(current: DateChoice, period: string): DateChoice {
  return { period, days: needsDays(period) ? current.days || DEFAULT_DAYS : '' };
}

/** Период словами: «this month», «in the last 30 days»; `null` — это обычная дата. */
export function describePeriod(value: unknown, within: boolean): string | null {
  const { period, days } = toDateChoice(value);
  if (period === '') return null;
  if (!needsDays(period)) return PERIOD_WORDS[period] ?? period.replaceAll('_', ' ');
  const count = Number(days);
  if (period === 'last_n_days') {
    return within
      ? t('in the last {count, plural, =1 {day} one {# day} other {# days}}', { count })
      : t('the last {count, plural, =1 {day} one {# day} other {# days}}', { count });
  }
  return within
    ? t('in the next {count, plural, =1 {day} one {# day} other {# days}}', { count })
    : t('the next {count, plural, =1 {day} one {# day} other {# days}}', { count });
}

/** Периоды без числа посреди фразы. */
const PERIOD_WORDS: Record<string, string> = {
  today: t('today'),
  yesterday: t('yesterday'),
  tomorrow: t('tomorrow'),
  this_week: t('this week'),
  last_week: t('last week'),
  next_week: t('next week'),
  this_month: t('this month'),
  last_month: t('last month'),
  next_month: t('next month'),
  this_quarter: t('this quarter'),
  last_quarter: t('last quarter'),
  next_quarter: t('next quarter'),
  this_year: t('this year'),
  last_year: t('last year'),
  next_year: t('next year'),
};

// --- Границы периода ----------------------------------------------------------

const DAY_MS = 86_400_000;

const pad = (n: number) => String(n).padStart(2, '0');

/** День по часам пользователя: `YYYY-MM-DD`. */
export function localDay(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const MONTHS_IN: Record<string, number> = { month: 1, quarter: 3, year: 12 };
const SHIFTS: Record<string, number> = { last: -1, this: 0, next: 1 };

/**
 * Границы периода: первый день и день после последнего, `YYYY-MM-DD`; `null` —
 * такого периода нет. `today` — сегодняшний день в том же виде. Считается так
 * же, как на сервере (общие примеры — `tests/filter_conditions.json`): неделя с
 * понедельника, «N дней» — вместе с сегодняшним.
 */
export function periodBounds(period: string, today: string): [string, string] | null {
  const [y, m, d] = today.split('-').map(Number);
  if (!y || !m || !d) return null;
  const start = Date.UTC(y, m - 1, d);
  const days = (from: number, to: number): [string, string] => [dayOf(start + from * DAY_MS), dayOf(start + to * DAY_MS)];
  switch (period) {
    case 'today':
      return days(0, 1);
    case 'yesterday':
      return days(-1, 0);
    case 'tomorrow':
      return days(1, 2);
  }
  const colon = period.indexOf(':');
  if (colon >= 0) {
    const [name, text] = [period.slice(0, colon), period.slice(colon + 1)];
    const count = /^\+?\d+$/.test(text) ? Number(text) : 0;
    if (count < 1 || count > MAX_DAYS) return null;
    if (name === 'last_n_days') return days(1 - count, 1);
    if (name === 'next_n_days') return days(0, count);
    return null;
  }
  const [, which = '', unit = ''] = /^([^_]*)_(.*)$/.exec(period) ?? [];
  const shift = SHIFTS[which];
  if (shift === undefined) return null;
  if (unit === 'week') {
    const monday = -((new Date(start).getUTCDay() + 6) % 7);
    return days(monday + 7 * shift, monday + 7 * (shift + 1));
  }
  const length = MONTHS_IN[unit];
  if (length === undefined) return null;
  // Первый месяц текущего периода: сам месяц, начало квартала или январь.
  const first = Math.floor((m - 1) / length) * length;
  const bound = (n: number) => dayOf(Date.UTC(y, first + n * length, 1));
  return [bound(shift), bound(shift + 1)];
}
