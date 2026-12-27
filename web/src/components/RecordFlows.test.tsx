// @vitest-environment jsdom
// Флоу на карточке (docs/flows.md, MC-71): нажатие, состояние запуска и как часто о нём спрашивают. Подменён `fetch`.
import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FlowRun, RecordFlows as Flows } from '../api';
import { RecordFlows } from './RecordFlows';

const CARD = '/api/records/invoice/a01/flows';
const button = (busy = false, id = 'B1', label = 'Send to billing') => ({ id, label, busy });
const run = (extra: Partial<FlowRun> = {}): FlowRun => ({
  id: 7,
  flow: { id: 'B1', label: 'Send to billing' },
  event: 'requested',
  user: { id: 'U1', name: 'Dana' },
  created_date: '2026-12-26T08:00:00Z',
  is_recent: true,
  status: 'pending',
  run_status: null,
  run_ended_at: null,
  ...extra,
});
const COMPLETED = { status: 'done', run_status: 'completed', run_ended_at: '2027-03-04T08:00:00Z' } as const;

let card: Flows;
let answer: () => Response | Promise<Response>;
let sent: string[];
let visibility: DocumentVisibilityState;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const looks = () => sent.filter((request) => request.startsWith('GET')).length;
const presses = () => sent.filter((request) => request.startsWith('POST'));

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-26T08:00:05Z') });
  card = { buttons: [button()], runs: [] };
  answer = () => json(202, { id: 7 });
  sent = [];
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    sent.push(`${init.method} ${path}`);
    return init.method === 'GET' ? json(200, card) : answer();
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Проходит столько времени, и всё, что за него случилось, показано. */
const pass = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
/** По полминуты: таймеры ставит отрисовка, а она бывает только между шагами. */
const passMinutes = async (minutes: number) => {
  for (let i = 0; i < minutes * 2; i++) await pass(30_000);
};
const passHour = () => passMinutes(60);
async function open(isAdmin = false) {
  const view = render(
    <MemoryRouter>
      <RecordFlows object="invoice" id="a01" isAdmin={isAdmin} />
    </MemoryRouter>,
  );
  await pass();
  return view;
}
const theButton = (name = 'Send to billing') => screen.getByRole('button', { name });
const isBusy = () => theButton().getAttribute('aria-disabled') === 'true';
const said = () => screen.getByRole('status').textContent;
const cells = () => screen.getAllByRole('row').slice(1).map((row) => [...row.querySelectorAll('td')].map((cell) => cell.textContent));
const show = async (state: DocumentVisibilityState) => {
  visibility = state;
  fireEvent(document, new Event('visibilitychange'));
  await pass();
};

describe('flows of a record', () => {
  it('take no place when there is nothing to show', async () => {
    card = { buttons: [], runs: [] };
    const { container } = await open();
    expect([container.innerHTML, looks()]).toEqual(['', 1]);
    await passHour();
    expect(looks()).toBe(1);
  });

  it('are pressed once, and the end of the run comes by itself', async () => {
    await open();
    expect([said(), isBusy(), screen.queryByRole('table')]).toEqual(['', false, null]);
    theButton().focus();
    let arrive!: () => void;
    answer = () => new Promise((resolve) => (arrive = () => resolve(json(202, { id: 7 }))));
    fireEvent.click(theButton());
    fireEvent.click(theButton());
    await pass();
    expect([presses(), isBusy(), said()]).toEqual([[`POST ${CARD}/B1`], true, 'Send to billing: Waiting to start']);
    card = { buttons: [button(true)], runs: [run()] };
    arrive();
    await pass();
    expect([looks(), isBusy()]).toEqual([2, true]);
    fireEvent.click(theButton());
    expect(presses()).toHaveLength(1);

    card = { buttons: [button()], runs: [run({ status: 'done', run_status: 'started' })] };
    await pass(2000);
    expect([looks(), isBusy(), said()]).toEqual([3, false, 'Send to billing: Started']);
    card = { buttons: [button()], runs: [run(COMPLETED)] };
    await pass(3000);
    expect([looks(), said()]).toEqual([4, 'Send to billing: Completed']);
    expect(cells()[0]!.slice(0, 3)).toEqual(['Send to billing', 'Completed', 'Dana']);
    expect(cells()[0]![4]).toContain('2027');
    // Кончено — спрашивать не о чем; фокус всё это время на кнопке.
    await passHour();
    expect([looks(), document.activeElement]).toEqual([4, theButton()]);
  });

  it('stay busy until the list knows about the press', async () => {
    await open();
    fireEvent.click(theButton());
    // Перечень отстал: нажатия в нём ещё нет.
    await pass();
    expect([looks(), isBusy()]).toEqual([2, true]);
  });

  it('do not press again while Enter is held', async () => {
    await open();
    const held = (repeat: boolean) => {
      const event = createEvent.keyDown(theButton(), { key: 'Enter', repeat });
      fireEvent(theButton(), event);
      return event.defaultPrevented;
    };
    expect([held(false), held(true)]).toEqual([false, true]);
  });

  it('are asked about less and less often, and not for ever', async () => {
    card.runs = [run({ status: 'done', run_status: 'started' })];
    await open();
    await pass(2000);
    expect(looks()).toBe(2);
    await pass(2000);
    expect(looks()).toBe(2);
    await pass(1000);
    expect(looks()).toBe(3);
    expect(screen.queryByRole('button', { name: 'Refresh' })).toBeNull();
    await passMinutes(20);
    expect(looks()).toBe(21);
    theButton('Refresh').focus();
    fireEvent.click(theButton('Refresh'));
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Flows' }));
    await pass();
    expect(looks()).toBe(22);
    await pass(2000);
    expect(looks()).toBe(23);
  });

  it('are not asked about while the tab is hidden', async () => {
    card.runs = [run()];
    await open();
    await show('hidden');
    await passMinutes(30);
    expect(looks()).toBe(1);
    // Вернулись — сразу, а не через паузу.
    await show('visible');
    expect(looks()).toBe(2);
    await pass(2000);
    expect(looks()).toBe(2);
    await pass(1000);
    expect(looks()).toBe(3);
    // Пока не смотрели, запуск состарился: показать, чем он кончился, всё равно нужно — один раз.
    await show('hidden');
    await passHour();
    card.runs = [run({ is_recent: false })];
    await show('visible');
    await passMinutes(5);
    expect(looks()).toBe(4);
  });

  it('are not waited for when they are old', async () => {
    // Флоу без onEnd остаётся начатым навсегда.
    card.runs = [run({ is_recent: false, status: 'done', run_status: 'started' })];
    await open();
    await passHour();
    expect([looks(), cells().length, screen.queryByText(/have not ended yet/), screen.queryByRole('button', { name: 'Refresh' })]).toEqual([1, 1, null, null]);
  });

  it('are waited for whatever the clock of this computer says', async () => {
    for (const now of ['2026-12-26T14:00:00Z', '2026-12-26T02:00:00Z']) {
      cleanup();
      vi.setSystemTime(new Date(now));
      sent = [];
      card = { buttons: [button()], runs: [] };
      await open();
      card = { buttons: [button(true)], runs: [run()] };
      fireEvent.click(theButton());
      await pass();
      expect([looks(), isBusy()], now).toEqual([2, true]);
      card = { buttons: [button()], runs: [run(COMPLETED)] };
      await pass(2000);
      expect([looks(), isBusy(), said()], now).toEqual([3, false, 'Send to billing: Completed']);
    }
  });

  it('can be looked at again by hand while Flowman is away', async () => {
    for (const status of ['pending', 'sending'] as const) {
      cleanup();
      sent = [];
      card = { buttons: [button(true)], runs: [run({ is_recent: false, status })] };
      await open();
      await passHour();
      expect([looks(), isBusy()], status).toEqual([1, true]);
      theButton('Refresh').focus();
      fireEvent.click(theButton('Refresh'));
      await pass();
      expect([looks(), document.activeElement], status).toEqual([2, theButton('Refresh')]);
      card = { buttons: [button()], runs: [run({ is_recent: false, ...COMPLETED })] };
      fireEvent.click(theButton('Refresh'));
      await pass();
      expect([isBusy(), screen.queryByRole('button', { name: 'Refresh' })], status).toEqual([false, null]);
    }
  });

  it('are pressed independently of each other', async () => {
    const [one, two] = [button(false, 'B1', 'One'), button(false, 'B2', 'Two')];
    card.buttons = [one, two];
    await open();
    const busy = () => ['One', 'Two'].map((name) => theButton(name).getAttribute('aria-disabled') === 'true');
    const waiting: ((answer: Response) => void)[] = [];
    answer = () => new Promise((resolve) => waiting.push(resolve));
    fireEvent.click(theButton('One'));
    fireEvent.click(theButton('Two'));
    expect([busy(), said()]).toEqual([[true, true], 'Two: Waiting to start']);
    // Вторая ответила первой и уже кончилась, о первой ещё ничего не известно.
    card.runs = [run({ id: 8, flow: { id: 'B2', label: 'Two' }, ...COMPLETED })];
    waiting[1]!(json(202, { id: 8 }));
    await pass();
    expect([busy(), said()]).toEqual([[true, false], 'Two: Completed']);

    // Отказ первой не освобождает вторую, нажатую снова, и не стирает того, что о ней сказано.
    fireEvent.click(theButton('Two'));
    waiting[0]!(json(409, { error: { code: 'already_requested', message: 'this flow is already requested', field: null } }));
    await pass();
    expect([busy(), said(), screen.getByRole('alert').textContent]).toEqual([[false, true], 'Two: Waiting to start', 'this flow is already requested']);
    waiting[2]!(json(202, { id: 9 }));
    await pass();
    expect([busy(), said()]).toEqual([[false, true], 'Two: Waiting to start']);
    expect(presses()).toHaveLength(3);
  });

  it('are asked about again after a lost answer', async () => {
    card.runs = [run()];
    await open();
    let isLost = true;
    const working = globalThis.fetch;
    vi.stubGlobal('fetch', (path: string, init: RequestInit) => (isLost ? (sent.push(`${init.method} ${path}`), Promise.reject(new Error('no network'))) : working(path, init)));
    await pass(2000);
    expect([looks(), screen.getByRole('alert').textContent, cells().length]).toEqual([2, 'no network', 1]);
    isLost = false;
    card.runs = [run(COMPLETED)];
    await pass(3000);
    expect([screen.queryByRole('alert'), cells()[0]![1]]).toEqual([null, 'Completed']);
  });

  it('say why a press was refused, and when it may have worked', async () => {
    await open();
    answer = () => json(409, { error: { code: 'already_requested', message: 'this flow is already requested', field: null } });
    card = { buttons: [button(true)], runs: [run({ id: 6 })] };
    fireEvent.click(theButton());
    await pass();
    expect([screen.getByRole('alert').textContent, isBusy(), said(), cells().length]).toEqual(['this flow is already requested', true, '', 1]);

    card = { buttons: [button()], runs: [run({ id: 6, ...COMPLETED })] };
    await pass(2000);
    answer = () => Promise.reject(new Error('no network'));
    fireEvent.click(theButton());
    await pass();
    expect(screen.getByRole('alert').textContent).toMatch(/may be recorded already: Send to billing\. Check the runs below/);
    expect(isBusy()).toBe(false);
    answer = () => json(503, { error: { code: 'unavailable', message: 'try again in a minute', field: null } });
    fireEvent.click(theButton());
    await pass();
    expect(screen.getByRole('alert').textContent).toMatch(/may be recorded already/);
  });

  it('say what became of each run, and to an administrator — why', async () => {
    const runs = [
      run({ id: 5, status: 'failed' }),
      run({ id: 4, status: 'done', run_status: 'failed', run_ended_at: '2027-03-04T08:00:00Z' }),
      run({ id: 3, status: 'done', run_status: 'cancelled', run_ended_at: '2027-03-04T08:00:00Z' }),
      // Об успехе сообщили раньше, чем дошёл ответ на доставку.
      run({ id: 2, status: 'sending', run_status: 'completed', run_ended_at: '2027-03-04T08:00:00Z', user: null }),
    ];
    card = { buttons: [], runs };
    await open();
    expect(cells().map((row) => row[1])).toEqual(['Not delivered', 'Failed', 'Cancelled', 'Completed']);
    expect([cells()[0]!.length, cells()[0]![4], cells()[3]![2]]).toEqual([5, '–', '']);
    expect(screen.queryByRole('link')).toBeNull();
    cleanup();

    const url = 'https://flows.example.com/executions';
    card.runs = [
      { ...runs[1]!, error: null, run_error: 'Communication error: 502', run_id: 41, flowman_url: url },
      { ...runs[0]!, event: 'changed', error: 'Flowman refused with 404', run_error: null, run_id: null, flowman_url: url },
    ];
    await open(true);
    const [failed, refused] = cells();
    expect(failed!.slice(5)).toEqual(['Communication error: 502', 'Run 41']);
    expect(refused!.slice(5)).toEqual(['Flowman refused with 404', 'Runs']);
    expect(refused![2]).toBe('DanaChanged');
    expect(screen.getByRole('link', { name: 'Run 41' }).getAttribute('href')).toBe(url);
    expect(screen.getAllByRole('link', { name: 'Send to billing' })[0]!.getAttribute('href')).toBe('/setup/invoice/flows/B1');
  });
});
