// История изменений записи (docs/field-history.md): какие поля можно отслеживать,
// блок History на странице записи и строки истории в карточке. Без React и без сети.
//
// Историю пишет база: создание записи, правки отмеченных полей («Track history»),
// уход в корзину и возврат из неё. Карточка показывает её связанным списком
// History — блоком страницы `{type: 'history'}`, не больше одного на странице.

import type { FieldMeta, HistoryBlock, HistoryEvent, HistoryPage, HistoryRow } from '../api';
import { isReference } from './fields';
import { known, msg, t } from './i18n';
import { numberText } from './numbers';
import { DEFAULT_ROWS } from './relatedLists';

/** Больше полей одного объекта сервер отслеживать не даст. */
export const MAX_TRACKED_FIELDS = 20;

/** Заголовок блока без своей подписи. */
export const HISTORY_TITLE = msg('History');

// --- Поля -------------------------------------------------------------------------

/**
 * Можно ли отслеживать поле: значение вводят, а не вычисляют. Те же правила — в
 * `crm.set_field_history`: не только для чтения (Id, автонумерация, Created/Modified,
 * поля конвертации лида) и не сводное.
 */
export const canTrackHistory = (field: Pick<FieldMeta, 'read_only' | 'rollup'>) =>
  !field.read_only && field.rollup === null;

/** Сколько полей объекта отслеживается. */
export const trackedCount = (fields: readonly Pick<FieldMeta, 'track_history'>[]) =>
  fields.filter((f) => f.track_history).length;

/** Отслеживается ли у объекта хоть одно поле: тогда History есть на стандартной форме и в «+ Related list». */
export const tracksHistory = (fields: readonly Pick<FieldMeta, 'track_history'>[]) =>
  fields.some((f) => f.track_history);

// --- Блок страницы ------------------------------------------------------------------

/** Блок History, каким его ставит сервер и редактор: без подписи, 10 строк, всегда. */
export const newHistoryBlock = (): HistoryBlock => ({
  type: 'history',
  label: null,
  rows: DEFAULT_ROWS,
  visibility: null,
});

export const historyTitle = (block: Pick<HistoryBlock, 'label'>) => block.label?.trim() || known(HISTORY_TITLE);

/** Блок в том виде, в каком его хранит сервер: пустой заголовок и пустые условия — `null`. */
export function storedHistory(block: HistoryBlock): HistoryBlock {
  return {
    type: 'history',
    label: block.label?.trim() || null,
    rows: block.rows,
    visibility: block.visibility && block.visibility.conditions.length > 0 ? block.visibility : null,
  };
}

// --- Строки истории -------------------------------------------------------------------

/** Что пишется в колонке Field у событий без поля. */
export const EVENT_TEXT: Record<Exclude<HistoryEvent, 'changed'>, string> = {
  created: t('Created.'),
  deleted: t('Deleted.'),
  restored: t('Restored.'),
};

/**
 * Колонка Field строки: подпись поля либо текст события. `meta` — поле объекта,
 * по которому показываются значения; `null` — событие без поля или поле, которого
 * у объекта уже нет (тогда подпись — его API-имя, значения — текстом).
 */
export function historyField(
  row: Pick<HistoryRow, 'event' | 'field'>,
  fields: readonly FieldMeta[],
): { label: string; meta: FieldMeta | null } {
  if (row.event !== 'changed' || row.field === null) {
    return { label: row.event === 'changed' ? '' : EVENT_TEXT[row.event], meta: null };
  }
  const meta = fields.find((f) => f.name === row.field) ?? null;
  return { label: meta?.label ?? row.field, meta };
}

/** Значение поля, которого у объекта уже нет: как пришло, текстом, число — на языке пользователя; список — через «; ». */
export function plainValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(plainValue).join('; ');
  if (typeof value === 'object') return JSON.stringify(value);
  return typeof value === 'number' ? numberText(value) : String(value);
}

/** Id записей в значениях ссылок: их названия запрашиваются у `/api/names`. */
export function historyIds(rows: readonly HistoryRow[], fields: readonly FieldMeta[]): string[] {
  const ids = new Set<string>();
  for (const row of rows) {
    const { meta } = historyField(row, fields);
    if (!meta || !isReference(meta)) continue;
    for (const value of [row.old, row.new]) {
      if (typeof value === 'string' && value !== '') ids.add(value);
    }
  }
  return [...ids];
}

/** Показанная часть истории: строки, сколько их всего и с какого места догружать. */
export interface ShownHistory {
  rows: HistoryRow[];
  total: number;
  /** `offset` следующего запроса «Show more». */
  next: number;
}

export const firstHistory = (page: HistoryPage): ShownHistory => ({
  rows: page.rows,
  total: page.total,
  next: page.rows.length,
});

/**
 * История после «Show more». Пока её листают, у записи могут появиться новые
 * события: они встают сверху и сдвигают остальные, поэтому часть догруженных
 * строк уже показана, а часть — новее показанных. Догружаются только строки старше
 * последней показанной (порядок — `id` по убыванию): новые события увидят, перечитав
 * карточку, а не внизу списка.
 */
export function withMoreHistory(shown: ShownHistory, page: HistoryPage): ShownHistory {
  const last = shown.rows.at(-1)?.id ?? Infinity;
  return {
    rows: [...shown.rows, ...page.rows.filter((r) => r.id < last)],
    total: page.total,
    next: shown.next + page.rows.length,
  };
}

/** Есть ли что догрузить. */
export const hasMoreHistory = (shown: ShownHistory) => shown.next < shown.total;
