import { beforeEach, expect, it } from 'vitest';

import { practicePhone, type PracticePhone } from './practice';
import type { CallCommand, CallSnapshot, FromAdapter } from './protocol';

const INIT = { type: 'init', version: 1, user: { name: 'Ann' }, language: 'en' } as const;

let phone: PracticePhone;
let heard: FromAdapter[];
let seconds: number;
beforeEach(() => {
  seconds = 0;
  let key = 0;
  // Каждый взгляд на часы — секундой позже.
  phone = practicePhone(() => new Date(Date.UTC(2026, 11, 28, 10, 0, seconds++)), () => `k${++key}`);
  heard = [];
  phone.listen((message) => heard.push(message as FromAdapter));
});

const at = (second: number) => new Date(Date.UTC(2026, 11, 28, 10, 0, second)).toISOString();
const snapshots = () => heard.flatMap((message) => (message.type === 'call' ? [message.call] : []));
const last = (): CallSnapshot => snapshots().at(-1)!;
const send = (type: CallCommand, key = 'k1') => phone.send({ type, key });

it('answers init with what it can do and with the calls that go on', () => {
  phone.send(INIT);
  expect(heard).toEqual([{ type: 'ready', version: 1, can: ['hold', 'mute'] }]);
  phone.partner.ring('+380441234567');
  send('answer');
  phone.partner.ring('102');
  phone.partner.hangsUp('k2');
  heard = [];
  phone.send(INIT);
  expect(heard.map((message) => message.type)).toEqual(['ready', 'call']);
  expect([last().key, last().state]).toEqual(['k1', 'active']);
});

it('takes a call from the outside', () => {
  phone.partner.ring('+380441234567');
  expect(last()).toEqual({
    key: 'k1', direction: 'inbound', from: '+380441234567', to: '', state: 'ringing', startedAt: at(0), answeredAt: null, endedAt: null, muted: false, reason: null,
  });
  // Пока звонит, удерживать нечего.
  send('hold');
  send('mute');
  expect(snapshots()).toHaveLength(1);
  send('answer');
  expect([last().state, last().answeredAt]).toEqual(['active', at(1)]);
  send('hold');
  send('mute');
  expect([last().state, last().muted]).toEqual(['held', true]);
  send('unmute');
  send('unhold');
  // Ответили один раз: удержание начала разговора не сдвигает.
  expect([last().state, last().muted, last().answeredAt]).toEqual(['active', false, at(1)]);
  phone.partner.hangsUp('k1');
  expect([last().state, last().reason, last().endedAt]).toEqual(['ended', 'completed', at(2)]);
  const count = snapshots().length;
  send('answer');
  phone.partner.hangsUp('k1');
  expect(snapshots()).toHaveLength(count);
});

it('makes a call to the outside', () => {
  phone.send({ type: 'dial', number: '102' });
  expect([last().direction, last().from, last().to, last().state]).toEqual(['outbound', '', '102', 'ringing']);
  // Ответить за другого можно только его кнопкой.
  send('answer');
  expect(last().state).toBe('ringing');
  phone.partner.answers('k1');
  expect([last().state, last().answeredAt]).toEqual(['active', at(1)]);
  send('hangup');
  expect([last().state, last().reason]).toEqual(['ended', 'completed']);
});

it('names the reason of every end', () => {
  const reason = (act: (key: string) => void, inbound: boolean) => {
    if (inbound) phone.partner.ring('102');
    else phone.send({ type: 'dial', number: '102' });
    act(last().key);
    return last().reason;
  };
  expect(reason((key) => send('decline', key), true)).toBe('declined');
  expect(reason((key) => phone.partner.hangsUp(key), true)).toBe('missed');
  expect(reason((key) => phone.partner.ignores(key), false)).toBe('no_answer');
  expect(reason((key) => send('hangup', key), false)).toBe('no_answer');
  phone.send({ type: 'dial', number: 'reception' });
  expect([last().state, last().reason]).toEqual(['ended', 'failed']);
});

it('talks to one at a time: the other call is held', () => {
  const states = () => Object.fromEntries(snapshots().map((call) => [call.key, call.state]));
  phone.partner.ring('101');
  send('answer');
  phone.partner.ring('102');
  expect(states()).toEqual({ k1: 'active', k2: 'ringing' });
  send('answer', 'k2');
  expect(states()).toEqual({ k1: 'held', k2: 'active' });
  send('unhold');
  expect(states()).toEqual({ k1: 'active', k2: 'held' });
  phone.send({ type: 'dial', number: '103' });
  expect(states()).toEqual({ k1: 'held', k2: 'held', k3: 'ringing' });
});

it('says nothing after it is closed', () => {
  phone.close();
  phone.partner.ring('102');
  expect(heard).toEqual([]);
});
