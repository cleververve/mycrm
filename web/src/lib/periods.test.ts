import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  DAY_COUNT_PERIODS,
  PERIOD_GROUPS,
  changePeriod,
  describePeriod,
  fromDateChoice,
  localDay,
  periodBounds,
  toDateChoice,
} from './periods';

describe('periods', () => {
  it('offers days and calendar periods', () => {
    const options = PERIOD_GROUPS.flatMap((g) => g.options);
    expect(options).toHaveLength(15);
    expect(options).toContainEqual({ value: 'this_quarter', label: 'This quarter' });
    expect(options).toContainEqual({ value: 'today', label: 'Today' });
  });

  it('tells a day from a period', () => {
    for (const value of [undefined, '', '2026-03-01', 5]) expect(toDateChoice(value).period).toBe('');
    expect(toDateChoice('this_month')).toEqual({ period: 'this_month', days: '' });
    expect(toDateChoice('last_n_days:30')).toEqual({ period: 'last_n_days', days: '30' });
  });

  it('survives a round trip', () => {
    const values = [...PERIOD_GROUPS.flatMap((g) => g.options), ...DAY_COUNT_PERIODS].map((o) =>
      o.value.includes('_n_') ? `${o.value}:7` : o.value,
    );
    for (const value of values) expect(fromDateChoice(toDateChoice(value))).toBe(value);
  });

  it('keeps a period without a proper number of days unfinished', () => {
    for (const days of ['', '0', '-3', '1.5', '1e3', '10000']) {
      const value = fromDateChoice({ period: 'last_n_days', days });
      expect(value, days).toEqual({ period: 'last_n_days', days });
      // Введённое остаётся на экране.
      expect(toDateChoice(value)).toEqual({ period: 'last_n_days', days });
    }
    expect(fromDateChoice({ period: 'last_n_days', days: '007' })).toBe('last_n_days:7');
    expect(fromDateChoice({ period: 'next_n_days', days: '9999' })).toBe('next_n_days:9999');
  });

  it('suggests a number of days and keeps the one typed before', () => {
    const last = changePeriod(toDateChoice('today'), 'last_n_days');
    expect(fromDateChoice(last)).toBe('last_n_days:30');
    expect(fromDateChoice(changePeriod({ ...last, days: '7' }, 'next_n_days'))).toBe('next_n_days:7');
    expect(fromDateChoice(changePeriod(last, 'this_year'))).toBe('this_year');
    // Обратно к точному дню: его ещё предстоит выбрать.
    expect(fromDateChoice(changePeriod(last, ''))).toBeUndefined();
  });

  it('speaks in words', () => {
    expect(describePeriod('2026-03-01', true)).toBeNull();
    expect(describePeriod(undefined, true)).toBeNull();
    expect(describePeriod('next_quarter', true)).toBe('next quarter');
    expect(describePeriod('last_n_days:30', true)).toBe('in the last 30 days');
    expect(describePeriod('next_n_days:30', false)).toBe('the next 30 days');
    expect(describePeriod('last_n_days:1', true)).toBe('in the last day');
  });
});

describe('period bounds', () => {
  /** День перед `day`. */
  const before = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

  // Те же примеры проверяет сервер (`period_bounds` в `server/tests/api.rs`).
  const SHARED = JSON.parse(readFileSync('../tests/filter_conditions.json', 'utf8')) as {
    periods: { today: string; period: string; first: string; last: string }[];
    not_periods: string[];
  };

  it.each(SHARED.periods)('on $today, $period is $first … $last', ({ today, period, first, last }) => {
    const bounds = periodBounds(period, today);
    expect(bounds && [bounds[0], before(bounds[1])]).toEqual([first, last]);
  });

  it('knows no other periods', () => {
    expect(SHARED.not_periods.length).toBeGreaterThan(10);
    for (const period of SHARED.not_periods) expect(periodBounds(period, '2026-03-07'), period).toBeNull();
    expect(periodBounds('today', 'soon')).toBeNull();
  });

  it('takes the day from the local clock', () => {
    expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
  });
});
