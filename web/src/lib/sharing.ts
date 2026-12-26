import type {
  NameMap,
  ObjectDescribe,
  ObjectShare,
  RecordAccess,
  RecordData,
  RecordShare,
  ShareAccess,
  Sharing,
  SharesPage,
  UserShare,
} from '../api';
import { GROUP_OBJECT, ROLE_OBJECT, USER_OBJECT } from './access';
import type { RowShape } from './assignments';
import { t } from './i18n';
import { isOwnerField } from './schema';

// Ручное расшаривание записи (docs/record-sharing.md): перечень пользователей, ролей и групп, которым
// запись открыта, на карточке записи.

/** Уровни доступа в выборе панели «Sharing». */
export const SHARE_ACCESS_OPTIONS: { value: ShareAccess; label: string }[] = [
  { value: 'read', label: t('Read') },
  { value: 'edit', label: t('Read and edit') },
];

/** Что показывает панель, когда запись никому не открыта. */
export const NO_SHARES = t('This record is not shared with anyone.');

/** Кому открыта запись: пользователю, роли (всем, у кого она есть) или группе — и их руководителям. */
export type RecipientKind = 'user' | 'role' | 'group';

/** Получатель строки перечня. */
export interface Recipient {
  kind: RecipientKind;
  id: string;
  name: string;
}

/** Получатель строки: роль или группа, если она указана, иначе пользователь (сервер заполняет одну пару). */
export function recipientOf(share: RecordShare): Recipient {
  if (share.role_id != null) return { kind: 'role', id: share.role_id, name: share.role_name ?? share.role_id };
  if (share.group_id != null) return { kind: 'group', id: share.group_id, name: share.group_name ?? share.group_id };
  const id = share.user_id ?? '';
  return { kind: 'user', id, name: share.user_name ?? id };
}

/**
 * Строка перечня узнаётся по получателю: ключ — его Id (Id записей разных объектов не совпадают),
 * порядок — по названию.
 */
export const SHARE_ROWS: RowShape<RecordShare> = {
  key: (s) => recipientOf(s).id,
  name: (s) => recipientOf(s).name,
};

/** Вид получателя в строке добавления: выбор перед поиском. */
export const RECIPIENT_KINDS: { value: RecipientKind; label: string }[] = [
  { value: 'user', label: t('User') },
  { value: 'role', label: t('Role') },
  { value: 'group', label: t('Group') },
];

/** Подпись вида у названия роли или группы; у пользователя её нет. */
export const kindLabel = (kind: RecipientKind): string | null =>
  kind === 'user' ? null : (RECIPIENT_KINDS.find((k) => k.value === kind)?.label ?? null);

/** Название для скринридера: одноимённые пользователь, роль и группа различаются по виду. */
export const recipientLabel = ({ kind, name }: Recipient): string => {
  if (kind === 'user') return name;
  return kind === 'role' ? t('{name} (role)', { name }) : t('{name} (group)', { name });
};

/** Объект, среди записей которого ищут получателя, и куда ведёт ссылка строки. */
export const RECIPIENT_OBJECT: Record<RecipientKind, string> = {
  user: USER_OBJECT,
  role: ROLE_OBJECT,
  group: GROUP_OBJECT,
};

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
  if (kind === 'user' && id === ownerId) return t('This user owns the record.');
  if (shares.some((s) => recipientOf(s).id === id)) {
    if (kind === 'user') return t('This user already has access: change it in the table above.');
    return kind === 'role' ? t('This role already has access: change it in the table above.') : t('This group already has access: change it in the table above.');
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
 * служебный пользователь (`systemUserId`, если сервер его назвал) и те, кто уже в перечне; роли и
 * группы — те, что уже в перечне.
 */
export function excludedRecipients(
  kind: RecipientKind,
  shares: readonly RecordShare[],
  ownerId: string | null,
  systemUserId: string | undefined,
): string[] {
  const listed = shares.map(recipientOf).filter((r) => r.kind === kind).map((r) => r.id);
  if (kind !== 'user') return listed;
  return [ownerId, systemUserId, ...listed].filter((id): id is string => typeof id === 'string' && id !== '');
}

/** Уровень в строке добавления: где все и так читают все записи, «Read» ничего не добавляет. */
export function defaultShareAccess(sharing: Sharing | 'master'): ShareAccess {
  return sharing === 'read' ? 'edit' : 'read';
}

/**
 * Как открыты записи объекта, если у записи своя область видимости (`visibility`, docs/activities.md):
 * закрытую видят только владелец, его руководители и те, кому её открыли, — как при `private`.
 * Без `visibility` речь обо всех записях объекта: среди них могут быть закрытые.
 */
export function effectiveSharing(
  describe: Pick<ObjectDescribe, 'sharing' | 'record_visibility'>,
  visibility?: unknown,
): Sharing | 'master' {
  return describe.record_visibility && visibility !== 'Related' ? 'private' : describe.sharing;
}

/**
 * Подсказка под перечнем, когда все и так читают все записи объекта (`objectLabel` — подпись
 * объекта). Оба уровня при этом остаются: перечень переживает возврат объекта к `private`.
 */
export function readAllHint(sharing: Sharing | 'master', objectLabel: string): string | null {
  return sharing === 'read'
    ? t('Everyone can already read {object} records: “Read” access adds nothing while that is so.', { object: objectLabel })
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
export function sharedByName(share: Pick<RecordShare, 'created_by_id' | 'created_by_name'>): string {
  return share.created_by_name ?? '—';
}

// Обзор ручного доступа для администратора (MC-18): только чтение — что открыто пользователю
// (карточка пользователя), роли и группе (их карточки) и все перечни записей объекта (настройка объекта).

/** Подпись уровня доступа — та же, что в выборе панели «Sharing». */
export function accessLabel(access: ShareAccess): string {
  return SHARE_ACCESS_OPTIONS.find((o) => o.value === access)?.label ?? access;
}

/** Сколько строк обзора приходит за раз: первая страница и каждая догрузка «Show more». */
export const SHARES_PAGE = 50;

/** Показанные строки обзора. */
export interface ShownShares<T> {
  rows: T[];
  total: number;
  /** `offset` следующей догрузки: сколько строк уже получено. */
  next: number;
}

export const firstShares = <T>(page: SharesPage<T>): ShownShares<T> => ({
  rows: page.shares,
  total: page.total,
  next: page.shares.length,
});

/**
 * Строки после «Show more»: новые встают в конец. Пока обзор листают, перечни могут
 * поменяться и строки сдвинуться — строка, которая уже показана (тот же ключ `key`), второй
 * раз не встаёт. `next` считает полученные строки, а не показанные: иначе догрузка из одних
 * повторов запрашивала бы ту же страницу снова.
 */
export function withMoreShares<T>(
  shown: ShownShares<T>,
  page: SharesPage<T>,
  key: (row: T) => string,
): ShownShares<T> {
  const seen = new Set(shown.rows.map(key));
  return {
    rows: [...shown.rows, ...page.shares.filter((r) => !seen.has(key(r)))],
    total: page.total,
    next: shown.next + page.shares.length,
  };
}

export const hasMoreShares = <T>(shown: ShownShares<T>): boolean => shown.next < shown.total;

/** Строка «что открыто пользователю»: запись и через что (сам — пусто, — роль или группа). */
export const userShareKey = (s: UserShare): string => `${s.record_id}/${s.role_id ?? s.group_id ?? ''}`;

/** Строка перечней объекта: запись и получатель. */
export const objectShareKey = (s: ObjectShare): string => `${s.record_id}/${recipientOf(s).id}`;

/** Ссылка на карточку записи обзора; запись в корзине или её нет — ссылки нет. */
export function sharedRecordPath(object: string, s: UserShare | ObjectShare): string | null {
  return s.record_deleted || s.record_name === null ? null : `/o/${object}/${s.record_id}`;
}

/** Через что пользователю открыта запись: `null` — открыта ему самому, иначе роль или группа. */
export function throughOf(s: UserShare): Recipient | null {
  if (s.role_id !== null) return { kind: 'role', id: s.role_id, name: s.role_name ?? s.role_id };
  return s.group_id === null ? null : { kind: 'group', id: s.group_id, name: s.group_name ?? s.group_id };
}

/** Что показывает обзор пользователя, когда ему ничего не открыто. */
export const NO_USER_SHARES = t('No records are shared with this user.');

/** Под обзором пользователя: доступ подчинённых в нём не показан. */
export const SUBORDINATES_HINT = t(
  'Records shared with people who report to this user are open to this user too and are not listed here.',
);

/**
 * Обзор роли и группы: что он показывает, когда ей ничего не открыто, подсказка под строками и
 * (всегда) чего он не показывает: открытого группам, куда она входит.
 */
export const SET_SHARES: Record<'role' | 'group', { empty: string; hint: string; outer: string }> = {
  role: {
    empty: t('No records are shared with this role.'),
    hint: t('Open to every user with this role and to their managers. Deleting the role permanently removes this access.'),
    outer: t('Records shared with groups that contain this role are open to its users too and are not listed here.'),
  },
  group: {
    empty: t('No records are shared with this group.'),
    hint: t(
      'Open to everyone in this group, by role and through other groups as well, and to their managers. Deleting the group permanently removes this access.',
    ),
    outer: t('Records shared with groups that contain this group are open to its members too and are not listed here.'),
  },
};

/** Что показывает обзор объекта, когда ни одна запись не открыта вручную (`objectLabel` — подпись объекта). */
export function noObjectShares(objectLabel: string): string {
  return t('No {object} records are shared manually.', { object: objectLabel });
}

/** Подсказка обзора объекта, когда все и так меняют все записи: ручной доступ ничего не даёт. */
export function readWriteHint(sharing: Sharing | 'master', objectLabel: string): string | null {
  return sharing === 'read_write'
    ? t('Manual sharing has no effect while every user can edit all {object} records.', { object: objectLabel })
    : null;
}

/**
 * Есть ли у объекта перечни записей, которые показывает обзор: у объекта с полем владельца, не
 * дочернего (docs/record-sharing.md, «Кто делится»).
 */
export function hasObjectShares(describe: Pick<ObjectDescribe, 'sharing' | 'fields'>): boolean {
  return (
    describe.sharing !== 'master' &&
    describe.fields.some(isOwnerField)
  );
}
