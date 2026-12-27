// Фильтр списка записей: чистая логика, без React и без сети.
//
// Панель фильтров таблицы хранит модель, где условие может быть не дописано
// (поле выбрано, значения ещё нет). Серверу и в адрес страницы уходят только
// готовые условия — `ListFilter`.

import type { FieldMeta, FieldType, FilterCondition, FilterOp, ListFilter, NameMap } from '../api';
import { USER_OBJECT } from './access';
import { keepInLogic } from './conditionLogic';
import { formatValue, isReference, picklistLabel } from './fields';
import { t } from './i18n';
import { numberText } from './numbers';
import { describePeriod } from './periods';

/** Чем вводится значение условия. */
export type FilterInputKind = 'text' | 'number' | 'date' | 'boolean' | 'option' | 'options' | 'record' | 'none';

export interface FilterOperator {
  op: FilterOp;
  label: string;
  input: FilterInputKind;
}

/** Условие в панели фильтров; форма та же, что у `GridFilterItem`. */
export interface FilterItem {
  id?: number | string;
  field: string;
  operator: string;
  value?: unknown;
}

export interface FilterModel {
  items: FilterItem[];
  logicOperator?: 'and' | 'or';
  /** Логика по номерам строк, как её набрали; номера считают и недописанные строки. */
  expression?: string;
}

const EMPTY: FilterOperator[] = [
  { op: 'empty', label: t('is empty'), input: 'none' },
  { op: 'not_empty', label: t('is not empty'), input: 'none' },
];

const TEXT: FilterOperator[] = [
  { op: 'contains', label: t('contains'), input: 'text' },
  { op: 'not_contains', label: t('does not contain'), input: 'text' },
  { op: 'eq', label: t('equals'), input: 'text' },
  { op: 'ne', label: t('does not equal'), input: 'text' },
  { op: 'starts_with', label: t('starts with'), input: 'text' },
  { op: 'ends_with', label: t('ends with'), input: 'text' },
  ...EMPTY,
];

const NUMBER: FilterOperator[] = [
  { op: 'eq', label: '=', input: 'number' },
  { op: 'ne', label: '≠', input: 'number' },
  { op: 'gt', label: '>', input: 'number' },
  { op: 'gte', label: '≥', input: 'number' },
  { op: 'lt', label: '<', input: 'number' },
  { op: 'lte', label: '≤', input: 'number' },
  ...EMPTY,
];

/** Операции над датой; строка фильтров корзины берёт из них свои. */
export const DATE_OPERATORS: FilterOperator[] = [
  { op: 'eq', label: t('is'), input: 'date' },
  { op: 'ne', label: t('is not'), input: 'date' },
  { op: 'gt', label: t('is after'), input: 'date' },
  { op: 'gte', label: t('is on or after'), input: 'date' },
  { op: 'lt', label: t('is before'), input: 'date' },
  { op: 'lte', label: t('is on or before'), input: 'date' },
  ...EMPTY,
];

const RECORD: FilterOperator[] = [
  { op: 'eq', label: t('is'), input: 'record' },
  { op: 'ne', label: t('is not'), input: 'record' },
];

const REFERENCE: FilterOperator[] = [...RECORD, ...EMPTY];

/** Операции, которые сервер понимает для поля этого типа; первая — по умолчанию. */
const OPERATORS: Record<FieldType, FilterOperator[]> = {
  text: TEXT,
  textarea: TEXT,
  autonumber: TEXT,
  integer: NUMBER,
  decimal: NUMBER,
  date: DATE_OPERATORS,
  datetime: DATE_OPERATORS,
  checkbox: [{ op: 'eq', label: t('is'), input: 'boolean' }],
  picklist: [
    { op: 'eq', label: t('is'), input: 'option' },
    { op: 'ne', label: t('is not'), input: 'option' },
    { op: 'in', label: t('is any of'), input: 'options' },
    { op: 'not_in', label: t('is none of'), input: 'options' },
    ...EMPTY,
  ],
  multipicklist: [
    { op: 'in', label: t('includes any of'), input: 'options' },
    { op: 'not_in', label: t('includes none of'), input: 'options' },
    ...EMPTY,
  ],
  lookup: REFERENCE,
  masterdetail: REFERENCE,
  id: [],
  // Отбирают по самим атрибутам: `attr.ram`.
  attributes: [],
};

/**
 * «Я» — тот, кто смотрит список: одно общее представление показывает каждому
 * своё. Не первая: без значения она отобрала бы записи сразу при выборе колонки.
 */
const USER_REFERENCE: FilterOperator[] = [...RECORD, { op: 'me', label: t('is me'), input: 'none' }, ...EMPTY];

export function filterOperators(field: FieldMeta): FilterOperator[] {
  return isReference(field) && field.references === USER_OBJECT ? USER_REFERENCE : OPERATORS[field.type];
}

const WITHOUT_VALUE = new Set<FilterOp>(['empty', 'not_empty', 'me', 'changed', 'unchanged', 'new', 'existing', 'deleted', 'restored', 'needs_approval', 'invoiced', 'pack_used']);

/** Какие операции доступны полю: в фильтре списка — [`filterOperators`], в правилах проверки — свои. */
export type OperatorsOf = (field: FieldMeta) => FilterOperator[];

/** Готовое условие из строки панели либо `null`, если она ещё не дописана. */
export function toCondition(item: FilterItem): FilterCondition | null {
  const condition = { field: item.field, op: item.operator as FilterOp };
  if (WITHOUT_VALUE.has(condition.op)) return condition;
  let value = item.value;
  if (typeof value === 'string') value = value.trim();
  if (value === undefined || value === null || value === '') return null;
  if (Array.isArray(value)) {
    return value.length > 0 ? { ...condition, value: value.map(String) } : null;
  }
  // Период, у которого не указано число дней.
  if (typeof value === 'object') return null;
  return { ...condition, value: value as string | number | boolean };
}

/** Фильтр для сервера из модели панели: только готовые условия. */
export function toFilter(model: FilterModel, fields: FieldMeta[]): ListFilter {
  const checkboxes = new Set(fields.filter((f) => f.type === 'checkbox').map((f) => f.name));
  const ready = new Set<number>();
  const conditions = model.items.flatMap((item, index) => {
    const condition = toCondition(item);
    if (!condition) return [];
    ready.add(index + 1);
    // Список «да / нет» отдаёт строку; у операций без значения («изменилось») значения нет и у флажка.
    if (!checkboxes.has(item.field) || WITHOUT_VALUE.has(condition.op)) return [condition];
    return [{ ...condition, value: String(condition.value) === 'true' }];
  });
  if (model.expression != null && conditions.length > 0) {
    const expression = keepInLogic(model.expression, model.items.length, ready);
    // Одно условие без NOT — обычный отбор.
    return expression.trim() === '1' && conditions.length === 1 ? { conditions } : { conditions, expression };
  }
  // Связка имеет смысл только между условиями.
  return model.logicOperator === 'or' && conditions.length > 1 ? { logic: 'or', conditions } : { conditions };
}

/** Модель панели из готового фильтра. */
export function toModel(filter: ListFilter): FilterModel {
  return {
    items: filter.conditions.map((c, index) => ({ id: index + 1, field: c.field, operator: c.op, value: c.value })),
    logicOperator: filter.logic ?? 'and',
    ...(filter.expression == null ? {} : { expression: filter.expression }),
  };
}

/** Значение, с которого начинается условие: у флажка — «да», остальным его ещё предстоит ввести. */
const initialValue = (operator: FilterOperator | undefined) => (operator?.input === 'boolean' ? 'true' : undefined);

/** Условие по другому полю: операция — первая из подходящих ему, прежнее значение уже не годится. */
export function withField(item: FilterItem, field: FieldMeta, operatorsOf: OperatorsOf = filterOperators): FilterItem {
  const [first] = operatorsOf(field);
  return { ...item, field: field.name, operator: first?.op ?? '', value: initialValue(first) };
}

/** Другая операция того же поля; значение остаётся, если вводится тем же способом. */
export function withOperator(
  item: FilterItem,
  field: FieldMeta,
  op: string,
  operatorsOf: OperatorsOf = filterOperators,
): FilterItem {
  const operators = operatorsOf(field);
  const before = operators.find((o) => o.op === item.operator);
  const after = operators.find((o) => o.op === op);
  return { ...item, operator: op, value: before?.input === after?.input ? item.value : initialValue(after) };
}

const NUMBER_TEXT = /^[+-]?(\d+([.,]\d*)?|[.,]\d+)$/;

/**
 * Модель, в которой числа записаны так, как их поймёт любой, кто сравнивает:
 * с точкой. То, что числом не является, значением не считается — такое условие
 * ещё не дописано.
 */
export function withNumbers(model: FilterModel, fields: FieldMeta[]): FilterModel {
  const numeric = new Set(fields.filter((f) => f.type === 'integer' || f.type === 'decimal').map((f) => f.name));
  const items = model.items.map((item) => {
    if (!numeric.has(item.field) || typeof item.value !== 'string') return item;
    const text = item.value.trim();
    return { ...item, value: NUMBER_TEXT.test(text) ? text.replace(',', '.') : undefined };
  });
  return { ...model, items };
}

/** Id встроенного представления «все записи» в адресе страницы. */
export const ALL_VIEW_ID = 'all';

export const NO_FILTER: ListFilter = { conditions: [] };

function isCondition(value: unknown): value is FilterCondition {
  const condition = value as Partial<FilterCondition> | null;
  return typeof condition?.field === 'string' && typeof condition.op === 'string';
}

/**
 * Фильтр из параметра `filter` адреса страницы. Параметра нет — фильтр самого
 * представления, `base`; пустой или испорченный — без фильтра.
 */
export function parseFilterParam(param: string | null, base: ListFilter): ListFilter {
  if (param === null) return base;
  let parsed: Partial<ListFilter> | null;
  try {
    parsed = JSON.parse(param) as Partial<ListFilter> | null;
  } catch {
    return NO_FILTER;
  }
  if (!Array.isArray(parsed?.conditions) || !parsed.conditions.every(isCondition)) return NO_FILTER;
  const { conditions } = parsed;
  return parsed.logic === 'or' && conditions.length > 1 ? { logic: 'or', conditions } : { conditions };
}

/** Значение параметра `filter` для адреса; `null` — фильтр тот же, что у представления. */
export function filterParam(filter: ListFilter, base: ListFilter): string | null {
  if (filterKey(filter) === filterKey(base)) return null;
  return filter.conditions.length > 0 ? JSON.stringify(filter) : '';
}

/**
 * Строка для сравнения фильтров: порядок ключей в JSON базы другой, чем в нашем, а
 * порядок условий отбора не меняет (строка фильтров ставит условия ячеек первыми).
 */
export function filterKey(filter: ListFilter): string {
  return JSON.stringify([
    filter.conditions.length > 1 ? (filter.logic ?? 'and') : 'and',
    ...filter.conditions.map((c) => JSON.stringify([c.field, c.op, c.value])).sort(),
  ]);
}

/** То же для правил проверки и видимости: порядок условий и выражение по их номерам — тоже настройка. */
export function conditionsKey(filter: ListFilter): string {
  return JSON.stringify([
    filter.conditions.length > 1 ? (filter.logic ?? 'and') : 'and',
    filter.expression ?? null,
    ...filter.conditions.map((c) => [c.field, c.op, c.value]),
  ]);
}

/**
 * Адрес списка записей, отобранных по одному полю-ссылке: «View all» связанного
 * списка. Основа — все записи, а не представление по умолчанию с его отбором.
 */
export function relatedListUrl(object: string, field: string, id: string): string {
  const param = JSON.stringify({ conditions: [{ field, op: 'eq', value: id }] });
  return `/o/${object}?${new URLSearchParams({ view: ALL_VIEW_ID, filter: param })}`;
}

/** Подпись операции, которой у поля в редакторе нет: условие поставили через API, и оно действует. */
export function savedOperatorLabel(op: string): string {
  if (op === 'in') return t('is any of');
  if (op === 'not_in') return t('is none of');
  return op;
}

/** Id записей из условий по ссылкам: их названия нужны, чтобы показать условие словами. */
export function filterRecordIds(filter: ListFilter, fields: FieldMeta[]): string[] {
  const references = new Set(fields.filter(isReference).map((f) => f.name));
  return filter.conditions.flatMap((c) => (references.has(c.field) ? [c.value ?? []].flat().filter((v) => typeof v === 'string') : []));
}

const isNumeric = (field: FieldMeta) => field.type === 'integer' || field.type === 'decimal';

/** Условие словами: «Converted is No», «Industry is any of Banking, Retail». */
export function describeCondition(condition: FilterCondition, fields: FieldMeta[], names: NameMap): string {
  const field = fields.find((f) => f.name === condition.field);
  // Поле из чужого или устаревшего адреса: показываем как есть, ошибку назовёт сервер.
  if (!field) return `${condition.field} ${condition.op} ${String(condition.value ?? '')}`.trim();
  const label = filterOperators(field).find((o) => o.op === condition.op)?.label ?? condition.op;
  const { value } = condition;
  if (field.type === 'date' || field.type === 'datetime') {
    const period = describePeriod(value, condition.op === 'eq' || condition.op === 'ne');
    if (period !== null) return t('{field} {operator} {value}', { field: field.label, operator: label, value: period });
  }
  const one = (v: string | number | boolean): string => {
    if (isReference(field)) return names[String(v)]?.name ?? String(v);
    if (field.type === 'multipicklist') return picklistLabel(field, String(v));
    // Условие по дате со временем задаёт день.
    if (field.type === 'datetime') return formatValue({ ...field, type: 'date' }, v);
    // Число показывается так, как его ввели, без округления до точности поля.
    if (isNumeric(field)) return numberText(v);
    return formatValue(field, v);
  };
  const text = value === undefined ? '' : Array.isArray(value) ? value.map(one).join(isNumeric(field) ? '; ' : ', ') : one(value);
  return t('{field} {operator} {value}', { field: field.label, operator: label, value: text }).trim();
}

/**
 * Варианты для условия по пиклисту: все значения списка, в том числе
 * неактивные (они остались в старых записях), и те, что уже выбраны в фильтре.
 */
export function filterOptions(field: FieldMeta, model: FilterModel): { value: string; label: string }[] {
  const options = (field.picklist_values ?? []).map((v) => ({ value: v.value, label: v.label }));
  const chosen = model.items.filter((i) => i.field === field.name).flatMap((i) => i.value ?? []);
  for (const value of chosen.map(String)) {
    if (value !== '' && !options.some((o) => o.value === value)) options.push({ value, label: value });
  }
  return options;
}
