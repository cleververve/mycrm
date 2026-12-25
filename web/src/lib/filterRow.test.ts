import { describe, expect, it } from 'vitest';

import type { FieldMeta, FieldType, ListFilter } from '../api';
import { joinRow, rowKind, rowOperators, rowProblem, rowText, splitForRow } from './filterRow';

function field(name: string, type: FieldType, extra: Partial<FieldMeta> = {}): FieldMeta {
  return {
    name,
    label: name.charAt(0).toUpperCase() + name.slice(1),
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
    ...extra,
  } as FieldMeta;
}

const NAME = field('name', 'text');
const INDUSTRY = field('industry', 'picklist', { picklist_values: [] });
const ACTIVE = field('active', 'checkbox');
const REVENUE = field('revenue', 'decimal');
const CREATED = field('created_date', 'datetime');
const PARENT = field('parent_id', 'lookup', { references: 'account' });
const PARENT_NAME = field('parent_id.name', 'text', { label: 'Parent › Name' });
const PARENT_INDUSTRY = field('parent_id.industry', 'picklist', { picklist_values: [] });
const CREATOR = field('created_by_id', 'lookup', { references: 'app_user' });
const ID = field('id', 'id');
const AVAILABLE = [NAME, INDUSTRY, ACTIVE, REVENUE, CREATED, PARENT, PARENT_NAME, PARENT_INDUSTRY, CREATOR, ID];

describe('rowKind', () => {
  it('gives each column the cell of its type', () => {
    expect([NAME, INDUSTRY, ACTIVE, REVENUE, CREATED].map((f) => rowKind(f, AVAILABLE))).toEqual([
      'text',
      'options',
      'checkbox',
      'number',
      'date',
    ]);
    expect(rowKind(PARENT_INDUSTRY, AVAILABLE)).toBe('options');
  });

  it('searches a reference by the name of the record only when the list knows that name', () => {
    expect(rowKind(PARENT, AVAILABLE)).toBe('reference');
    // Название записи ищется в ячейке ссылки, у колонки названия своей нет.
    expect(rowKind(PARENT_NAME, AVAILABLE)).toBeNull();
    expect(rowKind(PARENT_NAME, AVAILABLE.filter((f) => f !== PARENT))).toBe('text');
    expect(rowKind(CREATOR, AVAILABLE)).toBeNull();
    expect(rowKind(ID, AVAILABLE)).toBeNull();
  });
});

describe('rowOperators', () => {
  it('has one operator for text, options and checkboxes and the panel ones for numbers', () => {
    expect(rowOperators(NAME, 'text').map((o) => o.op)).toEqual(['contains']);
    expect(rowOperators(INDUSTRY, 'options').map((o) => o.op)).toEqual(['in']);
    expect(rowOperators(ACTIVE, 'checkbox').map((o) => o.op)).toEqual(['eq']);
    expect(rowOperators(REVENUE, 'number').map((o) => o.op)).toContain('gte');
  });
});

describe('rowText', () => {
  it('drops the stars at the edges, as orgbench does', () => {
    expect(rowText('  *acme* ')).toBe('acme');
    expect(rowText('**a*b**')).toBe('a*b');
    expect(rowText('*')).toBe('');
  });
});

describe('splitForRow and joinRow', () => {
  it('puts each condition into the cell of its column and gives the same filter back', () => {
    const filter: ListFilter = {
      conditions: [
        { field: 'name', op: 'contains', value: 'ac' },
        { field: 'industry', op: 'in', value: ['Banking'] },
        { field: 'active', op: 'eq', value: false },
        { field: 'revenue', op: 'gte', value: 10 },
        { field: 'parent_id.name', op: 'contains', value: 'glo' },
      ],
    };
    const row = splitForRow(filter, AVAILABLE);
    expect(row.rest).toEqual([]);
    expect(row.model.items.map((i) => [i.field, i.operator, i.value])).toEqual([
      ['name', 'contains', 'ac'],
      ['industry', 'in', ['Banking']],
      ['active', 'eq', 'false'],
      ['revenue', 'gte', 10],
      ['parent_id', 'contains', 'glo'],
    ]);
    expect(joinRow(row, AVAILABLE)).toEqual(filter);
  });

  it('keeps for the chips what has no cell: other operators, a second condition, unknown fields', () => {
    const filter: ListFilter = {
      conditions: [
        { field: 'name', op: 'starts_with', value: 'A' },
        { field: 'revenue', op: 'gt', value: 1 },
        { field: 'revenue', op: 'lt', value: 9 },
        { field: 'parent_id', op: 'eq', value: '001' },
        { field: 'created_date', op: 'gte', value: 'last_n_days:7' },
        { field: 'created_date', op: 'lt', value: '2026-12-01' },
        { field: 'parent_id.name', op: 'contains', value: '*glo' },
      ],
    };
    const row = splitForRow(filter, AVAILABLE);
    expect(row.model.items.map((i) => i.field)).toEqual(['revenue', 'created_date']);
    expect(row.model.items[1]?.value).toBe('2026-12-01');
    expect(row.rest.map((c) => `${c.field} ${c.op}`)).toEqual([
      'name starts_with',
      'revenue lt',
      'parent_id eq',
      'created_date gte',
      'parent_id.name contains',
    ]);
    // Условие со звёздочкой ячейка изменила бы — оно остаётся как было.
    expect(joinRow(row, AVAILABLE).conditions).toContainEqual({ field: 'parent_id.name', op: 'contains', value: '*glo' });
    expect(joinRow(row, AVAILABLE).conditions).toHaveLength(7);
  });

  it('leaves a filter joined with OR to the chips and keeps the OR', () => {
    const filter: ListFilter = {
      logic: 'or',
      conditions: [
        { field: 'name', op: 'contains', value: 'a' },
        { field: 'active', op: 'eq', value: true },
      ],
    };
    const row = splitForRow(filter, AVAILABLE);
    expect([row.model.items.length, row.rest.length, row.or]).toEqual([0, 2, true]);
    expect(joinRow(row, AVAILABLE)).toEqual(filter);
    // Два условия по И из плашек остаются связаны по И.
    const and = splitForRow({ conditions: filter.conditions.map((c) => ({ ...c, op: 'ne' as const })) }, AVAILABLE);
    expect(joinRow(and, AVAILABLE).logic).toBeUndefined();
  });

  it('builds conditions from the cells: stars dropped, references by name, checkboxes as booleans', () => {
    const row = {
      model: {
        items: [
          { field: 'name', operator: 'contains', value: ' *ac* ' },
          { field: 'parent_id', operator: 'contains', value: 'glo' },
          { field: 'active', operator: 'eq', value: 'true' },
          { field: 'industry', operator: 'in', value: [] },
          { field: 'revenue', operator: 'gt', value: '' },
          { field: 'created_date', operator: 'empty' },
        ],
      },
      rest: [],
      or: false,
    };
    expect(joinRow(row, AVAILABLE).conditions).toEqual([
      { field: 'name', op: 'contains', value: 'ac' },
      { field: 'parent_id.name', op: 'contains', value: 'glo' },
      { field: 'active', op: 'eq', value: true },
      { field: 'created_date', op: 'empty' },
    ]);
  });
});

describe('rowProblem', () => {
  it('says why the row cannot show a filter', () => {
    expect(rowProblem({ conditions: [{ field: 'name', op: 'contains', value: 'a' }] }, AVAILABLE)).toBeNull();
    expect(
      rowProblem(
        {
          logic: 'or',
          conditions: [
            { field: 'name', op: 'empty' },
            { field: 'active', op: 'eq', value: true },
          ],
        },
        AVAILABLE,
      ),
    ).toMatch(/OR/);
    expect(
      rowProblem(
        {
          conditions: [
            { field: 'revenue', op: 'gt', value: 1 },
            { field: 'revenue', op: 'lt', value: 9 },
          ],
        },
        AVAILABLE,
      ),
    ).toBe('“Revenue” has more than one condition');
    expect(rowProblem({ conditions: [{ field: 'created_date', op: 'eq', value: 'this_month' }] }, AVAILABLE)).toBe(
      '“Created_date” is compared with a period, and the row takes only a date',
    );
    expect(rowProblem({ conditions: [{ field: 'name', op: 'contains', value: '*ab' }] }, AVAILABLE)).toBe(
      '“Name” is searched with * or spaces at the edges, and the row drops them',
    );
    expect(rowProblem({ conditions: [{ field: 'name', op: 'starts_with', value: 'A' }] }, AVAILABLE)).toBe(
      'the condition “Name starts with” has no place in the row',
    );
  });
});
