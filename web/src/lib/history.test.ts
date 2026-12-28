import { describe, expect, it } from 'vitest';

import type { FieldMeta, FieldType, HistoryRow } from '../api';
import {
  canTrackHistory,
  firstHistory,
  hasMoreHistory,
  historyField,
  historyIds,
  historyTitle,
  newHistoryBlock,
  plainValue,
  storedHistory,
  trackedCount,
  tracksHistory,
  withMoreHistory,
} from './history';

function field(name: string, type: FieldType = 'text', extra: Partial<FieldMeta> = {}): FieldMeta {
  return {
    name,
    label: name.charAt(0).toUpperCase() + name.slice(1),
    type,
    required: false,
    read_only: false,
    system: false,
    custom: true,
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

const FIELDS = [
  field('phone', 'text', { track_history: true }),
  field('owner_id', 'lookup', { references: 'app_user', track_history: true }),
  field('parent_id', 'lookup', { references: 'account' }),
  field('rating', 'picklist'),
];

let lastId = 0;
function row(event: HistoryRow['event'], extra: Partial<HistoryRow> = {}): HistoryRow {
  lastId += 1;
  return {
    id: lastId,
    date: '2026-12-15T14:15:49.676634+00:00',
    event,
    field: null,
    old: null,
    new: null,
    by: { id: '005000000000001', name: 'Admin' },
    ...extra,
  };
}

describe('fields that track history', () => {
  it('are fields whose value is entered', () => {
    expect(canTrackHistory(field('phone'))).toBe(true);
    expect(canTrackHistory(field('id', 'id', { read_only: true }))).toBe(false);
    const rollup = { object: 'line', relationship: 'order_id', function: 'count', field: null } as const;
    expect(canTrackHistory(field('lines', 'integer', { rollup }))).toBe(false);
  });

  it('are counted per object', () => {
    expect(trackedCount(FIELDS)).toBe(2);
    expect(tracksHistory(FIELDS)).toBe(true);
    expect(tracksHistory([field('phone')])).toBe(false);
  });
});

describe('the History block', () => {
  it('is titled History unless it has a title of its own', () => {
    expect(historyTitle(newHistoryBlock())).toBe('History');
    expect(historyTitle({ label: '  ' })).toBe('History');
    expect(historyTitle({ label: ' Changes ' })).toBe('Changes');
  });

  it('is stored without blank titles and empty conditions', () => {
    expect(storedHistory({ ...newHistoryBlock(), label: ' ', rows: 25, visibility: { conditions: [] } })).toEqual({
      type: 'history',
      label: null,
      rows: 25,
      visibility: null,
    });
  });
});

describe('a row of history', () => {
  it('names the event in the Field column when no field changed', () => {
    expect(historyField(row('created'), FIELDS)).toEqual({ label: 'Created.', meta: null });
    expect(historyField(row('deleted'), FIELDS).label).toBe('Deleted.');
    expect(historyField(row('restored'), FIELDS).label).toBe('Restored.');
  });

  it('labels a changed field and gives its metadata for the values', () => {
    const changed = historyField(row('changed', { field: 'phone', old: '1', new: '2' }), FIELDS);
    expect(changed.label).toBe('Phone');
    expect(changed.meta).toBe(FIELDS[0]);
  });

  it('shows a field the object no longer has by its API name, its values as text', () => {
    expect(historyField(row('changed', { field: 'fax' }), FIELDS)).toEqual({ label: 'fax', meta: null });
    expect(plainValue(null)).toBe('');
    expect(plainValue('555-0100')).toBe('555-0100');
    expect(plainValue(12.5)).toBe('12.5');
    expect(plainValue(false)).toBe('false');
    expect(plainValue(['a', 'b'])).toBe('a; b');
    expect(plainValue({ x: 1 })).toBe('{"x":1}');
  });

  it('asks for the names of the records its reference values point to', () => {
    const rows = [
      row('created'),
      row('changed', { field: 'owner_id', old: '005000000000001', new: '005000000000002' }),
      row('changed', { field: 'parent_id', old: null, new: '001000000000009' }),
      row('changed', { field: 'phone', old: '001000000000777', new: '' }),
      // Поля уже нет: тип неизвестен, значение — просто текст.
      row('changed', { field: 'gone_id', old: '001000000000888', new: null }),
    ];
    expect(historyIds(rows, FIELDS)).toEqual(['005000000000001', '005000000000002', '001000000000009']);
  });
});

describe('loading more history', () => {
  const rows = (ids: number[]) => ids.map((id) => ({ ...row('created'), id }));

  it('goes on from where the shown rows end', () => {
    const first = firstHistory({ total: 5, rows: rows([5, 4]) });
    expect(first).toEqual({ rows: rows([5, 4]), total: 5, next: 2 });
    expect(hasMoreHistory(first)).toBe(true);
    const second = withMoreHistory(first, { total: 5, rows: rows([3, 2]) });
    expect(second.rows.map((r) => r.id)).toEqual([5, 4, 3, 2]);
    expect(second.next).toBe(4);
    const last = withMoreHistory(second, { total: 5, rows: rows([1]) });
    expect(last.rows.map((r) => r.id)).toEqual([5, 4, 3, 2, 1]);
    expect(hasMoreHistory(last)).toBe(false);
  });

  it('skips rows already shown when new events pushed the older ones down', () => {
    const first = firstHistory({ total: 4, rows: rows([4, 3]) });
    // Пока смотрели, у записи появилось событие 5: на месте 2 теперь стоит 3.
    const second = withMoreHistory(first, { total: 5, rows: rows([3, 2]) });
    expect(second.rows.map((r) => r.id)).toEqual([4, 3, 2]);
    expect(second).toMatchObject({ total: 5, next: 4 });
    const last = withMoreHistory(second, { total: 5, rows: rows([1]) });
    expect(last.rows.map((r) => r.id)).toEqual([4, 3, 2, 1]);
    expect(hasMoreHistory(last)).toBe(false);
  });

  it('does not put events newer than the shown ones at the bottom', () => {
    const first = firstHistory({ total: 4, rows: rows([4, 3]) });
    // Одно сохранение добавило шесть событий: со сдвигом 2 приходят новые 8 и 7.
    const second = withMoreHistory(first, { total: 10, rows: rows([8, 7]) });
    expect(second.rows.map((r) => r.id)).toEqual([4, 3]);
    expect(second.next).toBe(4);
  });
});
