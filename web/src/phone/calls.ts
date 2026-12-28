// Звонки панели Phone (docs/softphone.md): что из сообщений адаптера следует для экрана и для записей Phone Call. Без React и сети.
import type { ListFilter, ObjectDescribe, PhoneMatch, RecordData } from '../api';
import { describeFor } from '../lib/fields';
import type { Ability, CallSnapshot, FromAdapter } from './protocol';

export const CALL_OBJECT = 'voice_call';
/** Поле-ключ звонка: по нему все сохранения попадают в одну запись. */
export const CALL_KEY = 'call_key';

/** С кем звонок, когда это известно до сервера: номер набрали с карточки этой записи. */
export type CallLink = Partial<Record<'contact_id' | 'lead_id' | 'account_id', string>>;

/** Заметки и итог — всё, что в записи звонка пишет человек. */
export interface CallNotes {
  description: string;
  outcome: string;
}

/** Кому принадлежит номер собеседника; `null` — ещё ищем, `failed` — узнать не удалось. */
export type Callers = { matches: PhoneMatch[]; more: boolean } | 'failed' | null;

export const isLive = (call: CallSnapshot): boolean => call.state !== 'ended';
/** Звонят нам, и решать нам. Внутренний звонит так же: кто из двоих мы, снимок не говорит. */
export const isIncoming = (call: CallSnapshot): boolean => call.state === 'ringing' && call.direction !== 'outbound';

/** Номер на другом конце. */
export const otherNumber = (call: CallSnapshot): string => (call.direction === 'outbound' ? call.to : call.from);

export interface AdapterState {
  /** Адаптер ответил на `init`. */
  ready: boolean;
  can: readonly Ability[];
  /** Звонки по порядку появления. */
  calls: readonly CallSnapshot[];
}

export const SILENT: AdapterState = { ready: false, can: [], calls: [] };

const same = (a: CallSnapshot, b: CallSnapshot) => (Object.keys(a) as (keyof CallSnapshot)[]).every((name) => a[name] === b[name]);

/** Состояние после сообщения; ничего нового — то же самое, не копия. */
export function receive(state: AdapterState, message: FromAdapter): AdapterState {
  if (message.type === 'ready') return { ...state, ready: true, can: message.can };
  if (message.type !== 'call') return state;
  const { call } = message;
  const known = state.calls.find((c) => c.key === call.key);
  if (!known) return { ...state, calls: [...state.calls, call] };
  // Конец — последнее, что бывает у звонка: опоздавший снимок его не оживляет.
  if (!isLive(known) || same(known, call)) return state;
  return { ...state, calls: state.calls.map((c) => (c === known ? call : c)) };
}

/** Ключ записи: у двух каналов ключи адаптеров могут совпасть. */
export const recordKey = (channel: string, call: string): string => `${channel}:${call}`;

function status(call: CallSnapshot): string {
  if (call.state === 'ringing') return 'Ringing';
  if (call.state !== 'ended') return 'In Progress';
  switch (call.reason) {
    case 'completed':
      return 'Completed';
    case 'missed':
    case 'declined':
      return 'Missed';
    case 'no_answer':
      return 'No Answer';
    case 'failed':
      return 'Failed';
    // Адаптер причину не назвал: разговор был — значит, состоялся.
    case null:
      return call.answeredAt === null ? 'Failed' : 'Completed';
  }
}

const DIRECTION = { inbound: 'Inbound', outbound: 'Outbound', internal: 'Internal' } as const;

/**
 * Запись звонка целиком — всё, что о нём известно: потерянное сохранение исправит следующее. Чего телефония не назвала, того нет и
 * здесь: пустое стёрло бы то, что дописал её сервер.
 */
export function callBody(call: CallSnapshot, channelLabel: string): Record<string, string> {
  return {
    direction: DIRECTION[call.direction],
    status: status(call),
    ...(call.from !== '' && { from_number: call.from }),
    ...(call.to !== '' && { to_number: call.to }),
    started_at: call.startedAt,
    ...(call.answeredAt !== null && { answered_at: call.answeredAt }),
    ...(call.endedAt !== null && { ended_at: call.endedAt }),
    channel: channelLabel,
  };
}

/**
 * Тело сохранения без полей, которые роль сотрудника не даёт писать или вовсе скрывает: из-за одного такого поля сервер отказал
 * бы всему сохранению, и звонок остался бы без записи.
 */
export function permitted<T>(body: Record<string, T>, describe: ObjectDescribe, saving: 'create' | 'edit'): Record<string, T> {
  const open = new Set(describeFor(describe, saving).fields.filter((field) => !field.read_only).map((field) => field.name));
  return Object.fromEntries(Object.entries(body).filter(([name]) => open.has(name)));
}

/** Правка записи: только изменённое из заметок и итога; менять нечего — `null`. */
export function notesBody(saved: CallNotes, now: CallNotes): Record<string, string | null> | null {
  const changed = (['description', 'outcome'] as const).filter((name) => saved[name] !== now[name]);
  return changed.length === 0 ? null : Object.fromEntries(changed.map((name) => [name, now[name].trim() === '' ? null : now[name]]));
}

const tail = (number: string) => number.replace(/\D/g, '').replace(/^0+/, '').slice(-10);

/** Один ли это номер: телефония могла дописать к набранному код страны. */
export function sameNumber(a: string, b: string): boolean {
  const [short, long] = [tail(a), tail(b)].sort((x, y) => x.length - y.length);
  return short === long || (short!.length >= 7 && long!.endsWith(short!));
}

/** Связь звонка, который начинают с карточки записи; собственный номер есть только у этих трёх. */
export function linkOf(object: string, record: RecordData, sees: (id: string) => boolean): CallLink | undefined {
  if (object === 'lead') return { lead_id: record.id };
  if (object === 'account') return { account_id: record.id };
  if (object !== 'contact') return undefined;
  const account = record.account_id;
  // Клиента, скрытого от сотрудника, сервер в звонок поставить не даст.
  return { contact_id: record.id, ...(typeof account === 'string' && sees(account) && { account_id: account }) };
}

/** Незакрытые звонки канала этого сотрудника. */
export const openCallsFilter = (channel: string): ListFilter => ({
  conditions: [
    { field: 'owner_id', op: 'me' },
    { field: 'status', op: 'in', value: ['Ringing', 'In Progress'] },
    { field: CALL_KEY, op: 'starts_with', value: recordKey(channel, '') },
  ],
});

/**
 * Чем закрыть незакрытую запись, звонок которой оборвался вместе со вкладкой; `null` — звонок жив: `alive` — ключи записей, о
 * которых знает эта страница или другая вкладка. `left` — когда вкладка ушла; не знаем (браузер упал, звонок вели в другом) — конец
 * ставится по последнему сохранению записи: «сейчас» приписало бы разговору часы до следующего открытия CRM.
 */
export function orphanBody(record: RecordData, alive: ReadonlySet<string>, left: string | undefined): Record<string, string> | null {
  if (alive.has(String(record[CALL_KEY]))) return null;
  // Не раньше начала и ответа: часы страницы и сервера могут расходиться, а такой конец сервер отвергнет.
  const times = [left ?? record.last_modified_date, record.answered_at, record.started_at].map((time) => Date.parse(String(time)));
  const end = Math.max(...times.filter((time) => !Number.isNaN(time)));
  return { status: record.status === 'In Progress' ? 'Completed' : 'Failed', ...(Number.isFinite(end) && { ended_at: new Date(end).toISOString() }) };
}

/**
 * Сколько говорят или говорили, в секундах; без ответа разговора не было. У кончившегося звонка — как Duration в его записи: начатая
 * секунда считается целой.
 */
export function talkSeconds(call: CallSnapshot, now: Date): number | null {
  if (call.answeredAt === null) return null;
  const from = Date.parse(call.answeredAt);
  const seconds = call.endedAt === null ? Math.floor((now.getTime() - from) / 1000) : Math.ceil((Date.parse(call.endedAt) - from) / 1000);
  return Math.max(0, seconds);
}

/** «02:14», а с часа — «1:02:14». */
export function clock(seconds: number): string {
  const two = (n: number) => String(n).padStart(2, '0');
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  return `${hours > 0 ? `${hours}:` : ''}${two(minutes)}:${two(seconds % 60)}`;
}
