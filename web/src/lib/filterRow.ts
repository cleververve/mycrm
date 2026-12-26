// Строка фильтров под заголовками списка записей (docs/filter-row.md): чистая логика.
//
// Фильтр списка один — `ListFilter`. При способе «строка» его условия
// раскладываются по ячейкам колонок; то, что в ячейку не ложится, остаётся
// плашками над таблицей и действует как прежде.

import type { FieldMeta, FilterCondition, ListFilter } from '../api';
import { isReference } from './fields';
import { filterOperators, toCondition, type FilterItem, type FilterModel, type FilterOperator } from './filters';
import { t } from './i18n';
import { toDateChoice } from './periods';

/** Чем ячейка строки задаёт условие. */
export type RowKind = 'text' | 'reference' | 'options' | 'checkbox' | 'number' | 'date';

/** Название связанной записи — поле, по которому строка ищет в колонке ссылки. */
export const referenceNameField = (field: string) => `${field}.name`;

/** Ссылка с ячейкой «название связанной записи»: через ещё одну связь сервер не ходит. */
function hasNameCell(field: FieldMeta, available: FieldMeta[]): boolean {
  const name = referenceNameField(field.name);
  return isReference(field) && !field.name.includes('.') && available.some((f) => f.name === name);
}

/**
 * Ячейка колонки в строке фильтров; `null` — колонку строкой не фильтруют. У колонки
 * `X.name` своей ячейки нет, если есть ячейка ссылки `X`: условие одно на двоих, и
 * после перезагрузки оно показывалось бы в ячейке `X`.
 */
export function rowKind(field: FieldMeta, available: FieldMeta[]): RowKind | null {
  if (isReference(field)) return hasNameCell(field, available) ? 'reference' : null;
  if (field.name.endsWith('.name')) {
    const link = available.find((f) => f.name === field.name.slice(0, -'.name'.length));
    if (link && hasNameCell(link, available)) return null;
  }
  switch (field.type) {
    case 'text':
    case 'textarea':
    case 'autonumber':
      return 'text';
    case 'picklist':
    case 'multipicklist':
      return 'options';
    case 'checkbox':
      return 'checkbox';
    case 'integer':
    case 'decimal':
      return 'number';
    case 'date':
    case 'datetime':
      return 'date';
    default:
      return null;
  }
}

const CONTAINS: FilterOperator = { op: 'contains', label: t('contains'), input: 'text' };

/** Операции ячейки: у текста, ссылки, списка и флажка — одна, у чисел и дат — те же, что в панели. */
export function rowOperators(field: FieldMeta, kind: RowKind): FilterOperator[] {
  switch (kind) {
    case 'text':
    case 'reference':
      return [CONTAINS];
    case 'options':
      return [{ op: 'in', label: t('is any of'), input: 'options' }];
    case 'checkbox':
      return [{ op: 'eq', label: t('is'), input: 'boolean' }];
    case 'number':
    case 'date':
      return filterOperators(field);
  }
}

/** Текст поиска в ячейке: `*` по краям ничего не значит, как в orgbench. */
export function rowText(value: string): string {
  return value.trim().replace(/^\*+/, '').replace(/\*+$/, '').trim();
}

interface Cell {
  /** Колонка, в ячейке которой условие. */
  field: FieldMeta;
  kind: RowKind;
}

/** В какую ячейку ложится условие; `null` — ни в какую. */
function cellOf(condition: FilterCondition, available: FieldMeta[]): Cell | null {
  const byName = (name: string) => available.find((f) => f.name === name);
  const own = byName(condition.field);
  // Ячейка текста показывает значение без `*` и пробелов по краям: другое значение
  // она бы молча изменила, поэтому такое условие остаётся плашкой.
  if (condition.op === 'contains') {
    const value = condition.value;
    if (typeof value !== 'string' || value === '' || rowText(value) !== value) return null;
  }
  if (condition.field.endsWith('.name') && condition.op === 'contains') {
    const link = byName(condition.field.slice(0, -'.name'.length));
    if (link && rowKind(link, available) === 'reference') return { field: link, kind: 'reference' };
  }
  if (!own) return null;
  const kind = rowKind(own, available);
  if (kind === null || kind === 'reference') return null;
  // В ячейке даты — только день: период («this month») остаётся плашкой.
  if (kind === 'date' && toDateChoice(condition.value).period !== '') return null;
  return rowOperators(own, kind).some((o) => o.op === condition.op) ? { field: own, kind } : null;
}

/** Условие из ячейки: ссылка ищется по названию записи, `*` у текста отбрасывается. */
export function cellCondition(item: FilterItem, available: FieldMeta[]): FilterCondition | null {
  const field = available.find((f) => f.name === item.field);
  if (!field) return null;
  const kind = rowKind(field, available);
  if (kind === 'text' || kind === 'reference') {
    const text = typeof item.value === 'string' ? rowText(item.value) : '';
    if (text === '') return null;
    return { field: kind === 'reference' ? referenceNameField(field.name) : field.name, op: 'contains', value: text };
  }
  const condition = toCondition(item);
  if (!condition) return null;
  // «Все / да / нет» отдаёт строку.
  return kind === 'checkbox' ? { ...condition, value: String(condition.value) === 'true' } : condition;
}

/** Фильтр, разложенный по ячейкам строки, и то, что в них не легло. */
export interface RowFilter {
  model: FilterModel;
  rest: FilterCondition[];
  /** Фильтр связан через ИЛИ: тогда все условия в плашках, а строка не показывается. */
  or: boolean;
}

const joinedByOr = (filter: ListFilter) => filter.logic === 'or' && filter.conditions.length > 1;

/** Раскладывает фильтр по ячейкам: по условию на ячейку, первое — в ячейку, остальные — в плашки. */
export function splitForRow(filter: ListFilter, available: FieldMeta[]): RowFilter {
  if (joinedByOr(filter)) return { model: { items: [], logicOperator: 'and' }, rest: filter.conditions, or: true };
  const items: FilterItem[] = [];
  const rest: FilterCondition[] = [];
  for (const condition of filter.conditions) {
    const cell = cellOf(condition, available);
    if (!cell || items.some((item) => item.field === cell.field.name)) {
      rest.push(condition);
      continue;
    }
    const value = cell.kind === 'checkbox' ? String(condition.value) : condition.value;
    items.push({ id: `row-${cell.field.name}`, field: cell.field.name, operator: condition.op, value });
  }
  return { model: { items, logicOperator: 'and' }, rest, or: false };
}

/** Фильтр для сервера: готовые условия ячеек и условия плашек. */
export function joinRow(row: RowFilter, available: FieldMeta[]): ListFilter {
  const cells = row.model.items.flatMap((item) => cellCondition(item, available) ?? []);
  const conditions = [...cells, ...row.rest];
  return row.or && conditions.length > 1 ? { logic: 'or', conditions } : { conditions };
}

/** Почему фильтр нельзя показать в строке; `null` — можно. */
export function rowProblem(filter: ListFilter, available: FieldMeta[]): string | null {
  if (joinedByOr(filter)) return t('its conditions are joined with OR');
  const { rest } = splitForRow(filter, available);
  const [first] = rest;
  if (!first) return null;
  const field = available.find((f) => f.name === first.field);
  const label = field?.label ?? first.field;
  const opLabel = field ? filterOperators(field).find((o) => o.op === first.op)?.label : undefined;
  const taken = filter.conditions.filter((c) => c.field === first.field).length > 1;
  if (taken) return t('“{field}” has more than one condition', { field: label });
  if (first.op === 'contains' && typeof first.value === 'string' && rowText(first.value) !== first.value) {
    return t('“{field}” is searched with * or spaces at the edges, and the row drops them', { field: label });
  }
  if (field && rowKind(field, available) === 'date' && toDateChoice(first.value).period !== '') {
    return t('“{field}” is compared with a period, and the row takes only a date', { field: label });
  }
  return opLabel
    ? t('the condition “{field} {operator}” has no place in the row', { field: label, operator: opLabel })
    : t('the condition “{field}” has no place in the row', { field: label });
}
