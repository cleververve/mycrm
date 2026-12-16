import type { NameMap, RecordData, RoleAssignment } from '../api';
import { ROLE_OBJECT, USER_OBJECT } from './access';
import { afterShareError } from './sharing';

// Дополнительные роли пользователя (docs/user-roles.md): панель «Roles» на карточке
// пользователя и панель «Users» на карточке роли. Обе показывают назначения; в первой
// строка — роль, во второй — пользователь.

/** Чья карточка: пользователя (перечень его ролей) или роли (перечень её пользователей). */
export type RolesPanel = 'user' | 'role';

interface PanelTexts {
  title: string;
  /** Корневой класс панели. */
  className: string;
  /** Объект строк перечня: в поиске строки добавления и в ссылках. */
  rowObject: string;
  /** Заголовок колонки строки перечня. */
  column: string;
  /** Подпись поиска в строке добавления. */
  searchLabel: string;
  /** Что показывает пустой перечень. */
  empty: string;
}

export const ROLES_PANELS: Record<RolesPanel, PanelTexts> = {
  user: {
    title: 'Roles',
    className: 'user-roles',
    rowObject: ROLE_OBJECT,
    column: 'Role',
    searchLabel: 'Role to add',
    empty: 'No additional roles.',
  },
  role: {
    title: 'Users',
    className: 'role-users',
    rowObject: USER_OBJECT,
    column: 'User',
    searchLabel: 'User to add',
    empty: 'No users have this role.',
  },
};

/** Подсказка у основной роли на карточке пользователя. */
export const MAIN_ROLE_HINT = 'Change it by editing the user.';

/** Подсказка вместо Remove у основной роли на карточке роли. */
export const MAIN_ROW_HINT = 'Change it on the user’s card.';

/** Ключ строки перечня: Id роли у пользователя, Id пользователя у роли. */
export function rowKey(panel: RolesPanel, a: RoleAssignment): string {
  return panel === 'user' ? a.role_id : a.user_id;
}

/** Название строки перечня: роли у пользователя, пользователя у роли. */
export function rowName(panel: RolesPanel, a: RoleAssignment): string {
  return panel === 'user' ? a.role_name : a.user_name;
}

/**
 * Порядок перечня: по названию строки, как отдаёт сервер; при равных названиях — по ключу,
 * чтобы новая строка вставала всегда на одно и то же место.
 */
export function compareAssignments(panel: RolesPanel, a: RoleAssignment, b: RoleAssignment): number {
  const ka = rowKey(panel, a);
  const kb = rowKey(panel, b);
  return rowName(panel, a).localeCompare(rowName(panel, b)) || (ka < kb ? -1 : ka > kb ? 1 : 0);
}

/**
 * Перечень после ответа сервера на назначение: строка с тем же ключом заменяется на месте,
 * новая встаёт по названию. Остальные строки не переставляются — их порядок задал сервер.
 */
export function withAssignment(
  panel: RolesPanel,
  list: readonly RoleAssignment[],
  a: RoleAssignment,
): RoleAssignment[] {
  const key = rowKey(panel, a);
  if (list.some((r) => rowKey(panel, r) === key)) {
    return list.map((r) => (rowKey(panel, r) === key ? a : r));
  }
  const at = list.findIndex((r) => compareAssignments(panel, a, r) < 0);
  return at === -1 ? [...list, a] : [...list.slice(0, at), a, ...list.slice(at)];
}

/** Перечень после снятия роли: без строки с этим ключом. */
export function withoutAssignment(panel: RolesPanel, list: readonly RoleAssignment[], key: string): RoleAssignment[] {
  return list.filter((r) => rowKey(panel, r) !== key);
}

/** Пользователь и роль назначения: Id карточки и Id, выбранный в строке добавления или строке. */
export function assignmentIds(panel: RolesPanel, recordId: string, rowId: string): { userId: string; roleId: string } {
  return panel === 'user' ? { userId: recordId, roleId: rowId } : { userId: rowId, roleId: recordId };
}

/**
 * Почему выбранное в строке добавления нельзя добавить: это основная роль пользователя или
 * роль у пользователя уже есть. `mainRoleId` — основная роль пользователя на его карточке;
 * на карточке роли основную показывает сама строка перечня. `null` — препятствий нет или
 * ничего не выбрано (пустой Id не совпадает ни с основной ролью, ни со строкой перечня).
 */
export function addProblem(
  panel: RolesPanel,
  id: string,
  list: readonly RoleAssignment[],
  mainRoleId: string | null = null,
): string | null {
  const row = list.find((r) => rowKey(panel, r) === id);
  if (id === mainRoleId || row?.main === true) return 'This is the user’s main role.';
  if (row !== undefined) return 'The user already has this role.';
  return null;
}

/** Можно ли нажать Add: выбрано, это не основная роль и её у пользователя ещё нет. */
export function canAdd(
  panel: RolesPanel,
  id: string,
  list: readonly RoleAssignment[],
  mainRoleId: string | null = null,
): boolean {
  return id !== '' && addProblem(panel, id, list, mainRoleId) === null;
}

/** Колонка Assigned на карточке роли. */
export function assignedLabel(a: RoleAssignment): string {
  return a.main ? 'Main role' : 'Additional';
}

/** Кто назначил роль; у основной роли автора нет, а назначившего могло уже не стать — прочерк. */
export function addedByName(a: RoleAssignment): string {
  return a.created_by_name ?? '—';
}

/** Основная роль пользователя для его панели «Roles»: название — из загруженных названий карточки. */
export function mainRoleOf(record: RecordData, names: NameMap): { id: string; name: string | undefined } | null {
  const id = record.role_id;
  return typeof id === 'string' && id !== '' ? { id, name: names[id]?.name } : null;
}

/** Действие панели над строкой перечня. */
export type RoleAction = 'add' | 'remove';

/**
 * Что делать с ошибкой действия: `reload` — перечитать перечень, `show` — показать ошибку.
 * Как в панели «Sharing»: `404` на Remove значит, что назначения уже нет (сняли в другом месте)
 * или нет самой записи карточки — перечитанный перечень покажет первое без строки, второе — ошибкой.
 */
export function afterRoleError(action: RoleAction, error: unknown): 'reload' | 'show' {
  return afterShareError(action, error);
}

/**
 * Чей Remove получает фокус после снятия роли: следующей строки с Remove, иначе предыдущей
 * (у основной роли Remove нет); `null` — таких строк не осталось (фокус уходит в поиск).
 */
export function focusAfterRemove(panel: RolesPanel, list: readonly RoleAssignment[], key: string): string | null {
  const at = list.findIndex((r) => rowKey(panel, r) === key);
  if (at === -1) return null;
  const removable = (r: RoleAssignment) => !r.main;
  const next = list.slice(at + 1).find(removable) ?? list.slice(0, at).reverse().find(removable);
  return next === undefined ? null : rowKey(panel, next);
}
