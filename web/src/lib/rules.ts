// Правила проверки (MC-6, docs/validation-rules.md): условия в редакторе и
// показ нескольких ошибок сохранения на форме записи.

import { ApiError, type FieldMeta, type ObjectDescribe, type ObjectInfo, type ValidationRuleInput } from '../api';
import { availableListFields, editableFields } from './fields';
import { conditionsKey, filterOperators, type FilterOperator } from './filters';
import { t } from './i18n';
import { relatedFields } from './relatedFields';

/** На месте id в адресе страницы правила, которого ещё нет. */
export const NEW_RULE = 'new';

/** Имя записи в условиях правила: `{"field": "$record", "op": "new"}`. */
export const RECORD_FIELD = '$record';

/** «Поле» Record в редакторе условий: создаётся запись или правится. */
export const RECORD_META: FieldMeta = {
  name: RECORD_FIELD,
  label: t('Record'),
  type: 'id',
  required: false,
  read_only: true,
  system: true,
  custom: false,
  length: null,
  precision: null,
  scale: null,
  references: null,
  controlling_field: null,
  picklist_values: null,
  dependencies: null,
  rollup: null,
  formula: null,
  default_checked: null,
  track_history: false,
  searchable: false,
  external_id: false,
  money: false,
  text_format: null,
};

const RECORD_OPERATORS: FilterOperator[] = [
  { op: 'new', label: t('is being created'), input: 'none' },
  { op: 'existing', label: t('is being edited'), input: 'none' },
  { op: 'deleted', label: t('is being deleted'), input: 'none' },
  { op: 'restored', label: t('is being restored'), input: 'none' },
];

const NEEDS_APPROVAL: FilterOperator = { op: 'needs_approval', label: t('needs approval'), input: 'none' };

const ORDER_BILLING: FilterOperator[] = [
  { op: 'invoiced', label: t('has invoiced one-time items'), input: 'none' },
  { op: 'pack_used', label: t('has a used prepaid pack'), input: 'none' },
];

const CHANGE_OPERATORS: FilterOperator[] = [
  { op: 'changed', label: t('changed'), input: 'none' },
  { op: 'unchanged', label: t('did not change'), input: 'none' },
];

/** Операции условия правила; `approvals` — записи объекта согласуют (docs/approvals.md); о счетах спрашивают только у заказа. */
export function ruleOperatorsOf(describe: ObjectDescribe): (field: FieldMeta) => FilterOperator[] {
  const record = [...RECORD_OPERATORS, ...(describe.approvals ? [NEEDS_APPROVAL] : []), ...(describe.name === 'sales_order' ? ORDER_BILLING : [])];
  return (field) => (field.name === RECORD_FIELD ? record : ruleOperators(field));
}

/** Операции условия правила: как в фильтре, а у полей самой записи — ещё и «изменилось». */
export function ruleOperators(field: FieldMeta): FilterOperator[] {
  if (field.name === RECORD_FIELD) return RECORD_OPERATORS;
  const operators = filterOperators(field);
  // Прежнее значение бывает только у полей самой записи, не у связанной.
  if (field.name.includes('.') || operators.length === 0) return operators;
  return [...operators, ...CHANGE_OPERATORS];
}

/** Поля для условий: запись, её поля и поля связанных записей — те же, что в фильтре списка. */
export function ruleFields(describe: ObjectDescribe, objects: ObjectInfo[], describes: ObjectDescribe[]): FieldMeta[] {
  return [RECORD_META, ...availableListFields(describe), ...relatedFields(describe, objects, describes)];
}

/** Поля, у которых можно показать сообщение: те, что пользователь может исправить. */
export function errorFields(describe: ObjectDescribe): FieldMeta[] {
  return editableFields(describe);
}

/** Где правило показывает сообщение — словами. */
export function ruleLocation(rule: Pick<ValidationRuleInput, 'error_field'>, describe: ObjectDescribe): string {
  if (rule.error_field === null) return t('Top of the form');
  return describe.fields.find((f) => f.name === rule.error_field)?.label ?? rule.error_field;
}

export function newRule(): ValidationRuleInput {
  return { label: '', active: true, description: '', condition: { conditions: [] }, message: '', error_field: null };
}

/** Отличается ли черновик от сохранённого правила (или от пустого нового). */
export function isRuleChanged(draft: ValidationRuleInput, saved: ValidationRuleInput | null): boolean {
  const from = saved ?? newRule();
  return (
    draft.label.trim() !== from.label ||
    draft.active !== from.active ||
    draft.description.trim() !== from.description ||
    draft.message.trim() !== from.message ||
    draft.error_field !== from.error_field ||
    // Порядок ключей в JSON из базы другой, чем у нас.
    conditionsKey(draft.condition) !== conditionsKey(from.condition)
  );
}

/** Ошибки сохранения формы: какие показать у полей и что — над формой. */
export interface FormErrors {
  /** Поле → сообщение у него. */
  byField: Map<string, string>;
  /** Над формой: ошибка без поля или с полем, которого не видно; `null` — нечего. */
  banner: Error | string | null;
  /** Все поля с ошибками, видные и нет: по ним отмечаются вкладки. */
  fields: string[];
}

/**
 * Раскладывает ошибку сохранения по форме. Несколько ошибок (сработали правила
 * проверки) — каждая у своего поля, если оно на экране; остальные — над формой,
 * с названием поля, чтобы было понятно, о чём речь.
 */
export function formErrors(
  error: Error | null,
  shown: ReadonlySet<string>,
  labelOf: (name: string) => string,
): FormErrors {
  const byField = new Map<string, string>();
  if (!error) return { byField, banner: null, fields: [] };
  if (!(error instanceof ApiError)) return { byField, banner: error, fields: [] };
  if (error.errors.length === 0) {
    const field = error.field;
    if (field === null) return { byField, banner: error, fields: [] };
    if (!shown.has(field)) return { byField, banner: error, fields: [field] };
    byField.set(field, error.code === 'required_field' ? t('This field is required') : error.message);
    return { byField, banner: null, fields: [field] };
  }
  const above: string[] = [];
  const fields: string[] = [];
  for (const { message, field } of error.errors) {
    if (field === null) {
      above.push(message);
      continue;
    }
    if (!fields.includes(field)) fields.push(field);
    if (!shown.has(field)) {
      above.push(`${labelOf(field)}: ${message}`);
      continue;
    }
    const before = byField.get(field);
    byField.set(field, before === undefined ? message : `${before} ${message}`);
  }
  return { byField, banner: above.length > 0 ? above.join('\n') : null, fields };
}

/** Ошибка без того, что относилось к полю `name`: его исправляют. `null` — ничего не осталось. */
export function withoutFieldError(error: Error | null, name: string): Error | null {
  if (!(error instanceof ApiError)) return error;
  if (error.errors.length === 0) return error.field === name ? null : error;
  const rest = error.errors.filter((e) => e.field !== name);
  if (rest.length === error.errors.length) return error;
  if (rest.length === 0) return null;
  return new ApiError(
    error.status,
    error.code,
    rest.map((e) => e.message).join('; '),
    rest[0]?.field ?? null,
    rest,
  );
}
