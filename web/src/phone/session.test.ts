// @vitest-environment jsdom
// Телефон с адаптером, который ведёт себя как чужая страница телефонии: говорит что хочет и когда хочет.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Channel } from '../api';
import type { ToAdapter } from './protocol';
import { PhoneSession } from './session';

const mocks = vi.hoisted(() => ({ describe: vi.fn(), phoneMatches: vi.fn(), saveRecordByKey: vi.fn(), updateRecord: vi.fn(), listRecords: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const line = vi.hoisted(() => ({ sent: [] as unknown[], say: (_: unknown) => {} }));
vi.mock('./practice', () => ({
  practicePhone: () => ({
    send: (message: ToAdapter) => void line.sent.push(message),
    listen: (handler: (message: unknown) => void) => {
      line.say = handler;
      return () => {};
    },
    close: () => {},
  }),
}));

const CHANNEL: Channel = { key: 'desk', kind: 'phone', label: 'Desk', adapter: 'practice', settings: {} };
const ringing = (key: string, to: string) => ({
  key, direction: 'outbound', from: '', to, state: 'ringing', startedAt: '2026-12-28T10:00:00Z', answeredAt: null, endedAt: null, muted: false,
});
const settle = () => vi.advanceTimersByTimeAsync(0);
const bodies = () => mocks.saveRecordByKey.mock.calls.map(([, , key, body]) => [key, body] as [string, Record<string, string>]);

let session: PhoneSession;
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-28T10:00:00Z') });
  line.sent.length = 0;
  mocks.describe.mockRejectedValue(new Error('not asked here'));
  mocks.phoneMatches.mockResolvedValue({ number: '', matches: [], more: false });
  mocks.saveRecordByKey.mockResolvedValue({ id: 'C1', name: 'Call', last_modified_date: '2026-12-28T10:00:01Z' });
  mocks.listRecords.mockResolvedValue({ records: [], total: 0 });
  session = new PhoneSession(CHANNEL, { name: 'Ann', language: 'en' });
  session.start();
  line.say({ type: 'ready', version: 1, can: [] });
});
afterEach(() => {
  session.close();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it('greets the adapter first, and tells it nothing about the CRM but the name and the language', () => {
  expect(line.sent).toEqual([{ type: 'init', version: 1, user: { name: 'Ann' }, language: 'en' }]);
});

it('shows what the adapter could not do, and opens the panel for it', () => {
  expect([session.state().error, session.state().open]).toEqual([null, false]);
  line.say({ type: 'error', message: 'No line' });
  expect([session.state().error, session.state().open]).toEqual(['No line', true]);
  // Следующее действие сотрудника сообщение убирает.
  session.act('hangup', 'k1');
  expect(session.state().error).toBeNull();
});

it('ties a call to the record it was dialled from, but not a later call to the same number', async () => {
  session.dial('044 123-45-67', { contact_id: 'C7' });
  // Телефония дописала код страны: номер тот же.
  line.say({ type: 'call', call: ringing('k1', '+380441234567') });
  await settle();
  expect(bodies()).toEqual([['desk:k1', expect.objectContaining({ contact_id: 'C7', to_number: '+380441234567' })]]);

  // Набор не состоялся: звонок на тот же номер, начатый потом с аппарата, чужой связи не получает.
  session.dial('0447654321', { contact_id: 'C8' });
  line.say({ type: 'error', message: 'Busy' });
  line.say({ type: 'call', call: ringing('k2', '0447654321') });
  await settle();
  expect(bodies()[1]).toEqual(['desk:k2', expect.not.objectContaining({ contact_id: expect.anything() })]);
});

it('skips what it does not understand, and a call goes on', async () => {
  line.say({ type: 'panel', height: 300 });
  line.say({ type: 'call', call: { ...ringing('k1', '102'), key: '' } });
  line.say('ready');
  expect(session.state().calls).toEqual([]);
  line.say({ type: 'call', call: ringing('k1', '102') });
  line.say({ type: 'call', call: { ...ringing('k1', '102'), state: 'ended', reason: 'no_answer' } });
  await settle();
  expect(bodies().map(([, body]) => [body.status, body.ended_at])).toEqual([['Ringing', undefined], ['No Answer', '2026-12-28T10:00:00.000Z']]);
});
