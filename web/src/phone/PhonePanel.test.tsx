// @vitest-environment jsdom
// Панель Phone с настоящими провайдером и учебным софтфоном; подменён только сервер.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { StrictMode, useState } from 'react';
import { createMemoryRouter, Link, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type Channel, type CurrentUser, type ObjectDescribe } from '../api';
import { testField, testInvoice } from '../test/describe';
import { closingWarns } from '../test/dom';
import { useDial, type Dial } from './context';
import { PhonePanel } from './PhonePanel';
import { PhoneProvider } from './PhoneProvider';

const mocks = vi.hoisted(() => ({
  channels: vi.fn(),
  phoneMatches: vi.fn(),
  saveRecordByKey: vi.fn(),
  updateRecord: vi.fn(),
  listRecords: vi.fn(),
  describe: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
vi.mock('../App', () => ({ useObjects: () => ({ objects: [{ name: 'contact', label: 'Contact' }, { name: 'account', label: 'Account' }] }) }));

/** Вкладки браузера: сообщение получают все открытые каналы, кроме своего. */
class Tabs {
  static open = new Set<Tabs>();
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor() {
    Tabs.open.add(this);
  }
  postMessage(data: unknown) {
    for (const tab of [...Tabs.open]) if (tab !== this) tab.onmessage?.({ data });
  }
  close() {
    Tabs.open.delete(this);
  }
}

const PRACTICE: Channel = { key: 'practice', kind: 'phone', label: 'Practice phone', adapter: 'practice', settings: {} };
const ME = { id: 'U1', name: 'Ann', username: 'ann', is_admin: false } as CurrentUser;
const value = (text: string) => ({ value: text, label: text.toUpperCase(), active: true, default: false });
const SENT = ['direction', 'status', 'from_number', 'to_number', 'started_at', 'answered_at', 'ended_at', 'channel', 'contact_id', 'lead_id', 'account_id'];
const CALL: ObjectDescribe = {
  ...testInvoice([
    ...SENT.map((name) => testField(name, 'text')),
    testField('description', 'textarea'),
    testField('outcome', 'picklist', { picklist_values: [value('Interested'), value('Call Back')] }),
  ]),
  name: 'voice_call',
};

let dial: Dial | null;
let setAsleep: (asleep: boolean) => void;
function Shell() {
  const [asleep, set] = useState(false);
  setAsleep = set;
  return (
    <PhoneProvider me={ME} asleep={asleep}>
      <Page />
      <PhonePanel />
    </PhoneProvider>
  );
}
function Page() {
  dial = useDial();
  return (
    <>
      <Link to="/other">Other page</Link>
      <Outlet />
    </>
  );
}

const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const open = async () => {
  const router = createMemoryRouter([{ element: <Shell />, children: [{ path: '*', element: <p>A page</p> }] }]);
  render(<StrictMode><RouterProvider router={router} /></StrictMode>);
  await wait(0);
  return router;
};
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const names = () => within(screen.getByRole('article')).getAllByRole('button').map((b) => b.textContent);
const click = async (name: string | RegExp) => {
  fireEvent.click(button(name));
  await wait(0);
};
const type = (label: string, text: string) => fireEvent.change(screen.getByLabelText(label), { target: { value: text } });
const ring = async (number = '+380441234567') => {
  if (button(/^Phone/).getAttribute('aria-expanded') === 'false') await click(/^Phone/);
  type('Call me from', number);
  await click('Ring');
};
const call = async (number: string) => {
  type('Phone number', number);
  await click('Call');
};
/** Сохранения записи звонка по ключу: тело без времени начала. */
const puts = () => mocks.saveRecordByKey.mock.calls.map(([, , , body]) => body as Record<string, string>);
const statuses = () => puts().map((body) => body.status);

let saves: number;
const stored = (extra = {}) => ({ id: 'C1', name: 'Call', system_modstamp: new Date(Date.UTC(2026, 11, 28) + ++saves * 1000).toISOString(), ...extra });

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-28T10:00:00Z') });
  vi.stubGlobal('BroadcastChannel', Tabs);
  saves = 0;
  mocks.channels.mockResolvedValue([PRACTICE]);
  mocks.phoneMatches.mockResolvedValue({ number: '', matches: [], more: false });
  mocks.saveRecordByKey.mockImplementation(async () => stored());
  mocks.updateRecord.mockImplementation(async (_, id: string) => stored({ id }));
  mocks.listRecords.mockResolvedValue({ records: [], total: 0 });
  mocks.describe.mockResolvedValue(CALL);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  Tabs.open.clear();
});

describe('without a phone channel', () => {
  it.each([
    ['there is none', []],
    ['the channel is not a phone', [{ ...PRACTICE, kind: 'chat' }]],
    ['this page does not know the adapter', [{ ...PRACTICE, adapter: 'desk' }]],
  ])('the page stays as it was: %s', async (_, channels) => {
    mocks.channels.mockResolvedValue(channels);
    await open();
    expect([screen.queryByRole('button'), dial]).toEqual([null, null]);
    expect(screen.getByText('A page')).toBeTruthy();
    await wait(5000);
    expect(mocks.listRecords).not.toHaveBeenCalled();
  });

  it('the page stays as it was when the server does not say', async () => {
    mocks.channels.mockRejectedValue(new ApiError(500, 'internal', 'Broken', null));
    await open();
    expect([screen.queryByRole('button'), screen.getByText('A page').textContent]).toEqual([null, 'A page']);
  });
});

it('works on the first phone channel by name', async () => {
  mocks.channels.mockResolvedValue([{ ...PRACTICE, key: 'z', label: 'Last' }, { ...PRACTICE, key: 'b', label: 'First' }, { ...PRACTICE, key: 'a', kind: 'chat' }]);
  await open();
  await ring();
  expect([mocks.saveRecordByKey.mock.calls[0]![2].split(':')[0], puts()[0]!.channel]).toEqual(['b', 'First']);
});

describe('an incoming call', () => {
  it('goes from the ring to Done, and its record with it', async () => {
    mocks.phoneMatches.mockResolvedValue({ number: '', matches: [{ object: 'contact', id: 'P1', name: 'Ann Lee', field: 'phone' }], more: true });
    const router = await open();
    await ring();
    expect(mocks.phoneMatches).toHaveBeenCalledWith('+380441234567');
    expect(screen.getByRole('link', { name: 'Ann Lee' }).getAttribute('href')).toBe('/o/contact/P1');
    expect(screen.getByText('Contact')).toBeTruthy();
    expect(screen.getByText('There are more records with this number.')).toBeTruthy();
    expect(names()).toEqual(['Answer', 'Decline', 'Hangs up']);
    expect(screen.getByRole('link', { name: 'Open the call record' }).getAttribute('href')).toBe('/o/voice_call/C1');
    expect(screen.queryByLabelText('Notes')).toBeNull();

    await wait(7000);
    button('Answer').focus();
    await click('Answer');
    expect(names()).toEqual(['Hold', 'Mute', 'Hang up', 'Hangs up']);
    expect(document.activeElement).toBe(screen.getByLabelText('Notes'));
    await wait(65_000);
    expect(button(/^Phone/).textContent).toBe('Phone01:05');

    // Переход на другую страницу звонка не касается.
    fireEvent.click(screen.getByRole('link', { name: 'Other page' }));
    await wait(0);
    expect(router.state.location.pathname).toBe('/other');
    await click('Hold');
    expect(screen.getByText(/^On hold/)).toBeTruthy();
    await click('Resume');
    await click('Mute');
    await click('Unmute');
    expect(statuses()).toEqual(['Ringing', 'In Progress']);

    type('Notes', 'Asked for');
    await wait(1400);
    type('Notes', 'Asked for a price');
    fireEvent.change(screen.getByLabelText('Outcome'), { target: { value: 'Interested' } });
    await wait(1499);
    expect(mocks.updateRecord).not.toHaveBeenCalled();
    await wait(1);
    expect(mocks.updateRecord.mock.calls).toEqual([['voice_call', 'C1', { description: 'Asked for a price', outcome: 'Interested' }]]);

    await click('Hang up');
    // Как Duration записи: начатая секунда — целая.
    expect(screen.getByText(/^Call ended/).textContent).toContain('01:08');
    expect(names()).toEqual(['Done']);
    await click('Done');
    expect(screen.queryByRole('article')).toBeNull();
    // Всё уже сохранено: ни одного лишнего запроса.
    expect(mocks.updateRecord).toHaveBeenCalledTimes(1);

    const key = mocks.saveRecordByKey.mock.calls[0]![2];
    expect(key).toMatch(/^practice:\w{10,}$/);
    expect(mocks.saveRecordByKey.mock.calls.every(([object, field, k]) => object === 'voice_call' && field === 'call_key' && k === key)).toBe(true);
    const ringing = { direction: 'Inbound', status: 'Ringing', from_number: '+380441234567', started_at: '2026-12-28T10:00:00.000Z', channel: 'Practice phone' };
    const talking = { ...ringing, status: 'In Progress', answered_at: '2026-12-28T10:00:07.000Z' };
    expect(puts()).toEqual([ringing, talking, { ...talking, status: 'Completed', ended_at: puts()[2]!.ended_at }]);
  });

  it('opens the panel by itself, says who calls, and does not take the focus', async () => {
    await open();
    await ring();
    await click('Decline');
    expect([screen.getByText(/^Declined/) !== null, statuses()]).toEqual([true, ['Ringing', 'Missed']]);
    await click('Done');
    // Escape закрывает панель, и фокус возвращается на её кнопку.
    fireEvent.keyDown(screen.getByLabelText('Phone number'), { key: 'Escape' });
    expect(screen.queryByRole('region')).toBeNull();
    expect(document.activeElement).toBe(button('Phone'));

    screen.getByRole('link', { name: 'Other page' }).focus();
    const [spoken] = screen.getAllByRole('alert');
    expect(spoken!.textContent).toBe('');
    mocks.phoneMatches.mockResolvedValue({ number: '', matches: [{ object: 'contact', id: 'P1', name: 'Ann Lee', field: 'phone' }], more: false });
    await click(/^Phone/);
    type('Call me from', '102');
    const form = screen.getByLabelText('Call me from').closest('form')!;
    fireEvent.submit(form);
    fireEvent.click(button(/^Phone/));
    await wait(0);
    // Свёрнутая панель о звонке не молчит.
    expect(button(/^Phone/).textContent).toBe('PhoneIncoming call');
    expect(spoken!.textContent).toBe('Incoming call from Ann Lee, 102');
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Other page' }));
  });

  it('is asked about when the tab is closed, until it is over and saved', async () => {
    await open();
    expect(closingWarns()).toBe(false);
    await ring();
    expect(closingWarns()).toBe(true);
    await click('Answer');
    type('Notes', 'Asked');
    await click('Hang up');
    expect(closingWarns()).toBe(false);
    // Конец разговора заметок не ждёт.
    expect(mocks.updateRecord.mock.calls).toEqual([['voice_call', 'C1', { description: 'Asked' }]]);
  });
});

describe('an outgoing call', () => {
  it('is dialled from the panel, and may stay unanswered', async () => {
    await open();
    await click('Phone');
    await call('reception');
    expect(screen.getByText('There is no phone number here.')).toBeTruthy();
    await call('+380 (44) 123-45-67 ext. 5');
    // Второй щелчок по той же кнопке второго звонка не начинает.
    await click('Call');
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(button(/^Phone/).textContent).toBe('PhoneCalling…');
    expect(names()).toEqual(['Hang up', 'Answers', 'Does not answer']);
    await click('Does not answer');
    expect(screen.getByText(/^No answer/)).toBeTruthy();
    expect(puts().map(({ direction, status, to_number, from_number }) => [direction, status, to_number, from_number])).toEqual([
      ['Outbound', 'Ringing', '+380441234567', undefined], ['Outbound', 'No Answer', '+380441234567', undefined],
    ]);
  });

  it('is tied to the record it was dialled from — when it is created, not later', async () => {
    await open();
    await act(async () => dial!('+380441234567', { contact_id: 'P1', account_id: 'A1' }));
    await click('Answers');
    await click('Hangs up');
    expect(puts().map(({ status, contact_id, account_id }) => [status, contact_id, account_id])).toEqual([
      ['Ringing', 'P1', 'A1'], ['In Progress', undefined, undefined], ['Completed', undefined, undefined],
    ]);
    // Следующий звонок без связи прежней не наследует.
    await act(async () => dial!('+380441234567'));
    expect(puts()[3]).not.toHaveProperty('contact_id');
  });

  it('keeps the link until the record is there', async () => {
    mocks.saveRecordByKey.mockRejectedValueOnce(new Error('Failed to fetch'));
    await open();
    await act(async () => dial!('102', { lead_id: 'L1' }));
    await click('Answers');
    expect(puts().map(({ lead_id }) => lead_id)).toEqual(['L1', 'L1']);
  });
});

describe('saving', () => {
  it('goes in turn: the end does not overtake the beginning', async () => {
    const answers: (() => void)[] = [];
    mocks.saveRecordByKey.mockImplementation(() => new Promise((resolve) => answers.push(() => resolve(stored()))));
    await open();
    await ring();
    await click('Answer');
    type('Notes', 'Asked');
    await click('Hang up');
    expect([statuses(), mocks.updateRecord.mock.calls.length]).toEqual([['Ringing'], 0]);
    await act(async () => answers[0]!());
    expect(statuses()).toEqual(['Ringing', 'In Progress']);
    await act(async () => answers[1]!());
    await act(async () => answers[2]!());
    expect([statuses(), mocks.updateRecord.mock.calls.length]).toEqual([['Ringing', 'In Progress', 'Completed'], 1]);
  });

  it('that fails is seen, and the call goes on', async () => {
    mocks.saveRecordByKey.mockRejectedValue(new ApiError(403, 'forbidden', 'You cannot create calls', null));
    await open();
    await ring();
    expect(screen.getByText('Not saved: You cannot create calls')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open the call record' })).toBeNull();
    await click('Answer');
    await click('Hold');
    expect(names()).toEqual(['Resume', 'Mute', 'Hang up', 'Hangs up']);
    type('Notes', 'Asked');
    await wait(1500);
    await click('Hang up');
    expect(closingWarns()).toBe(true);
    await click('Done');
    // Заметки без вопроса не пропадают.
    expect([screen.getByLabelText<HTMLTextAreaElement>('Notes').value, names()]).toEqual(['Asked', ['Done', 'Close without saving']]);
    expect(mocks.updateRecord).not.toHaveBeenCalled();

    mocks.saveRecordByKey.mockImplementation(async () => stored());
    await click('Done');
    expect(puts().at(-1)).toMatchObject({ status: 'Completed', from_number: '+380441234567', channel: 'Practice phone' });
    expect(mocks.updateRecord.mock.calls).toEqual([['voice_call', 'C1', { description: 'Asked' }]]);
    expect([screen.queryByRole('article'), closingWarns()]).toEqual([null, false]);
  });

  it('keeps what was typed while the notes were being saved', async () => {
    let saved = (_: unknown) => {};
    mocks.updateRecord.mockImplementationOnce(() => new Promise((resolve) => (saved = resolve)));
    await open();
    await ring();
    await click('Answer');
    type('Notes', 'Asked');
    await wait(1500);
    type('Notes', 'Asked for a price');
    await act(async () => saved(stored()));
    expect(closingWarns()).toBe(true);
    await wait(1500);
    expect(mocks.updateRecord.mock.calls.map(([, , body]) => body)).toEqual([{ description: 'Asked' }, { description: 'Asked for a price' }]);
    await click('Hang up');
    expect(closingWarns()).toBe(false);
  });

  it('with notes that are not saved stays after Done, and they are sent again when the user has signed in again', async () => {
    await open();
    await ring();
    await click('Answer');
    await click('Hang up');
    expect(closingWarns()).toBe(false);
    mocks.updateRecord.mockRejectedValue(new ApiError(401, 'unauthorized', 'Sign in', null));
    type('Notes', 'Call back on Monday');
    // Набрано, но ещё не отправлено: закрытие вкладки это потеряло бы.
    expect(closingWarns()).toBe(true);
    await click('Done');
    expect([screen.getByLabelText<HTMLTextAreaElement>('Notes').value, names()]).toEqual(['Call back on Monday', ['Done', 'Close without saving']]);
    expect(screen.getByText('Not saved: Sign in')).toBeTruthy();

    mocks.updateRecord.mockImplementation(async (_, id: string) => stored({ id }));
    await act(async () => setAsleep(true));
    await act(async () => setAsleep(false));
    expect(mocks.updateRecord.mock.calls.at(-1)).toEqual(['voice_call', 'C1', { description: 'Call back on Monday' }]);
    expect([screen.queryByText(/^Not saved/), closingWarns()]).toEqual([null, false]);
    await click('Done');
    expect(screen.queryByRole('article')).toBeNull();
  });

  it('says so when it could not find out whose number it is', async () => {
    mocks.phoneMatches.mockRejectedValue(new Error('offline'));
    await open();
    await ring();
    expect(screen.getByText('Could not find out whose number this is.')).toBeTruthy();
  });

  it('that fails for good lets the call go', async () => {
    mocks.updateRecord.mockRejectedValue(new ApiError(400, 'validation_failed', 'Too short', 'description'));
    await open();
    await ring();
    await click('Answer');
    type('Notes', 'A');
    await click('Hang up');
    expect(screen.getByText('Not saved: Too short')).toBeTruthy();
    await click('Close without saving');
    expect([screen.queryByRole('article'), closingWarns()]).toEqual([null, false]);
  });

  it('is tried again when the user has signed in again', async () => {
    await open();
    await ring();
    mocks.saveRecordByKey.mockRejectedValueOnce(new ApiError(401, 'unauthorized', 'Sign in', null));
    await click('Answer');
    expect(screen.getByText('Not saved: Sign in')).toBeTruthy();
    await act(async () => setAsleep(true));
    expect(statuses()).toEqual(['Ringing', 'In Progress']);
    await act(async () => setAsleep(false));
    expect(statuses()).toEqual(['Ringing', 'In Progress', 'In Progress']);
    expect(screen.queryByText(/^Not saved/)).toBeNull();
  });

  it('leaves out what the user may not write', async () => {
    mocks.describe.mockResolvedValue({ ...CALL, fields: [testField('description', 'textarea', { read_only: true })] });
    await open();
    await ring();
    await click('Answer');
    expect([screen.queryByLabelText('Notes'), screen.queryByLabelText('Outcome')]).toEqual([null, null]);
  });

  // Одно закрытое поле не оставляет звонок без записи.
  it('is sent without the fields the role does not let write: hidden, read-only, open only in new records', async () => {
    const fields = CALL.fields.flatMap((field) => {
      if (field.name === 'from_number') return [];
      if (field.name === 'contact_id') return [{ ...field, read_only: true }];
      return [field.name === 'channel' ? { ...field, read_only_on: 'edit' as const } : field];
    });
    mocks.describe.mockResolvedValue({ ...CALL, fields });
    await open();
    await act(async () => dial!('102', { contact_id: 'C1', account_id: 'A1' }));
    await click('Answers');
    // Контакт назвать нельзя — не назван и клиент: получив одного клиента, сервер контакт искать бы уже не стал.
    expect(puts().map((body) => Object.keys(body).sort())).toEqual([
      ['channel', 'direction', 'started_at', 'status', 'to_number'],
      ['answered_at', 'direction', 'started_at', 'status', 'to_number'],
    ]);
    expect(screen.queryByText(/^Not saved/)).toBeNull();
  });

  it('names the record it was dialled from, with its account when the role lets', async () => {
    mocks.describe.mockResolvedValue({ ...CALL, fields: CALL.fields.filter((field) => field.name !== 'from_number') });
    await open();
    await act(async () => dial!('102', { contact_id: 'C1', account_id: 'A1' }));
    expect(puts()[0]).toMatchObject({ contact_id: 'C1', account_id: 'A1', to_number: '102' });
    await click('Does not answer');
    await click('Done');

    mocks.describe.mockResolvedValue({ ...CALL, fields: CALL.fields.filter((field) => field.name !== 'account_id') });
    cleanup();
    Tabs.open.clear();
    await open();
    await act(async () => dial!('103', { contact_id: 'C1', account_id: 'A1' }));
    expect(Object.keys(puts().at(-1)!).sort()).toEqual(['channel', 'contact_id', 'direction', 'started_at', 'status', 'to_number']);
    // С карточки клиента: назвать его нельзя — связь ищет сервер.
    await click('Does not answer');
    await click('Done');
    await act(async () => dial!('104', { account_id: 'A1' }));
    expect(Object.keys(puts().at(-1)!).sort()).toEqual(['channel', 'direction', 'started_at', 'status', 'to_number']);
  });

  it('is sent whole when the fields of the role are not known: the server decides', async () => {
    mocks.describe.mockRejectedValue(new Error('offline'));
    await open();
    await act(async () => dial!('102', { contact_id: 'C1' }));
    expect(Object.keys(puts()[0]!).sort()).toEqual(['channel', 'contact_id', 'direction', 'started_at', 'status', 'to_number']);
    // Спросили снова со следующим сохранением.
    mocks.describe.mockResolvedValue({ ...CALL, fields: CALL.fields.filter((field) => field.name !== 'to_number') });
    await click('Answers');
    expect(Object.keys(puts()[1]!).sort()).toEqual(['answered_at', 'channel', 'direction', 'started_at', 'status']);
  });

  it('that nobody answered is missed', async () => {
    await open();
    await ring();
    await click('Hangs up');
    expect(statuses()).toEqual(['Ringing', 'Missed']);
    expect(screen.getByText('Missed call')).toBeTruthy();
  });
});

describe('after the page is loaded again', () => {
  const record = (id: string, status: string, key: string) => ({
    id, name: 'Call', status, call_key: `practice:${key}`, started_at: '2026-12-28T09:00:00+00:00', last_modified_date: '2026-12-28T09:10:00+00:00',
  });

  it('closes own calls that nobody has any more', async () => {
    mocks.listRecords.mockResolvedValue({ records: [record('C7', 'In Progress', 'x'), record('C8', 'Ringing', 'y')], total: 2 });
    await open();
    await wait(499);
    // Другим вкладкам — время ответить.
    expect(mocks.listRecords).not.toHaveBeenCalled();
    await wait(1);
    expect(mocks.listRecords.mock.calls).toEqual([['voice_call', {
      limit: 200,
      filter: { conditions: [
        { field: 'owner_id', op: 'me' },
        { field: 'status', op: 'in', value: ['Ringing', 'In Progress'] },
        { field: 'call_key', op: 'starts_with', value: 'practice:' },
      ] },
    }]]);
    // Когда вкладка ушла, неизвестно: конец — последнее сохранение записи, а не «сейчас».
    const ended_at = '2026-12-28T09:10:00.000Z';
    expect(mocks.updateRecord.mock.calls).toEqual([
      ['voice_call', 'C7', { status: 'Completed', ended_at }], ['voice_call', 'C8', { status: 'Failed', ended_at }],
    ]);
  });

  it('ends a call when its tab left, if the tab has told', async () => {
    await open();
    await ring();
    await click('Answer');
    const key = mocks.saveRecordByKey.mock.calls[0]![2] as string;
    await wait(60_000);
    window.dispatchEvent(new Event('pagehide'));
    cleanup();
    Tabs.open.clear();
    expect(JSON.parse(localStorage.getItem('mycrm-phone-left')!)).toEqual({ [key]: '2026-12-28T10:01:00.000Z' });

    await wait(3_600_000);
    mocks.listRecords.mockResolvedValue({ records: [{ ...record('C1', 'In Progress', 'x'), call_key: key }, record('C8', 'Ringing', 'y')], total: 2 });
    await open();
    await wait(500);
    expect(mocks.updateRecord.mock.calls).toEqual([
      ['voice_call', 'C1', { status: 'Completed', ended_at: '2026-12-28T10:01:00.000Z' }],
      ['voice_call', 'C8', { status: 'Failed', ended_at: '2026-12-28T09:10:00.000Z' }],
    ]);
    expect(localStorage.getItem('mycrm-phone-left')).toBeNull();
  });

  it('reads when the tab left before it asks the server, and forgets only what it has closed', async () => {
    const old = new Date(Date.UTC(2026, 10, 1)).toISOString();
    localStorage.setItem('mycrm-phone-left', JSON.stringify({
      'practice:x': '2026-12-28T09:55:00.000Z', 'practice:of-another-user': '2026-12-27T15:00:00.000Z', 'practice:long-ago': old,
    }));
    mocks.listRecords.mockImplementation(async () => {
      // Вкладка, открытая заодно, уже закрыла запись и убрала время, а третья за это время ушла.
      localStorage.setItem('mycrm-phone-left', JSON.stringify({
        'practice:of-another-user': '2026-12-27T15:00:00.000Z', 'practice:long-ago': old, 'practice:just-left': '2026-12-28T10:00:00.400Z',
      }));
      return { records: [record('C7', 'In Progress', 'x')], total: 1 };
    });
    await open();
    await wait(500);
    expect(mocks.updateRecord.mock.calls).toEqual([['voice_call', 'C7', { status: 'Completed', ended_at: '2026-12-28T09:55:00.000Z' }]]);
    expect(JSON.parse(localStorage.getItem('mycrm-phone-left')!)).toEqual({
      'practice:of-another-user': '2026-12-27T15:00:00.000Z', 'practice:just-left': '2026-12-28T10:00:00.400Z',
    });
  });

  it('leaves the time of its end when a call is over but not saved', async () => {
    await open();
    await ring();
    await click('Answer');
    const key = mocks.saveRecordByKey.mock.calls[0]![2] as string;
    await wait(30_000);
    mocks.saveRecordByKey.mockRejectedValue(new Error('offline'));
    await click('Hang up');
    await wait(60_000);
    window.dispatchEvent(new Event('pagehide'));
    expect(JSON.parse(localStorage.getItem('mycrm-phone-left')!)).toEqual({ [key]: '2026-12-28T10:00:30.000Z' });
  });

  it('does not touch a record whose status the role does not let change', async () => {
    const fields = CALL.fields.map((field) => (field.name === 'status' ? { ...field, read_only_on: 'edit' as const } : field));
    mocks.describe.mockResolvedValue({ ...CALL, fields });
    mocks.listRecords.mockResolvedValue({ records: [record('C7', 'In Progress', 'x')], total: 1 });
    await open();
    await wait(500);
    expect(mocks.updateRecord).not.toHaveBeenCalled();
  });

  it('closes the rest when one is refused, and sends only what the role lets write', async () => {
    const fields = CALL.fields.map((field) => (field.name === 'ended_at' ? { ...field, read_only: true } : field));
    mocks.describe.mockResolvedValue({ ...CALL, fields });
    mocks.listRecords.mockResolvedValue({ records: [record('C7', 'In Progress', 'x'), record('C8', 'Ringing', 'y')], total: 2 });
    mocks.updateRecord.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'Outcome is required', 'outcome'));
    await open();
    await wait(500);
    expect(mocks.updateRecord.mock.calls).toEqual([['voice_call', 'C7', { status: 'Completed' }], ['voice_call', 'C8', { status: 'Failed' }]]);
    await click('Phone');
    expect(screen.getByText('Could not close a call that was left open: Outcome is required')).toBeTruthy();
  });

  it('leaves alone the calls of another tab and its own', async () => {
    const other = new Tabs();
    other.onmessage = ({ data }) => (data as { type: string }).type === 'who' && other.postMessage({ type: 'live', keys: ['practice:theirs'] });
    await open();
    await ring();
    const own = mocks.saveRecordByKey.mock.calls[0]![2].slice('practice:'.length);
    mocks.listRecords.mockImplementation(async () => {
      // Начался, пока ждали ответа сервера.
      other.postMessage({ type: 'live', keys: ['practice:later'] });
      return { records: [record('C5', 'In Progress', 'theirs'), record('C6', 'Ringing', 'later'), record('C1', 'Ringing', own), record('C7', 'Ringing', 'x')], total: 4 };
    });
    await wait(500);
    expect(mocks.updateRecord.mock.calls.map(([, id]) => id)).toEqual(['C7']);
  });

  it('tells another tab which calls go on here', async () => {
    const heard: unknown[] = [];
    const other = new Tabs();
    other.onmessage = ({ data }) => heard.push(data);
    await open();
    await ring();
    const key = mocks.saveRecordByKey.mock.calls[0]![2];
    // О новом звонке — сразу, раньше его записи.
    expect(heard.at(-1)).toEqual({ type: 'live', keys: [key] });
    // Кончился, но ещё сохраняется: закрой его запись другая вкладка, это сохранение вернуло бы записи прежний вид.
    let saved = (_: unknown) => {};
    mocks.saveRecordByKey.mockImplementationOnce(() => new Promise((resolve) => (saved = resolve)));
    await click('Decline');
    heard.length = 0;
    other.postMessage({ type: 'who' });
    expect(heard).toEqual([{ type: 'live', keys: [key] }]);
    await act(async () => saved(stored()));
    other.postMessage({ type: 'who' });
    expect(heard.at(-1)).toEqual({ type: 'live', keys: [] });
  });
});
