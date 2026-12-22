import { describe, expect, it } from 'vitest';

import type { CurrentUser, FieldAccess, FieldMeta, ObjectInfo, Permissions, RoleField } from '../api';
import {
  fieldEditHint,
  PERMISSIONS,
  SHARING_OPTIONS,
  columnState,
  changedFields,
  fieldChecked,
  isOwnUser,
  menuObjects,
  newRecordPreset,
  sharingLabel,
  openFields,
  rebaseRights,
  rightsChanged,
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

  it('shows roles and groups in the menu only to administrators', () => {
    const objects = [{ name: 'account' }, { name: 'role' }, { name: 'user_group' }, { name: 'app_user' }] as ObjectInfo[];
    expect(menuObjects(objects, user(false)).map((o) => o.name)).toEqual(['account', 'app_user']);
    expect(menuObjects(objects, user(true))).toHaveLength(4);
  });

  it('names the access to records of other users', () => {
    expect(sharingLabel({ name: 'account', sharing: 'private' })).toBe('Private');
    expect(sharingLabel({ name: 'opportunity_product', sharing: 'master' })).toBe('Same as the master record');
    // У пользователей, ролей и групп настройка не действует, что бы в ней ни было.
    expect(sharingLabel({ name: 'app_user', sharing: 'read_write' })).toBe('Read only');
    expect(sharingLabel({ name: 'user_group', sharing: 'read_write' })).toBe('Read only');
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

  it('saves only the fields whose level was changed, with the new level', () => {
    const changed = withFieldAccess(withFieldAccess(FIELDS, 'industry', 'read', false), 'rating', 'read', true);
    expect(
      changedFields(
        { account: FIELDS, contact: [roleField('fax', 'none')], lead: [] },
        { account: changed, contact: [roleField('fax', 'none')], lead: [] },
      ),
    ).toEqual({ account: { industry: 'none', rating: 'read' } });
    // Вернули как было — изменений нет.
    expect(changedFields({ account: FIELDS }, { account: withFieldAccess(changed, 'industry', 'edit', true) })).toEqual({
      account: { rating: 'read' },
    });
    expect(changedFields({ account: FIELDS }, { account: FIELDS })).toEqual({});
  });

  it('sends field permissions only when a field level was changed', () => {
    const permissions = { account: NONE };
    const loaded = { permissions, fields: { account: FIELDS } };
    const fields = { account: withFieldAccess(FIELDS, 'fax', 'edit', true) };
    expect(rolePermissionsInput(loaded, { permissions, fields })).toEqual({ fields: { account: { fax: 'edit' } } });
    // Без изменений в полях ключа нет: права на поля не меняются.
    expect('fields' in rolePermissionsInput(loaded, { permissions, fields: { account: FIELDS } })).toBe(false);
    expect('fields' in rolePermissionsInput({ permissions }, { permissions })).toBe(false);
  });

  it('names only the changed permissions on objects', () => {
    const FULL = { ...NONE, read: true, create: true, edit: true, delete: true };
    const loaded = { permissions: { account: FULL, lead: NONE, contact: FULL } };
    const draft = {
      permissions: {
        account: togglePermission(FULL, 'edit', false),
        lead: togglePermission(NONE, 'edit', true),
        // Сняли и вернули — изменений нет.
        contact: togglePermission(togglePermission(FULL, 'create', false), 'create', true),
      },
    };
    expect(rolePermissionsInput(loaded, draft)).toEqual({
      permissions: { account: { edit: false, delete: false }, lead: { read: true, edit: true } },
    });
    // Объект, которого при загрузке не было: снятые права — не изменение.
    expect(rolePermissionsInput({ permissions: {} }, { permissions: { account: { ...NONE, read: true } } })).toEqual({
      permissions: { account: { read: true } },
    });
    expect(rolePermissionsInput(loaded, loaded)).toEqual({});
  });

  it('tells whether anything is left to save', () => {
    const loaded = { permissions: { account: NONE }, fields: { account: FIELDS } };
    expect(rightsChanged(loaded, loaded)).toBe(false);
    expect(rightsChanged(loaded, { ...loaded, permissions: { account: { ...NONE, read: true } } })).toBe(true);
    expect(rightsChanged(loaded, { ...loaded, fields: { account: withFieldAccess(FIELDS, 'fax', 'read', false) } })).toBe(
      true,
    );
    // Отличается только другим правом, не первым в перечне.
    expect(rightsChanged(loaded, { ...loaded, permissions: { account: { ...NONE, delete: true } } })).toBe(true);
    expect(rightsChanged(loaded, { ...loaded, permissions: { account: { ...NONE, modify_all: true } } })).toBe(true);
  });

  describe('carries the changes over to a reloaded list of fields', () => {
    const READ = { ...NONE, read: true };
    const loaded = { permissions: { account: READ, lead: READ }, fields: { account: FIELDS } };

    it('drops a deleted field and keeps the other changes', () => {
      // Администратор открыл rating и закрыл fax; rating тем временем удалили.
      const draft = { ...loaded, fields: { account: withFieldAccess(withFieldAccess(FIELDS, 'rating', 'read', true), 'fax', 'read', false) } };
      const fresh = { ...loaded, fields: { account: FIELDS.filter((f) => f.name !== 'rating') } };
      const rebased = rebaseRights(fresh, loaded, draft);
      expect(levels(rebased.fields.account)).toEqual(['industry:edit', 'fax:none', 'total:read', 'number:none']);
      expect(rolePermissionsInput(fresh, rebased)).toEqual({ fields: { account: { fax: 'none' } } });
    });

    it('drops a field that became always open', () => {
      // industry стало обязательным: в свежем списке его нет, правка его уходит, остальное — нет.
      const draft = { ...loaded, fields: { account: withFieldAccess(withFieldAccess(FIELDS, 'industry', 'edit', false), 'fax', 'edit', true) } };
      const fresh = { ...loaded, fields: { account: FIELDS.filter((f) => f.name !== 'industry') } };
      const rebased = rebaseRights(fresh, loaded, draft);
      expect(levels(rebased.fields.account)).toEqual(['fax:edit', 'rating:none', 'total:read', 'number:none']);
      expect(rightsChanged(fresh, rebased)).toBe(true);
    });

    it('takes the fresh level of a field that appeared and of a field the administrator did not change', () => {
      const draft = { ...loaded, fields: { account: withFieldAccess(FIELDS, 'rating', 'edit', true) } };
      // Пока карточка была открыта: появилось tier (edit), кто-то закрыл industry, rating стало только для чтения.
      const fresh = {
        ...loaded,
        fields: {
          account: [
            roleField('industry', 'none'),
            roleField('fax', 'read'),
            roleField('rating', 'none', true),
            roleField('tier', 'edit'),
            roleField('total', 'read', true),
          ],
        },
      };
      const rebased = rebaseRights(fresh, loaded, draft);
      expect(levels(rebased.fields.account)).toEqual(['industry:none', 'fax:read', 'rating:read', 'tier:edit', 'total:read']);
      expect(rolePermissionsInput(fresh, rebased).fields).toEqual({ account: { rating: 'read' } });
    });

    it('keeps the changed permissions on objects and leaves nothing to save without changes', () => {
      const draft = { ...loaded, permissions: { account: { ...READ, edit: true }, lead: READ, gone: READ } };
      const fresh = { ...loaded, permissions: { ...loaded.permissions, fresh: NONE }, fields: { account: FIELDS.slice(1) } };
      const rebased = rebaseRights(fresh, loaded, draft);
      expect(rebased.permissions).toEqual({ account: { ...READ, edit: true }, lead: READ, fresh: NONE });
      expect(rebased.fields).toEqual(fresh.fields);
      // Правок не было — после перечитывания сохранять нечего.
      expect(rightsChanged(fresh, rebaseRights(fresh, loaded, loaded))).toBe(false);
    });

    it('takes the fresh permissions of an object the administrator did not change', () => {
      // Администратор менял только rating; за это время rating удалили и у роли поменяли Delete у lead.
      const draft = { ...loaded, fields: { account: withFieldAccess(FIELDS, 'rating', 'read', true) } };
      const fresh = {
        permissions: { account: READ, lead: { ...READ, delete: true } },
        fields: { account: FIELDS.filter((f) => f.name !== 'rating') },
      };
      const rebased = rebaseRights(fresh, loaded, draft);
      expect(rebased.permissions).toEqual(fresh.permissions);
      expect(rightsChanged(fresh, rebased)).toBe(false);
    });

    it('carries a permission the administrator changed over the fresh ones', () => {
      const draft = { ...loaded, permissions: { ...loaded.permissions, account: { ...READ, edit: true } } };
      const fresh = {
        permissions: { account: READ, lead: { ...READ, delete: true } },
        fields: { account: FIELDS.filter((f) => f.name !== 'rating') },
      };
      const rebased = rebaseRights(fresh, loaded, draft);
      expect(rebased.permissions).toEqual({ account: { ...READ, edit: true }, lead: { ...READ, delete: true } });
      expect(rightsChanged(fresh, rebased)).toBe(true);
    });

    it('keeps the changes others made to other permissions of the same object', () => {
      const FULL = { ...READ, create: true, edit: true, delete: true };
      const was = { permissions: { account: FULL } };
      // Администратор включил View all; тем временем сняли Create и Delete.
      const draft = { permissions: { account: togglePermission(FULL, 'view_all', true) } };
      const fresh = { permissions: { account: { ...FULL, create: false, delete: false } } };
      const rebased = rebaseRights(fresh, was, draft);
      expect(rebased.permissions.account).toEqual({ ...READ, edit: true, view_all: true });
      expect(rolePermissionsInput(fresh, rebased)).toEqual({ permissions: { account: { view_all: true } } });
    });

    it('brings back what a changed permission needs, and drops what depends on a cleared one', () => {
      const EDIT = { ...READ, edit: true };
      // Включили Delete, а Edit тем временем отняли: Delete без Edit не бывает.
      const on = rebaseRights({ permissions: { account: READ } }, { permissions: { account: EDIT } }, { permissions: { account: { ...EDIT, delete: true } } });
      expect(on.permissions.account).toEqual({ ...EDIT, delete: true });
      // Сняли Edit, а Delete тем временем дали.
      const off = rebaseRights({ permissions: { account: { ...EDIT, delete: true } } }, { permissions: { account: EDIT } }, { permissions: { account: READ } });
      expect(off.permissions.account).toEqual(READ);
      // То же право тем временем уже сняли: переносить нечего, и зависящее от него не трогается.
      const same = { permissions: { account: READ } };
      expect(rightsChanged(same, rebaseRights(same, { permissions: { account: EDIT } }, same))).toBe(false);
    });
  });
});

describe('fieldEditHint', () => {
  it('says where Edit of a field does not work', () => {
    expect(fieldEditHint({ create: true, edit: true }, 'Account')).toBeNull();
    expect(fieldEditHint({ create: true, edit: false }, 'Account')).toMatch(/new records only.*existing Account/);
    expect(fieldEditHint({ create: false, edit: true }, 'Account')).toMatch(/existing records only.*not create Account/);
    expect(fieldEditHint({ create: false, edit: false }, 'Account')).toMatch(/no effect.*neither creates nor edits Account/);
  });
});
