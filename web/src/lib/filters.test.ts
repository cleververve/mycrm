import { describe, expect, it } from 'vitest';

import type { FieldMeta, FieldType, ListFilter } from '../api';
import {
  NO_FILTER,
  describeCondition,
  filterKey,
  filterOperators,
  filterOptions,
  filterParam,
  filterRecordIds,
  parseFilterParam,
  relatedListUrl,
  toCondition,
  toFilter,
  toModel,
  withField,
  withNumbers,
  withOperator,
} from './filters';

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
    text_format: null,
    ...extra,
  };
}

const COLOR = field('color', 'picklist', {
  picklist_values: [
    { value: 'r', label: 'Red', active: true, default: false },
    { value: 'g', label: 'Green', active: false, default: false },
  ],
});
const FIELDS = [
  field('note', 'text'),
  field('amount', 'decimal', { scale: 2 }),
  field('active', 'checkbox'),
  field('due', 'date'),
  field('seen', 'datetime'),
  COLOR,
  field('tags', 'multipicklist', { picklist_values: COLOR.picklist_values }),
  field('maker_id', 'lookup', { label: 'Maker', references: 'account' }),
];

describe('toCondition', () => {
  it('drops conditions without a value', () => {
    for (const value of [undefined, null, '', '   ', []]) {
      expect(toCondition({ field: 'note', operator: 'eq', value })).toBeNull();
    }
  });

  it('keeps zero and false', () => {
    expect(toCondition({ field: 'amount', operator: 'eq', value: 0 })).toEqual({ field: 'amount', op: 'eq', value: 0 });
    expect(toCondition({ field: 'active', operator: 'eq', value: false })?.value).toBe(false);
  });

  it('waits for the number of days of a period', () => {
    expect(toCondition({ field: 'due', operator: 'eq', value: { period: 'last_n_days', days: '' } })).toBeNull();
    expect(toCondition({ field: 'due', operator: 'lt', value: 'last_n_days:30' })?.value).toBe('last_n_days:30');
  });

  it('trims text and needs no value for "is empty"', () => {
    expect(toCondition({ field: 'note', operator: 'contains', value: ' a b ' })?.value).toBe('a b');
    expect(toCondition({ field: 'note', operator: 'empty', value: 'left over' })).toEqual({ field: 'note', op: 'empty' });
    expect(toCondition({ field: 'note', operator: 'not_empty' })).toEqual({ field: 'note', op: 'not_empty' });
  });
});

describe('toFilter and toModel', () => {
  it('turns the text of a yes/no list into a boolean', () => {
    const value = (v: unknown) => toFilter({ items: [{ field: 'active', operator: 'eq', value: v }] }, FIELDS).conditions[0]?.value;
    expect(value('true')).toBe(true);
    expect(value('false')).toBe(false);
    expect(value(false)).toBe(false);
  });

  it('keeps "or" only between two ready conditions', () => {
    const ready = { field: 'note', operator: 'eq', value: 'x' };
    const draft = { field: 'note', operator: 'eq' };
    expect(toFilter({ items: [ready, draft], logicOperator: 'or' }, FIELDS)).toEqual({
      conditions: [{ field: 'note', op: 'eq', value: 'x' }],
    });
    expect(toFilter({ items: [ready, ready], logicOperator: 'or' }, FIELDS).logic).toBe('or');
    expect(toFilter({ items: [ready, ready], logicOperator: 'and' }, FIELDS).logic).toBeUndefined();
  });

  it('survives a round trip', () => {
    const filter: ListFilter = {
      logic: 'or',
      conditions: [
        { field: 'color', op: 'in', value: ['r'] },
        { field: 'active', op: 'eq', value: true },
        { field: 'due', op: 'empty' },
      ],
    };
    const model = toModel(filter);
    expect(model.items.map((i) => i.id)).toEqual([1, 2, 3]);
    expect(toFilter(model, FIELDS)).toEqual(filter);
  });
});

describe('page address', () => {
  const some: ListFilter = { conditions: [{ field: 'note', op: 'eq', value: 'x' }] };

  it('needs no parameter while the filter is the one of the view', () => {
    expect(parseFilterParam(null, some)).toEqual(some);
    expect(filterParam(some, some)).toBeNull();
    // Снятый фильтр отличается от фильтра представления и остаётся снятым после перезагрузки.
    expect(filterParam(NO_FILTER, some)).toBe('');
    expect(parseFilterParam('', some)).toEqual(NO_FILTER);
    expect(filterParam(NO_FILTER, NO_FILTER)).toBeNull();
    expect(parseFilterParam(filterParam(some, NO_FILTER), NO_FILTER)).toEqual(some);
  });

  it('compares filters regardless of the order of keys', () => {
    const fromDatabase = JSON.parse('{"conditions":[{"op":"eq","field":"note","value":"x"}]}') as ListFilter;
    expect(filterParam(some, fromDatabase)).toBeNull();
    expect(filterKey({ ...some, logic: 'and' })).toBe(filterKey(some));
    const two: ListFilter = { conditions: [...some.conditions, ...some.conditions] };
    expect(filterKey({ ...two, logic: 'or' })).not.toBe(filterKey(two));
    expect(filterKey({ conditions: [{ field: 'note', op: 'eq', value: 'y' }] })).not.toBe(filterKey(some));
    // Порядок условий отбора не меняет.
    const pair: ListFilter = {
      conditions: [
        { field: 'note', op: 'eq', value: 'x' },
        { field: 'phone', op: 'empty' },
      ],
    };
    expect(filterKey({ conditions: [...pair.conditions].reverse() })).toBe(filterKey(pair));
  });

  it('ignores a broken parameter', () => {
    for (const param of ['{', 'null', '[]', '{"conditions":1}', '{"conditions":[null]}', '{"conditions":[{"field":"a"}]}']) {
      expect(parseFilterParam(param, some)).toEqual(NO_FILTER);
    }
  });

  it('links to the records of a parent', () => {
    const url = new URL(relatedListUrl('lead', 'converted_account_id', '001A'), 'http://x');
    expect(url.pathname).toBe('/o/lead');
    expect(url.searchParams.get('view')).toBe('all');
    expect(parseFilterParam(url.searchParams.get('filter'), NO_FILTER)).toEqual({
      conditions: [{ field: 'converted_account_id', op: 'eq', value: '001A' }],
    });
  });
});

describe('describeCondition', () => {
  const text = (condition: ListFilter['conditions'][number]) =>
    describeCondition(condition, FIELDS, { '001A': { name: 'Acme', object: 'account' } });

  it('speaks in labels', () => {
    expect(text({ field: 'active', op: 'eq', value: false })).toBe('Active is No');
    expect(text({ field: 'color', op: 'in', value: ['r', 'g', 'old'] })).toBe('Color is any of Red, Green, old');
    expect(text({ field: 'tags', op: 'not_in', value: ['r'] })).toBe('Tags includes none of Red');
    expect(text({ field: 'maker_id', op: 'eq', value: '001A' })).toBe('Maker is Acme');
    expect(text({ field: 'maker_id', op: 'ne', value: '001B' })).toBe('Maker is not 001B');
    expect(text({ field: 'note', op: 'empty' })).toBe('Note is empty');
    expect(text({ field: 'amount', op: 'gte', value: 10.125 })).toBe('Amount ≥ 10.125');
  });

  it('shows the day of a date and time without shifting it', () => {
    const day = new Date(2026, 2, 1).toLocaleDateString();
    expect(text({ field: 'seen', op: 'gt', value: '2026-03-01' })).toBe(`Seen is after ${day}`);
    expect(text({ field: 'due', op: 'lte', value: '2026-03-01' })).toBe(`Due is on or before ${day}`);
  });

  it('names the period of a relative date', () => {
    expect(text({ field: 'due', op: 'eq', value: 'this_month' })).toBe('Due is this month');
    expect(text({ field: 'due', op: 'lt', value: 'today' })).toBe('Due is before today');
    expect(text({ field: 'seen', op: 'ne', value: 'last_n_days:30' })).toBe('Seen is not in the last 30 days');
    expect(text({ field: 'seen', op: 'lt', value: 'last_n_days:30' })).toBe('Seen is before the last 30 days');
    expect(text({ field: 'due', op: 'empty' })).toBe('Due is empty');
    // В тексте то же слово — просто слово.
    expect(text({ field: 'note', op: 'eq', value: 'this_month' })).toBe('Note equals this_month');
  });

  it('shows an unknown field as it is', () => {
    expect(text({ field: 'nope', op: 'eq', value: 'x' })).toBe('nope eq x');
  });
});

describe('filter inputs', () => {
  it('offers inactive picklist values and the ones already chosen', () => {
    expect(filterOptions(COLOR, { items: [] }).map((o) => o.label)).toEqual(['Red', 'Green']);
    const items = [
      { field: 'color', operator: 'in', value: ['r', 'old'] },
      { field: 'tags', operator: 'in', value: ['other'] },
    ];
    expect(filterOptions(COLOR, { items }).map((o) => o.value)).toEqual(['r', 'g', 'old']);
  });

  it('asks for the names of the chosen records only', () => {
    const filter: ListFilter = {
      conditions: [
        { field: 'maker_id', op: 'eq', value: '001A' },
        { field: 'maker_id', op: 'empty' },
        { field: 'note', op: 'eq', value: 'x' },
      ],
    };
    expect(filterRecordIds(filter, FIELDS)).toEqual(['001A']);
    expect(filterRecordIds({ conditions: [{ field: 'maker_id', op: 'in', value: ['001A', '001B'] }] }, FIELDS)).toEqual(['001A', '001B']);
  });

  it('offers "is me" only for references to users', () => {
    const owner = field('owner_id', 'lookup', { label: 'Owner', references: 'app_user' });
    expect(filterOperators(owner).map((o) => o.op)).toContain('me');
    // Первая операция ставится сама при выборе колонки и не должна сразу что-то отбирать.
    for (const f of [...FIELDS, owner]) expect(filterOperators(f)[0]?.input, f.name).not.toBe('none');
    expect(filterOperators(field('maker_id', 'lookup', { references: 'account' })).map((o) => o.op)).not.toContain('me');
    const condition = toCondition({ field: 'owner_id', operator: 'me', value: 'left over' });
    expect(condition).toEqual({ field: 'owner_id', op: 'me' });
    expect(describeCondition(condition!, [owner], {})).toBe('Owner is me');
  });

  it('has operators for every type of a list column', () => {
    for (const f of FIELDS) expect(filterOperators(f).length, f.name).toBeGreaterThan(0);
  });
});

describe('editing a condition', () => {
  const find = (name: string) => FIELDS.find((f) => f.name === name)!;

  it('starts over when the field changes', () => {
    const item = { id: 7, field: 'note', operator: 'starts_with', value: 'abc' };
    expect(withField(item, find('amount'))).toEqual({ id: 7, field: 'amount', operator: 'eq', value: undefined });
    // Флажок сразу отбирает отмеченные: выбирать больше нечего.
    expect(withField(item, find('active'))).toEqual({ id: 7, field: 'active', operator: 'eq', value: 'true' });
    expect(toCondition(withField(item, find('active')))).toEqual({ field: 'active', op: 'eq', value: 'true' });
    expect(toCondition(withField(item, find('amount')))).toBeNull();
  });

  it('takes only numbers for number fields', () => {
    const items = [
      { id: 1, field: 'amount', operator: 'gt', value: ' 1,5 ' },
      { id: 2, field: 'amount', operator: 'gt', value: 'many' },
      { id: 3, field: 'amount', operator: 'gt', value: '-' },
      { id: 4, field: 'amount', operator: 'empty' },
      { id: 5, field: 'note', operator: 'contains', value: '1,5' },
    ];
    const model = withNumbers({ items, logicOperator: 'or' }, FIELDS);
    expect(model.items.map((i) => i.value)).toEqual(['1.5', undefined, undefined, undefined, '1,5']);
    expect(toFilter(model, FIELDS)).toEqual({
      logic: 'or',
      conditions: [
        { field: 'amount', op: 'gt', value: '1.5' },
        { field: 'amount', op: 'empty' },
        { field: 'note', op: 'contains', value: '1,5' },
      ],
    });
  });

  it('keeps the value while it is entered the same way', () => {
    const item = { id: 1, field: 'note', operator: 'contains', value: 'abc' };
    expect(withOperator(item, find('note'), 'ends_with')).toEqual({ ...item, operator: 'ends_with' });
    expect(withOperator(item, find('note'), 'empty')).toEqual({ ...item, operator: 'empty', value: undefined });
    const one = { id: 2, field: 'color', operator: 'eq', value: 'r' };
    expect(withOperator(one, COLOR, 'ne').value).toBe('r');
    // Одно значение и список значений вводятся по-разному.
    expect(withOperator(one, COLOR, 'in').value).toBeUndefined();
  });
});
