import { describe, expect, it } from 'vitest';

import type { RecordData } from '../api';
import { SILENT, callBody, clock, isIncoming, linkOf, notesBody, orphanBody, receive, recordKey, sameNumber, talkSeconds } from './calls';
import { readMessage, type CallSnapshot, type EndReason } from './protocol';

const RINGING: CallSnapshot = {
  key: 'k1', direction: 'inbound', from: '+380441234567', to: '100', state: 'ringing',
  startedAt: '2026-12-28T10:00:00.000Z', answeredAt: null, endedAt: null, muted: false, reason: null,
};
const TALKING: CallSnapshot = { ...RINGING, state: 'active', answeredAt: '2026-12-28T10:00:07.000Z' };
const ended = (reason: EndReason | null, from = RINGING): CallSnapshot => ({ ...from, state: 'ended', endedAt: '2026-12-28T10:03:07.000Z', reason });

describe('messages of an adapter', () => {
  it('are read when they are known, and skipped when not', () => {
    expect(readMessage({ type: 'ready', version: 1, can: ['mute', 'fly'], extra: 1 })).toEqual({ type: 'ready', version: 1, can: ['mute'] });
    expect(readMessage({ type: 'call', call: { ...TALKING, recording: 'x' } })).toEqual({ type: 'call', call: TALKING });
    expect(readMessage({ type: 'error', message: 'No line' })).toEqual({ type: 'error', message: 'No line' });
    const strange = [
      null, 'ready', {}, { type: 'agent', state: 'away' }, { type: 'ready', version: 2, can: [] }, { type: 'call' }, { type: 'error' },
      { type: 'call', call: { ...RINGING, key: '' } }, { type: 'call', call: { ...RINGING, state: 'parked' } },
      { type: 'call', call: { ...RINGING, startedAt: 'yesterday' } }, { type: 'call', call: { ...RINGING, startedAt: '1' } },
      { type: 'call', call: { ...RINGING, startedAt: '12/28/2026 10:00' } }, { type: 'call', call: { ...RINGING, key: 'k'.repeat(151) } },
    ];
    expect(strange.map((message) => readMessage(message))).toEqual(strange.map(() => null));
  });

  // Страница провайдера — чужая: в запись уходит только то, что в неё поместится и что CRM поймёт.
  it('are brought to what a record can hold', () => {
    const at = new Date('2026-12-28T10:05:00Z');
    const read = (call: Partial<Record<keyof CallSnapshot, unknown>>) => {
      const message = readMessage({ type: 'call', call: { ...RINGING, ...call } }, at);
      return message?.type === 'call' ? message.call : null;
    };
    expect(read({ startedAt: '2026-12-28T12:00:00+02:00', answeredAt: 'soon' })).toMatchObject({ startedAt: RINGING.startedAt, answeredAt: null });
    // Адрес телефонии вместо номера записи не дал бы сохраниться.
    expect(read({ from: `sip:${'x'.repeat(40)}`, to: '1'.repeat(40) })).toMatchObject({ from: '', to: '1'.repeat(40) });
    expect(read({ key: 'k'.repeat(150) })?.key).toHaveLength(150);
    // Конец без времени — сейчас, а не «разговор до сих пор идёт».
    expect(read({ state: 'ended', reason: 'completed' })?.endedAt).toBe('2026-12-28T10:05:00.000Z');
    expect(read({ state: 'active' })?.endedAt).toBeNull();
    expect(readMessage({ type: 'error', message: 'x'.repeat(500) })).toEqual({ type: 'error', message: 'x'.repeat(300) });
  });

  it('bring calls as snapshots: a repeated one changes nothing, and an ended call stays ended', () => {
    const ready = receive(SILENT, { type: 'ready', version: 1, can: ['hold'] });
    expect(ready).toEqual({ ready: true, can: ['hold'], calls: [] });
    const one = receive(ready, { type: 'call', call: RINGING });
    expect(receive(one, { type: 'call', call: { ...RINGING } })).toBe(one);
    const two = receive(one, { type: 'call', call: { ...RINGING, key: 'k2' } });
    // Пропущенный «ответили» исправляет следующий снимок.
    const over = receive(two, { type: 'call', call: ended('completed', TALKING) });
    expect(over.calls.map((c) => [c.key, c.state, c.answeredAt])).toEqual([['k1', 'ended', TALKING.answeredAt], ['k2', 'ringing', null]]);
    expect(receive(over, { type: 'call', call: TALKING })).toBe(over);
    expect(receive(over, { type: 'error', message: 'x' })).toBe(over);
  });
});

describe('the record of a call', () => {
  it('gets everything that is known, and nothing that is not', () => {
    expect(callBody(RINGING, 'Practice phone')).toEqual({
      direction: 'Inbound', status: 'Ringing', from_number: '+380441234567', to_number: '100', started_at: RINGING.startedAt, channel: 'Practice phone',
    });
    expect(callBody({ ...ended('completed', TALKING), direction: 'outbound', from: '' }, 'Desk')).toEqual({
      direction: 'Outbound', status: 'Completed', to_number: '100', started_at: RINGING.startedAt,
      answered_at: TALKING.answeredAt, ended_at: '2026-12-28T10:03:07.000Z', channel: 'Desk',
    });
    expect(callBody({ ...RINGING, direction: 'internal' }, 'Desk').direction).toBe('Internal');
  });

  it('has the status of the state and of the reason', () => {
    const status = (call: CallSnapshot) => callBody(call, '').status;
    expect([RINGING, TALKING, { ...TALKING, state: 'held' as const, muted: true }].map(status)).toEqual(['Ringing', 'In Progress', 'In Progress']);
    const reasons = ['completed', 'missed', 'declined', 'no_answer', 'failed'] as const;
    expect(reasons.map((reason) => status(ended(reason)))).toEqual(['Completed', 'Missed', 'Missed', 'No Answer', 'Failed']);
    expect([status(ended(null)), status(ended(null, TALKING))]).toEqual(['Failed', 'Completed']);
  });

  it('does not change with hold and mute', () => {
    expect(callBody({ ...TALKING, state: 'held', muted: true }, 'Desk')).toEqual(callBody(TALKING, 'Desk'));
  });

  it('gets only the changed one of the notes and the outcome', () => {
    const saved = { description: 'Asked', outcome: 'Interested' };
    expect(notesBody(saved, { ...saved })).toBeNull();
    expect(notesBody(saved, { ...saved, description: 'Asked twice ' })).toEqual({ description: 'Asked twice ' });
    expect(notesBody(saved, { description: ' ', outcome: '' })).toEqual({ description: null, outcome: null });
  });

  it('is tied to the record whose card the number was dialled from', () => {
    const record = (extra = {}): RecordData => ({ id: 'R1', name: 'Ann', ...extra });
    const sees = (id: string) => id === 'A1';
    expect(linkOf('contact', record({ account_id: 'A1' }), sees)).toEqual({ contact_id: 'R1', account_id: 'A1' });
    // Клиента не видно или нет.
    expect(linkOf('contact', record({ account_id: 'A2' }), sees)).toEqual({ contact_id: 'R1' });
    expect(linkOf('contact', record({ account_id: null }), sees)).toEqual({ contact_id: 'R1' });
    expect(linkOf('lead', record(), sees)).toEqual({ lead_id: 'R1' });
    expect(linkOf('account', record(), sees)).toEqual({ account_id: 'R1' });
    expect(linkOf('voice_call', record({ account_id: 'A1' }), sees)).toBeUndefined();
  });
});

it('closes a record whose call was cut off, unless the call goes on somewhere', () => {
  const left = '2026-12-28T11:00:00.000Z';
  const record = (status: string, key = 'k9', extra = {}): RecordData => ({
    id: 'C1', name: 'Inbound call', status, call_key: recordKey('practice', key), started_at: '2026-12-28T10:00:00+00:00',
    last_modified_date: '2026-12-28T10:20:00+00:00', ...extra,
  });
  const alive = new Set(['practice:k1']);
  expect(orphanBody(record('In Progress'), alive, left)).toEqual({ status: 'Completed', ended_at: left });
  expect(orphanBody(record('Ringing'), alive, left)).toEqual({ status: 'Failed', ended_at: left });
  expect(orphanBody(record('In Progress', 'k1'), alive, left)).toBeNull();
  // Когда вкладка ушла, неизвестно: конец — последнее сохранение, а не «сейчас», через день.
  expect(orphanBody(record('In Progress'), alive, undefined)).toEqual({ status: 'Completed', ended_at: '2026-12-28T10:20:00.000Z' });
  // Часы страницы спешат: конец раньше ответа сервер отверг бы.
  const ahead = record('In Progress', 'k9', { answered_at: '2026-12-28T10:30:00+00:00' });
  expect(orphanBody(ahead, alive, undefined)).toEqual({ status: 'Completed', ended_at: '2026-12-28T10:30:00.000Z' });
  expect(orphanBody({ id: 'C1', name: 'Call', status: 'Ringing', call_key: 'practice:k9' }, alive, undefined)).toEqual({ status: 'Failed' });
});

it('takes two ways to write a number for one', () => {
  expect(sameNumber('0441234567', '+380 44 123-45-67')).toBe(true);
  expect(sameNumber('1234567', '+380441234567')).toBe(true);
  expect(sameNumber('102', '102')).toBe(true);
  expect(sameNumber('567', '+380441234567')).toBe(false);
  expect(sameNumber('+380441234567', '+380441234568')).toBe(false);
});

it('knows who has to answer, and counts the talk from the answer', () => {
  expect([RINGING, TALKING, { ...RINGING, direction: 'outbound' as const }].map(isIncoming)).toEqual([true, false, false]);
  const at = new Date('2026-12-28T10:02:21.900Z');
  expect(talkSeconds(RINGING, at)).toBeNull();
  expect(clock(talkSeconds(TALKING, at)!)).toBe('02:14');
  expect(clock(talkSeconds(ended('completed', TALKING), at)!)).toBe('03:00');
  // Начатая секунда — целая, как в Duration записи.
  expect(talkSeconds({ ...ended('completed', TALKING), endedAt: '2026-12-28T10:00:14.100Z' }, at)).toBe(8);
  // Часы телефонии спешат.
  expect(talkSeconds(TALKING, new Date(RINGING.startedAt))).toBe(0);
  expect(clock(3734)).toBe('1:02:14');
});
