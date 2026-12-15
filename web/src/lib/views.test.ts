import { describe, expect, it } from 'vitest';

import type { FieldMeta, FieldType, ListView } from '../api';
import type { ListFields } from './relatedFields';
import { ALL_VIEW, chooseView, columnsFromParam, columnsParam, columnsToSave, isModified, viewColumns, viewInput } from './views';

function field(name: string, type: FieldType): FieldMeta {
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
    default_checked: null,
    track_history: false,
    searchable: false,
    external_id: false,
  };
}

const STANDARD = ['name', 'phone', 'created_date'];
const ACCOUNT: ListFields = {
  standard: STANDARD,
  available: [
    field('name', 'text'),
    field('phone', 'text'),
    field('notes', 'textarea'),
    field('created_by_id', 'lookup'),
    field('created_date', 'datetime'),
    field('parent_id.industry', 'picklist'),
  ],
};

function view(id: string, extra: Partial<ListView> = {}): ListView {
  return { ...ALL_VIEW, id, label: id, editable: true, ...extra };
}

describe('chooseView', () => {
  const views = [view('a'), view('b', { default: true }), view('c', { shared: false })];

  it('opens the asked view, else the default one', () => {
    expect(chooseView(views, 'c')).toEqual({ view: views[2], missing: false });
    expect(chooseView(views, null)).toEqual({ view: views[1], missing: false });
    expect(chooseView(views, 'all')).toEqual({ view: ALL_VIEW, missing: false });
    expect(chooseView([views[0]!], null)).toEqual({ view: ALL_VIEW, missing: false });
  });

  it('tells when the asked view is gone', () => {
    expect(chooseView(views, 'deleted')).toEqual({ view: views[1], missing: true });
    expect(chooseView([], 'deleted')).toEqual({ view: ALL_VIEW, missing: true });
  });
});

describe('columns', () => {
  it('shows the standard set unless the view has its own', () => {
    expect(viewColumns(null, ACCOUNT)).toEqual(STANDARD);
    expect(viewColumns(['notes', 'name', 'created_by_id'], ACCOUNT)).toEqual(['notes', 'name', 'created_by_id']);
  });

  it('drops unknown and repeated columns and keeps the link to the record', () => {
    expect(viewColumns(['phone', 'gone', 'phone', 'id'], ACCOUNT)).toEqual(['name', 'phone']);
    expect(viewColumns([''], ACCOUNT)).toEqual(['name']);
  });

  it('takes fields of related records the user can see', () => {
    const own = view('a', { columns: ['name', 'parent_id.industry', 'role_id.name'] });
    expect(viewColumns(own.columns, ACCOUNT)).toEqual(['name', 'parent_id.industry']);
    // Недоступная колонка — не изменение представления.
    expect(columnsParam(['name', 'parent_id.industry'], own, ACCOUNT)).toBeNull();
    expect(columnsFromParam('name,parent_id.industry', view('b'), ACCOUNT)).toEqual(['name', 'parent_id.industry']);
  });

  it('keeps in the address only what differs from the view', () => {
    const own = view('a', { columns: ['name', 'phone'] });
    expect(columnsParam(['name', 'phone'], own, ACCOUNT)).toBeNull();
    expect(columnsParam(['phone', 'name'], own, ACCOUNT)).toBe('phone,name');
    expect(columnsParam(STANDARD, own, ACCOUNT)).toBe('name,phone,created_date');
    expect(columnsFromParam('phone,name', own, ACCOUNT)).toEqual(['phone', 'name']);
    expect(columnsFromParam(null, own, ACCOUNT)).toEqual(['name', 'phone']);
  });

  it('saves the standard set as no set at all', () => {
    expect(columnsToSave(STANDARD, ACCOUNT)).toBeNull();
    expect(columnsToSave(['phone', 'name', 'created_date'], ACCOUNT)).toEqual(['phone', 'name', 'created_date']);
  });
});

describe('isModified', () => {
  const saved = view('a', { filter: { conditions: [{ field: 'phone', op: 'empty' }] }, sort: '-name' });
  const state = { filter: saved.filter, sort: '-name', columns: STANDARD, filterMode: 'row' as const };

  it('compares the filter, the order, the columns and the way to filter', () => {
    expect(isModified(state, saved, ACCOUNT)).toBe(false);
    expect(isModified({ ...state, filter: { conditions: [] } }, saved, ACCOUNT)).toBe(true);
    expect(isModified({ ...state, sort: 'name' }, saved, ACCOUNT)).toBe(true);
    expect(isModified({ ...state, columns: ['name'] }, saved, ACCOUNT)).toBe(true);
    expect(isModified({ ...state, filterMode: 'panel' }, saved, ACCOUNT)).toBe(true);
  });
});

describe('viewInput', () => {
  it('takes the content from the screen and never makes a private view the default', () => {
    const state = { filter: { conditions: [] }, sort: 'phone', columns: ['name'], filterMode: 'panel' as const };
    expect(viewInput(state, ACCOUNT, { label: ' Mine ', shared: false, default: true })).toEqual({
      label: 'Mine', shared: false, default: false, filter: { conditions: [] }, sort: 'phone', columns: ['name'],
      filter_mode: 'panel',
    });
    expect(viewInput(state, ACCOUNT, { label: 'x', shared: true, default: true }).default).toBe(true);
  });
});
