// Экспорт списка записей в CSV: «как на экране + Id» (docs/csv-import-export.md).

import { api, type FieldMeta, type ListQuery, type NameMap, type RecordData } from '../api';
import { escapeFormula, toCsv } from './csv';
import { isReference, lookupIds, picklistLabel } from './fields';

/** Больше записей в один файл не выгружается. */
export const EXPORT_LIMIT = 50_000;
const PAGE = 500;

const pad = (n: number) => String(n).padStart(2, '0');

/** Дата со временем в поясе браузера: `YYYY-MM-DD HH:MM:SS` — так её прочтёт импорт. */
export function localDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/** Значение ячейки экспорта. */
export function exportCell(field: FieldMeta, value: unknown, names: NameMap): string {
  if (value === null || value === undefined || value === '') return '';
  switch (field.type) {
    case 'checkbox':
      return value === true ? 'Yes' : 'No';
    case 'integer':
    case 'decimal':
      return String(value);
    case 'date':
      return String(value);
    case 'datetime':
      return localDateTime(String(value));
    case 'multipicklist':
      return escapeFormula(
        Array.isArray(value) ? value.map((v) => picklistLabel(field, String(v))).join('; ') : String(value),
      );
    case 'attributes':
      // JSON: таким его принимает импорт.
      return Object.keys(value).length > 0 ? JSON.stringify(value) : '';
    case 'picklist':
      return escapeFormula(picklistLabel(field, String(value)));
    default:
      if (isReference(field)) return escapeFormula(names[String(value)]?.name ?? String(value));
      return escapeFormula(String(value));
  }
}

/** Строки файла: заголовок `Id` и подписи колонок, затем записи. */
export function exportRows(columns: FieldMeta[], records: RecordData[], names: NameMap): string[][] {
  return [
    ['Id', ...columns.map((c) => c.label)],
    ...records.map((r) => [r.id, ...columns.map((c) => exportCell(c, r[c.name], names))]),
  ];
}

export function exportFileName(object: string, now = new Date()): string {
  return `${object}-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.csv`;
}

/**
 * Все отобранные записи страницами по 500, не больше `EXPORT_LIMIT`, и CSV из них.
 * `onProgress` — сколько записей уже получено и сколько всего отобрано.
 */
export async function exportList(
  object: string,
  query: Omit<ListQuery, 'limit' | 'offset'>,
  columns: FieldMeta[],
  onProgress: (done: number, total: number) => void,
  signal?: AbortSignal,
): Promise<{ csv: string; total: number; exported: number }> {
  // Запись, которую во время выгрузки передвинули вперёд по списку, пришла бы второй раз.
  const records = new Map<string, RecordData>();
  let total = 0;
  let next = '';
  let [read, more] = [0, true];
  while (more) {
    // Сколько их всего, считается один раз: счёт обходит всё отобранное.
    const page = await api.listRecords(object, { ...query, limit: PAGE, after: next, ...(next === '' && { offset: read }), ...(read > 0 && { total: false }) }, signal);
    for (const record of page.records) if (!records.has(record.id)) records.set(record.id, record);
    next = page.next ?? '';
    more = page.records.length === PAGE && records.size < EXPORT_LIMIT;
    total = Math.max(read === 0 ? page.total : total, records.size);
    read += page.records.length;
    onProgress(records.size, total);
    // Дочитано до конца: пока выгружали, часть сосчитанных могли удалить.
    if (page.records.length < PAGE) total = records.size;
  }
  const kept = [...records.values()].slice(0, EXPORT_LIMIT);
  // Названия — исходные, а не перевод: по ним импорт найдёт записи.
  const names = await api.names(lookupIds(columns, kept), signal, 'source');
  return { csv: toCsv(exportRows(columns, kept, names)), total, exported: kept.length };
}
