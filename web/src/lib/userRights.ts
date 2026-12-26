import type { ObjectInfo, UserRights } from '../api';
import { t } from './i18n';

// Обзор итоговых прав пользователя (docs/user-roles.md): что дают его роли вместе и какая из них
// дала каждое право. Без React и без сети.

/** Права на поле: видеть, задать в новой записи, поменять в существующей. */
export const FIELD_RIGHTS: { key: 'read' | 'create' | 'edit'; label: string }[] = [
  { key: 'read', label: t('Read') },
  { key: 'create', label: t('Set in new records') },
  { key: 'edit', label: t('Edit in existing records') },
];

export const ADMIN_RIGHTS = t('This user is an administrator: all objects, records and fields are open whatever the roles give.');
export const NO_ROLES = t('This user has no active roles and sees only users, roles and groups.');
export const NO_RIGHTS = t('The roles of this user give no access to objects.');
export const RIGHTS_HINT = t(
  'Each cell names the roles that give the right. Objects that are not listed are closed, except users, roles and groups, which everyone can read. Which records are open also depends on their owner, the manager hierarchy, the sharing setting of the object, manual sharing and, for child records, on access to the master record.',
);
export const OPEN_FIELDS_HINT = t(
  'Name, required, master-detail, owner and system fields are not listed: they are always available.',
);

/** Объекты, на которые роли что-то дают, в порядке меню объектов. */
export function objectsWithRights(objects: readonly ObjectInfo[], rights: UserRights): ObjectInfo[] {
  return objects.filter((o) => Object.hasOwn(rights.objects, o.name));
}

/**
 * Названия ролей из `ids` через запятую, в порядке ролей пользователя (основная первой). Роль, которой
 * среди них нет (назначена, пока обзор открыт: поля грузятся позже), — своим Id: иначе право читалось
 * бы как отсутствующее.
 */
export function givenBy(rights: Pick<UserRights, 'roles'>, ids: readonly string[]): string {
  const known = rights.roles.filter((r) => ids.includes(r.id));
  const unknown = ids.filter((id) => !rights.roles.some((r) => r.id === id));
  return [...known.map((r) => r.name), ...unknown].join(', ');
}
