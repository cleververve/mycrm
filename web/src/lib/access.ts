import type {
  CurrentUser,
  FieldAccess,
  FieldMeta,
  ObjectInfo,
  Permissions,
  RoleField,
  RolePermissionsInput,
  Sharing,
} from '../api';
import type { FormValues } from './fields';
import { t } from './i18n';

/** Объект пользователей. */
export const USER_OBJECT = 'app_user';

/** Объект ролей: права роли на объекты настраиваются в её карточке. */
export const ROLE_OBJECT = 'role';

/** Объект групп пользователей: состав группы ведут в её карточке. */
export const GROUP_OBJECT = 'user_group';

/** Пользователи, роли и группы: видят их все, меняет администратор, права роли на них не действуют. */
export function isAdminObject(object: string): boolean {
  return object === USER_OBJECT || object === ROLE_OBJECT || object === GROUP_OBJECT;
}

/** Объекты в меню: роли и группы нужны там только тому, кто их настраивает. */
export function menuObjects(objects: ObjectInfo[], me: CurrentUser | null): ObjectInfo[] {
  return objects.filter((o) => (o.name !== ROLE_OBJECT && o.name !== GROUP_OBJECT) || me?.is_admin === true);
}

export const PERMISSIONS: { key: keyof Permissions; label: string }[] = [
  { key: 'read', label: t('Read') },
  { key: 'create', label: t('Create') },
  { key: 'edit', label: t('Edit') },
  { key: 'delete', label: t('Delete') },
  { key: 'view_all', label: t('View all') },
  { key: 'modify_all', label: t('Modify all') },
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

// --- Права роли на поля (docs/field-permissions.md) ------------------------------

/** Флажок поля в карточке роли. */
export type FieldColumn = 'read' | 'edit';

/** Отмечен ли у поля флажок: Edit — только при `edit`, Read — при любом открытом уровне. */
export function fieldChecked(field: Pick<RoleField, 'access'>, column: FieldColumn): boolean {
  return column === 'read' ? field.access !== 'none' : field.access === 'edit';
}

/**
 * Уровень поля после флажка: Edit включает и Read, снятие Read снимает и Edit, снятие Edit
 * оставляет Read. Полю, которое по природе только для чтения, Edit не дают — уровень тот же.
 */
export function toggleFieldAccess(
  field: Pick<RoleField, 'access' | 'read_only'>,
  column: FieldColumn,
  on: boolean,
): FieldAccess {
  if (column === 'read') return on ? (field.access === 'none' ? 'read' : field.access) : 'none';
  if (field.read_only) return field.access;
  return on ? 'edit' : field.access === 'none' ? 'none' : 'read';
}

/** Поля объекта после флажка одного поля. */
export function withFieldAccess(fields: RoleField[], name: string, column: FieldColumn, on: boolean): RoleField[] {
  return fields.map((f) => (f.name === name ? { ...f, access: toggleFieldAccess(f, column, on) } : f));
}

/**
 * Что значит Edit у полей объекта, записи которого роль создаёт или правит не всегда: правку поля
 * роль даёт только там, где сохраняет запись сама (docs/user-roles.md). `null` — везде.
 */
export function fieldEditHint(row: Pick<Permissions, 'create' | 'edit'>, label: string): string | null {
  if (row.create && row.edit) return null;
  if (row.create) return t('Edit applies to new records only: this role does not edit existing {object} records.', { object: label });
  if (row.edit) return t('Edit applies to existing records only: this role does not create {object} records.', { object: label });
  return t('Edit has no effect: this role neither creates nor edits {object} records. The setting is kept.', { object: label });
}

/** Поля, к которым относится флажок «все» колонки: Edit — только те, что можно менять. */
const columnFields = (fields: RoleField[], column: FieldColumn) =>
  column === 'edit' ? fields.filter((f) => !f.read_only) : fields;

/** Поля объекта после флажка «все» в заголовке колонки. */
export function withAllFields(fields: RoleField[], column: FieldColumn, on: boolean): RoleField[] {
  return fields.map((f) => ({ ...f, access: toggleFieldAccess(f, column, on) }));
}

/**
 * Флажок «все» колонки: `all` — отмечены все её поля, `some` — часть, `none` — ни одного;
 * `null` — полей у колонки нет (Edit, когда все поля только для чтения).
 */
export function columnState(fields: RoleField[], column: FieldColumn): 'all' | 'some' | 'none' | null {
  const own = columnFields(fields, column);
  if (own.length === 0) return null;
  const checked = own.filter((f) => fieldChecked(f, column)).length;
  return checked === own.length ? 'all' : checked === 0 ? 'none' : 'some';
}

/** Сколько настраиваемых полей объекта роль открывает (читает или меняет) и сколько их всего. */
export function openFields(fields: RoleField[]): { open: number; total: number } {
  return { open: fields.filter((f) => f.access !== 'none').length, total: fields.length };
}

/** Права роли так, как их показывает карточка: на объекты и, если сервер их прислал, на поля. */
type Rights = { permissions: Record<string, Permissions>; fields?: Record<string, RoleField[]> };

/** Уровень поля в правах роли; `undefined` — такого настраиваемого поля там нет. */
const levelOf = (fields: Rights['fields'], object: string, name: string): FieldAccess | undefined =>
  fields?.[object]?.find((f) => f.name === name)?.access;

/**
 * Права на поля для сохранения (MC-17): только поля, чей уровень в правке отличается от
 * загруженного, с новым уровнем (`none` закрывает поле). Объект без изменённых полей не
 * называется. Сервер меняет только названные поля: давно открытая карточка не трогает поле,
 * ставшее настраиваемым после её загрузки, и чужую правку другого поля.
 */
export function changedFields(loaded: Rights['fields'], fields: Record<string, RoleField[]>): NonNullable<RolePermissionsInput['fields']> {
  return Object.fromEntries(
    Object.entries(fields).flatMap(([object, list]) => {
      const changed = list.filter((f) => levelOf(loaded, object, f.name) !== f.access);
      return changed.length === 0 ? [] : [[object, Object.fromEntries(changed.map((f) => [f.name, f.access]))]];
    }),
  );
}

/** Права на объект, которые в правке `draft` отличаются от `loaded`, с новым значением. */
function changedRights(loaded: Permissions | undefined, draft: Permissions | undefined): Partial<Permissions> {
  if (draft === undefined) return {};
  return Object.fromEntries(
    PERMISSIONS.filter(({ key }) => (loaded?.[key] ?? false) !== draft[key]).map(({ key }) => [key, draft[key]]),
  );
}

/**
 * Тело сохранения прав роли: только то, что изменили относительно загруженного (`loaded`), — и на
 * объекты (MC-20), и на поля (MC-17). Сервер остальное не трогает: давно открытая карточка не
 * отменяет чужую правку. Раздела без изменений в теле нет.
 */
export function rolePermissionsInput(loaded: Rights, rights: Rights): RolePermissionsInput {
  const permissions = Object.fromEntries(
    Object.entries(rights.permissions)
      .map(([object, p]) => [object, changedRights(loaded.permissions[object], p)] as const)
      .filter(([, changed]) => Object.keys(changed).length > 0),
  );
  const fields = rights.fields === undefined ? {} : changedFields(loaded.fields, rights.fields);
  return {
    ...(Object.keys(permissions).length === 0 ? {} : { permissions }),
    ...(Object.keys(fields).length === 0 ? {} : { fields }),
  };
}

/** Есть ли в правке что сохранять: право на объект или уровень поля отличаются от загруженного. */
export function rightsChanged(loaded: Rights, rights: Rights): boolean {
  return Object.keys(rolePermissionsInput(loaded, rights)).length > 0;
}

/**
 * Правка администратора поверх свежих прав (`fresh`), когда сохранение отказало, потому что карточка
 * устарела: поле или объект удалили, поле стало всегда открытым, право, нужное новому, отняли.
 * На объект переносятся только те права, которые администратор изменил относительно загруженного
 * (`loaded`), — вместе с нужными им, как от щелчка по флажку (`togglePermission`); остальные —
 * свежие. Уровень поля — из правки, если администратор его менял и поле в свежем списке есть;
 * `edit` у поля, ставшего только для чтения, — `read`. Остальное — свежее: пропавшие объект и поле
 * уходят, появившееся получает свой уровень.
 */
export function rebaseRights<T extends Rights>(fresh: T, loaded: Rights, draft: Rights): T {
  const permissions = Object.fromEntries(
    Object.entries(fresh.permissions).map(([object, p]) => {
      const changed = changedRights(loaded.permissions[object], draft.permissions[object]);
      const keys = PERMISSIONS.map(({ key }) => key).filter((key) => changed[key] !== undefined);
      return [object, keys.reduce((row, key) => togglePermission(row, key, changed[key] === true), p)];
    }),
  );
  if (fresh.fields === undefined) return { ...fresh, permissions };
  const fields = Object.fromEntries(
    Object.entries(fresh.fields).map(([object, list]) => [
      object,
      list.map((f) => {
        const was = levelOf(loaded.fields, object, f.name);
        const now = levelOf(draft.fields, object, f.name);
        if (was === undefined || now === undefined || was === now) return f;
        return { ...f, access: now === 'edit' && f.read_only ? 'read' : now };
      }),
    ]),
  );
  return { ...fresh, permissions, fields };
}

export const SHARING_OPTIONS: { value: Sharing; label: string; hint: string }[] = [
  { value: 'private', label: t('Private'), hint: t('Only the owner and their managers see a record.') },
  {
    value: 'related',
    label: t('Same as related records'),
    hint: t('Whoever sees a record it is linked to sees it too; only the owner and their managers change it.'),
  },
  { value: 'read', label: t('Read only'), hint: t('Everyone sees all records; only the owner and their managers change them.') },
  { value: 'read_write', label: t('Read and edit'), hint: t('Everyone sees and changes all records.') },
];

export function sharingLabel(object: Pick<ObjectInfo, 'name' | 'sharing'>): string {
  if (isAdminObject(object.name)) return t('Read only');
  if (object.sharing === 'master') return t('Same as the master record');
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
