import { describe, expect, it } from 'vitest';

import type { FieldMeta, FieldType, ListFilter } from '../api';
import { filterChips, nextShown, shownFilter, shownToFilter, withoutChip } from './shownFilter';

function field(name: string, type: FieldType): FieldMeta {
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
  } as FieldMeta;
}

const FIELDS = [field('name', 'text'), field('phone', 'text'), field('active', 'checkbox')];
const OR: ListFilter = {
  logic: 'or',
  conditions: [
    { field: 'name', op: 'contains', value: 'a' },
    { field: 'phone', op: 'contains', value: '7' },
  ],
};

/** Снимает плашки по одной, как крестиками, через `nextShown`. */
function removeAll(filter: ListFilter, count: number) {
  let shown = shownFilter(filter, FIELDS, 'row');
  for (let i = 0; i < count; i++) {
    const [chip] = filterChips(shown, FIELDS, []);
    shown = nextShown(withoutChip(shown, chip!), FIELDS);
  }
  return shown;
}

describe('the filter joined with OR in the row', () => {
  it('is shown as chips and keeps the OR', () => {
    const shown = shownFilter(OR, FIELDS, 'row');
    expect(shown.or).toBe(true);
    expect(filterChips(shown, FIELDS, ['name', 'phone']).map((c) => c.condition)).toEqual(OR.conditions);
    expect(shownToFilter(shown, FIELDS)).toEqual(OR);
  });

  it('gives the row back when one condition is left: it goes into its cell', () => {
    const shown = removeAll(OR, 1);
    expect(shown.or).toBe(false);
    expect(shown.model.items.map((i) => [i.field, i.value])).toEqual([['phone', '7']]);
    expect(filterChips(shown, FIELDS, ['name', 'phone'])).toEqual([]);
    expect(shownToFilter(shown, FIELDS)).toEqual({ conditions: [OR.conditions[1]] });
  });

  it('gives the row back when every chip is removed', () => {
    const shown = removeAll(OR, 2);
    expect(shown.or).toBe(false);
    expect(shownToFilter(shown, FIELDS)).toEqual({ conditions: [] });
  });

  it('stays OR while two conditions are left', () => {
    const three: ListFilter = { ...OR, conditions: [...OR.conditions, { field: 'active', op: 'eq', value: true }] };
    const shown = removeAll(three, 1);
    expect(shown.or).toBe(true);
    expect(shownToFilter(shown, FIELDS).logic).toBe('or');
  });
});

describe('filterChips', () => {
  const filter: ListFilter = {
    conditions: [
      { field: 'name', op: 'contains', value: 'a' },
      { field: 'phone', op: 'starts_with', value: '7' },
    ],
  };

  it('shows in the row only what the cells do not show', () => {
    const shown = shownFilter(filter, FIELDS, 'row');
    expect(filterChips(shown, FIELDS, ['name', 'phone']).map((c) => c.key)).toEqual(['rest 0']);
    // Колонка Name скрыта — её условие плашкой.
    expect(filterChips(shown, FIELDS, ['phone']).map((c) => c.key)).toEqual(['cell name', 'rest 0']);
    // Строка спрятана — все условия.
    expect(filterChips(shown, FIELDS, []).map((c) => c.condition)).toEqual(filter.conditions);
  });

  it('shows every finished condition of the panel and removes the one asked', () => {
    const shown = shownFilter(filter, FIELDS, 'panel');
    const chips = filterChips(shown, FIELDS, ['name', 'phone']);
    expect(chips.map((c) => c.condition)).toEqual(filter.conditions);
    expect(shownToFilter(withoutChip(shown, chips[0]!), FIELDS)).toEqual({ conditions: [filter.conditions[1]] });
  });
});
