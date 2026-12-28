import { describe, expect, it } from 'vitest';

import type { ChildRelationship, FieldMeta, FieldType, ListFilter, ObjectDescribe, ObjectInfo } from '../api';
import {
  MAX_LIST_COLUMNS,
  addColumn,
  addableColumns,
  columnChoices,
  listColumns,
  listKey,
  listTitle,
  moveColumn,
  removeColumn,
  sortBy,
  sortChoices,
  sortField,
  standardList,
  standardLists,
  storedList,
  unusedRelationships,
  usableSort,
} from './relatedLists';

function field(name: string, type: FieldType = 'text', extra: Partial<FieldMeta> = {}): FieldMeta {
  return {
    name,
    label: name.charAt(0).toUpperCase() + name.slice(1).replace(/_/g, ' '),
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

const SYSTEM = [
  field('created_by_id', 'lookup', { references: 'app_user', system: true, read_only: true }),
  field('created_date', 'datetime', { system: true, read_only: true }),
];

function object(name: string, label: string, fields: FieldMeta[], children: ChildRelationship[] = []): ObjectDescribe {
  return {
    name,
    label,
    key_prefix: 'a00',
    name_format: null,
    custom: false,
    sharing: 'read_write',
    permissions: { read: true, create: true, edit: true, delete: true, view_all: false, modify_all: false },
    child_relationships: children,
    fields: [field('id', 'id', { system: true, read_only: true }), field('name'), ...fields, ...SYSTEM],
  };
}

const account = object(
  'account',
  'Account',
  [field('industry', 'picklist'), field('owner_id', 'lookup', { references: 'app_user' })],
  [
    { object: 'account', field: 'parent_id', type: 'lookup' },
    { object: 'contact', field: 'account_id', type: 'lookup' },
    { object: 'invoice', field: 'account_id', type: 'masterdetail' },
    { object: 'invoice', field: 'payer_id', type: 'lookup' },
  ],
);
const contact = object('contact', 'Contact', [
  field('account_id', 'lookup', { references: 'account' }),
  field('email'),
  field('phone'),
  field('notes', 'textarea'),
  field('topics', 'multipicklist'),
  field('pricebook_id', 'lookup', { references: 'pricebook' }),
]);
const invoice = object('invoice', 'Invoice', [
  field('account_id', 'masterdetail', { references: 'account', label: 'Account' }),
  field('payer_id', 'lookup', { references: 'account', label: 'Payer' }),
  field('amount', 'decimal'),
]);
const objects = [account, contact, invoice, { ...account, name: 'app_user' }] as ObjectInfo[];

const contacts = standardList({ object: 'contact', field: 'account_id' });
const names = (fields: FieldMeta[]) => fields.map((f) => f.name);
const by = (fieldName: string, value: string): ListFilter => ({ conditions: [{ field: fieldName, op: 'eq', value }] });

// Списки на странице (стандартная страница, видимость, правка набора) — в page.test.ts.
describe('which lists a form has', () => {
  it('has every relationship on the standard page, each with the standard settings', () => {
    expect(standardLists(account)).toEqual(account.child_relationships.map(standardList));
    expect(standardList({ object: 'contact', field: 'account_id' })).toEqual({
      object: 'contact',
      field: 'account_id',
      label: null,
      columns: null,
      sort: 'created_date',
      rows: 10,
      visibility: null,
    });
  });

  it('gives a user none: nearly every record refers to its owner', () => {
    const user = object('app_user', 'User', [], [{ object: 'account', field: 'owner_id', type: 'lookup' }]);
    expect(standardLists(user)).toEqual([]);
  });

  it('leaves out the users of a role where the Users panel shows them', () => {
    const users = { object: 'app_user', field: 'role_id', type: 'lookup' } as const;
    const others = [
      { object: 'app_user', field: 'backup_role_id', type: 'lookup' },
      { object: 'project', field: 'role_id', type: 'lookup' },
    ] as const;
    const role = object('role', 'Role', [], [users, ...others]);
    expect(standardLists(role, true)).toEqual(others.map(standardList));
    expect(standardLists(role)).toEqual([users, ...others].map(standardList));
    const team = object('team', 'Team', [], [users]);
    expect(standardLists(team, true)).toEqual([standardList(users)]);
  });
});

describe('title of a list', () => {
  it('is the label of the child object, with the field when the object has two relationships', () => {
    expect(listTitle(contacts, account, contact)).toBe('Contact');
    expect(listTitle({ object: 'invoice', field: 'payer_id', label: null }, account, invoice)).toBe('Invoice — Payer');
    expect(listTitle({ object: 'invoice', field: 'gone_id', label: null }, account, invoice)).toBe('Invoice — gone_id');
  });

  it('is what the administrator typed', () => {
    expect(listTitle({ ...contacts, label: ' Staff ' }, account, contact)).toBe('Staff');
    expect(listTitle({ ...contacts, label: '  ' }, account, contact)).toBe('Contact');
  });
});

describe('columns of a list', () => {
  it('are the standard ones until chosen: no link to the master record, no text areas', () => {
    expect(names(listColumns(contacts, contact))).toEqual(['name', 'email', 'phone', 'topics', 'pricebook_id']);
  });

  it('are the chosen fields that still exist, always with the name', () => {
    expect(names(listColumns({ ...contacts, columns: ['email', 'gone', 'name', 'email'] }, contact))).toEqual([
      'email',
      'name',
    ]);
    expect(names(listColumns({ ...contacts, columns: ['phone', 'notes'] }, contact))).toEqual([
      'name',
      'phone',
      'notes',
    ]);
  });

  it('can be any field but the link itself', () => {
    expect(names(columnChoices(contact, 'account_id'))).toEqual([
      'name',
      'email',
      'phone',
      'notes',
      'topics',
      'pricebook_id',
      'created_by_id',
      'created_date',
    ]);
    expect(names(addableColumns({ ...contacts, columns: ['name', 'email'] }, contact))).not.toContain('email');
    expect(names(addableColumns(contacts, contact))).toEqual(['notes', 'created_by_id', 'created_date']);
  });

  it('are added, removed and moved starting from what the list shows', () => {
    expect(addColumn(contacts, contact, 'created_date')).toEqual([
      'name',
      'email',
      'phone',
      'topics',
      'pricebook_id',
      'created_date',
    ]);
    expect(removeColumn(contacts, contact, 'phone')).toEqual(['name', 'email', 'topics', 'pricebook_id']);
    expect(moveColumn(contacts, contact, 'email', 1)).toEqual(['name', 'phone', 'email', 'topics', 'pricebook_id']);
    const chosen = { ...contacts, columns: ['name', 'email'] };
    expect(moveColumn(chosen, contact, 'email', -1)).toEqual(['email', 'name']);
    // За край не уходит, Name не убирается, дважды колонка не встаёт.
    expect(moveColumn(chosen, contact, 'email', 1)).toBe(chosen.columns);
    expect(moveColumn(chosen, contact, 'gone', 1)).toBe(chosen.columns);
    expect(removeColumn(chosen, contact, 'name')).toBe(chosen.columns);
    expect(addColumn(chosen, contact, 'email')).toBe(chosen.columns);
  });

  it('become standard again when they match the standard set', () => {
    const chosen = { ...contacts, columns: ['name', 'email', 'phone', 'topics'] };
    expect(addColumn(chosen, contact, 'pricebook_id')).toBeNull();
    const extra = { ...contacts, columns: ['name', 'email', 'phone', 'topics', 'pricebook_id', 'notes'] };
    expect(removeColumn(extra, contact, 'notes')).toBeNull();
  });

  it('stop at the number the server accepts', () => {
    const wide = object(
      'wide',
      'Wide',
      Array.from({ length: 20 }, (_, i) => field(`f${i}`)),
    );
    const full = { ...standardList({ object: 'wide', field: 'x_id' }), columns: ['name', ...Array.from({ length: MAX_LIST_COLUMNS - 1 }, (_, i) => `f${i}`)] };
    expect(addableColumns(full, wide)).toEqual([]);
    expect(addColumn(full, wide, 'f19')).toBe(full.columns);
  });
});

describe('order of a list', () => {
  it('is a field with a direction', () => {
    expect([sortField('-amount'), sortField('amount')]).toEqual(['amount', 'amount']);
    expect([sortBy('amount', true), sortBy('amount', false)]).toEqual(['-amount', 'amount']);
  });

  it('can be any field that sorts: no text areas, no multi-picklists, no links to closed objects', () => {
    expect(names(sortChoices(contact, objects))).toEqual([
      'name',
      'account_id',
      'email',
      'phone',
      'created_by_id',
      'created_date',
    ]);
  });

  it('falls back to the standard one when the user cannot use it', () => {
    expect(usableSort('-email', contact, objects)).toBe('-email');
    expect(usableSort('account_id', contact, objects)).toBe('account_id');
    // Прайс-лист этому пользователю не виден: по его названию не упорядочить.
    expect(usableSort('-pricebook_id', contact, objects)).toBe('created_date');
    expect(usableSort('gone', contact, objects)).toBe('created_date');
  });
});

describe('editing lists', () => {
  it('knows which relationships have no list yet', () => {
    const two = [contacts, standardList({ object: 'invoice', field: 'account_id' })];
    expect(unusedRelationships(account, two).map(listKey)).toEqual(['account.parent_id', 'invoice.payer_id']);
    expect(unusedRelationships(account, standardLists(account))).toEqual([]);
  });

  it('stores a list tidied up', () => {
    expect(storedList({ ...contacts, label: '  ', visibility: { conditions: [] } })).toEqual(contacts);
    expect(storedList({ ...contacts, label: ' Staff ', visibility: by('industry', 'Banking') })).toEqual({
      ...contacts,
      label: 'Staff',
      visibility: by('industry', 'Banking'),
    });
  });
});
