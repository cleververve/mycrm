// Импорт CSV: строки файла, сопоставление колонок полям, пачки для сервера и отчёт
// (docs/csv-import-export.md; поиск записи по своему ключу — docs/import-by-key.md).
// Без React и без сети.

import type { FieldMeta, ImportMode, ImportResult, ObjectDescribe } from '../api';
import { editableFields } from './fields';

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_ROWS = 10_000;
/** Пачка: не больше строк, чем принимает сервер, и не больше ~1 МБ JSON (предел тела — 2 МБ). */
export const BATCH_ROWS = 200;
export const BATCH_BYTES = 1_000_000;
/** Сколько ошибок показывать на странице; в скачанном файле — все. */
export const SHOWN_ERRORS = 200;

/**
 * Куда идёт колонка: API-имя поля, `id` (только «создать или обновить» с поиском по Id)
 * или никуда.
 */
export type Target = string | null;
export const ID_TARGET = 'id';

/** Строка данных файла: номер строки Excel (заголовок — 1) и её ячейки. */
export interface FileRow {
  row: number;
  cells: string[];
}

export interface ImportFile {
  headers: string[];
  rows: FileRow[];
  /** Строки, которые не уйдут на сервер: в отчёте они — ошибки. */
  problems: (FileRow & { message: string })[];
}

/** Заголовки, строки данных и строки с лишними значениями; пустые строки пропускаются. */
export function readImportFile(records: string[][]): ImportFile {
  const [header = [], ...data] = records;
  const headers = header.map((h) => h.trim());
  if (headers.every((h) => h === '')) throw new Error('The file has no header row');
  const rows: FileRow[] = [];
  const problems: ImportFile['problems'] = [];
  data.forEach((cells, index) => {
    const row = index + 2;
    if (cells.every((c) => c.trim() === '')) return;
    if (cells.slice(headers.length).some((c) => c.trim() !== '')) {
      problems.push({ row, cells, message: `The row has ${cells.length} values, but the header has ${headers.length} columns` });
      return;
    }
    rows.push({ row, cells });
  });
  if (rows.length + problems.length > MAX_ROWS) {
    throw new Error(`The file has ${rows.length + problems.length} rows; at most ${MAX_ROWS.toLocaleString()} can be imported at once`);
  }
  return { headers, rows, problems };
}

/**
 * Свои ключи объекта (External ID), по которым «создать или обновить» может искать
 * запись строки вместо Id: поля, доступные для записи.
 */
export function externalIdFields(describe: ObjectDescribe): FieldMeta[] {
  return editableFields(describe).filter((f) => f.external_id);
}

/**
 * Ищется ли запись строки по Id: во втором режиме, если не выбран ключ (`key` — API-имя
 * поля-ключа или `null`).
 */
const matchesById = (mode: ImportMode, key: string | null) => mode === 'upsert' && key === null;

/** Что можно выбрать для колонки: поля, доступные для записи, и Id во втором режиме без ключа. */
export function importTargets(
  describe: ObjectDescribe,
  mode: ImportMode,
  key: string | null = null,
): { value: string; label: string }[] {
  const fields = editableFields(describe).map((f) => ({ value: f.name, label: f.label }));
  return matchesById(mode, key) ? [{ value: ID_TARGET, label: 'Id (record to update)' }, ...fields] : fields;
}

const normalize = (text: string) => text.trim().toLowerCase();

/** Колонка сопоставляется полю, чья подпись или API-имя совпадает с её заголовком; каждое поле — одной колонке. */
export function autoMapping(
  headers: string[],
  describe: ObjectDescribe,
  mode: ImportMode,
  key: string | null = null,
): Target[] {
  const taken = new Set<string>();
  const fields = editableFields(describe);
  return headers.map((header) => {
    const name = normalize(header);
    let target: string | null = null;
    if (name === ID_TARGET) target = matchesById(mode, key) ? ID_TARGET : null;
    else target = fields.find((f) => normalize(f.label) === name || f.name === name)?.name ?? null;
    if (target === null || taken.has(target)) return null;
    taken.add(target);
    return target;
  });
}

/**
 * Смена режима или ключа: в режиме создания и при поиске по ключу Id не
 * сопоставляется; при поиске по Id колонка с заголовком Id, если она свободна,
 * сопоставляется с Id сама — иначе файл экспорта, загруженный до смены режима,
 * создал бы дубликаты. Колонка ключа сопоставлена с ним как с обычным полем.
 */
export function mappingForMode(
  mapping: Target[],
  mode: ImportMode,
  headers: string[],
  key: string | null = null,
): Target[] {
  if (!matchesById(mode, key)) return mapping.map((t) => (t === ID_TARGET ? null : t));
  if (mapping.includes(ID_TARGET)) return mapping;
  const column = headers.findIndex((h, i) => normalize(h) === ID_TARGET && mapping[i] === null);
  return column < 0 ? mapping : mapping.map((t, i) => (i === column ? ID_TARGET : t));
}

/** Почему загрузку нельзя начать; `null` — можно. */
export function mappingProblem(mapping: Target[], describe: ObjectDescribe): string | null {
  const seen = new Set<string>();
  for (const target of mapping) {
    if (target === null) continue;
    if (seen.has(target)) {
      const label = target === ID_TARGET ? 'Id' : (describe.fields.find((f) => f.name === target)?.label ?? target);
      return `Two columns are mapped to ${label}`;
    }
    seen.add(target);
  }
  return seen.size === 0 ? 'Map at least one column to a field' : null;
}

/**
 * Почему по выбранному ключу искать нельзя: ни одна колонка с ним не сопоставлена.
 * `null` — ключ не выбран или сопоставлен.
 */
export function keyProblem(mapping: Target[], describe: ObjectDescribe, key: string | null): string | null {
  if (key === null || mapping.includes(key)) return null;
  const label = describe.fields.find((f) => f.name === key)?.label ?? key;
  return `Map a column to ${label} to match records by it`;
}

/**
 * Могут ли строки создавать записи: в режиме создания, при поиске по ключу (строка
 * без совпадения создаёт запись) и при поиске по Id без колонки Id.
 */
export function rowsMayCreate(mode: ImportMode, key: string | null, mapping: Target[]): boolean {
  return mode === 'insert' || key !== null || !mapping.includes(ID_TARGET);
}

/**
 * Обязательные поля без колонки: новые записи без них не сохранятся, если их не
 * заполнит триггер. Флажок и владелец получают значение по умолчанию.
 */
export function unmappedRequired(describe: ObjectDescribe, mapping: Target[]): FieldMeta[] {
  // Умолчание пиклиста импорт ставит сам, как форма новой записи.
  const hasDefault = (f: FieldMeta) => (f.picklist_values ?? []).some((v) => v.active && v.default);
  return editableFields(describe).filter(
    (f) => f.required && f.type !== 'checkbox' && f.name !== 'owner_id' && !hasDefault(f) && !mapping.includes(f.name),
  );
}

/** Значения строки для сервера: текст ячеек сопоставленных колонок. */
export function rowValues(cells: string[], mapping: Target[]): Record<string, string> {
  const values: Record<string, string> = {};
  mapping.forEach((target, index) => {
    if (target !== null) values[target] = cells[index] ?? '';
  });
  return values;
}

const encoder = new TextEncoder();

/** Строки, разложенные по пачкам; размер считается в байтах UTF-8, как предел тела запроса. */
export function makeBatches(rows: FileRow[], mapping: Target[]): { rows: number[]; values: Record<string, string>[] }[] {
  const batches: { rows: number[]; values: Record<string, string>[] }[] = [];
  let current = { rows: [] as number[], values: [] as Record<string, string>[] };
  let bytes = 0;
  for (const row of rows) {
    const values = rowValues(row.cells, mapping);
    const size = encoder.encode(JSON.stringify(values)).length + 1;
    if (current.rows.length > 0 && (current.rows.length >= BATCH_ROWS || bytes + size > BATCH_BYTES)) {
      batches.push(current);
      current = { rows: [], values: [] };
      bytes = 0;
    }
    current.rows.push(row.row);
    current.values.push(values);
    bytes += size;
  }
  if (current.rows.length > 0) batches.push(current);
  return batches;
}

/** Итог строки файла. */
export interface RowOutcome {
  row: number;
  action?: 'created' | 'updated' | 'unchanged';
  /** Подпись поля ошибки (или пусто) и причина. */
  error?: { field: string; message: string };
}

/** Итоги пачки по ответу сервера. */
export function batchOutcomes(rows: number[], results: ImportResult[], describe: ObjectDescribe): RowOutcome[] {
  return rows.map((row, index) => {
    const result = results[index];
    if (result && 'action' in result) return { row, action: result.action };
    const error = result?.error;
    const field = error?.field;
    const label = field === ID_TARGET ? 'Id' : field ? (describe.fields.find((f) => f.name === field)?.label ?? field) : '';
    return { row, error: { field: label, message: error?.message ?? 'No answer for this row' } };
  });
}

export interface ImportSummary {
  created: number;
  updated: number;
  unchanged: number;
  failed: number;
}

export function summarize(outcomes: RowOutcome[]): ImportSummary {
  const summary: ImportSummary = { created: 0, updated: 0, unchanged: 0, failed: 0 };
  for (const outcome of outcomes) {
    if (outcome.error) summary.failed += 1;
    else if (outcome.action) summary[outcome.action] += 1;
  }
  return summary;
}

/** Текст ошибки строки в одну строку: «Поле: причина». */
export function errorText(error: { field: string; message: string }): string {
  return error.field ? `${error.field}: ${error.message}` : error.message;
}

/** Отклонённые строки как в файле, с колонкой Error: исправить и загрузить снова. */
export function failedRows(file: ImportFile, outcomes: RowOutcome[]): string[][] {
  const cells = new Map([...file.rows, ...file.problems].map((r) => [r.row, r.cells]));
  const failed = outcomes
    .filter((o) => o.error)
    .sort((a, b) => a.row - b.row)
    .map((o) => {
      const row = cells.get(o.row) ?? [];
      return [...file.headers.map((_, i) => row[i] ?? ''), errorText(o.error!)];
    });
  return [[...file.headers, 'Error'], ...failed];
}
