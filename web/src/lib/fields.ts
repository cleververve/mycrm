// Чистая логика форм и отображения полей: без React и без сети.

import type { FieldMeta, FieldType, ObjectDescribe, PicklistValue, RecordData, RecordTotal, RollupFunction, RollupInfo } from '../api';
import { attributesText } from './attributes';
import { currencyDigits } from './currencies';
import { locale as shownLocale, t } from './i18n';

/** Значение поля в состоянии формы. */
export type FormValue = string | boolean | string[];
export type FormValues = Record<string, FormValue>;

const SYSTEM_INFO_FIELDS = ['created_by_id', 'created_date', 'last_modified_by_id', 'last_modified_date'];
const HIDDEN_FIELDS = ['id', 'is_deleted', 'system_modstamp', 'last_viewed_date', 'last_referenced_date'];

/** Поля основной части карточки: Name первым, дальше в порядке описания объекта. */
export function detailFields(describe: ObjectDescribe): FieldMeta[] {
  return describe.fields.filter(
    (f) => !HIDDEN_FIELDS.includes(f.name) && !SYSTEM_INFO_FIELDS.includes(f.name),
  );
}

/** Поля блока «кто и когда создал и изменил». */
export function systemInfoFields(describe: ObjectDescribe): FieldMeta[] {
  return SYSTEM_INFO_FIELDS.flatMap((name) => describe.fields.filter((f) => f.name === name));
}

/**
 * Описание объекта для форм новой (`create`) или существующей (`edit`) записи: поле, которое
 * роли дают не в этом сохранении (`read_only_on`), — только для чтения. Менять нечего — то же
 * описание.
 */
export function describeFor(describe: ObjectDescribe, saving: 'create' | 'edit'): ObjectDescribe {
  if (!describe.fields.some((f) => f.read_only_on === saving)) return describe;
  return { ...describe, fields: describe.fields.map((f) => (f.read_only_on === saving ? { ...f, read_only: true } : f)) };
}

/** Поля, которые пользователь заполняет в форме. */
export function editableFields(describe: ObjectDescribe): FieldMeta[] {
  // Атрибуты правят там, где известен их состав: в строках квоты и на карточке продукта.
  return detailFields(describe).filter((f) => !f.read_only && f.type !== 'attributes');
}

/** Поле-ссылка на запись другого объекта: lookup или master-detail. */
export function isReference(field: FieldMeta): boolean {
  return field.type === 'lookup' || field.type === 'masterdetail';
}

/**
 * Поля формы. Главная запись master-detail выбирается один раз, при создании:
 * у существующей записи её не меняют, поэтому в форме правки поля нет.
 */
export function formFields(describe: ObjectDescribe, isNew: boolean): FieldMeta[] {
  return editableFields(describe).filter((f) => isNew || f.type !== 'masterdetail');
}

/** Объекты, записи которых уходят в корзину вместе с записью этого объекта. */
export function detailObjects(describe: ObjectDescribe): string[] {
  return [...new Set(describe.child_relationships.filter((r) => r.type === 'masterdetail').map((r) => r.object))];
}

/** Колонки списка записей: Name, затем остальные поля карточки, кроме длинного текста. */
export function listFields(describe: ObjectDescribe): FieldMeta[] {
  return [
    ...detailFields(describe).filter((f) => f.type !== 'textarea'),
    ...systemInfoFields(describe).filter((f) => f.name.endsWith('_date')),
  ];
}

/** Все поля, которые можно сделать колонкой списка; стандартные — в `listFields`. */
export function availableListFields(describe: ObjectDescribe): FieldMeta[] {
  return [...detailFields(describe), ...systemInfoFields(describe)];
}

// --- Сводные поля и связанные списки -----------------------------------------

/** Поля дочернего объекта, по которым функция может считать итог; у формулы нет хранимого значения. */
export function rollupSourceFields(child: ObjectDescribe, fn: RollupFunction): FieldMeta[] {
  if (fn === 'count') return [];
  const types: FieldType[] = fn === 'sum' ? ['integer', 'decimal'] : ['integer', 'decimal', 'date', 'datetime'];
  return child.fields.filter((f) => types.includes(f.type) && f.formula === null);
}

/** Что считает сводное поле, одной фразой: «sum of invoice_line.amount». */
export function rollupSummary(rollup: RollupInfo): string {
  if (!rollup.field) return t('count of {source}', { source: rollup.object });
  const source = `${rollup.object}.${rollup.field}`;
  switch (rollup.function) {
    case 'sum':
      return t('sum of {source}', { source });
    case 'min':
      return t('min of {source}', { source });
    case 'max':
      return t('max of {source}', { source });
    default:
      return t('count of {source}', { source });
  }
}

const RELATED_COLUMNS = 7;

/**
 * Колонки связанного списка на карточке главной записи: первые поля дочернего
 * объекта без самой ссылки на главную запись — она у всех строк одна.
 */
export function relatedListFields(child: ObjectDescribe, relationshipField: string): FieldMeta[] {
  return detailFields(child)
    .filter((f) => f.type !== 'textarea' && f.name !== relationshipField)
    .slice(0, RELATED_COLUMNS);
}

/**
 * Значения полей-ссылок новой записи из адреса страницы: так «New» в связанном
 * списке открывает форму с уже выбранной главной записью.
 */
export function presetFromParams(describe: ObjectDescribe, params: URLSearchParams): Record<string, string> {
  const preset: Record<string, string> = {};
  for (const field of editableFields(describe)) {
    const value = isReference(field) ? params.get(field.name) : null;
    if (value) preset[field.name] = value;
  }
  return preset;
}

// --- Дата и время -----------------------------------------------------------

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** ISO-строка сервера -> значение для `<input type="datetime-local">` в местном времени. */
export function toLocalInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Значение `<input type="datetime-local">` -> ISO-строка в UTC. */
export function fromLocalInput(local: string): string | null {
  const d = new Date(local);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

// --- Форма <-> запись --------------------------------------------------------

/** Значение поля записи -> значение формы. */
export function toFormValue(field: FieldMeta, value: unknown): FormValue {
  switch (field.type) {
    case 'checkbox':
      return value === true;
    case 'multipicklist':
      return Array.isArray(value) ? value.map(String) : [];
    case 'datetime':
      return typeof value === 'string' ? toLocalInput(value) : '';
    default:
      return value === null || value === undefined ? '' : String(value);
  }
}

/** Значение формы -> значение для API. Пустое превращается в null. */
export function fromFormValue(field: FieldMeta, value: FormValue): unknown {
  switch (field.type) {
    case 'checkbox':
      return value === true;
    case 'multipicklist':
      return Array.isArray(value) && value.length > 0 ? value : null;
    case 'datetime':
      return typeof value === 'string' && value !== '' ? fromLocalInput(value) : null;
    case 'textarea':
      // Многострочный текст сохраняется как есть, пустой — как отсутствие значения.
      return typeof value === 'string' && value.trim() !== '' ? value : null;
    default: {
      // Числа уходят строкой: база сама приведёт их к типу колонки без потери точности.
      const text = typeof value === 'string' ? value.trim() : '';
      if (text === '') return null;
      // Дробную часть можно отделять запятой.
      return field.type === 'decimal' ? text.replace(',', '.') : text;
    }
  }
}

const INTEGER = /^[+-]?\d+$/;
const DECIMAL = /^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/;

/** Первая ошибка формата в форме: то, что видно без обращения к серверу. */
export function validateValues(
  describe: ObjectDescribe,
  values: FormValues,
): { field: string; message: string } | null {
  for (const field of editableFields(describe)) {
    const value = values[field.name];
    const text = typeof value === 'string' ? value.trim() : '';
    if (text === '') continue;
    if (field.type === 'integer' && !INTEGER.test(text)) {
      return { field: field.name, message: t('Enter a whole number') };
    }
    if (field.type === 'decimal' && !DECIMAL.test(text)) {
      return { field: field.name, message: t('Enter a number') };
    }
  }
  return null;
}

function defaultFormValue(field: FieldMeta): FormValue {
  // Форма новой записи отправляет флажки всегда, поэтому показывает то же, что поставила бы база.
  if (field.type === 'checkbox') return field.default_checked === true;
  if (field.type === 'multipicklist') {
    return (field.picklist_values ?? []).filter((v) => v.default && v.active).map((v) => v.value);
  }
  if (field.type === 'picklist') {
    return field.picklist_values?.find((v) => v.default && v.active)?.value ?? '';
  }
  return '';
}

/**
 * Начальное состояние формы: значения записи либо значения по умолчанию для новой.
 * `preset` задаёт значения новой записи поверх умолчаний, например владельца.
 */
export function initialFormValues(
  describe: ObjectDescribe,
  record: RecordData | null,
  preset: FormValues = {},
): FormValues {
  const values: FormValues = {};
  for (const field of editableFields(describe)) {
    values[field.name] = record
      ? toFormValue(field, record[field.name])
      : (preset[field.name] ?? (isPicklist(field) ? emptyChoice(field) : defaultFormValue(field)));
  }
  return record ? values : withPicklistDefaults(describe, values, preset);
}

const isPicklist = (field: FieldMeta) => field.type === 'picklist' || field.type === 'multipicklist';
const emptyChoice = (field: FieldMeta): FormValue => (field.type === 'multipicklist' ? [] : '');

/**
 * Умолчания пиклистов новой записи — по тому же правилу, что на сервере (`server/src/picklists.rs`): управляющий раньше
 * зависимых, на одном уровне — по имени. Умолчание, которого не пускает зависимость самого поля или уже заполненного
 * поля, зависимого от него, не ставится. Поля, закрытые ролью, заполнит сервер: в форму они не попадают, но зависимые
 * от них считаются с их умолчаниями.
 */
function withPicklistDefaults(describe: ObjectDescribe, start: FormValues, preset: FormValues): FormValues {
  const byName = new Map(describe.fields.map((f) => [f.name, f]));
  // Круг в цепочке управляющих база не запрещает: он обрывается на числе полей.
  const depth = (field: FieldMeta) => {
    let count = 0;
    for (let up = byName.get(field.controlling_field ?? ''); up && count < byName.size; up = byName.get(up.controlling_field ?? '')) count += 1;
    return count;
  };
  const candidates = describe.fields
    .filter((f) => isPicklist(f) && (f.read_only || f.name in start) && preset[f.name] === undefined)
    .map((field) => ({ field, depth: depth(field) }))
    .sort((a, b) => a.depth - b.depth || (a.field.name < b.field.name ? -1 : 1));
  const chosen = (value: FormValue | undefined) => (Array.isArray(value) ? value : typeof value === 'string' && value !== '' ? [value] : []);
  const closed = describe.fields.filter((f) => f.read_only && f.type === 'checkbox');
  let values = { ...start, ...Object.fromEntries(closed.map((f) => [f.name, defaultFormValue(f)])) };
  for (const { field } of candidates) {
    const value = defaultFormValue(field);
    if (chosen(value).length === 0) continue;
    const next = { ...values, [field.name]: value };
    const touched = describe.fields.filter((f) => isPicklist(f) && (f === field || f.controlling_field === field.name));
    const holds = touched.every((f) => {
      const allowed = allowedPicklistValues(f, next, describe.fields).map((v) => v.value);
      return chosen(next[f.name]).every((v) => allowed.includes(v));
    });
    if (holds) values = next;
  }
  return Object.fromEntries(Object.keys(start).map((name) => [name, values[name]!]));
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => item === b[i]);
  }
  return a === b;
}

/**
 * Тело запроса на сохранение. Для новой записи — все заполненные поля
 * (незаполненным база поставит значения по умолчанию), для существующей —
 * только изменённые.
 */
export function buildPayload(
  describe: ObjectDescribe,
  values: FormValues,
  initial: FormValues | null,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const field of editableFields(describe)) {
    const value = values[field.name];
    if (value === undefined) continue;
    const next = fromFormValue(field, value);
    if (initial === null) {
      // Флажок уходит и снятым: запись получает то, что видно в форме,
      // а не умолчание колонки.
      if (next !== null) payload[field.name] = next;
      continue;
    }
    const before = initial[field.name];
    const previous = before === undefined ? null : fromFormValue(field, before);
    if (!sameValue(next, previous)) {
      payload[field.name] = next;
    }
  }
  return payload;
}

/** Правка вместе с тем, какими человек видел эти поля: поменял их тем временем другой — сервер откажет `record_changed`. */
export function withSeen(payload: Record<string, unknown>, record: RecordData): Record<string, unknown> {
  return { ...payload, _seen: Object.fromEntries(Object.keys(payload).filter((name) => record[name] !== undefined).map((name) => [name, record[name]])) };
}

/** Поля записи успели поменять ({@link withSeen}). */
const RECORD_CHANGED = 'record_changed';

/** Поля, о чужой правке которых сказал отказ; `null` — отказ о другом. */
export function clashingFields(error: { code: string; field: string | null; errors?: { field: string | null }[] }): string[] | null {
  if (error.code !== RECORD_CHANGED) return null;
  return [error.field, ...(error.errors ?? []).map((one) => one.field)].filter((name) => name !== null);
}

/** `current` со свежими значениями только этих полей: о других чужих правках человек ещё не знает. */
export function withFresh<T extends object>(current: T, fresh: Partial<T>, names: string[]): T {
  return { ...current, ...Object.fromEntries(Object.entries(fresh).filter(([name]) => names.includes(name))) };
}

// --- Пиклисты ----------------------------------------------------------------

/** Ключ значения управляющего поля в матрице зависимостей. */
function controllingKey(value: FormValue | undefined): string | null {
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'string' && value !== '') return value;
  return null;
}

/**
 * Значения, которые можно выбрать в пиклисте: активные, а для зависимого
 * пиклиста — ещё и разрешённые текущим значением управляющего поля. Управляющего
 * поля нет среди полей объекта `fields` — оно скрыто от пользователя
 * (docs/field-permissions.md): предлагаются все активные значения. Управляющее поле
 * только для чтения без значения в `values` — так у новой записи (значение поставит
 * умолчание или триггер) — тоже ничего не ограничивает; у существующей записи его
 * сохранённое значение кладёт в `values` `withFixedControlling`.
 */
export function allowedPicklistValues(
  field: FieldMeta,
  values: FormValues,
  fields: readonly Pick<FieldMeta, 'name' | 'read_only'>[],
): PicklistValue[] {
  const active = (field.picklist_values ?? []).filter((v) => v.active);
  const controlling = fields.find((f) => f.name === field.controlling_field);
  if (!controlling || !field.dependencies) return active;
  if (controlling.read_only && values[controlling.name] === undefined) return active;
  const key = controllingKey(values[controlling.name]);
  const allowed = key === null ? [] : (field.dependencies[key] ?? []);
  return active.filter((v) => allowed.includes(v.value));
}

/**
 * Значения, от которых зависят пиклисты формы существующей записи: значения формы и
 * сохранённые значения управляющих полей, которых пользователь не меняет (только для
 * чтения по природе или по правам роли) — для него они неизменны. У новой записи
 * (`record` — `null`) сохранённых значений нет.
 */
export function withFixedControlling(
  fields: readonly FieldMeta[],
  values: FormValues,
  record: Record<string, unknown> | null,
): FormValues {
  if (record === null) return values;
  const controlling = new Set(fields.flatMap((f) => (f.controlling_field && f.dependencies ? [f.controlling_field] : [])));
  const fixed = fields.filter((f) => f.read_only && controlling.has(f.name) && !(f.name in values));
  if (fixed.length === 0) return values;
  return { ...values, ...Object.fromEntries(fixed.map((f) => [f.name, toFormValue(f, record[f.name])])) };
}

/**
 * Варианты для выпадающего списка: разрешённые значения плюс уже сохранённые
 * в записи, которых среди них нет (списки база не ограничивает). `fields` — поля объекта.
 */
export function picklistOptions(
  field: FieldMeta,
  values: FormValues,
  fields: readonly Pick<FieldMeta, 'name' | 'read_only'>[],
): { value: string; label: string }[] {
  const options = allowedPicklistValues(field, values, fields).map((v) => ({ value: v.value, label: v.label }));
  const current = values[field.name];
  const selected = Array.isArray(current) ? current : typeof current === 'string' && current !== '' ? [current] : [];
  for (const value of selected) {
    if (!options.some((o) => o.value === value)) {
      options.push({ value, label: picklistLabel(field, value) });
    }
  }
  return options;
}

/** Подпись значения пиклиста; неизвестное значение показывается как есть. */
export function picklistLabel(field: FieldMeta, value: string): string {
  return field.picklist_values?.find((v) => v.value === value)?.label ?? value;
}

/**
 * Изменение поля формы. Если от него зависят пиклисты, их значения,
 * ставшие недопустимыми, сбрасываются.
 */
export function applyChange(
  describe: ObjectDescribe,
  values: FormValues,
  name: string,
  value: FormValue,
): FormValues {
  const next: FormValues = { ...values, [name]: value };
  for (const field of describe.fields) {
    if (field.controlling_field !== name || !field.dependencies) continue;
    const allowed = new Set(allowedPicklistValues(field, next, describe.fields).map((v) => v.value));
    const current = next[field.name];
    if (Array.isArray(current)) {
      const kept = current.filter((v) => allowed.has(v));
      if (kept.length !== current.length) next[field.name] = kept;
    } else if (typeof current === 'string' && current !== '' && !allowed.has(current)) {
      next[field.name] = '';
    }
  }
  // Другая стадия приносит свои вероятность и категорию прогноза; то же при сохранении сделал бы сервер.
  const stage = describe.fields.find((f) => f.name === name)?.picklist_values?.find((v) => v.value === value)?.stage;
  if (stage && value !== values[name]) {
    if ('probability' in next) next.probability = String(stage.probability);
    if ('forecast_category' in next) next.forecast_category = stage.category;
  }
  return next;
}

// --- Отображение -------------------------------------------------------------

/** День `ГГГГ-ММ-ДД` так, как пишут на языке пользователя; пусто — пусто. */
export function formatDate(value: unknown, locale = shownLocale()): string {
  if (value === null || value === undefined) return '';
  // Дата без времени: разбирается как местная, чтобы день не съехал из-за пояса.
  const [y, m, d] = String(value).split('-').map(Number);
  return !y || !m || !d ? String(value) : new Date(y, m - 1, d).toLocaleDateString(locale);
}

/** Момент времени в часовом поясе пользователя. */
export function formatDateTime(value: unknown, locale = shownLocale()): string {
  const date = new Date(String(value));
  return Number.isNaN(date.getTime())
    ? String(value)
    : date.toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Число текстом — ещё не сохранённая правка ячейки или длинное из истории: на языке пользователя и оно, а набранные знаки видны все. */
function numberText(value: unknown, locale: string | undefined, least: number, most: number): string {
  if (typeof value === 'number') return value.toLocaleString(locale, { minimumFractionDigits: least, maximumFractionDigits: most });
  if (!/^-?\d+(\.\d+)?$/.test(String(value))) return String(value);
  return new Intl.NumberFormat(locale, { minimumFractionDigits: least, maximumFractionDigits: 20 }).format(value as number);
}

/**
 * Текст значения поля для карточки и списка (lookup показывается отдельно). `currency` — валюта денежного поля: знаков — сколько принято
 * у неё, а не у поля, и больше, если они значащие. Неизвестна — как задано полем.
 */
export function formatValue(field: FieldMeta, value: unknown, locale = shownLocale(), currency?: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  if (field.money && typeof currency === 'string' && currency !== '') {
    const digits = currencyDigits(currency);
    return numberText(value, locale, digits, Math.max(digits, field.scale ?? 20));
  }
  switch (field.type) {
    case 'checkbox':
      return value === true ? t('Yes') : t('No');
    case 'date':
      return formatDate(value, locale);
    case 'datetime':
      return formatDateTime(value, locale);
    case 'integer':
      return numberText(value, locale, 0, 3);
    case 'decimal':
      return numberText(value, locale, field.scale ?? 0, field.scale ?? 20);
    case 'picklist':
      return picklistLabel(field, String(value));
    case 'multipicklist':
      return Array.isArray(value) ? value.map((v) => picklistLabel(field, String(v))).join('; ') : String(value);
    case 'attributes':
      return attributesText(value);
    default:
      return String(value);
  }
}

/** Id записей, на которые ссылаются поля lookup и master-detail; нужны, чтобы запросить их названия. */
export function lookupIds(fields: FieldMeta[], records: Record<string, unknown>[]): string[] {
  const ids = new Set<string>();
  for (const field of fields) {
    if (!isReference(field)) continue;
    for (const record of records) {
      const value = record[field.name];
      if (typeof value === 'string' && value !== '') ids.add(value);
    }
  }
  return [...ids];
}

/** Имя объекта или поля из подписи: «Annual Revenue» -> `annual_revenue`. */
export function suggestApiName(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/^(\d)/, 'n$1')
    .slice(0, 40);
}

/** Имена полей, которые занимает сам интерфейс: `tab` — параметр адреса записи. */
export const RESERVED_FIELD_NAMES = ['tab'];

/** Имя поля из подписи: как suggestApiName, но без зарезервированных имён («Tab» -> `tab_field`). */
export function suggestFieldName(label: string): string {
  const name = suggestApiName(label);
  return RESERVED_FIELD_NAMES.includes(name) ? `${name}_field` : name;
}

/** Почему сводной суммы нет и что сделать, чтобы она появилась; `null` — она посчитана или складывать нечего. */
export function totalProblem(total: RecordTotal): string | null {
  if (total.reason === null) return null;
  if (total.reason === 'too_large') return t('Not calculated: the total in {currency} does not fit this field.', { currency: total.currency });
  if (total.reason === 'totals') return t('Not calculated: one of the totals it is made of is not calculated.');
  if (total.missing.length === 0) return t('Not calculated: an exchange rate to {currency} is missing.', { currency: total.currency });
  const rates = total.missing.map((m) => t('{currency} on {date}', { currency: m.currency, date: formatDate(m.date) }));
  return t('Not calculated: no exchange rate for {rates}.', { rates: rates.join(', ') });
}
