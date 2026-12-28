// Доска списка (docs/board.md): чистая логика, без React и без сети.

import type { Board, FieldMeta, ObjectDescribe, RecordData } from '../api';
import { allowedPicklistValues, describeFor, detailFields, isReference, systemInfoFields, type FormValues } from './fields';
import { t } from './i18n';

/** Сколько полей помещается на карточку, кроме названия записи; больше не примет сервер. */
export const MAX_CARD_FIELDS = 10;

/** За сколько дней показывать завершённые записи. */
export const CLOSED_DAYS = [7, 14, 30, 90];
const DEFAULT_CLOSED_DAYS = 14;

/** Поля, с которых начинается карточка, если они у объекта есть. */
const USUAL_FIELDS = ['number', 'type', 'priority', 'account_id', 'amount', 'close_date', 'due_date', 'owner_id'];
/** Поля, по которым доску открывают впервые. */
const USUAL_COLUMNS = ['status', 'stage'];

/** Поля, по значениям которых можно поставить колонки. */
export const columnFields = (describe: ObjectDescribe): FieldMeta[] => detailFields(describe).filter((f) => f.type === 'picklist');

/** Поля, по которым можно поставить дорожки: другой список или пользователь. */
export const laneFields = (describe: ObjectDescribe, column: string): FieldMeta[] =>
  detailFields(describe).filter((f) => f.name !== column && (f.type === 'picklist' || (isReference(f) && f.references === 'app_user')));

/** Поля, которые можно показать на карточке. */
export const cardFields = (describe: ObjectDescribe): FieldMeta[] =>
  [...detailFields(describe), ...systemInfoFields(describe)].filter((f) => f.name !== 'name' && f.type !== 'attributes');

/** Доска, с которой объект открывают впервые; `null` — раскладывать записи не по чему. */
export function defaultBoard(describe: ObjectDescribe): Board | null {
  const columns = columnFields(describe).map((f) => f.name);
  const column = USUAL_COLUMNS.find((name) => columns.includes(name)) ?? columns[0];
  if (column === undefined) return null;
  const known = new Set(cardFields(describe).map((f) => f.name));
  return {
    column,
    lane: null,
    fields: USUAL_FIELDS.filter((name) => name !== column && known.has(name)),
    closed_days: describe.closing ? DEFAULT_CLOSED_DAYS : null,
  };
}

/** Доска без того, чего у объекта нет или что пользователю закрыто: с этим сервер отказал бы всей доске. */
export function usableBoard(board: Board | null, describe: ObjectDescribe): Board | null {
  if (board === null || !columnFields(describe).some((f) => f.name === board.column)) return null;
  const known = new Set(cardFields(describe).map((f) => f.name));
  return {
    column: board.column,
    lane: laneFields(describe, board.column).some((f) => f.name === board.lane) ? board.lane : null,
    fields: [...new Set(board.fields)].filter((name) => known.has(name)).slice(0, MAX_CARD_FIELDS),
    closed_days: describe.closing ? board.closed_days : null,
  };
}

/** Одинаковы ли две доски: порядок ключей у ответа сервера свой. */
export const boardKey = (board: Board | null): string =>
  board === null ? '' : JSON.stringify([board.column, board.lane, board.fields, board.closed_days]);

const TABLE = 'off';

/** Параметр `board` адреса; `null` — то же, что в представлении. */
export function boardParam(board: Board | null, saved: Board | null): string | null {
  if (boardKey(board) === boardKey(saved)) return null;
  return board === null ? TABLE : JSON.stringify(board);
}

/** Доска из адреса; негодный параметр — как будто его нет. */
export function parseBoardParam(text: string | null, saved: Board | null): Board | null {
  if (text === null) return saved;
  if (text === TABLE) return null;
  try {
    const { column, lane, fields, closed_days: days } = JSON.parse(text) as Record<string, unknown>;
    if (typeof column !== 'string') return saved;
    return {
      column,
      lane: typeof lane === 'string' ? lane : null,
      fields: Array.isArray(fields) ? fields.filter((name) => typeof name === 'string') : [],
      closed_days: typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= 3650 ? days : null,
    };
  } catch {
    return saved;
  }
}

/** Значение поля -> ключ колонки или дорожки; «без значения» не путается ни с каким значением. */
export const placeId = (value: string | null): string => (value === null ? 'none' : `value:${value}`);

/** Обратно к {@link placeId}. */
export const placeIdValue = (id: string): string | null => (id === 'none' ? null : id.slice('value:'.length));

export const placeValue = (record: RecordData, field: string): string | null => {
  const value = record[field];
  return typeof value === 'string' && value !== '' ? value : null;
};

/** Колонка или дорожка: что в ней и как подписана. */
export interface Place {
  value: string | null;
  label: string;
  /** Положить сюда нельзя, забрать можно. */
  inactive: boolean;
}

/** Место на каждое значение списка: выключенные и «без значения» — если с ними есть записи, прочие — всегда. */
export function picklistPlaces(field: FieldMeta, filled: (value: string | null) => boolean): Place[] {
  const places: Place[] = (field.picklist_values ?? []).map(({ value, label, active }) => ({ value, label, inactive: !active }));
  const empty: Place = { value: null, label: '', inactive: field.required };
  return [empty, ...places].filter(({ value, inactive }) => (value !== null && !inactive) || filled(value));
}

export interface Person {
  id: string;
  name: string;
}

/**
 * Дорожки людей: сначала смотрящий — даже если записей у него нет, чтобы было куда взять, — и те, кого он добавил на доску сам
 * (`added`), затем по имени.
 */
export function peoplePlaces(values: readonly (string | null)[], me: Person | null, nameOf: (id: string) => string | null, added: readonly Person[] = []): Place[] {
  const asked = added.filter(({ id }) => id !== me?.id);
  const others = [...new Set(values)].flatMap((id) => (id === null || id === me?.id || asked.some((person) => person.id === id) ? [] : [{ value: id, label: nameOf(id) ?? t('Unknown user'), inactive: false }]));
  others.sort((a, b) => a.label.localeCompare(b.label));
  return [
    ...(me ? [{ value: me.id, label: t('{name} (me)', { name: me.name }), inactive: false }] : []),
    ...asked.map(({ id, name }) => ({ value: id, label: name, inactive: false })),
    ...others,
    ...(values.includes(null) ? [{ value: null, label: '', inactive: false }] : []),
  ];
}

/** Просрочена ли незавершённая запись: у задачи — срок, у сделки — дата закрытия. */
export function isOverdue(describe: ObjectDescribe, field: FieldMeta, record: RecordData, today: string): boolean {
  const closing = describe.closing;
  if (!closing || field.type !== 'date' || (field.name !== 'due_date' && field.name !== closing.date)) return false;
  const value = record[field.name];
  return record[closing.flag] !== true && typeof value === 'string' && value < today;
}

/** Поле зависимого списка принимает только значения, доступные при значении управляющего; ссылка — любое. */
export function fitsField(describe: ObjectDescribe, field: FieldMeta, values: Record<string, unknown>, value: string | null): boolean {
  if (value === null) return !field.required;
  return isReference(field) || allowedPicklistValues(field, values as FormValues, describe.fields).some((v) => v.value === value);
}

/**
 * Перенос вместе с тем, что он делает недопустимым: зависимые списки, чьи значения не подходят к новому, очищаются, как в форме
 * записи. `cleared` — их подписи: на карточке этих полей может и не быть.
 */
export function moveChanges(describe: ObjectDescribe, record: RecordData, moved: Record<string, unknown>): { changes: Record<string, unknown>; cleared: string[] } {
  const { fields } = describeFor(describe, 'edit');
  const changes = { ...moved };
  const cleared: string[] = [];
  const names = Object.keys(moved);
  for (let name = names.shift(); name !== undefined; name = names.shift()) {
    for (const field of fields) {
      if (field.controlling_field !== name || !field.dependencies || field.read_only || field.name in changes) continue;
      const allowed = new Set(allowedPicklistValues(field, { ...record, ...changes } as FormValues, describe.fields).map((v) => v.value));
      const now = record[field.name];
      const several = Array.isArray(now);
      const kept = several ? now.filter((v) => allowed.has(v as string)) : null;
      if (several ? kept!.length === now.length : typeof now !== 'string' || now === '' || allowed.has(now)) continue;
      changes[field.name] = kept;
      cleared.push(field.label);
      names.push(field.name);
    }
  }
  return { changes, cleared };
}

/**
 * «12 records completed more than 14 days ago are hidden»; `null` — скрытых нет. У сделки срок идёт по Close Date, а она бывает и
 * не днём закрытия: тогда названо поле.
 */
export function hiddenText(older: number, days: number | null, dateLabel: string | null = null): string | null {
  if (older === 0 || days === null) return null;
  return dateLabel === null
    ? t('{count, plural, one {# record completed more than {days} days ago is hidden.} other {# records completed more than {days} days ago are hidden.}}', { count: older, days })
    : t('{count, plural, one {# record closed with {field} more than {days} days ago is hidden.} other {# records closed with {field} more than {days} days ago are hidden.}}', {
        count: older,
        field: dateLabel,
        days,
      });
}
