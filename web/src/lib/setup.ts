// Тексты таблиц менеджера объектов: по ним таблица и сортирует, и ищет.

import type { FieldMeta, FieldType, ObjectInfo } from '../api';
import { rollupSummary } from './fields';
import { rowText } from './filterRow';

export const FIELD_TYPES: { value: FieldType; label: string }[] = [
  { value: 'text', label: 'Text' },
  { value: 'textarea', label: 'Text area' },
  { value: 'integer', label: 'Integer' },
  { value: 'decimal', label: 'Decimal' },
  { value: 'checkbox', label: 'Checkbox' },
  { value: 'date', label: 'Date' },
  { value: 'datetime', label: 'Date and time' },
  { value: 'picklist', label: 'Picklist' },
  { value: 'multipicklist', label: 'Multi-select picklist' },
  { value: 'lookup', label: 'Lookup' },
  { value: 'masterdetail', label: 'Master-detail relationship' },
];

export function fieldTypeLabel(field: FieldMeta): string {
  if (field.rollup) return `Roll-up summary (${rollupSummary(field.rollup)})`;
  switch (field.type) {
    case 'text':
      return field.length ? `Text (${field.length})` : 'Text';
    case 'textarea':
      return field.length ? `Text area (${field.length})` : 'Text area';
    case 'decimal':
      return `Decimal (${field.precision ?? '?'}, ${field.scale ?? '?'})`;
    case 'lookup':
      return `Lookup (${field.references ?? '?'})`;
    case 'masterdetail':
      return `Master-detail (${field.references ?? '?'})`;
    case 'autonumber':
      return 'Auto number';
    case 'id':
      return 'Id';
    default:
      return FIELD_TYPES.find((t) => t.value === field.type)?.label ?? field.type;
  }
}

/** Колонка History таблицы полей: ✓ у поля, изменения которого пишутся в историю записи. */
/**
 * Метки поля в таблице полей: чьё оно, стоит ли на форме записи, пишется ли его история
 * (MC-5), ищет ли по нему глобальный поиск (MC-7) и свой ли это ключ записи (MC-12).
 * Name ищется всегда — метку Search получают только поля, где её поставил администратор.
 */
export function fieldTags(field: FieldMeta, onForm: boolean): string[] {
  const tags: string[] = [];
  if (field.system) tags.push('System');
  else if (!field.custom) tags.push('Standard');
  if (!onForm) tags.push('Not on the form');
  if (field.track_history) tags.push('History');
  if (field.searchable && !field.system) tags.push('Search');
  if (field.external_id) tags.push('External ID');
  return tags;
}

/** Как получается имя записи объекта. */
export function objectNameKind(object: Pick<ObjectInfo, 'name_format'>): string {
  return object.name_format ? `Auto number ${object.name_format}` : 'Text';
}

/** Слова поиска над таблицей: строка подходит, если в ней есть каждое. */
export function searchWords(search: string): string[] {
  return search.split(/\s+/).filter((word) => word !== '');
}

/**
 * Какая панель под строкой раскрыта после того, как грид прислал новый набор раскрытых:
 * не больше одной — только что раскрытая, а если ничего не раскрывали, прежняя, пока она в наборе.
 */
export function nextPanel(ids: Iterable<unknown>, current: string | null): string | null {
  const all = [...ids].map(String);
  return all.find((id) => id !== current) ?? (current !== null && all.includes(current) ? current : null);
}

/** Проверка ячейки текстовой колонки строки фильтров: подстрока без учёта регистра; `null` — фильтра нет. */
export function textMatcher(search: unknown): ((value: unknown) => boolean) | null {
  const text = rowText(typeof search === 'string' ? search : '').toLowerCase();
  if (text === '') return null;
  return (value) => String(value ?? '').toLowerCase().includes(text);
}

/** Значения колонки-перечисления, которые есть в строках таблицы, по алфавиту. */
export function distinctValues<R>(rows: readonly R[], values: (row: R) => string[]): string[] {
  const all = new Set(rows.flatMap(values).filter((v) => v !== ''));
  return [...all].sort((a, b) => a.localeCompare(b));
}
