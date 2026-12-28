import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { FieldMeta, FieldType, FilterCondition, FilterOp } from '../api';
import { filterOperators } from './filters';
import { matchesCondition, matchesFilter } from './visibility';

function field(name: string, type: FieldType, extra: Partial<FieldMeta> = {}): FieldMeta {
  return {
    name,
    label: name,
    type,
    required: false,
    read_only: false,
    system: false,
    custom: false,
    length: null,
    precision: null,
    scale: null,
    references: null,
    controlling_field: null,
    picklist_values: null,
    dependencies: null,
    rollup: null,
    formula: null,
    default_checked: null,
    track_history: false,
    searchable: false,
    external_id: false,
    money: false,
    text_format: null,
    ...extra,
  };
}

const ME = '005000000000001AAA';
const OTHER = '005000000000002AAA';
const CONTEXT = { userId: ME, today: '2026-03-07' };

const FIELDS = [
  field('note', 'text'),
  field('amount', 'decimal'),
  field('count', 'integer'),
  field('active', 'checkbox'),
  field('due', 'date'),
  field('seen', 'datetime'),
  field('color', 'picklist'),
  field('tags', 'multipicklist'),
  field('owner_id', 'lookup', { references: 'app_user' }),
  field('account_id', 'lookup', { references: 'account' }),
];

/** Подходит ли значение поля условию `op value`. */
function test(name: string, value: unknown, op: FilterOp, sought?: FilterCondition['value']): boolean {
  const meta = FIELDS.find((f) => f.name === name)!;
  // Проверяются только операции, которые панель условий для этого поля предлагает.
  expect(filterOperators(meta).map((o) => o.op), `${name} ${op}`).toContain(op);
  return matchesCondition({ field: name, op, value: sought }, meta, value, CONTEXT);
}

interface Condition {
  type: string;
  op: FilterOp;
  value?: FilterCondition['value'];
}
// Те же примеры проверяет сервер (`conditions_match_the_examples_shared_with_the_client` в `server/tests/api.rs`).
const SHARED = JSON.parse(readFileSync('../tests/filter_conditions.json', 'utf8')) as {
  conditions: (Condition & { yes: unknown[]; no: unknown[] })[];
  refused: Condition[];
};

describe('the examples shared with the server', () => {
  /** `@0`, `@-1T10:00:00Z` — день от сегодняшнего, `@me`, `@a` — Id. */
  const real = (type: string, value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((v) => real(type, v));
    if (typeof value !== 'string' || !value.startsWith('@')) return value;
    if (value === '@me') return ME;
    const [, days, time = ''] = /^@([+-]?\d+)(T.*)?$/.exec(value) ?? [];
    if (days === undefined) return `001${value.slice(1)}`;
    return new Date(Date.parse(`${CONTEXT.today}T00:00:00Z`) + Number(days) * 86_400_000).toISOString().slice(0, 10) + time;
  };
  const matches = ({ type, op, value }: Condition, record: unknown) => {
    const meta = type === 'user' ? field('x', 'lookup', { references: 'app_user' }) : field('x', type as FieldType);
    return matchesCondition({ field: 'x', op, value: real(type, value) as FilterCondition['value'] }, meta, real(type, record), CONTEXT);
  };

  it('answers the same about every condition', () => {
    expect(SHARED.conditions.length).toBeGreaterThan(50);
    for (const condition of SHARED.conditions) {
      const said = [...condition.yes, ...condition.no].map((v) => [v, matches(condition, v)]);
      const expected = [...condition.yes.map((v) => [v, true]), ...condition.no.map((v) => [v, false])];
      expect(said, JSON.stringify(condition)).toEqual(expected);
    }
  });

  it('never meets a condition the server refuses', () => {
    const values = new Map<string, unknown[]>();
    for (const c of SHARED.conditions) values.set(c.type, [...(values.get(c.type) ?? []), ...c.yes, ...c.no]);
    for (const condition of SHARED.refused) {
      const met = values.get(condition.type)!.filter((v) => matches(condition, v));
      expect(met, JSON.stringify(condition)).toEqual([]);
    }
  });
});

describe('visibility conditions', () => {
  it('compares text without regard to case', () => {
    expect(test('note', 'Hello World', 'contains', 'WORLD')).toBe(true);
    expect(test('note', 'Hello', 'contains', 'world')).toBe(false);
    expect(test('note', 'Hello', 'not_contains', 'world')).toBe(true);
    expect(test('note', 'Hello', 'eq', 'hello')).toBe(true);
    expect(test('note', 'Hello', 'ne', 'hello')).toBe(false);
    expect(test('note', 'Hello', 'starts_with', 'he')).toBe(true);
    expect(test('note', 'Hello', 'starts_with', 'lo')).toBe(false);
    expect(test('note', 'Hello', 'ends_with', 'LO')).toBe(true);
  });

  it('lets negations match an empty field, as the list filter does', () => {
    for (const empty of [null, undefined, '']) {
      expect(test('note', empty, 'contains', 'x')).toBe(false);
      expect(test('note', empty, 'eq', 'x')).toBe(false);
      expect(test('note', empty, 'starts_with', 'x')).toBe(false);
      expect(test('note', empty, 'not_contains', 'x')).toBe(true);
      expect(test('note', empty, 'ne', 'x')).toBe(true);
      expect(test('amount', empty, 'ne', 5)).toBe(true);
      expect(test('amount', empty, 'lt', 5)).toBe(false);
      expect(test('due', empty, 'ne', '2026-03-07')).toBe(true);
      expect(test('due', empty, 'ne', 'this_month')).toBe(true);
      expect(test('due', empty, 'lt', 'this_month')).toBe(false);
      expect(test('color', empty, 'ne', 'r')).toBe(true);
      expect(test('color', empty, 'not_in', ['r'])).toBe(true);
      expect(test('color', empty, 'in', ['r'])).toBe(false);
      expect(test('account_id', empty, 'ne', '001A')).toBe(true);
      expect(test('account_id', empty, 'eq', '001A')).toBe(false);
    }
  });

  it('tells empty from filled', () => {
    expect(test('note', '', 'empty')).toBe(true);
    expect(test('note', null, 'empty')).toBe(true);
    expect(test('note', 'x', 'empty')).toBe(false);
    expect(test('note', 'x', 'not_empty')).toBe(true);
    expect(test('count', 0, 'empty')).toBe(false);
    expect(test('count', null, 'not_empty')).toBe(false);
    expect(test('tags', [], 'empty')).toBe(true);
    expect(test('tags', null, 'empty')).toBe(true);
    expect(test('tags', ['a'], 'not_empty')).toBe(true);
    expect(test('account_id', '001A', 'not_empty')).toBe(true);
  });

  it('compares numbers as numbers, whether they come from a record or from a form', () => {
    expect(test('amount', 10, 'gt', '9.5')).toBe(true);
    expect(test('amount', '10', 'gt', 9)).toBe(true);
    // Строки сравнились бы иначе: «10» < «9».
    expect(test('amount', '10', 'lt', '9')).toBe(false);
    expect(test('amount', '1,5', 'eq', '1.50')).toBe(true);
    expect(test('amount', 5, 'gte', 5)).toBe(true);
    expect(test('amount', 5, 'lte', 4)).toBe(false);
    expect(test('amount', 5, 'ne', 5)).toBe(false);
    expect(test('count', 3, 'eq', '3')).toBe(true);
    // Недописанное число в форме — ещё не число.
    expect(test('amount', '-', 'gt', 0)).toBe(false);
    expect(test('amount', 5, 'gt', 'many')).toBe(false);
  });

  it('compares dates with a day', () => {
    expect(test('due', '2026-03-07', 'eq', '2026-03-07')).toBe(true);
    expect(test('due', '2026-03-08', 'gt', '2026-03-07')).toBe(true);
    expect(test('due', '2026-03-07', 'gt', '2026-03-07')).toBe(false);
    expect(test('due', '2026-03-07', 'gte', '2026-03-07')).toBe(true);
    expect(test('due', '2026-03-06', 'lt', '2026-03-07')).toBe(true);
    expect(test('due', '2026-03-07', 'lte', '2026-03-07')).toBe(true);
    expect(test('due', '2026-03-07', 'ne', '2026-03-07')).toBe(false);
    expect(test('due', 'someday', 'eq', '2026-03-07')).toBe(false);
  });

  it('compares dates with a period counted from today', () => {
    // Сегодня 2026-03-07: месяц — март, «последние 7 дней» — с 1 по 7 марта.
    expect(test('due', '2026-03-31', 'eq', 'this_month')).toBe(true);
    expect(test('due', '2026-04-01', 'eq', 'this_month')).toBe(false);
    expect(test('due', '2026-04-01', 'ne', 'this_month')).toBe(true);
    expect(test('due', '2026-04-01', 'gt', 'this_month')).toBe(true);
    expect(test('due', '2026-03-31', 'gt', 'this_month')).toBe(false);
    expect(test('due', '2026-03-31', 'lte', 'this_month')).toBe(true);
    expect(test('due', '2026-02-28', 'lt', 'this_month')).toBe(true);
    expect(test('due', '2026-03-01', 'lt', 'this_month')).toBe(false);
    expect(test('due', '2026-03-01', 'gte', 'this_month')).toBe(true);
    expect(test('due', '2026-03-01', 'eq', 'last_n_days:7')).toBe(true);
    expect(test('due', '2026-02-28', 'eq', 'last_n_days:7')).toBe(false);
    expect(test('due', '2026-03-07', 'eq', 'today')).toBe(true);
    // Неизвестный период не подходит ничему.
    expect(test('due', '2026-03-07', 'eq', 'this_decade')).toBe(false);
    expect(test('due', '2026-03-07', 'ne', 'this_decade')).toBe(false);
  });

  it('compares a date with time by its day on the local clock', () => {
    // Тесты идут в UTC.
    expect(test('seen', '2026-03-07T23:30:00Z', 'eq', '2026-03-07')).toBe(true);
    expect(test('seen', '2026-03-08T00:10:00Z', 'eq', '2026-03-07')).toBe(false);
    expect(test('seen', '2026-03-07T10:00:00.000Z', 'eq', 'today')).toBe(true);
    expect(test('seen', '2026-03-06T10:00:00.000Z', 'lt', 'today')).toBe(true);
    expect(test('seen', 'not a time', 'eq', 'today')).toBe(false);
  });

  it('takes today from the clock unless told otherwise', () => {
    const due = FIELDS.find((f) => f.name === 'due')!;
    const today = new Date().toISOString().slice(0, 10);
    expect(matchesCondition({ field: 'due', op: 'eq', value: 'today' }, due, today, { userId: null })).toBe(true);
  });

  it('compares checkboxes with yes or no', () => {
    expect(test('active', true, 'eq', true)).toBe(true);
    expect(test('active', false, 'eq', true)).toBe(false);
    expect(test('active', false, 'eq', false)).toBe(true);
    expect(test('active', true, 'eq', false)).toBe(false);
  });

  it('compares picklists exactly', () => {
    expect(test('color', 'r', 'eq', 'r')).toBe(true);
    expect(test('color', 'R', 'eq', 'r')).toBe(false);
    expect(test('color', 'g', 'ne', 'r')).toBe(true);
    expect(test('color', 'g', 'in', ['r', 'g'])).toBe(true);
    expect(test('color', 'b', 'in', ['r', 'g'])).toBe(false);
    expect(test('color', 'b', 'not_in', ['r', 'g'])).toBe(true);
    expect(test('tags', ['a', 'b'], 'in', ['b', 'c'])).toBe(true);
    expect(test('tags', ['a'], 'in', ['b', 'c'])).toBe(false);
    expect(test('tags', ['a'], 'not_in', ['b', 'c'])).toBe(true);
    expect(test('tags', null, 'not_in', ['b'])).toBe(true);
    expect(test('tags', ['b'], 'not_in', ['b'])).toBe(false);
  });

  it('compares references with a record and with the current user', () => {
    expect(test('account_id', '001A', 'eq', '001A')).toBe(true);
    expect(test('account_id', '001B', 'eq', '001A')).toBe(false);
    expect(test('account_id', '001B', 'ne', '001A')).toBe(true);
    expect(test('owner_id', ME, 'me')).toBe(true);
    expect(test('owner_id', OTHER, 'me')).toBe(false);
    expect(test('owner_id', null, 'me')).toBe(false);
    const owner = FIELDS.find((f) => f.name === 'owner_id')!;
    expect(matchesCondition({ field: 'owner_id', op: 'me' }, owner, null, { userId: null })).toBe(false);
  });

  // Список записей задают через API: панель условий его не предлагает, а решить страница обязана так же, как сервер.
  it('compares references with a list of records', () => {
    const account = FIELDS.find((f) => f.name === 'account_id')!;
    const matches = (value: unknown, op: FilterOp) =>
      matchesCondition({ field: 'account_id', op, value: ['001A', '001B'] }, account, value, CONTEXT);
    expect([matches('001B', 'in'), matches('001C', 'in'), matches(null, 'in')]).toEqual([true, false, false]);
    expect([matches('001B', 'not_in'), matches('001C', 'not_in'), matches(null, 'not_in')]).toEqual([false, true, true]);
  });

  it('does not match with an operator the field does not have', () => {
    const condition = (name: string, op: FilterOp, value?: FilterCondition['value']) =>
      matchesCondition({ field: name, op, value }, FIELDS.find((f) => f.name === name)!, 'x', CONTEXT);
    expect(condition('active', 'ne', true)).toBe(false);
    expect(condition('amount', 'contains', 'x')).toBe(false);
    expect(condition('color', 'gt', 'a')).toBe(false);
    expect(condition('tags', 'eq', 'x')).toBe(false);
    expect(condition('account_id', 'gt', 'x')).toBe(false);
    expect(condition('due', 'contains', 'x')).toBe(false);
  });
});

describe('visibility filters', () => {
  const record = { note: 'Hello', amount: 10, active: true };
  const yes: FilterCondition = { field: 'active', op: 'eq', value: true };
  const no: FilterCondition = { field: 'amount', op: 'gt', value: 100 };

  it('shows everything that has no conditions', () => {
    expect(matchesFilter(null, record, FIELDS, CONTEXT)).toBe(true);
    expect(matchesFilter(undefined, record, FIELDS, CONTEXT)).toBe(true);
    expect(matchesFilter({ conditions: [] }, record, FIELDS, CONTEXT)).toBe(true);
    expect(matchesFilter({ logic: 'or', conditions: [] }, record, FIELDS, CONTEXT)).toBe(true);
  });

  it('needs all conditions, or any of them', () => {
    expect(matchesFilter({ conditions: [yes] }, record, FIELDS, CONTEXT)).toBe(true);
    expect(matchesFilter({ conditions: [yes, no] }, record, FIELDS, CONTEXT)).toBe(false);
    expect(matchesFilter({ logic: 'and', conditions: [yes, no] }, record, FIELDS, CONTEXT)).toBe(false);
    expect(matchesFilter({ logic: 'or', conditions: [yes, no] }, record, FIELDS, CONTEXT)).toBe(true);
    expect(matchesFilter({ logic: 'or', conditions: [no, no] }, record, FIELDS, CONTEXT)).toBe(false);
  });

  it('reads a field the record does not have as empty', () => {
    expect(matchesFilter({ conditions: [{ field: 'color', op: 'empty' }] }, record, FIELDS, CONTEXT)).toBe(true);
    expect(matchesFilter({ conditions: [{ field: 'color', op: 'eq', value: 'r' }] }, {}, FIELDS, CONTEXT)).toBe(false);
  });

  it('never meets a condition on a field the object no longer has', () => {
    const gone: FilterCondition = { field: 'gone', op: 'ne', value: 'x' };
    expect(matchesFilter({ conditions: [gone] }, record, FIELDS, CONTEXT)).toBe(false);
    expect(matchesFilter({ conditions: [{ field: 'gone', op: 'empty' }] }, record, FIELDS, CONTEXT)).toBe(false);
    expect(matchesFilter({ logic: 'or', conditions: [gone, yes] }, record, FIELDS, CONTEXT)).toBe(true);
  });

  it('never meets a condition on a field hidden from the user, not even a negation', () => {
    // Скрытого правами роли поля нет в описании (docs/field-permissions.md): это не пустое поле,
    // а поле, которого пользователю не видно, — условие по нему не выполнено.
    const visible = FIELDS.filter((f) => !['note', 'tags', 'color', 'owner_id'].includes(f.name));
    const hidden: FilterCondition[] = [
      { field: 'note', op: 'not_contains', value: 'x' },
      { field: 'note', op: 'ne', value: 'x' },
      { field: 'tags', op: 'not_in', value: ['x'] },
      { field: 'color', op: 'not_in', value: ['x'] },
      { field: 'color', op: 'empty' },
      { field: 'color', op: 'not_empty' },
      { field: 'owner_id', op: 'me' },
    ];
    // Те же условия по видимому полю выполнены: значения записи им подходят.
    const all = { note: 'Hello', tags: ['a'], color: null, owner_id: ME };
    expect(hidden.filter((c) => !matchesFilter({ conditions: [c] }, all, FIELDS, CONTEXT))).toEqual([
      { field: 'color', op: 'not_empty' },
    ]);
    for (const condition of hidden) {
      expect(matchesFilter({ conditions: [condition] }, all, visible, CONTEXT), JSON.stringify(condition)).toBe(false);
      // При ИЛИ решают остальные условия.
      expect(matchesFilter({ logic: 'or', conditions: [condition, yes] }, record, visible, CONTEXT)).toBe(true);
      expect(matchesFilter({ logic: 'or', conditions: [condition, no] }, record, visible, CONTEXT)).toBe(false);
    }
  });

  it('combines conditions by number', () => {
    const conditions: FilterCondition[] = [
      { field: 'note', op: 'eq', value: 'a' },
      { field: 'count', op: 'gt', value: 1 },
      { field: 'active', op: 'eq', value: true },
    ];
    const shown = (expression: string, record: Record<string, unknown>) =>
      matchesFilter({ conditions, expression }, record, FIELDS, CONTEXT);
    expect(shown('1 AND (2 OR 3)', { note: 'a', count: 0, active: true })).toBe(true);
    expect(shown('1 AND (2 OR 3)', { note: 'b', count: 5, active: true })).toBe(false);
    expect(shown('1 AND (2 OR 3)', { note: 'a' })).toBe(false);
    // Пустое поле условию не удовлетворяет — NOT от него истинно, как на сервере.
    expect(shown('NOT 2 AND 1 AND NOT 3', { note: 'a', count: null })).toBe(true);
    // Непонятное выражение ничего не показывает.
    expect(shown('1 AND 2 OR 3', { note: 'a', count: 5, active: true })).toBe(false);
    // Поля нет: NOT его условия не выполнено тоже.
    const gone: FilterCondition[] = [{ field: 'gone', op: 'empty' }];
    expect(matchesFilter({ conditions: gone, expression: 'NOT 1' }, {}, FIELDS, CONTEXT)).toBe(false);
  });
});
