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

  // Та же таблица, что в серверном тесте `period_bounds`: клиент и сервер считают одинаково.
  it.each([
    ['2026-03-31', 'today', '2026-03-31', '2026-03-31'],
    ['2026-03-01', 'yesterday', '2026-02-28', '2026-02-28'],
    ['2026-12-31', 'tomorrow', '2027-01-01', '2027-01-01'],
    // 2026-03-01 — воскресенье, последний день недели.
    ['2026-03-01', 'this_week', '2026-02-23', '2026-03-01'],
    ['2026-03-02', 'this_week', '2026-03-02', '2026-03-08'],
    ['2026-03-01', 'last_week', '2026-02-16', '2026-02-22'],
    ['2026-03-01', 'next_week', '2026-03-02', '2026-03-08'],
    ['2026-03-31', 'this_month', '2026-03-01', '2026-03-31'],
    ['2026-03-31', 'last_month', '2026-02-01', '2026-02-28'],
    ['2028-01-31', 'next_month', '2028-02-01', '2028-02-29'],
    ['2026-05-31', 'this_quarter', '2026-04-01', '2026-06-30'],
    ['2026-01-01', 'last_quarter', '2025-10-01', '2025-12-31'],
    ['2026-12-31', 'next_quarter', '2027-01-01', '2027-03-31'],
    ['2026-12-31', 'this_year', '2026-01-01', '2026-12-31'],
    ['2026-01-01', 'last_year', '2025-01-01', '2025-12-31'],
    ['2026-01-01', 'next_year', '2027-01-01', '2027-12-31'],
    // Сегодняшний день — один из названного числа дней.
    ['2026-03-07', 'last_n_days:7', '2026-03-01', '2026-03-07'],
    ['2026-03-07', 'last_n_days:1', '2026-03-07', '2026-03-07'],
    ['2026-12-31', 'next_n_days:2', '2026-12-31', '2027-01-01'],
    ['2026-12-31', 'next_n_days:9999', '2026-12-31', '2054-05-16'],
  ])('on %s, %s is %s … %s', (today, period, first, last) => {
    const bounds = periodBounds(period, today);
    expect(bounds && [bounds[0], before(bounds[1])]).toEqual([first, last]);
  });

  it('knows no other periods', () => {
    for (const period of ['', 'this_decade', 'previous_month', 'last_n_days', 'last_n_days:0', 'last_n_days:10000',
      'next_n_days:x', 'some_n_days:3', 'this_month:3']) {
      expect(periodBounds(period, '2026-03-07'), period).toBeNull();
    }
    expect(periodBounds('today', 'soon')).toBeNull();
  });

  it('takes the day from the local clock', () => {
    expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
  });
});
