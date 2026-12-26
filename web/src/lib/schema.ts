// Правка и удаление полей и объектов в менеджере объектов: что можно менять,
// что уйдёт на сервер и чем обернётся удаление. Без React и без сети.

import type {
  FieldChanges,
  FieldMeta,
  FieldUsage,
  ObjectChanges,
  ObjectInfo,
  ObjectUsage,
} from '../api';
import { MAX_TRACKED_FIELDS, canTrackHistory, trackedCount } from './history';
import { alwaysSearched, canSearch } from './search';

/**
 * Что у поля разрешено менять кроме подписи. Те же правила — в `crm.alter_field`,
 * `crm.drop_field`, `crm.set_field_history`, `crm.set_field_searchable` и
 * `crm.set_field_external_id`.
 */
export interface FieldAbilities {
  required: boolean;
  length: boolean;
  digits: boolean;
  /** Текст формулы, а у числа — и знаки после запятой. */
  formula: boolean;
  remove: boolean;
  /** Флажок «Track history»: есть у поля, значение которого вводят, в том числе стандартного и системного. */
  history: boolean;
  /** Флажок «Searchable»: есть у полей text и textarea, кроме системных, в том числе у стандартных. */
  search: boolean;
  /** Флажок «External ID»: есть у полей text и integer, которые вводят, в том числе у стандартных. */
  externalId: boolean;
  /** Флажок «Money»: есть у своих чисел, в том числе вычисляемых. */
  money: boolean;
  /** Почему остальное закрыто; `null` — поле своё и обычное. */
  note: string | null;
}

/** Поле владельца записи: без него нет закрытого доступа, и пустым оно не бывает. */
export function isOwnerField(field: FieldMeta): boolean {
  return field.name === 'owner_id' && field.references === 'app_user';
}

/**
 * Может ли поле быть своим ключом записи (External ID, docs/import-by-key.md): текст
 * или целое, которое вводят, — не Name, не системное, не сводное и не только для
 * чтения. Те же правила — в `crm.set_field_external_id`.
 */
export function canBeExternalId(field: FieldMeta): boolean {
  return (
    (field.type === 'text' || field.type === 'integer') &&
    !field.system &&
    !field.read_only &&
    !field.rollup &&
    field.name !== 'name'
  );
}

export function fieldAbilities(field: FieldMeta): FieldAbilities {
  const history = canTrackHistory(field);
  const search = canSearch(field);
  const externalId = canBeExternalId(field);
  const money = field.custom && !field.system && (field.type === 'integer' || field.type === 'decimal') && field.rollup?.function !== 'count';
  const locked = (remove: boolean, note: string): FieldAbilities => ({
    required: false,
    length: false,
    digits: false,
    formula: false,
    remove,
    history,
    search,
    externalId,
    money,
    note,
  });
  const what = `its ${listed([
    'label',
    ...(history ? ['history tracking'] : []),
    ...(search ? ['search'] : []),
    ...(externalId ? ['external ID'] : []),
  ])}`;
  if (field.system) return locked(false, `A system field: only ${what} can be changed.`);
  if (!field.custom) return locked(false, `A standard field: ${what} can be changed, and it cannot be deleted.`);
  if (field.rollup) return locked(true, `A roll-up summary field is calculated, so only its label${money ? ' and whether it is money' : ''} can be changed.`);
  if (field.formula !== null) {
    return { ...locked(true, 'Calculated when a record is read. Nobody can edit the value.'), formula: true };
  }
  return {
    required: field.type !== 'checkbox' && field.type !== 'masterdetail' && !isOwnerField(field),
    length: field.type === 'text' || field.type === 'textarea',
    digits: field.type === 'decimal',
    formula: false,
    remove: true,
    history,
    search,
    externalId,
    money,
    note:
      field.type === 'masterdetail'
        ? 'A master-detail field is always required.'
        : isOwnerField(field)
          ? 'A record always has an owner, so the field stays required.'
          : null,
  };
}

/**
 * Флажок «Track history» поля, которое можно отслеживать: подсказка со счётом
 * отмеченных полей объекта и, когда отмечено уже предельное число, а это поле нет, —
 * почему флажок недоступен.
 */
export function historyTracking(field: FieldMeta, fields: readonly FieldMeta[]): { hint: string; blocked: string | null } {
  const count = trackedCount(fields);
  return {
    hint: `${count} of ${MAX_TRACKED_FIELDS} fields track history`,
    blocked:
      !field.track_history && count >= MAX_TRACKED_FIELDS
        ? `At most ${MAX_TRACKED_FIELDS} fields of an object can track history: switch it off for another field first.`
        : null,
  };
}

/**
 * Флажок «Searchable» в мастере и на странице поля: `null` — его нет; `locked` — отмечен и
 * не меняется (Name ищется всегда); `hint` — подсказка под ним.
 */
export function searchOption(field: FieldMeta): { locked: boolean; hint: string } | null {
  if (alwaysSearched(field)) return { locked: true, hint: 'Name is always searched.' };
  if (!canSearch(field)) return null;
  return { locked: false, hint: 'Global search in the header finds records by this field too.' };
}

/** Подсказка флажка «External ID» в мастере и на странице поля. */
export const EXTERNAL_ID_HINT =
  'Unique, case-insensitive. Import can find records by it, and lookups can refer to records by it.';

/** Подсказка флажка «Money». */
export const MONEY_HINT =
  'An amount in the currency of the record, or in the company currency if the record has none. Reports convert it into the currency of the person who looks at them; a roll-up summary converts the amounts it adds up.';

/** Состояние формы правки поля: числа — текстом, как их вводят. */
export interface FieldForm {
  label: string;
  required: boolean;
  length: string;
  precision: string;
  scale: string;
  trackHistory: boolean;
  searchable: boolean;
  externalId: boolean;
  money: boolean;
  /** Текст формулы; у остальных полей пусто. */
  formula: string;
}

export function fieldForm(field: FieldMeta): FieldForm {
  return {
    label: field.label,
    required: field.required,
    trackHistory: field.track_history,
    searchable: field.searchable,
    externalId: field.external_id,
    money: field.money,
    formula: field.formula ?? '',
    length: field.length === null ? '' : String(field.length),
    precision: field.precision === null ? '' : String(field.precision),
    scale: field.scale === null ? '' : String(field.scale),
  };
}

/** Целое из текста формы; `null` — не целое. */
function wholeNumber(text: string): number | null {
  const trimmed = text.trim();
  return /^\d{1,9}$/.test(trimmed) ? Number(trimmed) : null;
}

/**
 * Что отправить серверу: только отличия от поля. `problem` — что в форме не
 * так; с ней отправлять нечего.
 */
export function fieldChanges(field: FieldMeta, form: FieldForm): { changes: FieldChanges; problem: string | null } {
  const abilities = fieldAbilities(field);
  const changes: FieldChanges = {};
  const fail = (problem: string) => ({ changes: {}, problem });

  const label = form.label.trim();
  if (label === '') return fail('Enter a label.');
  if (label !== field.label) changes.label = label;

  if (abilities.required && form.required !== field.required) changes.required = form.required;
  if (abilities.history && form.trackHistory !== field.track_history) changes.track_history = form.trackHistory;
  if (abilities.search && form.searchable !== field.searchable) changes.searchable = form.searchable;
  if (abilities.externalId && form.externalId !== field.external_id) changes.external_id = form.externalId;
  if (abilities.money && form.money !== field.money) changes.money = form.money;

  if (abilities.length) {
    const blank = form.length.trim() === '';
    const length = wholeNumber(form.length);
    if (blank && field.type === 'text') return fail('Enter a max length from 1 to 255.');
    if (!blank && (length === null || length < 1)) return fail('Max length must be a whole number, 1 or more.');
    if (field.type === 'text' && length !== null && length > 255) {
      return fail('A text field holds up to 255 characters; use a text area for longer text.');
    }
    if (length !== field.length) changes.length = length;
  }

  if (abilities.formula) {
    if (form.formula.trim() === '') return fail('Enter a formula.');
    if (form.formula !== field.formula) changes.formula = form.formula;
    if (field.type === 'decimal') {
      const scale = wholeNumber(form.scale);
      if (scale === null || scale > 18) return fail('Decimal places must be from 0 to 18.');
      if (scale !== field.scale) changes.scale = scale;
    }
  }

  if (abilities.digits) {
    const precision = wholeNumber(form.precision);
    const scale = wholeNumber(form.scale);
    if (precision === null || precision < 1 || precision > 38) return fail('Total digits must be from 1 to 38.');
    if (scale === null || scale > precision) return fail('Decimal places must be from 0 to the total digits.');
    if (precision !== field.precision) changes.precision = precision;
    if (scale !== field.scale) changes.scale = scale;
  }
  return { changes, problem: null };
}

/** Состояние формы правки объекта. */
export interface ObjectForm {
  label: string;
  /** Не используется, если записи объекта называют вручную. */
  nameFormat: string;
}

export function objectForm(object: ObjectInfo): ObjectForm {
  return { label: object.label, nameFormat: object.name_format ?? '' };
}

export function objectChanges(object: ObjectInfo, form: ObjectForm): { changes: ObjectChanges; problem: string | null } {
  const changes: ObjectChanges = {};
  const label = form.label.trim();
  if (label === '') return { changes, problem: 'Enter a label.' };
  if (label !== object.label) changes.label = label;
  if (object.name_format !== null && form.nameFormat !== object.name_format) {
    if (!/\{0+\}/.test(form.nameFormat)) {
      return { changes: {}, problem: 'The name format needs a place for the number, such as {0000}.' };
    }
    changes.name_format = form.nameFormat;
  }
  return { changes, problem: null };
}

/** Адреса страницы поля. Мастер — рядом, а не `fields/new`: поле может называться `new`. */
export const fieldPath = (object: string, field: string) => `/setup/${object}/fields/${field}`;

/** Есть ли что отправлять. */
export function hasChanges(changes: FieldChanges | ObjectChanges): boolean {
  return Object.keys(changes).length > 0;
}

/** «1 record», «3 records». */
export function counted(count: number, noun: string): string {
  return `${count} ${count === 1 ? noun : `${noun}s`}`;
}

/** «a», «a and b», «a, b and c». */
function listed(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** Чем обернётся удаление поля: по строке на каждое последствие. Триггеры показываются отдельно. */
export function fieldRemovalEffects(field: FieldMeta, objectLabel: string, usage: FieldUsage): string[] {
  const effects: string[] = [];
  if (usage.records === null) {
    effects.push('The field is calculated, so no entered data is lost.');
  } else if (usage.records === 0) {
    effects.push('No record has a value in this field.');
  } else {
    effects.push(
      `The values in ${counted(usage.records, 'record')} are deleted for good: fields have no recycle bin.`,
    );
  }
  if (field.type === 'masterdetail') {
    effects.push(
      `${objectLabel} records stop following their master record: they are no longer deleted with it, and access to them is set on its own.`,
    );
  }
  if (usage.layout?.placed || (usage.layout?.conditions ?? 0) > 0) {
    const conditions = usage.layout?.conditions ?? 0;
    const parts = [
      ...(usage.layout?.placed ? ['the field itself'] : []),
      ...(conditions > 0
        ? [`${counted(conditions, 'visibility condition')} that ${conditions === 1 ? 'uses' : 'use'} it`]
        : []),
    ];
    effects.push(`The record form loses ${listed(parts)}.`);
  }
  for (const view of usage.views) {
    const parts = [
      ...(view.filter ? ['its conditions on this field'] : []),
      ...(view.sort ? ['its sort order'] : []),
      ...(view.columns ? ['the column'] : []),
      ...(view.board ? ['this field of its board'] : []),
    ];
    effects.push(`List view “${view.label}” of ${view.object_label} loses ${listed(parts)}.`);
  }
  if (usage.personal_views > 0) {
    effects.push(
      `${counted(usage.personal_views, 'personal list view')} ${usage.personal_views === 1 ? 'loses' : 'lose'} it the same way.`,
    );
  }
  for (const list of usage.related_lists) {
    const parts = [...(list.columns ? ['the column'] : []), ...(list.sort ? ['its sort order'] : [])];
    effects.push(`The ${objectLabel} related list on the ${list.object_label} record form loses ${listed(parts)}.`);
  }
  return effects;
}

/** Чем обернётся удаление объекта. */
export function objectRemovalEffects(usage: ObjectUsage): string[] {
  const effects: string[] = [];
  const total = usage.records + usage.deleted_records;
  if (total === 0) {
    effects.push('The object has no records.');
  } else {
    const binned = usage.deleted_records > 0 ? `, ${usage.deleted_records} of them in the recycle bin,` : '';
    effects.push(
      `${counted(total, 'record')}${binned} ${total === 1 ? 'is' : 'are'} deleted for good and cannot be restored.`,
    );
  }
  const parts = [
    ...(usage.fields > 0 ? [counted(usage.fields, 'field')] : []),
    ...(usage.layout ? ['the record form'] : []),
    ...(usage.views > 0 ? [counted(usage.views, 'list view')] : []),
    ...(usage.triggers > 0 ? [counted(usage.triggers, 'trigger')] : []),
    ...(usage.flows > 0 ? [`${counted(usage.flows, 'flow')} with the waiting deliveries`] : []),
    ...(usage.roles > 0 ? [`permissions in ${counted(usage.roles, 'role')}`] : []),
  ];
  if (parts.length > 0) effects.push(`Deleted with it: ${listed(parts)}.`);
  return effects;
}
