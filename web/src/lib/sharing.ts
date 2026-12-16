import { ApiError, type NameMap, type RecordAccess, type RecordData, type RecordShare, type ShareAccess } from '../api';

// Ручное расшаривание записи (docs/record-sharing.md): перечень пользователей, которым
// запись открыта, на карточке записи.

/** Уровни доступа в выборе панели «Sharing». */
export const SHARE_ACCESS_OPTIONS: { value: ShareAccess; label: string }[] = [
  { value: 'read', label: 'Read' },
  { value: 'edit', label: 'Read and edit' },
];

/** Что показывает панель, когда запись никому не открыта. */
export const NO_SHARES = 'This record is not shared with anyone.';

/**
 * Порядок перечня: по имени пользователя, как отдаёт сервер; у тёзок — по Id, чтобы новая
 * строка вставала всегда на одно и то же место.
 */
export function compareShares(a: RecordShare, b: RecordShare): number {
  return a.user_name.localeCompare(b.user_name) || (a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0);
}

/**
 * Перечень после ответа сервера на `PUT`: строка пользователя заменяется на месте, новая
 * встаёт по имени. Остальные строки не переставляются — их порядок задал сервер.
 */
export function withShare(shares: readonly RecordShare[], share: RecordShare): RecordShare[] {
  if (shares.some((s) => s.user_id === share.user_id)) {
    return shares.map((s) => (s.user_id === share.user_id ? share : s));
  }
  const at = shares.findIndex((s) => compareShares(share, s) < 0);
  return at === -1 ? [...shares, share] : [...shares.slice(0, at), share, ...shares.slice(at)];
}

/** Перечень после снятия доступа с пользователя. */
export function withoutShare(shares: readonly RecordShare[], userId: string): RecordShare[] {
  return shares.filter((s) => s.user_id !== userId);
}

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

/** Действие панели «Sharing» над строкой перечня. */
export type ShareAction = 'add' | 'change' | 'remove';

/**
 * Что делать с ошибкой действия: `reload` — перечитать перечень, `show` — показать ошибку.
 * `404` на снятии доступа значит, что доступа уже нет (его сняли в другом месте) или нет самой
 * записи: перечитанный перечень покажет первое без строки, а второе — своей ошибкой.
 */
export function afterShareError(action: ShareAction, error: unknown): 'reload' | 'show' {
  return action === 'remove' && error instanceof ApiError && error.status === 404 ? 'reload' : 'show';
}

/**
 * Чей Remove получает фокус после снятия доступа с пользователя: следующей строки, иначе
 * предыдущей; `null` — строк больше нет (фокус уходит в поиск пользователя).
 */
export function focusAfterRemove(shares: readonly RecordShare[], userId: string): string | null {
  const at = shares.findIndex((s) => s.user_id === userId);
  if (at === -1) return null;
  return (shares[at + 1] ?? shares[at - 1])?.user_id ?? null;
}

/** Итог действия панели: `ok` — успех, иначе что сделано с ошибкой (`afterShareError`). */
export type ActionOutcome = 'ok' | 'reload' | 'show';

/** Куда перевести фокус: на Remove строки (`null` — в поиск строки добавления) или на кнопку добавления. */
export type FocusTarget = { remove: string | null } | 'add';

/**
 * Куда перевести фокус после действия над строкой `key`: нажатая кнопка на время запроса
 * заблокирована или ушла вместе со строкой, и фокус иначе потерялся бы. Добавили — на Remove новой
 * строки; не добавилось — обратно на кнопку добавления. Сняли (или перечитываем перечень) — на
 * Remove соседа `neighbour` (`focusAfterRemove`); не снялось — обратно на тот же Remove. После
 * смены уровня фокус не переводится (`null`).
 */
export function focusAfterAction(
  action: ShareAction,
  outcome: ActionOutcome,
  key: string,
  neighbour: string | null,
): FocusTarget | null {
  if (action === 'add') return outcome === 'ok' ? { remove: key } : 'add';
  if (action === 'remove') return { remove: outcome === 'show' ? key : neighbour };
  return null;
}

/**
 * Применять ли прочитанный перечень. Пока шло чтение, успели ответить действия панели —
 * их итог может быть новее снимка, и снимок затёр бы его: такой ответ не применяется, перечень
 * перечитывается. `answeredAtStart` и `answeredNow` — сколько действий ответило успехом к
 * началу чтения и к его ответу.
 */
export function loadedListApplies(answeredAtStart: number, answeredNow: number): boolean {
  return answeredAtStart === answeredNow;
}

/**
 * Автоповтор удержанной клавиши не нажимает кнопку перечня второй раз. После Add фокус
 * встаёт на Remove новой строки, после Remove — на Remove соседней: без этого удержанный
 * Enter добавил бы строку и тут же снял весь перечень. Остальные клавиши (Tab) повторяются.
 */
export function ignoreKeyRepeat(event: { key: string; repeat: boolean; preventDefault: () => void }): void {
  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
}
