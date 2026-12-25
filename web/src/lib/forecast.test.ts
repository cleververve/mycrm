import { describe, expect, it } from 'vitest';

import type { Forecast, SalesPlans } from '../api';
import { dealsFilter, forecastRange, openPeriod, parsePlan, planChanges, planRows, planText, planTexts, spread, stageInput, stageOfType, sumOf, unusableProbability, yearParam } from './forecast';

const person = (id: string, manager_id: string | null, months: Record<string, string> = {}) => ({ id, name: id, manager_id, active: true, months });
const plans: SalesPlans = {
  year: 2027,
  currency: 'USD',
  people: [
    person('ann', 'max', { '2027-01-01': '300.00' }),
    person('bob', 'ann', { '2027-01-01': '120.00', '2027-02-01': '80.50' }),
    person('max', 'gone'),
    person('zoe', null),
  ],
};

describe('sales plans', () => {
  it('reads an amount and refuses what can be read in two ways', () => {
    expect(['', ' 1 200 ', '1200.5', '1200,55', '0', '50,000', '1.234', '-1', 'x', '1'.repeat(17)].map(parsePlan)).toEqual([
      null, 120000n, 120050n, 120055n, 0n, undefined, undefined, undefined, undefined, undefined,
    ]);
    expect([120000n, 120050n, 5n].map(planText)).toEqual(['1200', '1200.50', '0.05']);
  });

  it('spreads a year evenly and loses nothing', () => {
    expect(spread(120000n)).toEqual(Array(12).fill(10000n));
    const parts = spread(100001n);
    expect(new Set(parts.slice(0, 11))).toEqual(new Set([8300n]));
    expect(sumOf(parts)).toBe(100001n);
  });

  it('adds up the plans of a team month by month unless the manager has one', () => {
    const rows = planRows(plans, planTexts(plans));
    expect(rows.map((r) => `${r.name}${r.depth}`)).toEqual(['max0', 'ann1', 'bob2', 'zoe0']);
    // Январь у Ann свой, февраль — от Bob; у Max своего нет.
    expect(rows.map((r) => r.effective.slice(0, 3))).toEqual([
      [30000n, 8050n, null],
      [30000n, 8050n, null],
      [12000n, 8050n, null],
      [null, null, null],
    ]);
    expect(rows[1]!.team.slice(0, 2)).toEqual([12000n, 8050n]);
  });

  it('sends only what changed', () => {
    const texts = planTexts(plans);
    expect(planChanges(plans, texts)).toEqual([]);
    texts.ann = { '2027-01-01': '300,0', '2027-12-01': '5' };
    texts.bob = { '2027-01-01': '' };
    expect(planChanges(plans, texts)).toEqual([
      { user_id: 'ann', month: '2027-12-01', amount: '5' },
      { user_id: 'bob', month: '2027-01-01', amount: null },
      { user_id: 'bob', month: '2027-02-01', amount: null },
    ]);
    texts.zoe = { '2027-03-01': 'much' };
    expect(planChanges(plans, texts)).toBeNull();
  });
});

describe('the periods of a forecast', () => {
  it('shows the periods of a year, and a year between its neighbors', () => {
    expect(forecastRange('month', 2027)).toEqual({ by: 'month', from: '2027-01-01', count: 12 });
    expect(forecastRange('quarter', 2027)).toEqual({ by: 'quarter', from: '2027-01-01', count: 4 });
    expect(forecastRange('year', 2027)).toEqual({ by: 'year', from: '2026-01-01', count: 3 });
    expect(['2028', 'x', null, '20270'].map((y) => yearParam(y, '2026-12-24'))).toEqual([2028, 2026, 2026, 2026]);
  });

  it('opens the asked period, then the present one, then the first', () => {
    const forecast = { periods: [{ start: '2027-01-01', end: '2027-04-01' }, { start: '2027-04-01', end: '2027-07-01' }] } as Forecast;
    expect(openPeriod(forecast, '2027-04-01', '2027-02-02')).toBe(1);
    expect(openPeriod(forecast, 'x', '2027-04-01')).toBe(1);
    expect(openPeriod(forecast, null, '2027-03-31')).toBe(0);
    expect(openPeriod(forecast, null, '2030-01-01')).toBe(0);
  });

  it('lists the deals of a stage as the forecast counts them', () => {
    const quarter = { start: '2027-01-01', end: '2027-04-01' };
    expect(dealsFilter(quarter, 'New', null).conditions.map((c) => `${c.field} ${c.op} ${String(c.value)}`)).toEqual([
      'stage eq New', 'close_date gte 2027-01-01', 'close_date lt 2027-04-01', 'forecast_category ne Omitted',
    ]);
    expect(dealsFilter(quarter, 'New', 'ann').conditions[4]).toEqual({ field: 'owner_id', op: 'eq', value: 'ann' });
  });
});

describe('a stage', () => {
  it('has a probability of its own only while it is open', () => {
    expect(stageOfType('won')).toEqual({ type: 'won', probability: 100, category: 'Closed' });
    expect(stageInput(stageOfType('lost'))).toEqual({ type: 'lost' });
    const open = (probability: number) => ({ type: 'open' as const, probability, category: 'Commit' });
    expect(stageInput(open(40))).toEqual(open(40));
    expect([open(0), open(100), open(101), open(-1), open(1.5), open(NaN), stageOfType('won')].map(unusableProbability)).toEqual([false, false, true, true, true, true, false]);
  });
});
