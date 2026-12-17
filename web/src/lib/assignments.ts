import { ApiError } from '../api';

// Общее у перечней на карточке, которые ведут строку за строкой: ручной доступ к записи (панель
// «Sharing», docs/record-sharing.md) и дополнительные роли (панели «Roles» и «Users»,
// docs/user-roles.md). Строка перечня узнаётся по ключу — Id того, кто в ней стоит.

/** Как узнать строку перечня: ключ (Id) и название, по которому перечень упорядочен. */
export interface RowShape<T> {
  key: (row: T) => string;
  name: (row: T) => string;
}

/**
 * Порядок перечня: по названию, как отдаёт сервер; при равных названиях — по ключу, чтобы новая
 * строка вставала всегда на одно и то же место.
 */
export function compareRows<T>(shape: RowShape<T>, a: T, b: T): number {
  const ka = shape.key(a);
  const kb = shape.key(b);
  return shape.name(a).localeCompare(shape.name(b)) || (ka < kb ? -1 : ka > kb ? 1 : 0);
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
 * или на выбор уровня строки (`access`, только если фокус за время запроса никуда не перевели).
 */
export type FocusTarget = { remove: string | null } | 'add' | { access: string };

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
