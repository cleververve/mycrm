import type { RecordShare, ShareAccess } from '../api';

// Ручное расшаривание записи (docs/record-sharing.md): перечень пользователей, которым
// запись открыта, на карточке записи.

/** Уровни доступа в выборе панели «Sharing». */
export const SHARE_ACCESS_OPTIONS: { value: ShareAccess; label: string }[] = [
  { value: 'read', label: 'Read' },
  { value: 'edit', label: 'Read and edit' },
];

/** Что показывает панель, когда запись никому не открыта. */
export const NO_SHARES = 'This record is not shared with anyone.';

/** Порядок перечня, как у сервера: по имени пользователя; одинаковые имена — по Id. */
export function compareShares(a: RecordShare, b: RecordShare): number {
  return a.user_name.localeCompare(b.user_name) || (a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0);
}

/**
 * Перечень после ответа сервера на `PUT`: строка пользователя заменяется на месте, новая
 * встаёт по имени. Остальные строки не переставляются — их порядок задал сервер.
 */
export function withShare(shares: RecordShare[], share: RecordShare): RecordShare[] {
  if (shares.some((s) => s.user_id === share.user_id)) {
    return shares.map((s) => (s.user_id === share.user_id ? share : s));
  }
  const at = shares.findIndex((s) => compareShares(share, s) < 0);
  return at === -1 ? [...shares, share] : [...shares.slice(0, at), share, ...shares.slice(at)];
}

/** Перечень после снятия доступа с пользователя. */
export function withoutShare(shares: RecordShare[], userId: string): RecordShare[] {
  return shares.filter((s) => s.user_id !== userId);
}

/**
 * Почему выбранному в строке добавления пользователю нельзя открыть запись: он владелец
 * или уже в перечне (тогда меняют его уровень в таблице). `null` — препятствий нет или
 * никто не выбран (пустой Id не совпадает ни с владельцем, ни со строкой перечня).
 */
export function shareProblem(userId: string, ownerId: string | null, shares: RecordShare[]): string | null {
  if (userId === ownerId) return 'This user owns the record.';
  if (shares.some((s) => s.user_id === userId)) return 'This user already has access: change it in the table above.';
  return null;
}

/** Можно ли нажать Share: пользователь выбран, он не владелец и его ещё нет в перечне. */
export function canShareWith(userId: string, ownerId: string | null, shares: RecordShare[]): boolean {
  return userId !== '' && shareProblem(userId, ownerId, shares) === null;
}
