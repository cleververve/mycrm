import type { NameMap, RecordData, RoleAssignment } from '../api';
import { ROLE_OBJECT, USER_OBJECT } from './access';
import type { RowShape } from './assignments';
import { t } from './i18n';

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
    title: t('Roles'),
    className: 'user-roles',
    rowObject: ROLE_OBJECT,
    column: t('Role'),
    searchLabel: t('Role to add'),
    empty: t('No additional roles.'),
  },
  role: {
    title: t('Users'),
    className: 'role-users',
    rowObject: USER_OBJECT,
    column: t('User'),
    searchLabel: t('User to add'),
    empty: t('No users have this role.'),
  },
};

/** Подсказка у основной роли на карточке пользователя. */
export const MAIN_ROLE_HINT = t('Change it by editing the user.');

/** Подсказка вместо Remove у основной роли на карточке роли. */
export const MAIN_ROW_HINT = t('Change it on the user’s card.');

/** Строка перечня: роль у пользователя, пользователь у роли — по её Id и названию. */
export const ROLE_ROWS: Record<RolesPanel, RowShape<RoleAssignment>> = {
  user: { key: (a) => a.role_id, name: (a) => a.role_name },
  role: { key: (a) => a.user_id, name: (a) => a.user_name },
};

/** Ключ строки перечня: Id роли у пользователя, Id пользователя у роли. */
export function rowKey(panel: RolesPanel, a: RoleAssignment): string {
  return ROLE_ROWS[panel].key(a);
}

/** Название строки перечня: роли у пользователя, пользователя у роли. */
export function rowName(panel: RolesPanel, a: RoleAssignment): string {
  return ROLE_ROWS[panel].name(a);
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
  if (id === mainRoleId || row?.main === true) return t('This is the user’s main role.');
  if (row !== undefined) return t('The user already has this role.');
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

/**
 * Кого поиск строки добавления не предлагает: добавить их нельзя. На карточке пользователя — его
 * основная роль и роли из перечня; на карточке роли — служебный пользователь (`systemUserId`,
 * если сервер его назвал: ему роли не назначаются) и пользователи из перечня (и с основной ролью).
 */
export function excludedFromSearch(
  panel: RolesPanel,
  list: readonly RoleAssignment[],
  mainRoleId: string | null,
  systemUserId: string | undefined,
): string[] {
  const extra = panel === 'user' ? mainRoleId : systemUserId;
  const listed = list.map((a) => rowKey(panel, a));
  return extra === null || extra === undefined || extra === '' ? listed : [extra, ...listed];
}

/** Колонка Assigned на карточке роли. */
export function assignedLabel(a: RoleAssignment): string {
  return a.main ? t('Main role') : t('Additional');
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

/** Снять можно только дополнительную роль: основная меняется правкой пользователя. */
export function removable(a: RoleAssignment): boolean {
  return !a.main;
}
