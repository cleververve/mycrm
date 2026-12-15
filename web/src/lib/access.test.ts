import { describe, expect, it } from 'vitest';

import type { CurrentUser, FieldMeta, ObjectInfo, Permissions } from '../api';
import {
  PERMISSIONS,
  SHARING_OPTIONS,
  isOwnUser,
  menuObjects,
  newRecordPreset,
  sharingLabel,
  togglePermission,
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
