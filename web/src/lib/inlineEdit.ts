// Правка записей прямо в ячейках списка (MC-11, docs/inline-edit.md): чистая логика без React и без сети.
//
// Правки живут здесь, а не в гриде: грид показывает строки сервера с правками поверх, а сохраняются
// они кнопкой Save пакетным API (docs/bulk-save.md).

import type { BatchResult, CurrentUser, FieldError, FieldMeta, NameMap, ObjectDescribe, RecordData } from '../api';
import { isOwnUser, withoutOwnAccess } from './access';
import {
  allowedPicklistValues,
  applyChange,
  formFields,
  fromFormValue,
  toFormValue,
  validateValues,
  withFixedControlling,
  withSeen,
  type FormValues,
} from './fields';
import { t } from './i18n';
import { isConvertedLead } from './leads';
import { UNCHOSEN } from './lookup';

/** Сколько записей уходит в одном запросе пакетного API. */
export const BATCH_SIZE = 200;

/** Правки одной записи поверх её значений с сервера. */
export interface RowEdit {
  /** Запись, как её прислал сервер; с ней сравниваются правки. */
  base: RecordData;
  /** Поле → новое значение в виде для API; только те, что отличаются от `base`. */
  values: Record<string, unknown>;
  /** Поле ссылки → набранное в поиске, но не выбранное: записи с ним не сохраняются. */
  unchosen?: Readonly<Record<string, string>>;
  /** Поле → каким его видел правящий, если в `base` оно уже другое, а он об этом не знает: сервер ответит отказом. */
  seen?: Readonly<Record<string, unknown>>;
}

/** Id записи → её правки; порядок — в каком записи начинали править. */
export type Edits = ReadonlyMap<string, RowEdit>;

/** Ошибки сохранения записи: у полей и без поля. */
export interface RowErrors {
  /** Поле → сообщение. */
  cells: Readonly<Record<string, string>>;
  /** Сообщения без поля. */
  row: readonly string[];
}

/** Id записи → ошибки её последнего сохранения. */
export type SaveErrors = ReadonlyMap<string, RowErrors>;

/** Что нужно знать о списке, чтобы решить, какие ячейки правятся. */
export interface EditContext {
  describe: ObjectDescribe;
  me: CurrentUser | null;
}

// --- Какие ячейки правятся ----------------------------------------------------

/**
 * Поля, которые в принципе правятся в ячейке: как на форме существующей записи — без
 * только для чтения, системных, формул, сводных, автономера и главного поля master-detail.
 */
export function cellFields(describe: ObjectDescribe): FieldMeta[] {
  let fields = cellFieldsCache.get(describe);
  if (!fields) {
    fields = formFields(describe, false);
    cellFieldsCache.set(describe, fields);
  }
  return fields;
}

/** `isCellEditable` спрашивают на каждую ячейку: поля одного описания считаются один раз. */
const cellFieldsCache = new WeakMap<ObjectDescribe, FieldMeta[]>();

/** Можно ли править запись: её право, как на карточке, и не конвертированный лид. */
export function canEditRow(ctx: EditContext, row: RecordData): boolean {
  return row._access?.edit === true && !isConvertedLead(ctx.describe.name, row);
}

/** Поля, которые правятся у этой записи; у своей учётки — без доступа к системе. */
export function rowFields(ctx: EditContext, row: RecordData): FieldMeta[] {
  if (!canEditRow(ctx, row)) return [];
  return withoutOwnAccess(cellFields(ctx.describe), isOwnUser(ctx.me, ctx.describe.name, row.id));
}

export function isCellEditable(ctx: EditContext, row: RecordData, field: string): boolean {
  return rowFields(ctx, row).some((f) => f.name === field);
}

// --- Значения -----------------------------------------------------------------

/** Число без знака «+», ведущих нулей и нулей в конце дробной части: «+01,50» → «1.5». */
function numberKey(text: string): string {
  const match = /^([+-]?)(\d*)(?:[.,](\d*))?$/.exec(text.trim());
  if (!match) return text.trim();
  const whole = (match[2] ?? '').replace(/^0+(?=\d)/, '') || '0';
  const fraction = (match[3] ?? '').replace(/0+$/, '');
  const sign = match[1] === '-' && (whole !== '0' || fraction !== '') ? '-' : '';
  return `${sign}${whole}${fraction ? `.${fraction}` : ''}`;
}

/** Значение поля в виде, по которому сравнивают «то же самое или нет». */
function valueKey(field: FieldMeta, value: unknown): string {
  const form = toFormValue(field, value);
  switch (field.type) {
    case 'multipicklist':
      return JSON.stringify(Array.isArray(form) ? [...form].sort() : []);
    case 'integer':
    case 'decimal': {
      const text = typeof form === 'string' ? form.trim() : '';
      return text === '' ? 'null' : numberKey(text);
    }
    case 'checkbox':
    case 'datetime':
      return JSON.stringify(form);
    default:
      return JSON.stringify(fromFormValue(field, form) ?? null);
  }
}

/** Одно и то же ли значение поля: «12.50» и 12.5, пустая строка и null, флажки в другом порядке. */
export function sameFieldValue(field: FieldMeta, a: unknown, b: unknown): boolean {
  return valueKey(field, a) === valueKey(field, b);
}

/** Строка, какой её показывает грид: запись сервера с правками поверх. */
export function displayRow(row: RecordData, edit: RowEdit | undefined): RecordData {
  return edit ? { ...row, ...edit.values } : row;
}

/**
 * Значения формы записи с правками: от них зависят варианты зависимых пиклистов. Управляющее
 * поле, которого пользователь не меняет, берётся из записи этой строки.
 */
export function rowFormValues(ctx: EditContext, row: RecordData, edit: RowEdit | undefined): FormValues {
  const shown = displayRow(row, edit);
  const values: FormValues = {};
  for (const field of rowFields(ctx, row)) values[field.name] = toFormValue(field, shown[field.name]);
  return withFixedControlling(ctx.describe.fields, values, shown);
}

/** Допустимо ли значение зависимого пиклиста при значении управляющего поля этой записи. */
function allowedHere(ctx: EditContext, field: FieldMeta, form: FormValues, value: unknown): boolean {
  if (!field.controlling_field || !field.dependencies) return true;
  const chosen = toFormValue(field, value);
  const list = Array.isArray(chosen) ? chosen : chosen === '' ? [] : [String(chosen)];
  if (list.length === 0) return true;
  const allowed = new Set(allowedPicklistValues(field, form, ctx.describe.fields).map((v) => v.value));
  return list.every((v) => allowed.has(v));
}

// --- Выбранные строки ----------------------------------------------------------

/** Выбранные строки страницы по модели выбора грида, в порядке страницы. */
export function selectedIds(model: { type: 'include' | 'exclude'; ids: ReadonlySet<unknown> }, rowIds: string[]): string[] {
  return rowIds.filter((id) => model.ids.has(id) === (model.type === 'include'));
}

/** Сколько записей предложить в «Apply to N selected records»; `null` — флажка нет. */
export function applyOffer(selected: string[], id: string): number | null {
  return selected.length > 1 && selected.includes(id) ? selected.length : null;
}

/** Итог «Apply to N selected records». */
export interface ApplySummary {
  applied: number;
  total: number;
  skipped: number;
}

/** Правка одной ячейки, которую завершил пользователь. */
export interface CellCommit {
  id: string;
  field: string;
  /** Значение в виде для API. */
  value: unknown;
  /** Отмечен ли флажок «Apply to N selected records». */
  apply: boolean;
  /** Набранное в поиске ссылки, если запись так и не выбрали: относится только к этой ячейке. */
  typed?: string;
}

/**
 * Каким записям достанется значение: самой правимой и, с флажком, выбранным, где ячейка правится —
 * есть право и значение зависимого пиклиста допустимо при управляющем поле записи. Этой же функцией
 * считается итог под редактором до завершения правки.
 */
export function applyTargets(
  ctx: EditContext,
  rows: RecordData[],
  edits: Edits,
  commit: CellCommit,
  selected: string[],
): { targets: RecordData[]; summary: ApplySummary | null } {
  const own = rows.find((r) => r.id === commit.id);
  if (!own) return { targets: [], summary: null };
  if (!commit.apply || applyOffer(selected, commit.id) === null) return { targets: [own], summary: null };
  const chosen = rows.filter((r) => selected.includes(r.id));
  const targets = chosen.filter((row) => {
    if (row.id === commit.id) return true;
    const field = rowFields(ctx, row).find((f) => f.name === commit.field);
    return field !== undefined && allowedHere(ctx, field, rowFormValues(ctx, row, edits.get(row.id)), commit.value);
  });
  return {
    targets,
    summary: { applied: targets.length, total: chosen.length, skipped: chosen.length - targets.length },
  };
}

export function applySummaryText(summary: ApplySummary): string {
  const { applied, total, skipped } = summary;
  return skipped > 0
    ? t('Applied to {applied} of {total, plural, one {# records} other {# records}}; {skipped} cannot be edited', { applied, total, skipped })
    : t('Applied to {applied} of {total, plural, one {# records} other {# records}}', { applied, total });
}

/**
 * Завершённая правка ячейки. Значение ставится каждой записи из `applyTargets`; ставшие недопустимыми
 * значения зависимых пиклистов очищаются, как на форме, и тоже становятся правками. Значение, равное
 * исходному, правкой быть перестаёт; набранное, но не выбранное остаётся правкой с ошибкой. Ошибка сохранения снимается с ячеек, значение которых поменялось.
 */
export function commitCell(
  ctx: EditContext,
  rows: RecordData[],
  edits: Edits,
  errors: SaveErrors,
  commit: CellCommit,
  selected: string[],
): { edits: Edits; errors: SaveErrors; summary: ApplySummary | null } {
  const typed = commit.typed?.trim() ? commit.typed : null;
  const { targets, summary } = applyTargets(ctx, rows, edits, typed === null ? commit : { ...commit, apply: false }, selected);
  const nextEdits = new Map(edits);
  const nextErrors = new Map(errors);
  for (const row of targets) {
    const fields = rowFields(ctx, row);
    const meta = fields.find((f) => f.name === commit.field);
    if (!meta) continue;
    const edit = edits.get(row.id);
    const base = edit?.base ?? row;
    const before = rowFormValues(ctx, row, edit);
    const after = applyChange(ctx.describe, before, commit.field, toFormValue(meta, commit.value));
    const values = { ...edit?.values };
    const fixed: string[] = [];
    for (const field of fields) {
      const name = field.name;
      if (name !== commit.field && after[name] === before[name]) continue;
      const next = name === commit.field ? commit.value : fromFormValue(field, after[name] ?? '');
      const previous = name in values ? values[name] : base[name];
      if (!sameFieldValue(field, next, previous)) fixed.push(name);
      if (sameFieldValue(field, next, base[name]) && !(typed !== null && name === commit.field)) delete values[name];
      else values[name] = next;
    }
    if (Object.keys(values).length === 0) {
      nextEdits.delete(row.id);
      nextErrors.delete(row.id);
      continue;
    }
    const { [commit.field]: _, ...others } = edit?.unchosen ?? {};
    const unchosen = typed === null ? others : { ...others, [commit.field]: typed };
    const seen = Object.fromEntries(Object.entries(edit?.seen ?? {}).filter(([name]) => name in values));
    nextEdits.set(row.id, { base, values, ...(Object.keys(unchosen).length > 0 && { unchosen }), ...(Object.keys(seen).length > 0 && { seen }) });
    const rowErrors = nextErrors.get(row.id);
    if (rowErrors && fixed.some((name) => name in rowErrors.cells)) {
      const cells = { ...rowErrors.cells };
      for (const name of fixed) delete cells[name];
      nextErrors.set(row.id, { ...rowErrors, cells });
    }
  }
  return { edits: nextEdits, errors: nextErrors, summary };
}

// --- Ошибки ----------------------------------------------------------------------

/** Ошибки формата, которые видны без сервера, — как на форме: поле → сообщение. */
export function clientErrors(ctx: EditContext, edit: RowEdit | undefined): Record<string, string> {
  const found: Record<string, string> = {};
  if (!edit) return found;
  for (const field of cellFields(ctx.describe)) {
    if (!(field.name in edit.values)) continue;
    if (edit.unchosen?.[field.name] !== undefined) {
      found[field.name] = UNCHOSEN;
      continue;
    }
    const problem = validateValues(ctx.describe, { [field.name]: toFormValue(field, edit.values[field.name]) });
    if (problem) found[field.name] = problem.message;
  }
  return found;
}

/** Сообщение у ячейки: ошибка формата важнее ошибки прошлого сохранения. */
export function cellError(
  ctx: EditContext,
  edits: Edits,
  errors: SaveErrors,
  id: string,
  field: string,
): string | null {
  return clientErrors(ctx, edits.get(id))[field] ?? errors.get(id)?.cells[field] ?? null;
}

/**
 * Сообщения у отметки строки: ошибки без поля и ошибки полей, колонок которых не видно, —
 * с подписью поля, чтобы было понятно, о чём речь.
 */
export function markerMessages(
  ctx: EditContext,
  edits: Edits,
  errors: SaveErrors,
  id: string,
  visible: ReadonlySet<string>,
  labelOf: (name: string) => string,
): string[] {
  const saved = errors.get(id);
  const cells = { ...saved?.cells, ...clientErrors(ctx, edits.get(id)) };
  const hidden = Object.entries(cells)
    .filter(([field]) => !visible.has(field))
    .map(([field, message]) => `${labelOf(field)}: ${message}`);
  return [...(saved?.row ?? []), ...hidden];
}

/** Записи с ошибками: формата или прошлого сохранения. */
export function errorIds(ctx: EditContext, edits: Edits, errors: SaveErrors): string[] {
  return [...edits.keys()].filter((id) => {
    const saved = errors.get(id);
    if (saved && (saved.row.length > 0 || Object.keys(saved.cells).length > 0)) return true;
    return Object.keys(clientErrors(ctx, edits.get(id))).length > 0;
  });
}

/**
 * Где первая ошибка на странице: ячейка (`field`) или отметка строки (`field: null`).
 * Строки — в порядке страницы, ячейки — в порядке видимых колонок.
 */
export function firstError(
  ctx: EditContext,
  rows: RecordData[],
  edits: Edits,
  errors: SaveErrors,
  columns: string[],
): { id: string; field: string | null } | null {
  const visible = new Set(columns);
  for (const row of rows) {
    if (!edits.has(row.id)) continue;
    const field = columns.find((name) => cellError(ctx, edits, errors, row.id, name) !== null);
    if (field) return { id: row.id, field };
    if (markerMessages(ctx, edits, errors, row.id, visible, (name) => name).length > 0) return { id: row.id, field: null };
  }
  return null;
}

/** Ошибки записи из ответа пакета: каждая у своего поля, без поля — у строки. */
export function rowErrorsFrom(error: { code: string; message: string; field: string | null; errors?: FieldError[] }): RowErrors {
  const cells: Record<string, string> = {};
  const row: string[] = [];
  const several = error.errors ?? [];
  if (several.length === 0) {
    if (error.field === null) row.push(error.message);
    else cells[error.field] = error.code === 'required_field' ? t('This field is required') : error.message;
    return { cells, row };
  }
  for (const { message, field } of several) {
    if (field === null) row.push(message);
    else cells[field] = field in cells ? `${cells[field]} ${message}` : message;
  }
  return { cells, row };
}

// --- Сохранение ---------------------------------------------------------------------

/** Записи, которые уходят в пакетный API: у каждой Id и только изменённые поля. */
export interface SaveRecord {
  id: string;
  [field: string]: unknown;
}

/**
 * Что отправить по Save: пачки до `BATCH_SIZE` записей. Записи с ошибками формата не уходят —
 * сервер их всё равно не примет, — и остаются с правками, как упавшие.
 */
export function saveBatches(ctx: EditContext, edits: Edits, size = BATCH_SIZE): { batches: SaveRecord[][]; invalid: string[] } {
  const ready: SaveRecord[] = [];
  const invalid: string[] = [];
  for (const [id, edit] of edits) {
    if (Object.keys(clientErrors(ctx, edit)).length > 0) invalid.push(id);
    else ready.push({ ...withSeen(edit.values, { ...edit.base, ...edit.seen }), id });
  }
  const batches: SaveRecord[][] = [];
  for (let start = 0; start < ready.length; start += size) batches.push(ready.slice(start, start + size));
  return { batches, invalid };
}

export const NO_ANSWER = t('No answer from the server for this record');

/**
 * Ответ одной пачки: сохранённые записи перестают быть изменёнными и теряют прежние ошибки,
 * упавшие остаются с правками и получают ошибки ответа.
 */
export function applyBatchResults(
  edits: Edits,
  errors: SaveErrors,
  sent: SaveRecord[],
  results: BatchResult[],
): { edits: Edits; errors: SaveErrors; saved: string[]; failed: string[] } {
  const nextEdits = new Map(edits);
  const nextErrors = new Map(errors);
  const saved: string[] = [];
  const failed: string[] = [];
  sent.forEach((record, index) => {
    const result = results[index];
    if (result && 'error' in result) {
      failed.push(record.id);
      nextErrors.set(record.id, rowErrorsFrom(result.error));
    } else if (result) {
      saved.push(record.id);
      nextEdits.delete(record.id);
      nextErrors.delete(record.id);
    } else {
      // Ответ короче пачки: о записи ничего не известно — она считается упавшей, а не сохранённой.
      failed.push(record.id);
      nextErrors.set(record.id, { cells: {}, row: [NO_ANSWER] });
    }
  });
  return { edits: nextEdits, errors: nextErrors, saved, failed };
}

/**
 * Свежая страница после сохранения: правки остаются поверх новых значений сервера; правка,
 * которая с ними совпала, перестаёт быть правкой. Записи, которой на странице больше нет,
 * правки остаются как были. `clashing` — Id → поля, о чужой правке которых уже сказано: следующее сохранение их заменит.
 */
export function rebaseEdits(ctx: EditContext, edits: Edits, errors: SaveErrors, rows: RecordData[], clashing: ReadonlyMap<string, string[]> = new Map()): { edits: Edits; errors: SaveErrors } {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const nextEdits = new Map<string, RowEdit>();
  const nextErrors = new Map(errors);
  for (const [id, edit] of edits) {
    const fresh = byId.get(id);
    if (!fresh) {
      nextEdits.set(id, edit);
      continue;
    }
    const values: Record<string, unknown> = {};
    const unchosen: Record<string, string> = {};
    const seen: Record<string, unknown> = {};
    for (const field of cellFields(ctx.describe)) {
      const name = field.name;
      if (!(name in edit.values)) continue;
      const typed = edit.unchosen?.[name];
      if (typed !== undefined) {
        // Значения не меняли, только искали, а его тем временем поставил другой: поверх чужого осталась бы правка «пусто».
        if (sameFieldValue(field, edit.values[name], edit.base[name]) && !sameFieldValue(field, fresh[name], edit.base[name])) continue;
        unchosen[name] = typed;
      } else if (sameFieldValue(field, edit.values[name], fresh[name])) continue;
      values[name] = edit.values[name];
      const before = edit.seen && name in edit.seen ? edit.seen[name] : edit.base[name];
      if (!clashing.get(id)?.includes(name) && !sameFieldValue(field, before, fresh[name])) seen[name] = before;
    }
    if (Object.keys(values).length > 0) {
      nextEdits.set(id, { base: fresh, values, ...(Object.keys(unchosen).length > 0 && { unchosen }), ...(Object.keys(seen).length > 0 && { seen }) });
    }
    else nextErrors.delete(id);
  }
  return { edits: nextEdits, errors: nextErrors };
}

/**
 * Строки с ошибками, которых нет на странице (после перечитывания их вытеснили или страница
 * сменилась): они остаются в списке, чтобы ошибку было видно и поправить.
 */
export function pinnedRows(ctx: EditContext, edits: Edits, errors: SaveErrors, rows: RecordData[]): RecordData[] {
  const onPage = new Set(rows.map((r) => r.id));
  return errorIds(ctx, edits, errors)
    .filter((id) => !onPage.has(id))
    .flatMap((id) => edits.get(id)?.base ?? []);
}

/**
 * Страницу сменил сам грид, а не пользователь: после сохранения записей стало меньше, и текущая
 * страница оказалась за последней. Правки хранятся по Id и такую смену переживают — вопрос не нужен.
 */
export function isGridClamp(current: { page: number; pageSize: number }, next: { page: number; pageSize: number }, total: number): boolean {
  const last = Math.max(0, Math.ceil(total / next.pageSize) - 1);
  return next.pageSize === current.pageSize && current.page > last && next.page === last;
}

/** Запись, выбранная в поиске ссылки в ячейке: её название сразу показывается в плашке. */
export function pickedName(field: FieldMeta, id: string, name: string): NameMap {
  return id === '' ? {} : { [id]: { name, object: field.references ?? '' } };
}

// --- Тексты ----------------------------------------------------------------------------

export function changedText(count: number): string {
  return t('{count, plural, one {# record changed} other {# records changed}}', { count });
}

export function errorsText(count: number): string {
  return t('{count, plural, one {# record has errors} other {# records have errors}}', { count });
}

export function savedText(saved: number, failed: number): string {
  return failed > 0
    ? t('{saved, plural, one {Saved # record} other {Saved # records}}; {failed, plural, one {# has errors} other {# have errors}}', { saved, failed })
    : t('{saved, plural, one {Saved # record} other {Saved # records}}', { saved });
}

export function discardText(count: number): string {
  return t('{count, plural, one {# record has unsaved changes.} other {# records have unsaved changes.}}', { count });
}

// --- Уход со списка -----------------------------------------------------------------------

/** Параметры адреса, смена которых не меняет записи на странице: колонки и способ фильтрации. */
const VIEW_ONLY_PARAMS = new Set(['columns', 'filters']);

/**
 * Уходит ли переход с этого списка: другой адрес, другие отбор, порядок или представление. Смена
 * колонок и способа фильтрации — не уход. `shownView` — Id показанного представления: адрес,
 * который называет его самого, — тот же список (так его запоминает сохранение представления).
 */
export function isLeaving(
  from: { pathname: string; search: string },
  to: { pathname: string; search: string },
  shownView: string,
): boolean {
  if (from.pathname !== to.pathname) return true;
  const before = new URLSearchParams(from.search);
  const after = new URLSearchParams(to.search);
  const names = new Set([...before.keys(), ...after.keys()]);
  for (const name of names) {
    if (VIEW_ONLY_PARAMS.has(name)) continue;
    if (name === 'view') {
      const was = before.get('view') ?? shownView;
      // Без параметра откроется представление по умолчанию: какое оно, здесь не знают.
      const will = after.get('view') ?? (before.get('view') === null ? shownView : null);
      if (was !== will) return true;
      continue;
    }
    if (before.getAll(name).join('\n') !== after.getAll(name).join('\n')) return true;
  }
  return false;
}
