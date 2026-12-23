// Условия видимости полей и секций формы: чистая логика, без React и без сети.
//
// Условия записаны так же, как фильтр списка (`ListFilter`), но отбирает по ним
// не сервер, а клиент — по одной записи, в том числе по ещё не сохранённой.
// Смысл операций тот же, что в `server/src/filter.rs`: текст сравнивается без
// учёта регистра, отрицания подходят и пустому полю, дата со временем — по дню
// в часовом поясе пользователя.

import type { FieldMeta, FilterCondition, ListFilter } from '../api';
import { evaluateLogic, parseLogic } from './conditionLogic';
import { localDay, periodBounds } from './periods';

export interface VisibilityContext {
  /** Кто смотрит форму: для условия «это я». */
  userId: string | null;
  /** Сегодняшний день, `YYYY-MM-DD`; по умолчанию — по часам браузера. */
  today?: string;
}

const TEXT_TYPES = new Set(['text', 'textarea', 'autonumber']);

const isBlank = (value: unknown) => value === null || value === undefined || value === '';

/** Число из значения записи или формы; `null` — числа нет. */
function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const number = Number(value.trim().replace(',', '.'));
  return Number.isFinite(number) ? number : null;
}

/** День значения: у даты — она сама, у даты со временем — день по часам пользователя. */
function toDay(field: FieldMeta, value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null;
  if (field.type === 'date') return /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : localDay(date);
}

function compare<T extends number | string>(op: string, left: T | null, right: T): boolean {
  if (op === 'ne') return left !== right;
  if (left === null) return false;
  switch (op) {
    case 'eq':
      return left === right;
    case 'gt':
      return left > right;
    case 'gte':
      return left >= right;
    case 'lt':
      return left < right;
    case 'lte':
      return left <= right;
    default:
      return false;
  }
}

function matchesDate(condition: FilterCondition, day: string | null, today: string): boolean {
  const value = typeof condition.value === 'string' ? condition.value : '';
  if (value === '') return false;
  // Дата начинается с цифры, период — с буквы.
  if (!/^[a-z]/i.test(value)) return compare(condition.op, day, value);
  const bounds = periodBounds(value, today);
  if (!bounds) return false;
  const [start, end] = bounds;
  const within = day !== null && day >= start && day < end;
  switch (condition.op) {
    case 'eq':
      return within;
    case 'ne':
      return !within;
    case 'gt':
      return day !== null && day >= end;
    case 'lte':
      return day !== null && day < end;
    case 'lt':
      return day !== null && day < start;
    case 'gte':
      return day !== null && day >= start;
    default:
      return false;
  }
}

function matchesText(condition: FilterCondition, value: unknown): boolean {
  const text = isBlank(value) ? null : String(value).toLowerCase();
  const sought = isBlank(condition.value) ? '' : String(condition.value).toLowerCase();
  switch (condition.op) {
    case 'contains':
      return text !== null && text.includes(sought);
    case 'not_contains':
      return text === null || !text.includes(sought);
    case 'eq':
      return text === sought;
    case 'ne':
      return text !== sought;
    case 'starts_with':
      return text !== null && text.startsWith(sought);
    case 'ends_with':
      return text !== null && text.endsWith(sought);
    default:
      return false;
  }
}

/** Подходит ли значение поля одному условию. */
export function matchesCondition(
  condition: FilterCondition,
  field: FieldMeta,
  value: unknown,
  context: VisibilityContext,
): boolean {
  const { op } = condition;
  if (op === 'empty' || op === 'not_empty') {
    const empty = field.type === 'multipicklist' ? !Array.isArray(value) || value.length === 0 : isBlank(value);
    return op === 'empty' ? empty : !empty;
  }
  if (op === 'me') return context.userId !== null && value === context.userId;
  if (TEXT_TYPES.has(field.type)) return matchesText(condition, value);

  const list = Array.isArray(condition.value) ? condition.value.map(String) : [];
  switch (field.type) {
    case 'integer':
    case 'decimal': {
      const sought = toNumber(condition.value);
      return sought !== null && compare(op, toNumber(value), sought);
    }
    case 'date':
    case 'datetime':
      return matchesDate(condition, toDay(field, value), context.today ?? localDay(new Date()));
    case 'checkbox':
      return op === 'eq' && (value === true) === (condition.value === true || condition.value === 'true');
    case 'multipicklist': {
      const chosen = Array.isArray(value) ? value.map(String) : [];
      const any = chosen.some((v) => list.includes(v));
      return op === 'in' ? any : op === 'not_in' ? !any : false;
    }
    case 'picklist':
    case 'lookup':
    case 'masterdetail':
    case 'id': {
      if (field.type === 'picklist' && (op === 'in' || op === 'not_in')) {
        const any = !isBlank(value) && list.includes(String(value));
        return op === 'in' ? any : !any;
      }
      if (isBlank(condition.value) || Array.isArray(condition.value)) return false;
      const same = !isBlank(value) && String(value) === String(condition.value);
      return op === 'eq' ? same : op === 'ne' ? !same : false;
    }
    default:
      return false;
  }
}

/**
 * Подходит ли запись условиям. Без условий подходит любая; условие по полю,
 * которого у объекта больше нет, не выполняется никогда.
 */
export function matchesFilter(
  filter: ListFilter | null | undefined,
  record: Record<string, unknown>,
  fields: FieldMeta[],
  context: VisibilityContext,
): boolean {
  if (!filter || filter.conditions.length === 0) return true;
  if (filter.expression !== undefined) {
    const { tree } = parseLogic(filter.expression, filter.conditions.length);
    if (!tree) return false;
    return (
      evaluateLogic(tree, (number) => {
        const condition = filter.conditions[number - 1];
        const field = fields.find((f) => f.name === condition?.field);
        // Поля нет — исход неизвестен: иначе NOT показал бы то, что показывать не решали.
        return condition && field ? matchesCondition(condition, field, record[condition.field], context) : null;
      }) === true
    );
  }
  const test = (condition: FilterCondition) => {
    const field = fields.find((f) => f.name === condition.field);
    return field !== undefined && matchesCondition(condition, field, record[condition.field], context);
  };
  return filter.logic === 'or' ? filter.conditions.some(test) : filter.conditions.every(test);
}
