// Тексты таблиц менеджера объектов: по ним таблица и сортирует, и ищет.

import type { FieldMeta, FieldType, ObjectInfo } from '../api';
import { rollupSummary } from './fields';
import { rowText } from './filterRow';
import { t } from './i18n';

export const FIELD_TYPES: { value: FieldType; label: string }[] = [
  { value: 'text', label: t('Text') },
  { value: 'textarea', label: t('Text area') },
  { value: 'integer', label: t('Integer') },
  { value: 'decimal', label: t('Decimal') },
  { value: 'checkbox', label: t('Checkbox') },
  { value: 'date', label: t('Date') },
  { value: 'datetime', label: t('Date and time') },
  { value: 'picklist', label: t('Picklist') },
  { value: 'multipicklist', label: t('Multi-select picklist') },
  { value: 'lookup', label: t('Lookup') },
  { value: 'masterdetail', label: t('Master-detail relationship') },
];

export function fieldTypeLabel(field: FieldMeta): string {
  if (field.rollup) return t('Roll-up summary ({summary})', { summary: rollupSummary(field.rollup) });
  const plain = FIELD_TYPES.find((option) => option.value === field.type)?.label ?? field.type;
  if (field.formula !== null) {
    return field.type === 'decimal'
      ? t('Formula ({type}, {scale})', { type: plain, scale: field.scale ?? 0 })
      : t('Formula ({type})', { type: plain });
  }
  switch (field.type) {
    case 'text':
      return field.length ? t('Text ({length})', { length: field.length }) : t('Text');
    case 'textarea':
      return field.length ? t('Text area ({length})', { length: field.length }) : t('Text area');
    case 'decimal':
      return t('Decimal ({precision}, {scale})', { precision: field.precision ?? '?', scale: field.scale ?? '?' });
    case 'lookup':
      return t('Lookup ({object})', { object: field.references ?? '?' });
    case 'masterdetail':
      return t('Master-detail ({object})', { object: field.references ?? '?' });
    case 'autonumber':
      return t('Auto number');
    case 'id':
      return t('Id');
    case 'attributes':
      return t('Attributes');
    default:
      return plain;
  }
}

/**
 * Метки поля в таблице полей: чьё оно, стоит ли на форме записи, пишется ли его история
 * (MC-5), ищет ли по нему глобальный поиск (MC-7) свой ли это ключ записи (MC-12)
 * и деньги ли это (MC-61).
 * Name ищется всегда — метку Search получают только поля, где её поставил администратор.
 */
export function fieldTags(field: FieldMeta, onForm: boolean): string[] {
  const tags: string[] = [];
  if (field.system) tags.push(t('System'));
  else if (!field.custom) tags.push(t('Standard'));
  if (!onForm) tags.push(t('Not on the form'));
  if (field.track_history) tags.push(t('History'));
  if (field.searchable && !field.system) tags.push(t('Search'));
  if (field.external_id) tags.push(t('External ID'));
  if (field.money) tags.push(t('Money'));
  return tags;
}

/** Как получается имя записи объекта. */
export function objectNameKind(object: Pick<ObjectInfo, 'name_format'>): string {
  return object.name_format ? t('Auto number {format}', { format: object.name_format }) : t('Text');
}

/** Слова поиска над таблицей: строка подходит, если в ней есть каждое. */
export function searchWords(search: string): string[] {
  return search.split(/\s+/).filter((word) => word !== '');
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
