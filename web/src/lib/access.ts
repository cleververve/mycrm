import type { CurrentUser, FieldMeta, ObjectInfo, Permissions, Sharing } from '../api';
import type { FormValues } from './fields';

/** Объект пользователей. */
export const USER_OBJECT = 'app_user';

/** Объект ролей: права роли на объекты настраиваются в её карточке. */
export const ROLE_OBJECT = 'role';

/** Пользователи и роли: видят их все, меняет администратор, права роли на них не действуют. */
export function isAdminObject(object: string): boolean {
  return object === USER_OBJECT || object === ROLE_OBJECT;
}

/** Объекты в меню: роли нужны там только тому, кто их настраивает. */
export function menuObjects(objects: ObjectInfo[], me: CurrentUser | null): ObjectInfo[] {
  return objects.filter((o) => o.name !== ROLE_OBJECT || me?.is_admin === true);
}

export const PERMISSIONS: { key: keyof Permissions; label: string }[] = [
  { key: 'read', label: 'Read' },
  { key: 'create', label: 'Create' },
  { key: 'edit', label: 'Edit' },
  { key: 'delete', label: 'Delete' },
  { key: 'view_all', label: 'View all' },
  { key: 'modify_all', label: 'Modify all' },
];

/** Без чего право не имеет смысла; сервер такой набор не примет. */
const NEEDS: Record<keyof Permissions, (keyof Permissions)[]> = {
  read: [],
  create: ['read'],
  edit: ['read'],
  delete: ['read', 'edit'],
  view_all: ['read'],
  modify_all: ['read', 'edit', 'delete', 'view_all'],
};

/** Включает право вместе с нужными ему или выключает вместе с теми, которым оно нужно. */
export function togglePermission(current: Permissions, key: keyof Permissions, on: boolean): Permissions {
  const next = { ...current, [key]: on };
  for (const { key: other } of PERMISSIONS) {
    if (on && NEEDS[key].includes(other)) next[other] = true;
    if (!on && NEEDS[other].includes(key)) next[other] = false;
  }
  return next;
}

export const SHARING_OPTIONS: { value: Sharing; label: string; hint: string }[] = [
  { value: 'private', label: 'Private', hint: 'Only the owner and their managers see a record.' },
  { value: 'read', label: 'Read only', hint: 'Everyone sees all records; only the owner and their managers change them.' },
  { value: 'read_write', label: 'Read and edit', hint: 'Everyone sees and changes all records.' },
];

export function sharingLabel(object: Pick<ObjectInfo, 'name' | 'sharing'>): string {
  if (isAdminObject(object.name)) return 'Read only';
  if (object.sharing === 'master') return 'Same as the master record';
  return SHARING_OPTIONS.find((o) => o.value === object.sharing)?.label ?? object.sharing;
}

/** Своя запись пользователя: её нельзя удалить и нельзя менять в ней свой доступ. */
export function isOwnUser(me: CurrentUser | null, object: string, id: string | undefined): boolean {
  return object === USER_OBJECT && me !== null && id === me.id;
}

const OWN_ACCESS_FIELDS = new Set(['is_admin', 'is_active']);

/** Поля формы без тех, что в своей записи менять нельзя (сервер такую правку отклонит). */
export function withoutOwnAccess(fields: FieldMeta[], ownUser: boolean): FieldMeta[] {
  return ownUser ? fields.filter((f) => !OWN_ACCESS_FIELDS.has(f.name)) : fields;
}

/**
 * Значения формы новой записи поверх пустых: владелец — текущий пользователь
 * (как поставила бы база), новый пользователь — активный.
 */
export function newRecordPreset(me: CurrentUser | null, object: string): FormValues {
  return {
    ...(me ? { owner_id: me.id } : {}),
    ...(object === USER_OBJECT ? { is_active: true } : {}),
  };
}
