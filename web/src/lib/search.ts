// Глобальный поиск (docs/global-search.md): какие поля можно отметить «Searchable»,
// выпадающий список под полем поиска в шапке и страница результатов `/search`. Без
// React и без сети.

import type { FieldMeta, SearchGroup, SearchMatch, SearchRecord, SearchResults } from '../api';

/** Короче (без пробелов) сервер не ищет: ответ пустой. */
export const MIN_QUERY_CHARS = 2;

/** Задержка после последнего нажатия, после которой уходит запрос подсказок. */
export const SUGGEST_DELAY_MS = 250;

/** Сколько записей каждого объекта в выпадающем списке. */
export const SUGGEST_LIMIT = 5;

/** Сколько записей каждого объекта на странице результатов и в каждом «Show more». */
export const PAGE_LIMIT = 20;

// --- Поля -------------------------------------------------------------------------

/**
 * Можно ли отметить поле «Searchable»: текст или текстовая область, не системное
 * (свои и стандартные) и не формула: искать можно только по хранимому. Те же правила — в `crm.set_field_searchable`.
 */
export const canSearch = (field: Pick<FieldMeta, 'type' | 'system' | 'formula'>) =>
  !field.system &&
  field.formula === null && (field.type === 'text' || field.type === 'textarea');

/** Name ищется всегда: его флажок отмечен и не меняется. */
export const alwaysSearched = (field: Pick<FieldMeta, 'name'>) => field.name === 'name';

// --- Запрос -----------------------------------------------------------------------

/**
 * Стоит ли искать: в запросе не меньше `MIN_QUERY_CHARS` символов без пробелов.
 * Символы — кодовые точки, как их считает сервер.
 */
export function isSearchable(text: string): boolean {
  return [...text.replace(/\s+/gu, '')].length >= MIN_QUERY_CHARS;
}

/**
 * Стоит ли искать на лету: три буквы или цифры подряд — столько нужно индексу поиска. Короче пришлось бы перебирать все
 * записи на каждую паузу в наборе; такой запрос ищет только Enter. Знаки при буквах (огласовки, ударения) слова не рвут.
 */
export const canSuggest = (text: string) => /[\p{L}\p{N}](\p{M}*[\p{L}\p{N}]){2}/u.test(text);

/** Запрос, который уходит на сервер: без пробелов по краям. */
export const searchText = (text: string) => text.trim();

/** Страница результатов по запросу. */
export const searchPath = (q: string) => `/search?${new URLSearchParams({ q: searchText(q) })}`;

/** Карточка найденной записи. */
export const recordPath = (object: string, id: string) =>
  `/o/${encodeURIComponent(object)}/${encodeURIComponent(id)}`;

/** Строка «Phone: 555-…» под Name; пусто — всё нашлось в Name. */
export const matchText = (match: SearchMatch | null) => (match ? `${match.label}: ${match.value}` : '');

// --- Выпадающий список ------------------------------------------------------------

/** Строка выпадающего списка: найденная запись или последняя — «Show all results». */
export type SuggestRow =
  | { kind: 'record'; object: string; record: SearchRecord }
  | { kind: 'all' };

/**
 * Строки списка подряд, по которым ходят стрелки: записи групп по порядку и
 * последней — «Show all results». Пока ответа нет (`null`), есть только она; если
 * ничего не нашлось — строк нет (вместо них «No records match»).
 */
export function suggestRows(results: Pick<SearchResults, 'groups'> | null): SuggestRow[] {
  if (results === null) return [{ kind: 'all' }];
  const rows: SuggestRow[] = results.groups.flatMap((group) =>
    group.records.map((record) => ({ kind: 'record' as const, object: group.object, record })),
  );
  return rows.length === 0 ? [] : [...rows, { kind: 'all' }];
}

/**
 * Выбранная строка после ↑/↓: из «ничего не выбрано» ↓ идёт на первую, ↑ — на
 * последнюю; с краёв — по кругу. `null` — строк нет.
 */
export function moveActive(active: number | null, count: number, step: 1 | -1): number | null {
  if (count === 0) return null;
  if (active === null || active >= count) return step === 1 ? 0 : count - 1;
  return (active + step + count) % count;
}

/**
 * Куда ведёт Enter: выбранная запись — её карточка, «Show all results» или ничего не
 * выбрано — страница результатов; `null` — запрос слишком короткий, идти некуда.
 */
export function enterTarget(rows: readonly SuggestRow[], active: number | null, text: string): string | null {
  const row = active === null ? undefined : rows[active];
  if (row?.kind === 'record') return recordPath(row.object, row.record.id);
  return isSearchable(text) ? searchPath(text) : null;
}

// --- Страница результатов -----------------------------------------------------------

/** Показанные записи объекта на странице результатов. */
export interface ShownGroup {
  object: string;
  label: string;
  total: number;
  records: SearchRecord[];
  /** `offset` следующего «Show more». */
  next: number;
}

export const firstResults = (results: SearchResults): ShownGroup[] =>
  results.groups.map((group) => ({ ...group, next: group.records.length }));

/**
 * Группа после «Show more» (`object=…&offset=next`). Пока листают, записи могут
 * появиться или пропасть, и страница сдвигается: уже показанные записи отбрасываются
 * по `id`. Группы в ответе нет — у объекта больше ничего не находится: показанное
 * остаётся, догружать нечего.
 */
export function withMoreResults(shown: ShownGroup, page: SearchResults): ShownGroup {
  const group: SearchGroup | undefined = page.groups.find((g) => g.object === shown.object);
  if (!group) return { ...shown, total: shown.records.length, next: shown.records.length };
  const seen = new Set(shown.records.map((r) => r.id));
  return {
    ...shown,
    label: group.label,
    total: group.total,
    records: [...shown.records, ...group.records.filter((r) => !seen.has(r.id))],
    next: shown.next + group.records.length,
  };
}

/** Есть ли что догрузить. */
export const hasMoreResults = (shown: ShownGroup) => shown.next < shown.total;
