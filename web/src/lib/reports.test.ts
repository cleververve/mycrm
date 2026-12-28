import { describe, expect, it } from 'vitest';

import type { ReportDefinition, ReportGroup, ReportResult } from '../api';
import { testField } from '../test/describe';
import {
  canPlan,
  describeReport,
  formatTotal,
  groupFields,
  groupingBy,
  isEmptyResult,
  missingPart,
  newReport,
  nextPeriod,
  normalized,
  periodLabel,
  planDigits,
  recordsFilter,
  recordsPath,
  reportKey,
  reportView,
  shareOf,
  totalDigits,
  withChart,
} from './reports';
import { goalIn } from './dashboards';

const FIELDS = [
  testField('name', 'text', { label: 'Name' }),
  testField('stage', 'picklist', { label: 'Stage' }),
  testField('amount', 'decimal', { label: 'Amount', scale: 2 }),
  testField('won', 'checkbox', { label: 'Won' }),
  testField('close_date', 'date', { label: 'Close date' }),
  testField('created_date', 'datetime', { label: 'Created' }),
  testField('account_id', 'lookup', { label: 'Account', references: 'account' }),
  testField('tags', 'multipicklist', { label: 'Tags' }),
];

const report = (extra: Partial<ReportDefinition> = {}): ReportDefinition => ({ ...newReport('deal', FIELDS), ...extra });
const group = (key: string | null, value: string | null, extra: Partial<ReportGroup> = {}): ReportGroup => ({
  key,
  label: null,
  value,
  count: 1,
  cells: {},
  ...extra,
});
const result = (groups: ReportGroup[], extra: Partial<ReportResult> = {}): ReportResult => ({
  total: { value: '0', count: 1 },
  rest: null,
  group_count: groups.length,
  groups,
  series: [],
  ...extra,
});
const months = { field: 'close_date', by: 'month' as const };

describe('the settings of a report', () => {
  it('starts with the number of records by the first picklist', () => {
    expect(report()).toMatchObject({ chart: 'bar', measure: { function: 'count' }, group: { field: 'stage' } });
    expect(newReport('deal', FIELDS.filter((f) => f.type !== 'picklist')).group).toEqual({ field: 'created_date', by: 'month' });
  });

  it('offers only the fields a chart can group by', () => {
    expect(groupFields(FIELDS, 'bar').map((f) => f.name)).toEqual(['name', 'stage', 'won', 'close_date', 'created_date', 'account_id']);
    expect(groupFields(FIELDS, 'line').map((f) => f.name)).toEqual(['close_date', 'created_date']);
  });

  it('keeps the period between dates and drops it with them', () => {
    expect(groupingBy('close_date', FIELDS, { field: 'created_date', by: 'year' })).toEqual({ field: 'close_date', by: 'year' });
    expect(groupingBy('stage', FIELDS, months)).toEqual({ field: 'stage' });
    expect(groupingBy('', FIELDS, months)).toBeNull();
  });

  it('drops what another chart does not show', () => {
    const split = report({ measure: { function: 'avg', field: 'amount' }, split: { field: 'won' }, limit: 20, order: 'asc' });
    expect(withChart(split, 'pie', FIELDS)).toEqual({
      ...split,
      chart: 'pie',
      measure: { function: 'count' },
      split: null,
      order: 'desc',
      limit: undefined,
    });
    expect(withChart(split, 'number', FIELDS)).toMatchObject({ group: null, split: null, measure: split.measure });
    const line = withChart(split, 'line', FIELDS);
    expect(line).toMatchObject({ group: { field: 'created_date', by: 'month' }, split: { field: 'won' }, order: 'natural' });
    expect(withChart(report({ split: { field: 'created_date', by: 'year' } }), 'line', FIELDS).split).toBeNull();
    expect(withChart(withChart(split, 'number', FIELDS), 'bar', FIELDS).group).toEqual({ field: 'stage' });
  });

  it('knows what is missing', () => {
    expect(missingPart(report())).toBeNull();
    expect(missingPart(report({ group: null }))).toMatch(/group/);
    expect(missingPart(report({ measure: { function: 'sum' } }))).toMatch(/field/);
    expect(missingPart(report({ chart: 'number', group: null }))).toBeNull();
  });

  it('compares reports whatever the order of the keys, but not whatever the conditions', () => {
    const saved = { definition: { ...report(), group: { by: 'month' as const, field: 'close_date' } }, shared: false, label: 'A' };
    const same = { label: ' A ', shared: false, definition: { ...report(), group: months } };
    expect(reportKey(saved)).toBe(reportKey(same));
    expect(reportKey(saved)).not.toBe(reportKey({ ...same, definition: { ...same.definition, limit: 5 } }));
    const filter = { conditions: [{ field: 'won', op: 'eq' as const, value: true }] };
    expect(reportKey(saved)).not.toBe(reportKey({ ...same, definition: { ...same.definition, filter } }));
  });

  it('sends no field with the number of records', () => {
    expect(normalized(report({ measure: { function: 'count', field: 'amount' } })).measure).toEqual({ function: 'count' });
  });

  it('says in words what it shows', () => {
    const sum = report({ measure: { function: 'sum', field: 'amount' }, group: months, split: { field: 'stage' } });
    expect(describeReport(sum, FIELDS)).toBe('Sum of Amount by Close date (month) and Stage');
  });
});

describe('the periods', () => {
  it('go one after another across the ends of months, years and the clock change', () => {
    expect(nextPeriod('2026-12-28', 'week')).toBe('2027-01-04');
    expect(nextPeriod('2028-02-28', 'day')).toBe('2028-02-29');
    expect(nextPeriod('2026-12-01', 'month')).toBe('2027-01-01');
    expect(nextPeriod('2026-10-01', 'quarter')).toBe('2027-01-01');
    expect(nextPeriod('0050-01-01', 'year')).toBe('0051-01-01');
  });

  it('are named', () => {
    expect(periodLabel('2026-04-01', 'quarter', 'en')).toBe('Q2 2026');
    expect(periodLabel('2026-04-01', 'month', 'en')).toBe('Apr 2026');
    expect(periodLabel('2026-04-06', 'week', 'en')).toBe('Apr 6, 2026');
  });
});

describe('the data of the chart', () => {
  it('shows a month without records as a zero, and as nothing for an average', () => {
    const groups = [group('2025-12-01', '2'), group('2026-02-01', '3'), group(null, '1')];
    const count = reportView(report({ group: months }), result(groups), FIELDS, 'en');
    expect(count.rows.map((r) => [r.name, r.value])).toEqual([['Dec 2025', '2'], ['Jan 2026', '0'], ['Feb 2026', '3'], ['(empty)', '1']]);
    const average = report({ group: months, measure: { function: 'avg', field: 'amount' } });
    expect(reportView(average, result(groups), FIELDS, 'en').rows[1]).toMatchObject({ value: null, count: 0 });
    // Порядок по величине временем не является: добавлять нечего.
    expect(reportView(report({ group: months, order: 'desc' }), result(groups), FIELDS, 'en').rows).toHaveLength(3);
  });

  it('does not fill a century of days', () => {
    const view = reportView(report({ group: { field: 'close_date', by: 'day' } }), result([group('1926-01-01', '1'), group('2026-01-01', '1')]), FIELDS);
    expect([view.gaps, view.rows.length]).toEqual([true, 2]);
  });

  it('names the values', () => {
    const names = (field: string, groups: ReportGroup[]) => reportView(report({ group: { field } }), result(groups), FIELDS).rows.map((r) => r.name);
    expect(names('won', [group('true', '1'), group('false', '1')])).toEqual(['Yes', 'No']);
    expect(names('account_id', [group('A1', '1', { label: 'Acme' }), group('A2', '1'), group(null, '1')])).toEqual(['Acme', 'Unavailable record', '(empty)']);
  });

  it('puts the series side by side, the rest in its own row', () => {
    const definition = report({ split: { field: 'won' } });
    const cells = { 1: { value: '4', count: 4 } };
    const series = [
      { id: '1', key: 'true', label: null, other: false },
      { id: '0', key: null, label: null, other: true },
    ];
    const view = reportView(definition, result([group('a', '4', { cells })], { series, group_count: 3, rest: { value: '9', count: 9 } }), FIELDS);
    expect(view.series.map((s) => s.name)).toEqual(['Yes', 'Other']);
    expect(view.rows[0]!.cells).toEqual(['4', '0']);
    expect(view.rest).toMatchObject({ name: 'Other (2 groups)', value: '9', group: null });
  });

  it('writes a long sum without losing its last digits', () => {
    expect(formatTotal('9007199254740993.30', null, 'en')).toBe('9,007,199,254,740,993.30');
    expect(formatTotal('1200', null, 'en')).toBe('1,200');
    expect(formatTotal('1.666667', 2, 'en')).toBe('1.67');
    expect(formatTotal('0', 2, 'en')).toBe('0.00');
    const digits = (measure: ReportDefinition['measure']) => totalDigits(report({ measure }), [...FIELDS, testField('qty', 'integer'), testField('any', 'decimal')]);
    expect([digits({ function: 'count' }), digits({ function: 'sum', field: 'amount' }), digits({ function: 'avg', field: 'qty' })]).toEqual([0, 2, 2]);
    expect([digits({ function: 'sum', field: 'qty' }), digits({ function: 'max', field: 'any' })]).toEqual([0, null]);
    expect(formatTotal(null)).toBe('–');
  });

  it('have as many decimals as the currency they are in, and hide no digit', () => {
    const fields = [testField('total', 'decimal', { scale: 2, money: true }), testField('price', 'decimal', { scale: 6, money: true }), testField('whole', 'integer', { money: true }), testField('qty', 'decimal', { scale: 2 })];
    const said = (value: string, currency: string | undefined, measure: ReportDefinition['measure'] = { function: 'sum', field: 'total' }) => formatTotal(value, totalDigits({ measure }, fields, currency), 'en');
    expect([said('1200.00', 'JPY'), said('1200.50', 'JPY'), said('1200.00', 'EUR'), said('1200.50', 'KWD'), said('1200.00', undefined)]).toEqual(['1,200', '1,200.5', '1,200.00', '1,200.500', '1,200.00']);
    // Среднее округлено, как и прежде: дальше сотых — хвост деления.
    expect([said('0.333333', 'JPY', { function: 'avg', field: 'total' }), said('0.333333', 'KWD', { function: 'avg', field: 'total' })]).toEqual(['0.33', '0.333']);
    expect([said('0.004500', 'JPY', { function: 'max', field: 'price' }), said('7', 'EUR', { function: 'sum', field: 'whole' })]).toEqual(['0.0045', '7.00']);
    // Не деньги — рядом с деньгами тоже.
    expect([said('7', 'JPY', { function: 'sum', field: 'qty' }), said('7', 'KWD', { function: 'count' })]).toEqual(['7.00', '7']);
    const result = { total: { value: '1', count: 1 }, rest: null, group_count: 0, groups: [], series: [] };
    const plan = (extra: object) => formatTotal('1500.00', planDigits({ ...result, ...extra }), 'en');
    expect([plan({ currency: 'JPY', plan_currency: 'KWD' }), plan({ currency: 'JPY' }), plan({ plan_currency: 'EUR' })]).toEqual(['1,500.000', '1,500', '1,500.00']);
    expect([goalIn('10', { company_rate: '0.33333' }), goalIn('10', { company_rate: '0.33333', currency: 'KWD' }), goalIn('10', { company_rate: '0.33333', currency: 'JPY' })]).toEqual(['3.33', '3.333', '3.33']);
  });
});

describe('the records behind a bar', () => {
  const won = { field: 'won', op: 'eq' as const, value: true };

  it('are the conditions of the report and of the group', () => {
    const definition = report({ group: months, split: { field: 'won' }, filter: { conditions: [won] } });
    const series = { id: '1', key: 'false', label: null, other: false };
    expect(recordsFilter(definition, group('2026-12-01', '1'), series, FIELDS)).toEqual({
      conditions: [
        won,
        { field: 'close_date', op: 'gte', value: '2026-12-01' },
        { field: 'close_date', op: 'lt', value: '2027-01-01' },
        { field: 'won', op: 'eq', value: false },
      ],
    });
    expect(recordsFilter(report(), group(null, '1'), null, FIELDS)).toEqual({ conditions: [{ field: 'stage', op: 'empty' }] });
    // Флажок записи за ссылкой, которой нет: «пусто» у флажка список не ищет.
    expect(recordsFilter(report({ group: { field: 'won' } }), group(null, '1'), null, FIELDS)).toBeNull();
  });

  it('are not offered when the list cannot show the same ones', () => {
    const either = { logic: 'or' as const, conditions: [won, { field: 'stage', op: 'eq' as const, value: 'a' }] };
    expect(recordsFilter(report({ filter: either }), group('a', '1'), null, FIELDS)).toBeNull();
    expect(recordsFilter(report({ filter: { conditions: [won], expression: 'NOT 1' } }), group('a', '1'), null, FIELDS)).toBeNull();
    expect(recordsFilter(report(), group('a', '1'), { id: '0', key: null, label: null, other: true }, FIELDS)).toBeNull();
    // Одно условие «или» ни с чем не соединяет.
    expect(recordsFilter(report({ filter: { logic: 'or', conditions: [won] } }), group('a', '1'), null, FIELDS)?.conditions).toHaveLength(2);
  });

  it('open in the list of all the records', () => {
    const url = new URL(recordsPath('deal', { conditions: [won] }), 'http://x');
    expect([url.pathname, url.searchParams.get('view'), JSON.parse(url.searchParams.get('filter')!)]).toEqual(['/o/deal', 'all', { conditions: [won] }]);
  });
});

describe('a second number and the sales plan', () => {
  const deals = (extra: Partial<ReportDefinition> = {}): ReportDefinition => ({
    ...report({ object: 'opportunity', measure: { function: 'sum', field: 'amount' }, group: months }),
    ...extra,
  });
  const period = (value: string, logic?: 'and' | 'or') => ({
    ...(logic ? { logic } : {}),
    conditions: [{ field: 'close_date', op: 'eq' as const, value }, { field: 'won', op: 'eq' as const, value: true }],
  });

  it('knows what a sales plan can be compared with', () => {
    expect(canPlan(deals())).toBe(true);
    expect(canPlan(deals({ chart: 'line' }))).toBe(true);
    for (const wrong of [
      { object: 'quote' },
      { chart: 'horizontal_bar' as const },
      { measure: { function: 'avg' as const, field: 'amount' } },
      { group: { field: 'close_date', by: 'week' as const } },
      { group: { field: 'created_date', by: 'month' as const } },
      { chart: 'number' as const, group: null },
      { chart: 'number' as const, group: null, filter: period('this_week') },
      { chart: 'number' as const, group: null, filter: period('this_year', 'or') },
    ]) {
      expect(canPlan(deals(wrong)), JSON.stringify(wrong)).toBe(false);
    }
    expect(canPlan(deals({ chart: 'number', group: null, filter: period('next_quarter') }))).toBe(true);
  });

  it('sends only what the chart shows', () => {
    const compare = { function: 'sum' as const, field: 'expected' };
    const asked = deals({ compare, plan: true });
    expect(normalized(asked)).toMatchObject({ compare, plan: true });
    expect(normalized({ ...asked, split: { field: 'stage' } })).not.toHaveProperty('compare');
    expect(normalized({ ...asked, chart: 'pie' })).not.toHaveProperty('compare');
    expect(normalized({ ...asked, chart: 'funnel' })).not.toHaveProperty('plan');
    expect(normalized({ ...asked, chart: 'funnel', compare: { function: 'avg', field: 'amount' } })).not.toHaveProperty('compare');
    expect(normalized({ ...asked, plan: false })).not.toHaveProperty('plan');
    expect(normalized({ ...asked, compare: { function: 'count', field: 'amount' } }).compare).toEqual({ function: 'count' });
    expect(describeReport(normalized(asked), FIELDS)).toBe('Sum of Amount, Sum of expected and the plan by Close date (month)');
    expect(describeReport(deals({ plan: true }), FIELDS)).toBe('Sum of Amount and the plan by Close date (month)');
  });

  it('shows the plan of the periods that have no deals yet', () => {
    const definition = deals({ plan: true, compare: { function: 'sum', field: 'expected' } });
    const answer = result([group('2027-02-01', '5', { compare: '2' })], { plan: { '2027-01-01': '10.00', '2027-04-01': '30.00' } });
    const { rows } = reportView(definition, answer, FIELDS, 'en-US');
    expect(rows.map((r) => [r.name, r.value, r.compare, r.plan])).toEqual([
      ['Jan 2027', '0', '0', '10.00'],
      ['Feb 2027', '5', '2', null],
      ['Mar 2027', '0', '0', null],
      ['Apr 2027', '0', '0', '30.00'],
    ]);
    // Старые отрезки ушли в «остальные»: их план с нулём продаж рядом был бы неправдой.
    const cut = { ...answer, group_count: 3, rest: { value: '45', compare: '1', count: 9 } };
    expect(reportView(definition, cut, FIELDS, 'en-US').rows.map((r) => r.name)).toEqual(['Feb 2027', 'Mar 2027', 'Apr 2027']);
    // Сделок ещё нет вовсе, а план уже есть.
    const none = result([], { total: { value: null, count: 0 }, plan: answer.plan! });
    expect(reportView(definition, none, FIELDS, 'en-US').rows).toHaveLength(4);
    expect(reportView({ ...definition, order: 'desc' }, none, FIELDS, 'en-US').rows).toHaveLength(4);
    expect([none, { ...none, plan: '5.00' }, { ...none, plan: {} }, { ...none, plan: null }, result([], { total: { value: null, count: 0 } }), answer].map(isEmptyResult)).toEqual([
      false, false, true, true, true, false,
    ]);
    // Порядок по величине пустых отрезков не добавляет.
    expect(reportView({ ...definition, order: 'desc' }, answer, FIELDS).rows).toHaveLength(1);
  });

  it('counts the share only of a plan there is', () => {
    expect([shareOf('50', '200'), shareOf(null, '200'), shareOf('50', null), shareOf('50', '0.00')]).toEqual([25, null, null, null]);
  });
});
