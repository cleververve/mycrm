import { describe, expect, it } from 'vitest';

import { ApiError, listParams, type FieldMeta, type FieldType, type ListView, type ViewWarning } from '../api';
import type { ListFields } from './relatedFields';
import { ALL_VIEW, chooseView, columnsFromParam, columnsParam, columnsToSave, isModified, listQuery, viewColumns, viewInput, viewIsGone, viewParam, viewWarnings } from './views';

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
    formula: null,
    default_checked: null,
    track_history: false,
    searchable: false,
    external_id: false,
    money: false,
    text_format: null,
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

describe('viewIsGone', () => {
  const notFound = new ApiError(404, 'not_found', 'list view "a" not found', null);

  it('is a 404 of a request that names a saved view', () => {
    expect(viewIsGone(notFound, 'a')).toBe(true);
  });

  it('is not an error of a list without a saved view', () => {
    expect(viewIsGone(notFound, undefined)).toBe(false);
  });

  it('is no other error and no success', () => {
    expect(viewIsGone(new ApiError(400, 'view_unavailable', 'this list view cannot be shown', null), 'a')).toBe(false);
    expect(viewIsGone(new ApiError(403, 'forbidden', 'no access', null), 'a')).toBe(false);
    expect(viewIsGone(new Error('Failed to fetch'), 'a')).toBe(false);
    expect(viewIsGone(null, 'a')).toBe(false);
  });
});

describe('viewParam', () => {
  // Сервер добавляет к фильтру условия выбранного представления по полям, скрытым от пользователя
  // (docs/field-permissions.md): каждый запрос списка называет выбранное сохранённое представление.
  const views = [view('a'), view('b', { default: true }), view('c', { shared: false })];

  it('names the chosen saved view, shared or private, and the default one opened without asking', () => {
    expect(viewParam(chooseView(views, 'a').view)).toBe('a');
    expect(viewParam(chooseView(views, 'c').view)).toBe('c');
    expect(viewParam(chooseView(views, null).view)).toBe('b');
    expect(viewParam(chooseView(views, 'deleted').view)).toBe('b');
  });

  it('names nothing for the built-in list of all records', () => {
    expect(viewParam(chooseView(views, 'all').view)).toBeUndefined();
    expect(viewParam(chooseView([], null).view)).toBeUndefined();
  });

  it('goes into the address of the list request with whatever else is asked', () => {
    const filter = { conditions: [{ field: 'phone', op: 'contains' as const, value: '5' }] };
    const asked = listParams({ view: 'b', filter, sort: '-phone', limit: 500, offset: 500 });
    expect(asked.get('view')).toBe('b');
    expect(asked.get('filter')).toBe(JSON.stringify(filter));
    expect(listParams({ view: viewParam(ALL_VIEW), limit: 50 }).has('view')).toBe(false);
    expect([...listParams({}).keys()]).toEqual([]);
  });
});

describe('listQuery', () => {
  const filter = { conditions: [{ field: 'phone', op: 'contains' as const, value: '5' }] };
  const selection = { sort: '-phone', q: 'acme', filter, include: ['parent_id.industry'] };

  it('asks a page of the list with the chosen saved view', () => {
    expect(listQuery({ ...selection, view: view('b') }, { limit: 50, offset: 100, access: true })).toEqual({
      limit: 50,
      offset: 100,
      access: true,
      sort: '-phone',
      q: 'acme',
      filter,
      include: ['parent_id.industry'],
      view: 'b',
    });
  });

  it('asks the export with the chosen saved view and without a page', () => {
    expect(listQuery({ ...selection, view: view('c', { shared: false }) })).toEqual({ ...selection, view: 'c' });
  });

  it('names no view for the list of all records', () => {
    const asked = listQuery({ ...selection, view: ALL_VIEW }, { limit: 25, offset: 0, access: false });
    expect(asked).toEqual({ limit: 25, offset: 0, access: false, ...selection });
    expect('view' in asked).toBe(false);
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
  const state = { filter: saved.filter, sort: '-name', columns: STANDARD, filterMode: 'row' as const, board: null };

  it('compares the filter, the order, the columns and the way to filter', () => {
    expect(isModified(state, saved, ACCOUNT)).toBe(false);
    expect(isModified({ ...state, filter: { conditions: [] } }, saved, ACCOUNT)).toBe(true);
    expect(isModified({ ...state, sort: 'name' }, saved, ACCOUNT)).toBe(true);
    expect(isModified({ ...state, columns: ['name'] }, saved, ACCOUNT)).toBe(true);
    expect(isModified({ ...state, filterMode: 'panel' }, saved, ACCOUNT)).toBe(true);
    const board = { column: 'status', lane: null, fields: [], closed_days: 14 };
    expect(isModified({ ...state, board }, saved, ACCOUNT)).toBe(true);
    expect(isModified({ ...state, board: { ...board } }, { ...saved, board }, ACCOUNT)).toBe(false);
    expect(isModified(state, { ...saved, board }, ACCOUNT)).toBe(true);
  });
});

describe('viewInput', () => {
  it('takes the content from the screen and never makes a private view the default', () => {
    const state = { filter: { conditions: [] }, sort: 'phone', columns: ['name'], filterMode: 'panel' as const, board: null };
    expect(viewInput(state, ACCOUNT, { label: ' Mine ', shared: false, default: true })).toEqual({
      label: 'Mine', shared: false, default: false, filter: { conditions: [] }, sort: 'phone', columns: ['name'],
      filter_mode: 'panel', board: null,
    });
    expect(viewInput(state, ACCOUNT, { label: 'x', shared: true, default: true }).default).toBe(true);
  });
});

describe('viewWarnings', () => {
  const fields = [
    { ...field('account_id', 'lookup'), label: 'Account' },
    { ...field('account_id.industry', 'picklist'), label: 'Account › Industry' },
    { ...field('account_id.name', 'text'), label: 'Account › Account Name' },
    { ...field('deal_id.name', 'text'), label: 'Deal › Name' },
  ];
  const sales = { id: 'R1', name: 'Sales' };
  const support = { id: 'R2', name: 'Support' };
  const account: ViewWarning = {
    object: 'account',
    label: 'Account',
    conditions: ['account_id.industry'],
    display: [],
    roles: [sales],
    users: 2,
  };
  const shown = (...warnings: ViewWarning[]) => viewWarnings(view('a', { shared: true, warnings }), fields);

  it('tells that roles cannot open a view that filters by the linked object', () => {
    expect(shown(account)).toEqual([
      'Roles that do not read Account cannot open this list view (it filters by Account › Industry): Sales. 2 active users are affected, all their roles considered.',
    ]);
  });

  it('tells that roles see a view without the columns and the sort order of the linked object', () => {
    const display = { ...account, conditions: [], display: ['account_id', 'account_id.industry'], roles: [sales, support] };
    expect(shown(display)).toEqual([
      'Roles that do not read Account see this list view without its Account fields (Account, Account › Industry); ' +
        'such columns are hidden, and sorting by Account is replaced by Name: Sales, Support. 2 active users are affected, all their roles considered.',
    ]);
  });

  it('names only the conditions when the object is used both ways', () => {
    const mixed = { ...account, conditions: ['account_id.industry', 'account_id.name'], display: ['account_id'] };
    expect(shown(mixed)).toEqual([
      'Roles that do not read Account cannot open this list view ' +
        '(it filters by Account › Industry, Account › Account Name): Sales. 2 active users are affected, all their roles considered.',
    ]);
  });

  it('writes one line per object', () => {
    const deal = { object: 'opportunity', label: 'Opportunity', conditions: [], display: ['deal_id.name'], roles: [support], users: 1 };
    expect(shown({ ...account, roles: [sales, support] }, deal)).toEqual([
      'Roles that do not read Account cannot open this list view (it filters by Account › Industry): Sales, Support. 2 active users are affected, all their roles considered.',
      'Roles that do not read Opportunity see this list view without its Opportunity fields (Deal › Name); ' +
        'such columns are hidden, and sorting by Opportunity is replaced by Name: Support. 1 active user is affected, all their roles considered.',
    ]);
  });

  it('shows a path the list does not know as it is', () => {
    expect(shown({ ...account, conditions: ['account_id.gone'] })).toEqual([
      'Roles that do not read Account cannot open this list view (it filters by account_id.gone): Sales. 2 active users are affected, all their roles considered.',
    ]);
  });

  it('tells when nobody is affected', () => {
    expect(shown({ ...account, users: 0 })[0]).toMatch(/: Sales\. No active users are affected: their other roles read it, or nobody/);
  });

  it('is empty without warnings, with none, and for a personal view', () => {
    expect(viewWarnings(view('a', { shared: true }), fields)).toEqual([]);
    expect(shown()).toEqual([]);
    expect(viewWarnings(view('a', { shared: false, warnings: [account] }), fields)).toEqual([]);
    expect(viewWarnings(ALL_VIEW, fields)).toEqual([]);
  });
});
