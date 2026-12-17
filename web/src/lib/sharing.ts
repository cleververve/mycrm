import type { NameMap, RecordAccess, RecordData, RecordShare, ShareAccess, Sharing } from '../api';
import { ROLE_OBJECT, USER_OBJECT } from './access';
import type { RowShape } from './assignments';

// Ручное расшаривание записи (docs/record-sharing.md): перечень пользователей и ролей, которым
// запись открыта, на карточке записи.

/** Уровни доступа в выборе панели «Sharing». */
export const SHARE_ACCESS_OPTIONS: { value: ShareAccess; label: string }[] = [
  { value: 'read', label: 'Read' },
  { value: 'edit', label: 'Read and edit' },
];

/** Что показывает панель, когда запись никому не открыта. */
export const NO_SHARES = 'This record is not shared with anyone.';

/** Кому открыта запись: пользователю или роли (всем, у кого она есть, и их руководителям). */
export type RecipientKind = 'user' | 'role';

/** Получатель строки перечня. */
export interface Recipient {
  kind: RecipientKind;
  id: string;
  name: string;
}

/** Получатель строки: роль, если она указана, иначе пользователь (сервер заполняет одну пару). */
export function recipientOf(share: RecordShare): Recipient {
  if (share.role_id !== null) return { kind: 'role', id: share.role_id, name: share.role_name ?? share.role_id };
  const id = share.user_id ?? '';
  return { kind: 'user', id, name: share.user_name ?? id };
}

/**
 * Строка перечня узнаётся по получателю: ключ — его Id (Id пользователей и ролей не совпадают),
 * порядок — по названию.
 */
export const SHARE_ROWS: RowShape<RecordShare> = {
  key: (s) => recipientOf(s).id,
  name: (s) => recipientOf(s).name,
};

/** Вид получателя в строке добавления: выбор перед поиском. */
export const RECIPIENT_KINDS: { value: RecipientKind; label: string }[] = [
  { value: 'user', label: 'User' },
  { value: 'role', label: 'Role' },
];

/** Объект, среди записей которого ищут получателя, и куда ведёт ссылка строки. */
export const RECIPIENT_OBJECT: Record<RecipientKind, string> = { user: USER_OBJECT, role: ROLE_OBJECT };

/**
 * Почему выбранному в строке добавления получателю нельзя открыть запись: пользователь —
 * владелец, или получатель уже в перечне (тогда меняют его уровень в таблице). `null` — препятствий
 * нет или никто не выбран (пустой Id не совпадает ни с владельцем, ни со строкой перечня).
 */
export function shareProblem(
  kind: RecipientKind,
  id: string,
  ownerId: string | null,
  shares: readonly RecordShare[],
): string | null {
  if (kind === 'user' && id === ownerId) return 'This user owns the record.';
  if (shares.some((s) => recipientOf(s).id === id)) {
    return `This ${kind} already has access: change it in the table above.`;
  }
  return null;
}

/** Можно ли нажать Share: получатель выбран, это не владелец и его ещё нет в перечне. */
export function canShareWith(
  kind: RecipientKind,
  id: string,
  ownerId: string | null,
  shares: readonly RecordShare[],
): boolean {
  return id !== '' && shareProblem(kind, id, ownerId, shares) === null;
}

/**
 * Кого поиск строки добавления не предлагает: открыть запись им нельзя. Пользователи — владелец,
 * служебный пользователь (`systemUserId`, если сервер его назвал) и те, кто уже в перечне; роли —
 * те, что уже в перечне.
 */
export function excludedRecipients(
  kind: RecipientKind,
  shares: readonly RecordShare[],
  ownerId: string | null,
  systemUserId: string | undefined,
): string[] {
  const listed = shares.map(recipientOf).filter((r) => r.kind === kind).map((r) => r.id);
  if (kind === 'role') return listed;
  return [ownerId, systemUserId, ...listed].filter((id): id is string => typeof id === 'string' && id !== '');
}

/** Уровень в строке добавления: где все и так читают все записи, «Read» ничего не добавляет. */
export function defaultShareAccess(sharing: Sharing | 'master'): ShareAccess {
  return sharing === 'read' ? 'edit' : 'read';
}

/**
 * Подсказка под перечнем, когда все и так читают все записи объекта (`objectLabel` — подпись
 * объекта). Оба уровня при этом остаются: перечень переживает возврат объекта к `private`.
 */
export function readAllHint(sharing: Sharing | 'master', objectLabel: string): string | null {
  return sharing === 'read'
    ? `Everyone can already read ${objectLabel} records: “Read” access adds nothing while that is so.`
    : null;
}

/**
 * Вправе ли пользователь вести перечень записи. В ответах сервера до MC-15 ключа `share`
 * нет — это то же, что «нельзя».
 */
export function canShareRecord(access: RecordAccess | undefined): boolean {
  return access?.share === true;
}

/** Владелец записи для панели «Sharing»: название — из уже загруженных названий ссылок карточки. */
export function ownerOf(record: RecordData, names: NameMap): { id: string; name: string | undefined } | null {
  const id = record.owner_id;
  return typeof id === 'string' && id !== '' ? { id, name: names[id]?.name } : null;
}

/** Кто открыл запись; его уже нет — прочерк. */
export function sharedByName(share: RecordShare): string {
  return share.created_by_name ?? '—';
}
