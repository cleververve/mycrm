import type {
  FieldAccess,
  FieldMeta,
  FieldRole,
  FieldType,
  FormulaResult,
  NewField,
  ObjectDescribe,
  RollupFunction,
} from '../api';
import { isAdminObject } from './access';
import { suggestFieldName } from './fields';
import { fieldChanges, type FieldForm } from './schema';

// Мастер нового поля (docs/field-wizard.md): черновик, проверки шагов и тело запроса. Без React и без сети.

/** Тип в мастере: сводное поле и формула — не типы хранения, но для администратора это такой же выбор. */
export type NewFieldType = FieldType | 'rollup' | 'formula';

export const NEW_FIELD_TYPES: { value: NewFieldType; label: string; hint: string }[] = [
  { value: 'text', label: 'Text', hint: 'One line, up to 255 characters.' },
  { value: 'textarea', label: 'Text area', hint: 'Several lines of text, with or without a limit.' },
  { value: 'integer', label: 'Integer', hint: 'A whole number.' },
  { value: 'decimal', label: 'Decimal', hint: 'A number with decimal places: money, percent, quantity.' },
  { value: 'checkbox', label: 'Checkbox', hint: 'Yes or no.' },
  { value: 'date', label: 'Date', hint: 'A day in the calendar.' },
  { value: 'datetime', label: 'Date and time', hint: 'A moment, shown in the time zone of the user.' },
  { value: 'picklist', label: 'Picklist', hint: 'One value from a list you define.' },
  { value: 'multipicklist', label: 'Multi-select picklist', hint: 'Several values from a list you define.' },
  { value: 'lookup', label: 'Lookup', hint: 'A link to a record of another object, or of the same one.' },
  {
    value: 'masterdetail',
    label: 'Master-detail relationship',
    hint: 'A required link to a master record: details follow its access and are deleted with it.',
  },
  {
    value: 'rollup',
    label: 'Roll-up summary',
    hint: 'Read-only: count, sum, minimum or maximum over records that refer to this one.',
  },
  {
    value: 'formula',
    label: 'Formula',
    hint: 'Read-only: calculated from other fields of the record and of the records it refers to.',
  },
];

/** Типы значения формулы. */
export const FORMULA_RESULTS: { value: FormulaResult; label: string }[] = [
  { value: 'text', label: 'Text' },
  { value: 'decimal', label: 'Number' },
  { value: 'checkbox', label: 'Checkbox' },
  { value: 'date', label: 'Date' },
  { value: 'datetime', label: 'Date and time' },
];

export const STEPS = ['Type', 'Details', 'Role access', 'Record form'] as const;

export interface FieldDraft {
  type: NewFieldType | null;
  /** Введённое API-имя; `null` — предложенное по подписи. */
  name: string | null;
  form: FieldForm;
  references: string;
  /** Дочерний объект и его связь: `объект.поле`. */
  rollupSource: string;
  rollupFunction: RollupFunction;
  rollupField: string;
  formulaResult: FormulaResult;
  /** Значения пиклиста, по одному в строке. */
  values: string;
  firstIsDefault: boolean;
  /** Уровни, которые выбрал администратор, по Id роли; остальные — `defaultAccess`. */
  access: Record<string, FieldAccess>;
  onForm: boolean;
}

export const newDraft = (): FieldDraft => ({
  type: null,
  name: null,
  form: {
    label: '',
    required: false,
    length: '',
    precision: '18',
    scale: '2',
    trackHistory: false,
    searchable: false,
    externalId: false,
  money: false,
    formula: '',
  },
  references: '',
  rollupSource: '',
  rollupFunction: 'count',
  rollupField: '',
  formulaResult: 'text',
  values: '',
  firstIsDefault: false,
  access: {},
  onForm: true,
});

const isLink = (type: NewFieldType | null) => type === 'lookup' || type === 'masterdetail';
export const isPicklist = (type: NewFieldType | null) => type === 'picklist' || type === 'multipicklist';
/** Значение считает база: вводить нечего, и менять поле не может никакая роль. */
export const isCalculated = (type: NewFieldType | null) => type === 'rollup' || type === 'formula';

/**
 * Другой тип: длина — по его умолчанию, а отметки, которых у него может не быть, снимаются. Объект за
 * ссылкой выбирают заново: lookup бывает и на свой объект, master-detail — нет.
 */
export function withType(draft: FieldDraft, type: NewFieldType): FieldDraft {
  if (type === draft.type) return draft;
  const { form } = draft;
  return {
    ...draft,
    type,
    references: '',
    form: {
      ...form,
      length: type === 'text' ? '255' : '',
      required: false,
      trackHistory: false,
      searchable: false,
      externalId: false,
      money: false,
    },
  };
}

export function apiName(draft: FieldDraft): string {
  if (draft.name !== null) return draft.name;
  const suggested = suggestFieldName(draft.form.label);
  // По соглашению схемы колонки-ссылки заканчиваются на _id.
  return isLink(draft.type) && suggested ? `${suggested}_id` : suggested;
}

/** Черновик как описание поля: по нему решают, какие свойства у поля есть, те же правила, что у готового. */
export function draftMeta(draft: FieldDraft): FieldMeta {
  const calculated = isCalculated(draft.type);
  return {
    name: apiName(draft),
    label: draft.form.label,
    // Тип сводного поля определит сервер; для свойств важно только, что оно вычисляется.
    type:
      draft.type === 'formula'
        ? draft.formulaResult
        : draft.type === null || draft.type === 'rollup'
          ? 'decimal'
          : draft.type,
    required: draft.type === 'masterdetail',
    read_only: calculated,
    system: false,
    custom: true,
    length: null,
    precision: null,
    scale: null,
    references: draft.references || null,
    controlling_field: null,
    picklist_values: null,
    dependencies: null,
    // Пустая, а не `null`: так видно, что поле — формула, и что сохранённого текста у неё ещё нет.
    formula: draft.type === 'formula' ? '' : null,
    rollup: draft.type === 'rollup' ? { object: '', relationship: '', function: draft.rollupFunction, field: null } : null,
    default_checked: null,
    track_history: false,
    searchable: false,
    external_id: false,
    money: false,
  };
}

/** Значения пиклиста из текста: без пустых строк и пробелов по краям. */
export const valueLines = (text: string): string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

/** Что не так на шаге «Details»; `null` — всё в порядке. */
export function detailsProblem(draft: FieldDraft, describe: Pick<ObjectDescribe, 'label' | 'fields'>): string | null {
  const name = apiName(draft);
  if (draft.form.label.trim() === '') return 'Enter a label.';
  if (!/^[a-z][a-z0-9_]*$/.test(name)) {
    return 'The API name starts with a lowercase letter and has only lowercase letters, digits and underscores.';
  }
  if (describe.fields.some((f) => f.name === name)) return `${describe.label} already has a field with the API name ${name}.`;
  if (isLink(draft.type) && draft.references === '') return 'Choose the object the field refers to.';
  if (draft.type === 'rollup') {
    if (draft.rollupSource === '') return 'Choose the object to summarize.';
    if (draft.rollupFunction !== 'count' && draft.rollupField === '') return 'Choose the field to summarize.';
  }
  if (isPicklist(draft.type)) {
    const values = valueLines(draft.values);
    if (values.length === 0) return 'Enter at least one value.';
    const twice = values.find((v, i) => values.indexOf(v) !== i);
    if (twice !== undefined) return `The value “${twice}” is listed twice.`;
  }
  return fieldChanges(draftMeta(draft), draft.form).problem;
}

/** Первый шаг, который не пройден: дальше него мастер не пускает. */
export function reachableStep(draft: FieldDraft, describe: Pick<ObjectDescribe, 'label' | 'fields'>): number {
  if (draft.type === null) return 0;
  return detailsProblem(draft, describe) === null ? STEPS.length - 1 : 1;
}

/** Почему права ролей на поле не настраиваются: оно открыто всегда. `null` — настраиваются. */
export function alwaysOpenReason(object: string, required: boolean): string | null {
  if (isAdminObject(object)) return 'Every user can read all fields of this object, and only administrators change them.';
  return required ? 'A required field is open to every role that works with the object.' : null;
}

export const draftOpenReason = (draft: FieldDraft, object: string): string | null =>
  alwaysOpenReason(object, draft.form.required || draft.type === 'masterdetail');

/** Уровень роли, пока администратор его не менял: всё, что роль может делать с записями. */
export function draftAccess(draft: FieldDraft, role: FieldRole): FieldAccess {
  const level = draft.access[role.id] ?? (role.edit ? 'edit' : 'read');
  return level === 'edit' && isCalculated(draft.type) ? 'read' : level;
}

/** Тело запроса. Отправляется только то, что у типа есть; скрытое от роли поле не называется. */
export function newFieldBody(draft: FieldDraft, object: string, roles: readonly FieldRole[]): NewField {
  const type = draft.type ?? 'text';
  const { form } = draft;
  const body: NewField = { name: apiName(draft), type, label: form.label.trim() };
  if (type === 'rollup') {
    const [child = '', relationship = ''] = draft.rollupSource.split('.');
    body.rollup = { object: child, relationship, function: draft.rollupFunction };
    if (draft.rollupFunction !== 'count') {
      body.rollup.field = draft.rollupField;
      // И «нет» — тоже: без ключа сервер возьмёт признак складываемого поля.
      body.money = form.money;
    }
  } else {
    const { changes } = fieldChanges(draftMeta(draft), form);
    if (changes.required) body.required = true;
    if (changes.length != null) body.length = changes.length;
    if (changes.precision !== undefined) body.precision = changes.precision;
    if (changes.scale !== undefined) body.scale = changes.scale;
    if (changes.track_history) body.track_history = true;
    if (changes.searchable) body.searchable = true;
    if (changes.external_id) body.external_id = true;
    if (changes.money) body.money = true;
    if (type === 'formula') body.formula = { expression: form.formula, result: draft.formulaResult };
  }
  if (isLink(type)) body.references = draft.references;
  if (isPicklist(type)) {
    body.values = valueLines(draft.values).map((value, i) => ({
      value,
      label: value,
      active: true,
      default: draft.firstIsDefault && i === 0,
    }));
  }
  if (draftOpenReason(draft, object) === null) {
    const levels = roles.map((r) => [r.id, draftAccess(draft, r)] as const).filter(([, level]) => level !== 'none');
    if (levels.length > 0) body.access = Object.fromEntries(levels);
  }
  if (!draft.onForm) body.on_form = false;
  return body;
}

/** На каком шаге показать отказ сервера по его `field`. */
export function stepOfError(field: string | null): number {
  if (field === 'access') return 2;
  return 1;
}

/** Правка прав готового поля: только изменённые уровни. */
export function accessChanges(
  roles: readonly FieldRole[],
  edited: Readonly<Record<string, FieldAccess>>,
): Record<string, FieldAccess> {
  return Object.fromEntries(roles.filter((r) => (edited[r.id] ?? r.access) !== r.access).map((r) => [r.id, edited[r.id]!]));
}
