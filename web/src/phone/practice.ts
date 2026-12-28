// Учебный софтфон (docs/softphone.md): адаптер без телефонии, звука и таймеров. Другую сторону играют методы `Partner`.
import type { Ability, Adapter, CallCommand, CallSnapshot, EndReason, FromAdapter, ToAdapter } from './protocol';

/** Другая сторона разговора: в учебном софтфоне её играет сам сотрудник. */
export interface Partner {
  /** Звонит нам с этого номера. */
  ring(number: string): void;
  /** Ответила на наш звонок. */
  answers(key: string): void;
  /** Не взяла трубку. */
  ignores(key: string): void;
  /** Положила трубку; не дождалась ответа — звонок пропущен. */
  hangsUp(key: string): void;
}

export interface PracticePhone extends Adapter {
  partner: Partner;
}

const CAN: Ability[] = ['hold', 'mute'];

/** Ключ, которого не было и не будет. Не `randomUUID`: его нет у страницы, открытой по HTTP. */
const freshKey = () => [...crypto.getRandomValues(new Uint8Array(12))].map((byte) => byte.toString(16).padStart(2, '0')).join('');

export function practicePhone(now: () => Date = () => new Date(), newKey: () => string = freshKey): PracticePhone {
  const calls = new Map<string, CallSnapshot>();
  const handlers = new Set<(message: unknown) => void>();
  const tell = (message: FromAdapter) => handlers.forEach((handler) => handler(message));
  const time = () => now().toISOString();

  const put = (call: CallSnapshot) => {
    if (call.state === 'ended') calls.delete(call.key);
    else calls.set(call.key, call);
    tell({ type: 'call', call });
  };
  const end = (call: CallSnapshot, reason: EndReason) => put({ ...call, state: 'ended', endedAt: time(), reason });
  /** Говорят с одним: прежний разговор ждёт. */
  const holdOthers = (key: string) => {
    for (const call of [...calls.values()]) if (call.key !== key && call.state === 'active') put({ ...call, state: 'held' });
  };
  const talk = (call: CallSnapshot) => {
    holdOthers(call.key);
    put({ ...call, state: 'active', answeredAt: call.answeredAt ?? time() });
  };
  const start = (direction: 'inbound' | 'outbound', from: string, to: string): CallSnapshot => ({
    key: newKey(), direction, from, to, state: 'ringing', startedAt: time(), answeredAt: null, endedAt: null, muted: false, reason: null,
  });

  const dial = (number: string) => {
    const call = start('outbound', '', number);
    // Набирать нечего: у настоящей телефонии такой звонок тоже не состоится.
    if (!/\d/.test(number)) return end(call, 'failed');
    holdOthers(call.key);
    put(call);
  };

  const obey = (type: CallCommand, call: CallSnapshot) => {
    const { state, direction } = call;
    const ringing = state === 'ringing';
    if (type === 'answer' && ringing && direction === 'inbound') talk(call);
    if (type === 'decline' && ringing && direction === 'inbound') end(call, 'declined');
    if (type === 'hangup') end(call, !ringing ? 'completed' : direction === 'inbound' ? 'declined' : 'no_answer');
    if (type === 'hold' && state === 'active') put({ ...call, state: 'held' });
    if (type === 'unhold' && state === 'held') talk(call);
    if ((type === 'mute' || type === 'unmute') && !ringing) put({ ...call, muted: type === 'mute' });
  };

  const outgoing = (key: string) => {
    const call = calls.get(key);
    return call?.state === 'ringing' && call.direction === 'outbound' ? call : undefined;
  };

  return {
    send(message: ToAdapter) {
      switch (message.type) {
        case 'init':
          tell({ type: 'ready', version: 1, can: CAN });
          for (const call of [...calls.values()]) tell({ type: 'call', call });
          return;
        case 'dial':
          return dial(message.number);
        // Не умеет — и в `can` этого нет.
        case 'dtmf':
        case 'transfer':
          return;
        default: {
          const call = calls.get(message.key);
          if (call) obey(message.type, call);
        }
      }
    },
    listen(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    close() {
      handlers.clear();
      calls.clear();
    },
    partner: {
      ring: (number) => put(start('inbound', number, '')),
      answers(key) {
        const call = outgoing(key);
        if (call) talk(call);
      },
      ignores(key) {
        const call = outgoing(key);
        if (call) end(call, 'no_answer');
      },
      hangsUp(key) {
        const call = calls.get(key);
        if (call) end(call, call.state !== 'ringing' ? 'completed' : call.direction === 'inbound' ? 'missed' : 'no_answer');
      },
    },
  };
}
