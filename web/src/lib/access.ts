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

/**
 * Права на поля для сохранения: по каждому объекту — открытые поля с их уровнем; закрытое
 * (`none`) поле не называется, сервер закроет его сам. Объекты, которые роль не читает, тоже
 * уходят: их настройки хранятся, хотя и не действуют.
 */
export function fieldsInput(fields: Record<string, RoleField[]>): NonNullable<RolePermissionsInput['fields']> {
  return Object.fromEntries(
    Object.entries(fields).map(([object, list]) => [
      object,
      Object.fromEntries(list.flatMap((f) => (f.access === 'none' ? [] : [[f.name, f.access]]))),
    ]),
  );
}

/**
 * Тело сохранения прав роли. Права на поля уходят, только если сервер их прислал: пустой
 * `fields` закрыл бы роли все поля, а без ключа права на поля не меняются.
 */
export function rolePermissionsInput(rights: {
  permissions: Record<string, Permissions>;
  fields?: Record<string, RoleField[]>;
}): RolePermissionsInput {
  return rights.fields === undefined
    ? { permissions: rights.permissions }
    : { permissions: rights.permissions, fields: fieldsInput(rights.fields) };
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
