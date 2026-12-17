import type { RecordData } from '../api';

// Поиск записи в поле-ссылке (components/LookupInput.tsx).

/** Сколько подсказок показывает поиск. */
export const RESULT_LIMIT = 8;

/** Больше строк за раз поиск не просит, сколько бы записей ни исключалось. */
export const MAX_FETCHED = 50;

/**
 * Сколько строк просить у сервера: исключённые могут оказаться среди первых, и подсказок стало бы
 * меньше — поэтому с запасом на каждую исключённую (повторы считаются один раз; не больше `MAX_FETCHED`).
 */
export function fetchLimit(exclude: readonly string[] | undefined): number {
  return Math.min(RESULT_LIMIT + new Set(exclude).size, MAX_FETCHED);
}

/** Подсказки из ответа сервера: без исключённых, не больше `RESULT_LIMIT`. */
export function suggestions(records: readonly RecordData[], exclude: readonly string[] | undefined): RecordData[] {
  const excluded = new Set(exclude);
  return records.filter((r) => !excluded.has(r.id)).slice(0, RESULT_LIMIT);
}
