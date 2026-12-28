// Протокол адаптера телефонии, версия 1 (docs/softphone.md). Им же заговорит страница провайдера во фрейме, поэтому сообщения адаптера
// читает `readMessage`, а не вера в типы.

export const VERSION = 1;

const DIRECTIONS = ['inbound', 'outbound', 'internal'] as const;
const STATES = ['ringing', 'active', 'held', 'ended'] as const;
const REASONS = ['completed', 'missed', 'declined', 'no_answer', 'failed'] as const;
const ABILITIES = ['hold', 'mute', 'dtmf', 'transfer'] as const;

export type CallDirection = (typeof DIRECTIONS)[number];
export type CallState = (typeof STATES)[number];
export type EndReason = (typeof REASONS)[number];
/** Что адаптер умеет сверх «ответить» и «положить трубку». */
export type Ability = (typeof ABILITIES)[number];

/** Звонок целиком, каким его сейчас знает телефония: повторный снимок ничего не меняет, пропущенный исправляет следующий. */
export interface CallSnapshot {
  /** Ключ звонка у адаптера: не меняется, пока звонок жив. */
  key: string;
  direction: CallDirection;
  /** Номера, как их знает телефония. */
  from: string;
  to: string;
  state: CallState;
  /** Времена — ISO 8601, по часам адаптера. */
  startedAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  muted: boolean;
  /** Чем кончился; есть у `ended`. */
  reason: EndReason | null;
}

export type CallCommand = 'answer' | 'decline' | 'hangup' | 'hold' | 'unhold' | 'mute' | 'unmute';

/** CRM → адаптер. */
export type ToAdapter =
  | { type: 'init'; version: typeof VERSION; user: { name: string }; language: string }
  | { type: 'dial'; number: string }
  | { type: CallCommand; key: string }
  | { type: 'dtmf'; key: string; digits: string }
  | { type: 'transfer'; key: string; number: string };

/** Адаптер → CRM. */
export type FromAdapter =
  | { type: 'ready'; version: typeof VERSION; can: Ability[] }
  | { type: 'call'; call: CallSnapshot }
  | { type: 'error'; message: string };

/** Посредник между CRM и телефонией. */
export interface Adapter {
  send(message: ToAdapter): void;
  /** Возвращает отписку. */
  listen(handler: (message: unknown) => void): () => void;
  close(): void;
}

/** Ключ вместе с именем канала должен уместиться в Call Key (200 знаков), номер — в поле номера (40). */
const MAX_KEY = 150;
const MAX_NUMBER = 40;
const MAX_MESSAGE = 300;

const oneOf = <T extends string>(all: readonly T[], value: unknown): T | null => all.find((known) => known === value) ?? null;

/** Время уходит в запись приведённым: адаптер мог прислать его без пояса или вовсе не временем. */
function time(value: unknown): string | null {
  const ms = typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** Длиннее поля — не номер, а адрес телефонии: с ним запись не сохранилась бы вовсе. */
const number = (value: unknown): string => (typeof value === 'string' && value.length <= MAX_NUMBER ? value : '');

function readCall(raw: unknown, now: Date): CallSnapshot | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { key, direction, from, to, state, startedAt, answeredAt, endedAt, muted, reason } = raw as Record<string, unknown>;
  const [side, stage, started] = [oneOf(DIRECTIONS, direction), oneOf(STATES, state), time(startedAt)];
  if (typeof key !== 'string' || key === '' || key.length > MAX_KEY || side === null || stage === null || started === null) return null;
  return {
    key,
    direction: side,
    from: number(from),
    to: number(to),
    state: stage,
    startedAt: started,
    answeredAt: time(answeredAt),
    // Конец без времени кончился, когда о нём узнали: иначе разговор считался бы до сих пор.
    endedAt: time(endedAt) ?? (stage === 'ended' ? now.toISOString() : null),
    muted: muted === true,
    reason: oneOf(REASONS, reason),
  };
}

/**
 * Сообщение адаптера; `null` — незнакомое или испорченное, его пропускают: так протокол растёт без поломок. `now` — когда оно пришло.
 */
export function readMessage(raw: unknown, now: Date = new Date()): FromAdapter | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { type, version, can, call, message } = raw as Record<string, unknown>;
  switch (type) {
    case 'ready':
      return version === VERSION ? { type, version, can: Array.isArray(can) ? ABILITIES.filter((ability) => can.includes(ability)) : [] } : null;
    case 'call': {
      const snapshot = readCall(call, now);
      return snapshot && { type, call: snapshot };
    }
    case 'error':
      return typeof message === 'string' && message !== '' ? { type, message: message.slice(0, MAX_MESSAGE) } : null;
    default:
      return null;
  }
}
