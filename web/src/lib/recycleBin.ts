// Корзина: порядок и итоги операций над выбранными записями, без React.

import { ApiError, type BinDeleter, type BinQuery, type BinRecord, type ObjectInfo } from '../api';
import { rowText } from './filterRow';
import { DATE_OPERATORS, type FilterItem, type FilterOperator } from './filters';
import { t } from './i18n';

export type BinAction = 'restore' | 'purge';

export interface BinFailure {
  record: BinRecord;
  message: string;
}

export interface BinResult {
  done: BinRecord[];
  /**
   * Окончательное удаление: сервер ответил `not_found` — записи уже нет в корзине пользователя. Её могли
   * удалить другие, а могли перестать показывать ему (потерял право удалять): удалённой её не назвать.
   */
  gone: BinRecord[];
  failed: BinFailure[];
}

/** Объекты, записи которых пользователь может увидеть в корзине: те, что он вправе удалять. */
export function binObjects(objects: ObjectInfo[]): ObjectInfo[] {
  return objects.filter((o) => o.permissions.delete);
}

function byDeletion(a: BinRecord, b: BinRecord): number {
  const difference = Date.parse(a.deleted_date) - Date.parse(b.deleted_date);
  // Сервер считает время точнее миллисекунд.
  return difference || (a.deleted_date < b.deleted_date ? -1 : a.deleted_date > b.deleted_date ? 1 : 0);
}

/**
 * Дочерняя запись, которая лежит в корзине отдельно, удалена раньше своей главной.
 * Поэтому возвращать надо с последних удалённых: сначала главную, потом дочернюю.
 * Удалять насовсем — наоборот: с главной ушла бы и дочерняя.
 */
export function inOrder(records: BinRecord[], action: BinAction): BinRecord[] {
  const oldestFirst = [...records].sort(byDeletion);
  return action === 'restore' ? oldestFirst.reverse() : oldestFirst;
}

/** Выполняет операцию над записями по одной: отказ по одной не мешает остальным. */
export async function runOnAll(
  records: BinRecord[],
  action: BinAction,
  run: (record: BinRecord) => Promise<unknown>,
): Promise<BinResult> {
  const result: BinResult = { done: [], gone: [], failed: [] };
  for (const record of inOrder(records, action)) {
    try {
      await run(record);
      result.done.push(record);
    } catch (e) {
      if (action === 'purge' && e instanceof ApiError && e.code === 'not_found') {
        // Удалить её мы не смогли и не знаем, почему её нет: не «удалена», а «уже не в корзине».
        result.gone.push(record);
        continue;
      }
      result.failed.push({ record, message: e instanceof Error ? e.message : String(e) });
    }
  }
  return result;
}

/** Одна запись называется по имени, несколько — числом. */
const single = (records: BinRecord[]) => (records.length === 1 ? records[0] : undefined);

export function doneText(action: BinAction, done: BinRecord[]): string {
  const only = single(done);
  const count = done.length;
  if (action === 'restore') {
    return only
      ? t('“{name}” was restored.', { name: only.name })
      : t('{count, plural, one {# record was restored.} other {# records were restored.}}', { count });
  }
  return only
    ? t('“{name}” was deleted permanently.', { name: only.name })
    : t('{count, plural, one {# record was deleted permanently.} other {# records were deleted permanently.}}', { count });
}

/** Записи, которых при окончательном удалении в корзине пользователя уже не нашлось. */
export function goneText(gone: BinRecord[]): string {
  const only = single(gone);
  return only
    ? t('“{name}” was no longer in the recycle bin.', { name: only.name })
    : t('{count, plural, one {# record was no longer in the recycle bin.} other {# records were no longer in the recycle bin.}}', { count: gone.length });
}

export function purgeQuestion(records: BinRecord[]): string {
  const details = records.reduce((sum, r) => sum + r.details, 0);
  const only = single(records);
  const count = records.length;
  if (details === 0) {
    return only
      ? t('Delete “{name}” permanently? This cannot be undone.', { name: only.name })
      : t('{count, plural, one {Delete # record permanently? This cannot be undone.} other {Delete # records permanently? This cannot be undone.}}', { count });
  }
  if (only) {
    return t(
      '{details, plural, one {Delete “{name}” permanently together with # detail record? This cannot be undone.} other {Delete “{name}” permanently together with # detail records? This cannot be undone.}}',
      { name: only.name, details },
    );
  }
  return t(
    '{details, plural, one {Delete {records} permanently together with # detail record? This cannot be undone.} other {Delete {records} permanently together with # detail records? This cannot be undone.}}',
    { records: t('{count, plural, one {# record} other {# records}}', { count }), details },
  );
}

// ---------------------------------------------------------------------------
// Строка фильтров корзины (docs/recycle-bin-filters.md): ячейки грида → параметры сервера.
// ---------------------------------------------------------------------------

/** Отбор корзины в параметрах `GET /api/recycle-bin`; нет параметра — нет отбора. */
export type BinFilter = Pick<BinQuery, 'q' | 'object' | 'deleted_by' | 'deleted_from' | 'deleted_to'>;

/** Операции ячейки «Deleted»: день, после, с, до, по — без «не», пустых и периодов. */
export const BIN_DATE_OPERATORS: FilterOperator[] = DATE_OPERATORS.filter((o) =>
  ['eq', 'gt', 'gte', 'lt', 'lte'].includes(o.op),
);

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** День `YYYY-MM-DD`, сдвинутый на `days`. */
export function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const joined = (value: unknown): string =>
  Array.isArray(value) ? value.map(String).filter((v) => v !== '').join(',') : '';

/**
 * Параметры сервера из ячеек строки: Name — вхождение без `*` по краям, Object и Deleted by —
 * списки через запятую, операция над днём удаления — границы `deleted_from` / `deleted_to`
 * включительно. Недописанная ячейка (операция без дня) отбора не даёт.
 */
export function binFilter(items: readonly FilterItem[]): BinFilter {
  const filter: BinFilter = {};
  for (const item of items) {
    switch (item.field) {
      case 'name': {
        const text = typeof item.value === 'string' ? rowText(item.value) : '';
        if (item.operator === 'contains' && text !== '') filter.q = text;
        break;
      }
      case 'object':
      case 'deleted_by': {
        const values = item.operator === 'in' ? joined(item.value) : '';
        if (values !== '') filter[item.field] = values;
        break;
      }
      case 'deleted_date': {
        const day = typeof item.value === 'string' ? item.value.trim() : '';
        if (!DAY.test(day)) break;
        const [from, to] = dayBounds(item.operator, day);
        // Двух условий у колонки не бывает, но и тогда отбор — их пересечение.
        if (from !== undefined && (filter.deleted_from === undefined || from > filter.deleted_from)) {
          filter.deleted_from = from;
        }
        if (to !== undefined && (filter.deleted_to === undefined || to < filter.deleted_to)) filter.deleted_to = to;
        break;
      }
    }
  }
  return filter;
}

function dayBounds(operator: string, day: string): [string | undefined, string | undefined] {
  switch (operator) {
    case 'eq':
      return [day, day];
    case 'gt':
      return [shiftDay(day, 1), undefined];
    case 'gte':
      return [day, undefined];
    case 'lt':
      return [undefined, shiftDay(day, -1)];
    case 'lte':
      return [undefined, day];
    default:
      return [undefined, undefined];
  }
}

/** Что показывает страница корзины: от этого зависит, какой список запрошен. */
export interface BinView {
  filterKey: string;
  sort: string;
  page: number;
  pageSize: number;
}

/**
 * Что делать со списком после Restore / Delete permanently, которое шло, пока пользователь мог
 * менять отбор, порядок и страницу. `back` — с последней страницы ушли все записи, показать
 * предыдущую; `reload` — перечитать ту же страницу; `none` — вид сменился, и новый запрос уже
 * идёт сам: сдвиг по устаревшему номеру страницы дал бы страницу −1, а перечитывание — лишний запрос.
 */
export function listAfterRun(started: BinView, now: BinView, done: number, shown: number): 'back' | 'reload' | 'none' {
  const same =
    started.filterKey === now.filterKey &&
    started.sort === now.sort &&
    started.page === now.page &&
    started.pageSize === now.pageSize;
  if (!same) return 'none';
  return done === shown && now.page > 0 ? 'back' : 'reload';
}

/** Ключ отбора: другой ключ — другой список корзины. */
export function binFilterKey(filter: BinFilter): string {
  const names = ['q', 'object', 'deleted_by', 'deleted_from', 'deleted_to'] as const;
  return JSON.stringify(names.map((name) => filter[name] ?? null));
}

export interface BinOption {
  value: string;
  label: string;
}

/** Значения ячейки «Object»: объекты, записи которых пользователь может удалять, по подписи. */
export function binObjectOptions(objects: ObjectInfo[]): BinOption[] {
  return binObjects(objects)
    .map((o) => ({ value: o.name, label: o.label }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/**
 * Значения ячейки «Deleted by»: первым — сам пользователь с подписью «Me», за ним — кто удалил
 * видимое в корзине, в порядке сервера (по имени). Выбранный, которого в ответе уже нет (его
 * записи вернули), остаётся в конце под прежним именем из `seen`.
 */
export function deletedByOptions(
  users: readonly BinDeleter[],
  me: string | null,
  chosen: readonly string[],
  seen: ReadonlyMap<string, string>,
): BinOption[] {
  const options: BinOption[] = me === null ? [] : [{ value: me, label: t('Me') }];
  for (const user of users) {
    if (user.id !== me) options.push({ value: user.id, label: user.name });
  }
  for (const id of chosen) {
    if (!options.some((o) => o.value === id)) options.push({ value: id, label: seen.get(id) ?? id });
  }
  return options;
}
