import { describe, expect, it } from 'vitest';

import type { CurrentUser, FieldAccess, FieldMeta, ObjectInfo, Permissions, RoleField } from '../api';
import {
  PERMISSIONS,
  SHARING_OPTIONS,
  columnState,
  fieldChecked,
  fieldsInput,
  isOwnUser,
  menuObjects,
  newRecordPreset,
  sharingLabel,
  openFields,
  rolePermissionsInput,
  toggleFieldAccess,
  togglePermission,
  withAllFields,
  withFieldAccess,
  withoutOwnAccess,
} from './access';

const user = (is_admin: boolean): CurrentUser => ({ id: 'U1', name: 'Dana', username: 'dana', is_admin });
const field = (name: string) => ({ name }) as FieldMeta;

const NONE: Permissions = {
  read: false,
  create: false,
  edit: false,
  delete: false,
  view_all: false,
  modify_all: false,
};
const given = (p: Permissions) => PERMISSIONS.map(({ key }) => key).filter((key) => p[key]);

describe('access', () => {
  it('switches a permission on together with those it needs', () => {
    expect(given(togglePermission(NONE, 'read', true))).toEqual(['read']);
    expect(given(togglePermission(NONE, 'create', true))).toEqual(['read', 'create']);
    expect(given(togglePermission(NONE, 'delete', true))).toEqual(['read', 'edit', 'delete']);
    expect(given(togglePermission(NONE, 'view_all', true))).toEqual(['read', 'view_all']);
    expect(given(togglePermission(NONE, 'modify_all', true))).toEqual(['read', 'edit', 'delete', 'view_all', 'modify_all']);
  });

  it('switches a permission off together with those that need it', () => {
    const all = togglePermission(togglePermission(NONE, 'modify_all', true), 'create', true);
    expect(given(togglePermission(all, 'read', false))).toEqual([]);
    expect(given(togglePermission(all, 'create', false))).toEqual(['read', 'edit', 'delete', 'view_all', 'modify_all']);
    expect(given(togglePermission(all, 'edit', false))).toEqual(['read', 'create', 'view_all']);
    expect(given(togglePermission(all, 'view_all', false))).toEqual(['read', 'create', 'edit', 'delete']);
    expect(given(all)).toHaveLength(6);
  });

  it('shows roles in the menu only to administrators', () => {
    const objects = [{ name: 'account' }, { name: 'role' }, { name: 'app_user' }] as ObjectInfo[];
    expect(menuObjects(objects, user(false)).map((o) => o.name)).toEqual(['account', 'app_user']);
    expect(menuObjects(objects, user(true))).toHaveLength(3);
  });

  it('names the access to records of other users', () => {
    expect(sharingLabel({ name: 'account', sharing: 'private' })).toBe('Private');
    expect(sharingLabel({ name: 'opportunity_product', sharing: 'master' })).toBe('Same as the master record');
    // У пользователей и ролей настройка не действует, что бы в ней ни было.
    expect(sharingLabel({ name: 'app_user', sharing: 'read_write' })).toBe('Read only');
  });

  it('tells that managers have the owner\'s access', () => {
    // Иерархия руководителей (docs/role-hierarchy.md): где запись открыта только владельцу, она открыта и его руководителям.
    const hint = (value: string) => SHARING_OPTIONS.find((o) => o.value === value)?.hint;
    expect(hint('private')).toBe('Only the owner and their managers see a record.');
    expect(hint('read')).toBe('Everyone sees all records; only the owner and their managers change them.');
    expect(hint('read_write')).toBe('Everyone sees and changes all records.');
  });

  it('recognises the own user record', () => {
    expect(isOwnUser(user(true), 'app_user', 'U1')).toBe(true);
    expect(isOwnUser(user(true), 'app_user', 'U2')).toBe(false);
    expect(isOwnUser(user(true), 'account', 'U1')).toBe(false);
    expect(isOwnUser(user(true), 'app_user', undefined)).toBe(false);
    expect(isOwnUser(null, 'app_user', 'U1')).toBe(false);
  });

  it('presets the owner and makes a new user active', () => {
    expect(newRecordPreset(user(false), 'account')).toEqual({ owner_id: 'U1' });
    expect(newRecordPreset(user(true), 'app_user')).toEqual({ owner_id: 'U1', is_active: true });
    expect(newRecordPreset(null, 'account')).toEqual({});
  });

  it('hides own access flags only on the own record', () => {
    const fields = [field('name'), field('is_active'), field('is_admin')];
    expect(withoutOwnAccess(fields, true).map((f) => f.name)).toEqual(['name']);
    expect(withoutOwnAccess(fields, false)).toBe(fields);
  });
});

describe('field permissions of a role', () => {
  const roleField = (name: string, access: FieldAccess, read_only = false): RoleField => ({
    name,
    label: name,
    access,
    read_only,
  });
  const levels = (fields: RoleField[]) => fields.map((f) => `${f.name}:${f.access}`);
  const FIELDS = [
    roleField('industry', 'edit'),
    roleField('fax', 'read'),
    roleField('rating', 'none'),
    roleField('total', 'read', true),
    roleField('number', 'none', true),
  ];

  it('switches Read on and off; taking Read away takes Edit with it', () => {
    expect(toggleFieldAccess(roleField('f', 'none'), 'read', true)).toBe('read');
    expect(toggleFieldAccess(roleField('f', 'edit'), 'read', true)).toBe('edit');
    expect(toggleFieldAccess(roleField('f', 'read'), 'read', false)).toBe('none');
    expect(toggleFieldAccess(roleField('f', 'edit'), 'read', false)).toBe('none');
    expect(toggleFieldAccess(roleField('f', 'none', true), 'read', true)).toBe('read');
  });

  it('switches Edit on together with Read; taking Edit away leaves Read', () => {
    expect(toggleFieldAccess(roleField('f', 'none'), 'edit', true)).toBe('edit');
    expect(toggleFieldAccess(roleField('f', 'read'), 'edit', true)).toBe('edit');
    expect(toggleFieldAccess(roleField('f', 'edit'), 'edit', false)).toBe('read');
    expect(toggleFieldAccess(roleField('f', 'none'), 'edit', false)).toBe('none');
  });

  it('never gives Edit to a field that is read-only by nature', () => {
    expect(toggleFieldAccess(roleField('f', 'none', true), 'edit', true)).toBe('none');
    expect(toggleFieldAccess(roleField('f', 'read', true), 'edit', true)).toBe('read');
    expect(toggleFieldAccess(roleField('f', 'read', true), 'edit', false)).toBe('read');
  });

  it('shows Read for any open field and Edit only for an editable one', () => {
    expect(['none', 'read', 'edit'].map((a) => fieldChecked({ access: a as FieldAccess }, 'read'))).toEqual([false, true, true]);
    expect(['none', 'read', 'edit'].map((a) => fieldChecked({ access: a as FieldAccess }, 'edit'))).toEqual([false, false, true]);
  });

  it('changes one field of the object', () => {
    expect(levels(withFieldAccess(FIELDS, 'rating', 'edit', true))).toEqual([
      'industry:edit', 'fax:read', 'rating:edit', 'total:read', 'number:none',
    ]);
    expect(levels(withFieldAccess(FIELDS, 'industry', 'read', false))).toEqual([
      'industry:none', 'fax:read', 'rating:none', 'total:read', 'number:none',
    ]);
  });

  it('switches a column for all fields; Edit only where the field can be changed', () => {
    expect(levels(withAllFields(FIELDS, 'read', true))).toEqual([
      'industry:edit', 'fax:read', 'rating:read', 'total:read', 'number:read',
    ]);
    expect(levels(withAllFields(FIELDS, 'read', false))).toEqual([
      'industry:none', 'fax:none', 'rating:none', 'total:none', 'number:none',
    ]);
    expect(levels(withAllFields(FIELDS, 'edit', true))).toEqual([
      'industry:edit', 'fax:edit', 'rating:edit', 'total:read', 'number:none',
    ]);
    expect(levels(withAllFields(FIELDS, 'edit', false))).toEqual([
      'industry:read', 'fax:read', 'rating:none', 'total:read', 'number:none',
    ]);
  });

  it('tells whether all, some or none of a column are checked', () => {
    expect(columnState(FIELDS, 'read')).toBe('some');
    expect(columnState(withAllFields(FIELDS, 'read', true), 'read')).toBe('all');
    expect(columnState(withAllFields(FIELDS, 'read', false), 'read')).toBe('none');
    // Поля только для чтения в Edit не считаются: остальные открыты для правки — отмечено всё.
    expect(columnState(withAllFields(FIELDS, 'edit', true), 'edit')).toBe('all');
    expect(columnState(FIELDS, 'edit')).toBe('some');
    expect(columnState([roleField('total', 'read', true)], 'edit')).toBeNull();
    expect(columnState([], 'read')).toBeNull();
  });

  it('counts the open fields', () => {
    expect(openFields(FIELDS)).toEqual({ open: 3, total: 5 });
    expect(openFields([])).toEqual({ open: 0, total: 0 });
  });

  it('saves open fields with their level and leaves closed ones out', () => {
    expect(fieldsInput({ account: FIELDS, contact: [roleField('fax', 'none')], lead: [] })).toEqual({
      account: { industry: 'edit', fax: 'read', total: 'read' },
      contact: {},
      lead: {},
    });
  });

  it('sends field permissions only when the server has sent them', () => {
    const permissions = { account: NONE };
    expect(rolePermissionsInput({ permissions, fields: { account: FIELDS } })).toEqual({
      permissions,
      fields: { account: { industry: 'edit', fax: 'read', total: 'read' } },
    });
    expect(rolePermissionsInput({ permissions, fields: {} })).toEqual({ permissions, fields: {} });
    // Без прав на поля в ответе их не трогают: пустой `fields` закрыл бы роли все поля.
    expect('fields' in rolePermissionsInput({ permissions })).toBe(false);
  });
});
