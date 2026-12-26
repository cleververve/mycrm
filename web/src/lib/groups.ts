import type { GroupMember } from '../api';
import type { RowShape } from './assignments';
import { t } from './i18n';
import type { Recipient, RecipientKind } from './sharing';

// Состав группы пользователей (docs/user-groups.md): панель «Members» на карточке группы.

/** Участник строки: роль или вложенная группа, если она указана, иначе пользователь. */
export function memberOf(m: GroupMember): Recipient {
  if (m.role_id !== null) return { kind: 'role', id: m.role_id, name: m.role_name ?? m.role_id };
  if (m.member_group_id !== null) {
    return { kind: 'group', id: m.member_group_id, name: m.member_group_name ?? m.member_group_id };
  }
  const id = m.user_id ?? '';
  return { kind: 'user', id, name: m.user_name ?? id };
}

export const MEMBER_ROWS: RowShape<GroupMember> = {
  key: (m) => memberOf(m).id,
  name: (m) => memberOf(m).name,
};

/** Что показывает панель пустой группы. */
export const NO_MEMBERS = t('This group has no members.');

/** Под составом: кого он означает. */
export const MEMBERS_HINT = t(
  'A role stands for every user who has it, a group for everyone in it. Records shared with this group are open to all of them and to their managers.',
);

/** Почему выбранного нельзя добавить: он уже в составе. `null` — можно или никто не выбран. */
export function memberProblem(kind: RecipientKind, id: string, list: readonly GroupMember[]): string | null {
  if (!list.some((m) => memberOf(m).id === id)) return null;
  if (kind === 'user') return t('This user is already in the group.');
  return kind === 'role' ? t('This role is already in the group.') : t('This group is already in the group.');
}

/**
 * Кого поиск не предлагает: участников из перечня, саму группу и служебного пользователя (если
 * сервер его назвал). Внешние группы этой группы отвергает сервер (`group_cycle`).
 */
export function excludedMembers(
  groupId: string,
  list: readonly GroupMember[],
  systemUserId: string | undefined,
): string[] {
  return [groupId, ...(systemUserId ? [systemUserId] : []), ...list.map((m) => memberOf(m).id)];
}
