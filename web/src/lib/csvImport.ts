// Импорт CSV: строки файла, сопоставление колонок полям, пачки для сервера и отчёт
// (docs/csv-import-export.md; поиск записи по своему ключу — docs/import-by-key.md).
// Без React и без сети.

import type { FieldMeta, ImportMode, ImportResult, ObjectDescribe } from '../api';
import { detailFields, editableFields } from './fields';
import { locale, t } from './i18n';
import { QUOTE_OBJECT } from './quoteLines';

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
  if (headers.every((h) => h === '')) throw new Error(t('The file has no header row'));
  const rows: FileRow[] = [];
  const problems: ImportFile['problems'] = [];
  data.forEach((cells, index) => {
    const row = index + 2;
    if (cells.every((c) => c.trim() === '')) return;
    if (cells.slice(headers.length).some((c) => c.trim() !== '')) {
      problems.push({ row, cells, message: t('The row has {values, plural, one {# value} other {# values}}, but the header has {columns, plural, one {# column} other {# columns}}', { values: cells.length, columns: headers.length }) });
      return;
    }
    rows.push({ row, cells });
  });
  if (rows.length + problems.length > MAX_ROWS) {
    throw new Error(t('The file has {count, plural, one {{count} row} other {{count} rows}}; at most {max} can be imported at once', { count: rows.length + problems.length, max: MAX_ROWS.toLocaleString(locale()) }));
  }
  return { headers, rows, problems };
}

/**
 * Свои ключи объекта (External ID), по которым «создать или обновить» может искать
 * запись строки вместо Id: все видимые пользователю, в том числе те, что его роль только
 * читает, — ключ ищет запись, а не правит её (MC-17). Поле только для чтения по природе
 * ключом не бывает, поэтому `read_only` у ключа — от роли.
 */
export function externalIdFields(describe: ObjectDescribe): FieldMeta[] {
  return detailFields(describe).filter((f) => f.external_id);
}

/**
 * Ключ `key` в новой записи роли задать не дают: строка, чей ключ не нашёл записи, её не создаст.
 * Кто записей не создаёт вовсе, тому откажет само это право — как и на сервере (`import.rs`).
 */
function readOnlyKey(describe: ObjectDescribe, key: string | null): FieldMeta | undefined {
  const closed = (f: FieldMeta) => f.read_only || (f.read_only_on === 'create' && describe.permissions.create);
  return key === null ? undefined : externalIdFields(describe).find((f) => f.name === key && closed(f));
}

/**
 * Ищется ли запись строки по Id: во втором режиме, если не выбран ключ (`key` — API-имя
 * поля-ключа или `null`).
 */
const matchesById = (mode: ImportMode, key: string | null) => mode === 'upsert' && key === null;

/**
 * Поля, куда идут колонки: доступные для записи и выбранный ключ, даже если роль его
 * только читает, — по его колонке запись ищется, а не пишется. Поле, доступное лишь в
 * существующих записях, в режиме создания не предлагается; во втором режиме решает строка.
 */
function importFields(describe: ObjectDescribe, mode: ImportMode, key: string | null): FieldMeta[] {
  const byKey = mode === 'upsert' ? readOnlyKey(describe, key)?.name : undefined;
  const closed = (f: FieldMeta) => f.read_only || (mode === 'insert' && f.read_only_on === 'create');
  return detailFields(describe).filter((f) => !closed(f) || f.name === byKey);
}

/** Что можно выбрать для колонки: поля, доступные для записи, ключ поиска и Id во втором режиме без ключа. */
export function importTargets(
  describe: ObjectDescribe,
  mode: ImportMode,
  key: string | null,
): { value: string; label: string }[] {
  // Когда строки и создают, и правят, видно, в каких из них поле подействует; ключ только ищет.
  const placed = (f: FieldMeta) =>
    f.read_only_on === undefined ||
    f.name === key ||
    mode === 'insert' ||
    !(describe.permissions.create && describe.permissions.edit)
      ? f.label
      : f.read_only_on === 'create'
        ? t('{field} (existing records only)', { field: f.label })
        : t('{field} (new records only)', { field: f.label });
  const fields = importFields(describe, mode, key).map((f) => ({ value: f.name, label: placed(f) }));
  return matchesById(mode, key) ? [{ value: ID_TARGET, label: t('Id (record to update)') }, ...fields] : fields;
}

const normalize = (text: string) => text.trim().toLowerCase();
/** Заголовок колонки (уже `normalize`) называет поле: его подпись, она же до перевода или API-имя. */
const headerMatches = (field: FieldMeta, name: string) =>
  normalize(field.label) === name || field.name === name || (field.source_label !== undefined && normalize(field.source_label) === name);

/** Перевод сделал одинаковыми подписи разных полей, в том числе тех, куда не пишут: поле выбирает человек. */
const isAmbiguous = (describe: ObjectDescribe, name: string) => {
  const found = describe.fields.filter((f) => headerMatches(f, name));
  return found.length > 1 && found.some((f) => f.source_label !== undefined) && !found.some((f) => f.name === name);
};

/** Колонка сопоставляется полю, чья подпись или API-имя совпадает с её заголовком; каждое поле — одной колонке. */
export function autoMapping(
  headers: string[],
  describe: ObjectDescribe,
  mode: ImportMode,
  key: string | null = null,
): Target[] {
  const taken = new Set<string>();
  const fields = importFields(describe, mode, key);
  return headers.map((header) => {
    const name = normalize(header);
    let target: string | null = null;
    if (name === ID_TARGET) target = matchesById(mode, key) ? ID_TARGET : null;
    else if (!isAmbiguous(describe, name)) target = fields.find((f) => headerMatches(f, name))?.name ?? null;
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
 *
 * По описанию объекта `describe` учитывается и ключ, который роль только читает: среди обычных
 * целей его нет, поэтому при выборе такого ключа его колонка (свободная, с его подписью или
 * API-именем) сопоставляется сама, а когда выбран другой ключ, Id или режим создания, —
 * снимается: писать в это поле роль не вправе.
 *
 * Переход из режима создания (`previous`) открывает поля, которые роли дают только в существующих
 * записях (MC-19): их свободные колонки сопоставляются сами, как при выборе файла в этом режиме, —
 * иначе такая колонка молча не загрузилась бы. Смена одного ключа их не трогает: «Don’t import» у
 * такой колонки выбрал пользователь.
 */
export function mappingForMode(
  mapping: Target[],
  mode: ImportMode,
  headers: string[],
  key: string | null,
  describe: ObjectDescribe,
  previous: ImportMode = mode,
): Target[] {
  const adjusted = mappingForReadOnlyKey(mapping, describe, mode, headers, key);
  if (mode === 'upsert' && previous === 'insert') {
    const opened = importFields(describe, mode, key).filter((f) => f.read_only_on === 'create');
    for (const field of opened) {
      if (adjusted.includes(field.name)) continue;
      const column = headers.findIndex((h, i) => adjusted[i] === null && headerMatches(field, normalize(h)));
      if (column >= 0) adjusted[column] = field.name;
    }
  }
  if (!matchesById(mode, key)) return adjusted.map((one) => (one === ID_TARGET ? null : one));
  if (adjusted.includes(ID_TARGET)) return adjusted;
  const column = headers.findIndex((h, i) => normalize(h) === ID_TARGET && adjusted[i] === null);
  return column < 0 ? adjusted : adjusted.map((one, i) => (i === column ? ID_TARGET : one));
}

function mappingForReadOnlyKey(
  mapping: Target[],
  describe: ObjectDescribe,
  mode: ImportMode,
  headers: string[],
  key: string | null,
): Target[] {
  const allowed = new Set(importFields(describe, mode, key).map((f) => f.name));
  const kept = mapping.map((one) => (one === null || one === ID_TARGET || allowed.has(one) ? one : null));
  const field = mode === 'upsert' ? readOnlyKey(describe, key) : undefined;
  if (!field || kept.includes(field.name)) return kept;
  const column = headers.findIndex((h, i) => kept[i] === null && headerMatches(field, normalize(h)));
  return column < 0 ? kept : kept.map((one, i) => (i === column ? field.name : one));
}

/** Почему загрузку нельзя начать; `null` — можно. */
export function mappingProblem(mapping: Target[], describe: ObjectDescribe): string | null {
  const seen = new Set<string>();
  for (const target of mapping) {
    if (target === null) continue;
    if (seen.has(target)) {
      const label = target === ID_TARGET ? 'Id' : (describe.fields.find((f) => f.name === target)?.label ?? target);
      return t('Two columns are mapped to {field}', { field: label });
    }
    seen.add(target);
  }
  return seen.size === 0 ? t('Map at least one column to a field') : null;
}

/**
 * Почему по выбранному ключу искать нельзя: ни одна колонка с ним не сопоставлена.
 * `null` — ключ не выбран или сопоставлен.
 */
export function keyProblem(mapping: Target[], describe: ObjectDescribe, key: string | null): string | null {
  if (key === null || mapping.includes(key)) return null;
  const label = describe.fields.find((f) => f.name === key)?.label ?? key;
  return t('Map a column to {field} to match records by it', { field: label });
}

/**
 * Подсказка под выбором ключа: что будет со строками. Ключ, который роль только читает,
 * строка без совпадения не задаст — такая строка (записи нет, её не видно, её нельзя править)
 * не создаёт запись, а попадает в отчёт ошибкой; строка с пустым ключом создаёт запись без него. `null` — ключ не выбран.
 */
export function keyHint(describe: ObjectDescribe, key: string | null): string | null {
  if (key === null) return null;
  const label = describe.fields.find((f) => f.name === key)?.label ?? key;
  if (!readOnlyKey(describe, key)) return t('A row whose {field} matches a record updates it; other rows create new records.', { field: label });
  return t(
    'A row whose {field} matches a record updates it. Your roles cannot set {field}, so a row whose {field} matches no record you can edit creates nothing and is reported as an error; a row with an empty {field} creates a new record.',
    { field: label },
  );
}

/**
 * Могут ли строки создавать записи: в режиме создания, при поиске по ключу (строка
 * без совпадения или с пустым ключом создаёт запись; если ключ роль только читает —
 * только строка с пустым ключом) и при поиске по Id без колонки Id.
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

/**
 * Есть ли в числах файла десятичная запятая: «12,5», «1.234,56», «1.234.567». Пачка видит только свои строки, а «12.500»
 * неоднозначно во всём таком файле. То же правило — у сервера (`uses_decimal_comma`, `server/src/import.rs`).
 */
export function usesDecimalComma(rows: FileRow[], mapping: Target[], describe: ObjectDescribe): boolean {
  const decimals = new Set(describe.fields.filter((f) => f.type === 'decimal').map((f) => f.name));
  const columns = mapping.flatMap((target, index) => (target !== null && decimals.has(target) ? [index] : []));
  const comma = /^[-+]?(\d+,(\d{1,2}|\d{4,})|\d[\d.]*\.[\d.]*,\d+|\d+(\.\d*){2,})$/;
  return rows.some((row) => columns.some((index) => comma.test((row.cells[index] ?? '').replace(/^\s*'/, '').replace(/\s/g, ''))));
}

/**
 * Числовые колонки, где у каждого числа с точкой за ней три цифры: «12.500» прочтётся как 12.5, а могло значить тысячи.
 * Запятых, которые бы это решили, в файле нет. Поле и пример значения.
 */
export function dotColumns(rows: FileRow[], mapping: Target[], describe: ObjectDescribe): { label: string; example: string }[] {
  if (usesDecimalComma(rows, mapping, describe)) return [];
  return mapping.flatMap((target, index) => {
    const field = describe.fields.find((f) => f.name === target && f.type === 'decimal');
    if (!field) return [];
    const dotted = rows.map((row) => (row.cells[index] ?? '').replace(/^\s*'/, '').replace(/\s/g, '')).filter((text) => text.includes('.'));
    return dotted.length > 0 && dotted.every((text) => /^[-+]?[1-9]\d{0,2}\.\d{3}$/.test(text)) ? [{ label: field.label, example: dotted[0]! }] : [];
  });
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

/**
 * Стоит ли до загрузки пробовать, сколько квот примет файл: он сам правит у них статус или признак «основная». Квоту, которую примет
 * триггер, покажет сама загрузка (`ask`).
 */
export const mayAccept = (object: string, mode: ImportMode, mapping: Target[]): boolean =>
  object === QUOTE_OBJECT && mode === 'upsert' && mapping.some((target) => target === 'status' || target === 'is_primary');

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
    return { row, error: { field: label, message: error?.message ?? t('No answer for this row') } };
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

/** Текст варианта «создавать и обновлять»: что происходит со строкой с ключом и без него. */
export function upsertLabel(describe: ObjectDescribe, key: string | null): string {
  if (key === null) return t('Create and update records: a row with an Id updates that record, a row without one creates a new record');
  const field = describe.fields.find((f) => f.name === key)?.label ?? key;
  return readOnlyKey(describe, key)
    ? t('Create and update records: a row with a matching {field} updates that record, a row with an empty {field} creates a new record', { field })
    : t('Create and update records: a row with a matching {field} updates that record, a row without one creates a new record', { field });
}
