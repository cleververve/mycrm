import type { NameMap, RecordAccess, RecordData, RecordShare, ShareAccess } from '../api';
import type { RowShape } from './assignments';

// Ручное расшаривание записи (docs/record-sharing.md): перечень пользователей, которым
// запись открыта, на карточке записи.

/** Уровни доступа в выборе панели «Sharing». */
export const SHARE_ACCESS_OPTIONS: { value: ShareAccess; label: string }[] = [
  { value: 'read', label: 'Read' },
  { value: 'edit', label: 'Read and edit' },
];

/** Что показывает панель, когда запись никому не открыта. */
export const NO_SHARES = 'This record is not shared with anyone.';

/** Строка перечня узнаётся по пользователю: ключ — его Id, порядок — по его имени. */
export const SHARE_ROWS: RowShape<RecordShare> = {
  key: (s) => s.user_id,
  name: (s) => s.user_name,
};

/**
 * Почему выбранному в строке добавления пользователю нельзя открыть запись: он владелец
 * или уже в перечне (тогда меняют его уровень в таблице). `null` — препятствий нет или
 * никто не выбран (пустой Id не совпадает ни с владельцем, ни со строкой перечня).
 */
export function shareProblem(userId: string, ownerId: string | null, shares: readonly RecordShare[]): string | null {
  if (userId === ownerId) return 'This user owns the record.';
  if (shares.some((s) => s.user_id === userId)) return 'This user already has access: change it in the table above.';
  return null;
}

/** Можно ли нажать Share: пользователь выбран, он не владелец и его ещё нет в перечне. */
export function canShareWith(userId: string, ownerId: string | null, shares: readonly RecordShare[]): boolean {
  return userId !== '' && shareProblem(userId, ownerId, shares) === null;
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
