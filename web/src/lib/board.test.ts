import { describe, expect, it } from 'vitest';

import type { Board, FieldMeta, ObjectDescribe, RecordData } from '../api';
import { boardParam, defaultBoard, hiddenText, isOverdue, laneFields, moveChanges, parseBoardParam, peoplePlaces, picklistPlaces, usableBoard } from './board';

const field = (name: string, type: string, extra: Partial<FieldMeta> = {}) => ({ name, label: name, type, required: false, read_only: false, references: null, ...extra }) as unknown as FieldMeta;
const values = (...names: string[]) => names.map((value) => ({ value, label: value, active: !value.startsWith('old'), default: false }));
const STATUS = field('status', 'picklist', { required: true, picklist_values: values('Open', 'old', 'Done') });
const PRIORITY = field('priority', 'picklist', { picklist_values: values('High', 'Low') });
const TASK = {
  name: 'task',
  closing: { flag: 'is_closed', date: 'completed_at' },
  fields: [
    field('id', 'id'), field('name', 'text'), field('type', 'picklist', { picklist_values: [] }), STATUS, PRIORITY, field('number', 'text'),
    field('due_date', 'date'), field('owner_id', 'lookup', { references: 'app_user' }), field('account_id', 'lookup', { references: 'account' }),
    field('created_by_id', 'lookup', { references: 'app_user' }),
  ],
} as unknown as ObjectDescribe;
const without = (...names: string[]) => ({ ...TASK, fields: TASK.fields.filter((f) => !names.includes(f.name)) });
const BOARD: Board = { column: 'status', lane: 'owner_id', fields: ['number', 'due_date'], closed_days: 14 };

describe('доска объекта', () => {
  it('открывается по статусу, с номером, сроком и владельцем, без дорожек', () => {
    expect(defaultBoard(TASK)).toEqual({ column: 'status', lane: null, fields: ['number', 'type', 'priority', 'account_id', 'due_date', 'owner_id'], closed_days: 14 });
    expect(defaultBoard({ ...without('status'), closing: null })).toMatchObject({ column: 'type', closed_days: null });
    expect(defaultBoard(without('status', 'priority', 'type'))).toBeNull();
  });

  it('дорожки — другой список или пользователь', () => {
    expect(laneFields(TASK, 'status').map((f) => f.name)).toEqual(['type', 'priority', 'owner_id']);
  });

  it('теряет то, что пользователю закрыто', () => {
    expect(usableBoard(BOARD, TASK)).toEqual(BOARD);
    expect(usableBoard({ ...BOARD, fields: ['number', 'gone', 'number'] }, { ...without('owner_id'), closing: null })).toEqual({ column: 'status', lane: null, fields: ['number'], closed_days: null });
    expect(usableBoard(BOARD, without('status'))).toBeNull();
    expect(usableBoard({ ...BOARD, column: 'priority', lane: 'priority' }, TASK)?.lane).toBeNull();
  });
});

describe('доска в адресе', () => {
  it('пишется, только когда отличается от представления', () => {
    expect(boardParam(BOARD, { closed_days: 14, fields: ['number', 'due_date'], lane: 'owner_id', column: 'status' })).toBeNull();
    expect(boardParam(null, null)).toBeNull();
    expect(parseBoardParam(boardParam(BOARD, null), null)).toEqual(BOARD);
    expect(parseBoardParam(boardParam(null, BOARD), BOARD)).toBeNull();
    expect(parseBoardParam(null, BOARD)).toEqual(BOARD);
  });

  it('испорченная — как будто её нет', () => {
    for (const text of ['{', 'null', '{}', '[]', '{"column":5}']) expect(parseBoardParam(text, BOARD)).toEqual(BOARD);
    expect(parseBoardParam('{"column":"status","lane":1,"fields":["a",2],"closed_days":-1}', null)).toEqual({ column: 'status', lane: null, fields: ['a'], closed_days: null });
  });
});

it('колонки: действующие значения всегда, выключенные и пустое — только с записями', () => {
  expect(picklistPlaces(STATUS, () => false).map((p) => p.value)).toEqual(['Open', 'Done']);
  expect(picklistPlaces(STATUS, () => true)).toEqual([
    { value: null, label: '', inactive: true }, { value: 'Open', label: 'Open', inactive: false },
    { value: 'old', label: 'old', inactive: true }, { value: 'Done', label: 'Done', inactive: false },
  ]);
  expect(picklistPlaces(PRIORITY, () => true)[0]).toMatchObject({ value: null, inactive: false });
});

it('дорожки людей: сначала я, остальные по имени', () => {
  const names: Record<string, string> = { u2: 'Zoe', u3: 'Bob' };
  const places = peoplePlaces(['u2', 'u1', null, 'u3', 'u4'], { id: 'u1', name: 'Ann' }, (id) => names[id] ?? null);
  expect(places.map((p) => p.label)).toEqual(['Ann (me)', 'Bob', 'Unknown user', 'Zoe', '']);
  expect(peoplePlaces([], { id: 'u1', name: 'Ann' }, () => null)).toHaveLength(1);
  // Добавленные — сразу за своей, по одному разу: и те, у кого записи с тех пор появились, и сам смотрящий.
  const added = [{ id: 'u5', name: 'Kim' }, { id: 'u3', name: 'Bob' }, { id: 'u1', name: 'Ann' }];
  expect(peoplePlaces(['u2', 'u3', null], { id: 'u1', name: 'Ann' }, (id) => names[id] ?? null, added).map((p) => p.label)).toEqual(['Ann (me)', 'Kim', 'Bob', 'Zoe', '']);
});

it('просрочено — срок в прошлом у незавершённой записи', () => {
  const due = TASK.fields.find((f) => f.name === 'due_date')!;
  const late = (record: object) => isOverdue(TASK, due, record as RecordData, '2026-12-25');
  expect([late({ due_date: '2026-12-24' }), late({ due_date: '2026-12-25' }), late({ due_date: '2026-12-24', is_closed: true }), late({ due_date: null })]).toEqual([true, false, false, false]);
});

it('о скрытых завершённых записях говорит число и срок', () => {
  expect(hiddenText(0, 14)).toBeNull();
  expect(hiddenText(1, 7)).toBe('1 record completed more than 7 days ago is hidden.');
  expect(hiddenText(12, 14)).toBe('12 records completed more than 14 days ago are hidden.');
  expect(hiddenText(2, 14, 'Close Date')).toBe('2 records closed with Close Date more than 14 days ago are hidden.');
});

it('перенос очищает зависимые списки, которым новое значение не подходит, и по цепочке', () => {
  const dependent = (name: string, type: string, controlling: string, dependencies: object, ...options: string[]) =>
    field(name, type, { controlling_field: controlling, dependencies, picklist_values: values(...options) } as Partial<FieldMeta>);
  const deal = { ...TASK, fields: [STATUS,
    dependent('reason', 'picklist', 'status', { Open: ['New'], Done: ['Won', 'New'] }, 'New', 'Won'),
    dependent('tags', 'multipicklist', 'status', { Open: ['a'], Done: ['a', 'b'] }, 'a', 'b'),
    dependent('detail', 'picklist', 'reason', { Won: ['Price'] }, 'Price')] } as unknown as ObjectDescribe;
  const record = { id: '1', name: 'x', status: 'Done', reason: 'Won', tags: ['a', 'b'], detail: 'Price' } as unknown as RecordData;
  expect(moveChanges(deal, record, { status: 'Open' })).toEqual({ changes: { status: 'Open', reason: null, tags: ['a'], detail: null }, cleared: ['reason', 'tags', 'detail'] });
  expect(moveChanges(deal, { ...record, reason: 'New', tags: ['a'], detail: null }, { status: 'Open' })).toEqual({ changes: { status: 'Open' }, cleared: [] });
  // Выбранное вместе с колонкой не стирается.
  expect(moveChanges(deal, record, { status: 'Open', reason: 'New' }).changes).toMatchObject({ reason: 'New', detail: null });
});
