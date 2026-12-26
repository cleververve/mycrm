import { ApiError } from '../api';
import { t } from './i18n';

// Общее у перечней на карточке, которые ведут строку за строкой: ручной доступ к записи (панель
// «Sharing», docs/record-sharing.md) и дополнительные роли (панели «Roles» и «Users»,
// docs/user-roles.md). Строка перечня узнаётся по ключу — Id того, кто в ней стоит.

/** Как узнать строку перечня: ключ (Id) и название, по которому перечень упорядочен. */
export interface RowShape<T> {
  key: (row: T) => string;
  name: (row: T) => string;
}

/** Сравнение по кодам символов, как `COLLATE "C"` на сервере (`<` строк сравнивает половины суррогатных пар). */
function compareCodePoints(a: string, b: string): number {
  const codes = (text: string) => Array.from(text, (c) => c.codePointAt(0) ?? 0);
  const other = codes(b);
  for (const [i, code] of codes(a).entries()) {
    const diff = code - (other[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return a.length - b.length;
}

/**
 * Порядок перечня — тот же, что у сервера (`lower(name) COLLATE "C", id`): по названию без учёта
 * регистра, по кодам символов, при равных названиях — по ключу. Новая строка встаёт туда, где её
 * покажет и перезагрузка.
 */
export function compareRows<T>(shape: RowShape<T>, a: T, b: T): number {
  return (
    compareCodePoints(shape.name(a).toLowerCase(), shape.name(b).toLowerCase()) ||
    compareCodePoints(shape.key(a), shape.key(b))
  );
}

/**
 * Перечень после ответа сервера на добавление или правку: строка с тем же ключом заменяется на
 * месте, новая встаёт по названию. Остальные строки не переставляются — их порядок задал сервер.
 */
export function withRow<T>(shape: RowShape<T>, list: readonly T[], row: T): T[] {
  const key = shape.key(row);
  if (list.some((r) => shape.key(r) === key)) {
    return list.map((r) => (shape.key(r) === key ? row : r));
  }
  const at = list.findIndex((r) => compareRows(shape, row, r) < 0);
  return at === -1 ? [...list, row] : [...list.slice(0, at), row, ...list.slice(at)];
}

/** Перечень после снятия строки: без строки с этим ключом. */
export function withoutRow<T>(shape: RowShape<T>, list: readonly T[], key: string): T[] {
  return list.filter((r) => shape.key(r) !== key);
}

/**
 * Чей Remove получает фокус после снятия строки `key`: следующей строки, у которой Remove есть
 * (`removable`), иначе предыдущей; `null` — таких строк не осталось (фокус уходит в поиск).
 */
export function focusAfterRemove<T>(
  shape: RowShape<T>,
  list: readonly T[],
  key: string,
  removable: (row: T) => boolean,
): string | null {
  const at = list.findIndex((r) => shape.key(r) === key);
  if (at === -1) return null;
  const next = list.slice(at + 1).find(removable) ?? list.slice(0, at).reverse().find(removable);
  return next === undefined ? null : shape.key(next);
}

/** Действие панели над строкой перечня: добавить, сменить уровень (только «Sharing»), снять. */
export type ListAction = 'add' | 'change' | 'remove';

/**
 * Что делать с ошибкой действия: `reload` — перечитать перечень, `show` — показать ошибку.
 * `404` на снятии строки значит, что её уже нет (сняли в другом месте) или нет самой записи
 * карточки: перечитанный перечень покажет первое без строки, а второе — своей ошибкой.
 */
export function afterActionError(action: ListAction, error: unknown): 'reload' | 'show' {
  return action === 'remove' && error instanceof ApiError && error.status === 404 ? 'reload' : 'show';
}

/** Итог действия панели: `ok` — успех, иначе что сделано с ошибкой (`afterActionError`). */
export type ActionOutcome = 'ok' | 'reload' | 'show';

/**
 * Куда перевести фокус: на Remove строки (`null` — в поиск строки добавления), на кнопку добавления
 * или на выбор уровня строки. После «Show more» — на ссылку первой догруженной строки (`row`) или,
 * если догрузка не удалась, обратно на кнопку (`more`). `access`, `row` и `more` — только если фокус за
 * время запроса никуда не перевели.
 */
export type FocusTarget = { remove: string | null } | 'add' | 'more' | { access: string } | { row: string };

/**
 * Куда перевести фокус после действия над строкой `key`: нажатая кнопка или выбор на время запроса
 * заблокированы или ушли вместе со строкой, и фокус иначе потерялся бы. Добавили — на Remove новой
 * строки; не добавилось — обратно на кнопку добавления. Сняли (или перечитываем перечень) — на
 * Remove соседа `neighbour` (`focusAfterRemove`); не снялось — обратно на тот же Remove. Сменили
 * уровень (с успехом или нет) — обратно на выбор уровня строки.
 */
export function focusAfterAction(
  action: ListAction,
  outcome: ActionOutcome,
  key: string,
  neighbour: string | null,
): FocusTarget {
  if (action === 'add') return outcome === 'ok' ? { remove: key } : 'add';
  if (action === 'remove') return { remove: outcome === 'show' ? key : neighbour };
  return { access: key };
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

// --- Страницы перечня -----------------------------------------------------------------------

/** Сколько строк перечня грузится за раз и предел сервера на страницу. */
export const LIST_PAGE = 50;
export const LIST_PAGE_MAX = 200;

/** Страница перечня, как её отдаёт сервер. */
export interface ListPage<T> {
  rows: T[];
  total: number;
}

/**
 * Показанная часть перечня. Первые `known` строк — начало перечня сервера; за ними могут стоять
 * добавленные здесь, чьё место — на ещё не загруженных страницах.
 */
export interface ShownList<T> {
  rows: T[];
  total: number;
  known: number;
  /** `offset` следующей страницы. */
  next: number;
}

export const firstPage = <T>(page: ListPage<T>): ShownList<T> => ({
  rows: page.rows,
  total: page.total,
  known: page.rows.length,
  next: page.rows.length,
});

export const hasMoreRows = <T>(shown: ShownList<T>): boolean => shown.next < shown.total;

/**
 * Перечень после добавления, правки или снятия строки: вместе со строками сдвигается и место
 * следующей страницы — иначе после снятия догрузка пропустила бы строку.
 */
export function withUpdatedRows<T>(shown: ShownList<T>, rows: T[]): ShownList<T> {
  const total = shown.total + rows.length - shown.rows.length;
  if (!hasMoreRows(shown)) return { rows, total, known: rows.length, next: total };
  if (rows.length === shown.rows.length) return { ...shown, rows };
  // Последняя строка начала перечня: она на месте — по ней видно, встала ли новая выше.
  const last = shown.rows[shown.known - 1];
  const at = last === undefined ? -1 : rows.indexOf(last);
  const known = at >= 0 ? at + 1 : Math.max(shown.known - 1, 0);
  return { rows, total, known, next: Math.max(shown.next + known - shown.known, 0) };
}

/** Перечень изменился, пока его листали: строка могла сдвинуться мимо догрузки. */
export const LIST_CHANGED_HINT = t('The list has changed since it was opened: reload the page to see all of it.');

/**
 * Менялся ли перечень мимо этой панели с прошлой страницы — по числу строк. Добавленная здесь строка
 * с незагруженной страницы могла в перечне уже быть (повтор ничего не добавляет): такие расхождением
 * не считаются.
 */
export function listChanged<T>(shown: ShownList<T>, page: ListPage<T>): boolean {
  const added = shown.rows.length - shown.known;
  return page.total > shown.total || page.total < shown.total - added;
}

/**
 * Перечень после «Show more»: страница встаёт за началом перечня, добавленные здесь строки — после
 * неё, если их место ещё дальше. Строка, пришедшая второй раз (перечень сдвинулся), остаётся одна —
 * на месте, которое дал сервер.
 */
export function withNextPage<T>(shape: Pick<RowShape<T>, 'key'>, shown: ShownList<T>, page: ListPage<T>): ShownList<T> {
  const arrived = new Set(page.rows.map(shape.key));
  const start = shown.rows.slice(0, shown.known).filter((r) => !arrived.has(shape.key(r)));
  const next = shown.next + page.rows.length;
  const known = [...start, ...page.rows];
  // Пустая страница раньше `total` — перечень убавился: дальше листать нечего.
  const complete = page.rows.length === 0 || next >= page.total;
  const later = complete ? [] : shown.rows.slice(shown.known).filter((r) => !arrived.has(shape.key(r)));
  return { rows: [...known, ...later], total: page.total, known: known.length, next: complete ? page.total : next };
}
