// Работающий софтфон страницы (docs/softphone.md): адаптер, звонки в панели и их записи Phone Call. Без React: живёт, пока открыта
// CRM, и страниц не замечает.
import { api, type Channel, type ObjectDescribe, type RecordData } from '../api';
import { t } from '../lib/i18n';
import {
  CALL_KEY,
  CALL_OBJECT,
  SILENT,
  callBody,
  isIncoming,
  isLive,
  notesBody,
  openCallsFilter,
  orphanBody,
  otherNumber,
  permitted,
  receive,
  recordKey,
  sameNumber,
  type CallLink,
  type CallNotes,
  type Callers,
} from './calls';
import { practicePhone, type Partner } from './practice';
import { VERSION, readMessage, type Ability, type Adapter, type CallCommand, type CallSnapshot } from './protocol';

/** Столько ждут после последней буквы заметок: сохранение идёт полным путём записи, на каждую букву оно ни к чему. */
export const NOTES_PAUSE = 1500;
/** Столько другим вкладкам на ответ, какие звонки идут у них. */
export const TABS_PAUSE = 500;
const MAX_OPEN_CALLS = 200;
/** Длиннее сервер номер не ищет. */
const MAX_NUMBER = 80;

/** Звонок в панели. */
export interface PhoneCall {
  call: CallSnapshot;
  /** Запись Phone Call; `null` — ещё не сохранена. */
  recordId: string | null;
  notes: CallNotes;
  callers: Callers;
  /** Нажали Done: ждём, пока сохранится. */
  finishing: boolean;
  /** Есть то, чего в записи ещё нет. */
  unsaved: boolean;
  /** Почему не сохранилось: сам звонок, заметки. */
  errors: string[];
}

export interface PhoneState {
  can: readonly Ability[];
  /** Новые сверху; кончившийся остаётся до Done. */
  calls: readonly PhoneCall[];
  /** Сбой, который ни к одному звонку не относится. */
  error: string | null;
  open: boolean;
  /** Phone Call глазами сотрудника: что его роль даёт писать. `null` — ещё не спрашивали: до первого звонка оно не нужно. */
  describe: ObjectDescribe | null;
  /** Id записи → когда её последней сохранил телефон: карточка по этому узнаёт, что устарела. */
  saved: ReadonlyMap<string, number>;
}

/** То, что о звонке знает только страница. */
interface Line {
  key: string;
  call: CallSnapshot;
  link: CallLink | undefined;
  recordId: string | null;
  notes: CallNotes;
  /** Заметки, какими их знает запись. */
  saved: CallNotes;
  /** Человек писал здесь: ответ сервера его текста не заменяет. */
  touched: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Последнее отправленное тело: удержание записи не касается, и второй раз то же не шлётся. */
  sent: string;
  queue: Promise<void>;
  waiting: number;
  callError: string | null;
  notesError: string | null;
  callers: Callers;
  finishing: boolean;
}

type TabMessage = { type: 'who' } | { type: 'live'; keys: string[] };

/** Когда вкладка с идущими звонками ушла: ключ записи → время. Читает та, что откроется следом, — может быть, через день. */
const LEFT = 'mycrm-phone-left';
function leftAt(): Record<string, string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(LEFT) ?? '{}');
    return typeof stored === 'object' && stored !== null ? (stored as Record<string, string>) : {};
  } catch {
    // Хранилище закрыто или испорчено: конец звонка поставят по последнему сохранению.
    return {};
  }
}
function keepLeft(left: Record<string, string>): void {
  try {
    if (Object.keys(left).length === 0) localStorage.removeItem(LEFT);
    else localStorage.setItem(LEFT, JSON.stringify(left));
  } catch {
    // См. `leftAt`.
  }
}
/** Столько помнят время ухода: запись давно закрыл кто-то другой, или её не закрыть вовсе. */
const LEFT_KEPT = 30 * 24 * 3600 * 1000;
/** Убирает времена закрытых записей — и только их: рядом могут лежать времена другого сотрудника этого компьютера. */
function forgetLeft(closed: readonly string[], now: number): void {
  const fresh = Object.entries(leftAt()).filter(([key, time]) => !closed.includes(key) && now - Date.parse(time) < LEFT_KEPT);
  keepLeft(Object.fromEntries(fresh));
}

/** Адаптеры, встроенные в страницу; незнакомый этой сборке — `undefined`. */
const ADAPTERS: Partial<Record<string, () => Adapter & { partner?: Partner }>> = { practice: () => practicePhone() };

/** Канал, на котором работает телефон: первый по имени из тех, с чьим адаптером страница умеет говорить. */
export function phoneChannel(channels: readonly Channel[]): Channel | null {
  const usable = channels.filter((channel) => channel.kind === 'phone' && ADAPTERS[channel.adapter] !== undefined);
  return usable.sort((a, b) => (a.key < b.key ? -1 : 1))[0] ?? null;
}

const textOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const textIn = (record: RecordData, name: string) => (typeof record[name] === 'string' ? record[name] : '');
const isDirty = (line: Line) => notesBody(line.saved, line.notes) !== null;

export class PhoneSession {
  readonly channel: Channel;
  /** Другая сторона учебного софтфона; у настоящей телефонии её нет. */
  readonly partner: Partner | null;
  #adapter: Adapter;
  #user: { name: string; language: string };
  #heard = SILENT;
  #lines = new Map<string, Line>();
  /** Номер, который только что набрали, и чей он: звонок придёт отдельным сообщением. */
  #dialed: { number: string; link: CallLink | undefined } | null = null;
  #tabs: BroadcastChannel | null = null;
  /** Звонки других вкладок, ключами записей. */
  #elsewhere = new Set<string>();
  #orphans: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  #listeners = new Set<() => void>();
  #describe: Promise<ObjectDescribe | null> | null = null;
  #state: PhoneState = { can: [], calls: [], error: null, open: false, describe: null, saved: new Map() };

  constructor(channel: Channel, user: { name: string; language: string }) {
    const adapter = ADAPTERS[channel.adapter]!();
    this.channel = channel;
    this.partner = adapter.partner ?? null;
    this.#adapter = adapter;
    this.#user = user;
  }

  start(): void {
    if (typeof BroadcastChannel !== 'undefined') {
      this.#tabs = new BroadcastChannel('mycrm-phone');
      this.#tabs.onmessage = ({ data }: MessageEvent<TabMessage>) => {
        if (data.type === 'live') data.keys.forEach((key) => this.#elsewhere.add(key));
        else this.#tellTabs();
      };
    }
    window.addEventListener('pagehide', this.#leave);
    this.#adapter.listen(this.#hear);
    this.#adapter.send({ type: 'init', version: VERSION, user: { name: this.#user.name }, language: this.#user.language });
  }

  /**
   * Вкладка закрывается, и звонки обрываются вместе с ней: когда — пригодится тому, кто будет закрывать их записи. Кончившийся, но
   * не сохранённый звонок оставляет своё время конца: его запись так и стоит открытой.
   */
  #leave = (): void => {
    const open = [...this.#lines.values()].filter((line) => isLive(line.call) || line.waiting > 0 || line.callError !== null);
    if (open.length === 0) return;
    const now = new Date().toISOString();
    keepLeft({ ...leftAt(), ...Object.fromEntries(open.map((line) => [recordKey(this.channel.key, line.key), line.call.endedAt ?? now])) });
  };

  /** Начатые сохранения доходят до конца: рвётся только голос. */
  close(): void {
    // Вошёл другой сотрудник: `pagehide` этому телефону уже не достанется.
    this.#leave();
    this.#closed = true;
    clearTimeout(this.#orphans);
    for (const line of this.#lines.values()) clearTimeout(line.timer);
    this.#listeners.clear();
    window.removeEventListener('pagehide', this.#leave);
    this.#tabs?.close();
    this.#adapter.close();
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  readonly state = (): PhoneState => this.#state;

  readonly setOpen = (open: boolean): void => this.#show({ open });

  /** Набирает номер; `link` — чей он, если его набрали с карточки. */
  readonly dial = (number: string, link?: CallLink): void => {
    this.#show({ open: true, error: null });
    // Второй щелчок двойного щелчка: туда уже звонят.
    const already = [...this.#lines.values()].some(({ call }) => call.state === 'ringing' && call.direction === 'outbound' && sameNumber(call.to, number));
    if (already) return;
    this.#dialed = { number, link };
    this.#adapter.send({ type: 'dial', number });
  };

  readonly act = (type: CallCommand, key: string): void => {
    this.#show({ error: null });
    this.#adapter.send({ type, key });
  };

  readonly write = (key: string, changes: Partial<CallNotes>): void => {
    const line = this.#lines.get(key);
    if (!line) return;
    line.notes = { ...line.notes, ...changes };
    line.touched = true;
    clearTimeout(line.timer);
    line.timer = setTimeout(() => this.#flush(line), NOTES_PAUSE);
    this.#show();
  };

  /** Убирает кончившийся звонок, когда всё сохранено; не сохранилось — остаётся вместе с причиной. */
  readonly done = (key: string): void => {
    const line = this.#lines.get(key);
    if (!line || line.finishing || isLive(line.call)) return;
    line.finishing = true;
    clearTimeout(line.timer);
    this.#enqueue(line, async () => {
      await this.#saveNotes(line);
      line.finishing = false;
      if (line.callError === null && !isDirty(line)) this.#lines.delete(key);
    });
  };

  /** Убирает звонок, который не удаётся сохранить. */
  readonly discard = (key: string): void => {
    const line = this.#lines.get(key);
    if (!line || isLive(line.call)) return;
    clearTimeout(line.timer);
    this.#lines.delete(key);
    this.#show();
  };

  /** Повторяет неудавшиеся сохранения: сеанс кончался, и сотрудник вошёл снова. */
  retry(): void {
    for (const line of this.#lines.values()) {
      if (line.callError !== null || line.notesError !== null) this.#enqueue(line, () => this.#saveNotes(line));
    }
  }

  #hear = (raw: unknown): void => {
    const message = readMessage(raw);
    if (message?.type === 'error') {
      // Набор мог не состояться: его связь не должна достаться следующему звонку на этот номер.
      this.#dialed = null;
      return this.#show({ error: message.message, open: true });
    }
    if (!message) return;
    const before = this.#heard;
    this.#heard = receive(before, message);
    if (this.#heard === before) return;
    if (message.type === 'call') return this.#follow(message.call);
    this.#show();
    if (!before.ready) this.#lookForOrphans();
  };

  #follow(call: CallSnapshot): void {
    let line = this.#lines.get(call.key);
    if (!line) {
      line = this.#newLine(call);
      this.#lines.set(call.key, line);
      // Раньше записи: иначе открывшаяся вкладка нашла бы запись, о которой ещё не слышала, и закрыла бы её.
      this.#tellTabs();
      void this.#identify(line);
      if (isIncoming(call)) this.#show({ open: true });
    }
    line.call = call;
    this.#saveCall(line);
    if (!isLive(call)) this.#flush(line);
    this.#show();
  }

  #newLine(call: CallSnapshot): Line {
    const dialed = call.direction === 'outbound' && this.#dialed && sameNumber(call.to, this.#dialed.number) ? this.#dialed : null;
    if (dialed) this.#dialed = null;
    const empty = { description: '', outcome: '' };
    return {
      key: call.key, call, link: dialed?.link, recordId: null, notes: empty, saved: empty, touched: false, timer: undefined, sent: '',
      queue: Promise.resolve(), waiting: 0, callError: null, notesError: null, callers: null, finishing: false,
    };
  }

  async #identify(line: Line): Promise<void> {
    const number = otherNumber(line.call).slice(0, MAX_NUMBER);
    // У внутреннего звонка собеседник — сотрудник, а не запись.
    if (line.call.direction === 'internal' || !/\d/.test(number)) line.callers = { matches: [], more: false };
    else {
      line.callers = await api.phoneMatches(number).then(({ matches, more }) => ({ matches, more }), () => 'failed' as const);
      this.#show();
    }
  }

  /** Запросы одного звонка идут по очереди: конец разговора не обгонит его начала. */
  #enqueue(line: Line, job: () => Promise<void>): void {
    line.waiting += 1;
    // Сбой одного запроса очередь не останавливает: следующий несёт всю картину звонка.
    const failed = (error: unknown) => void (line.callError = textOf(error));
    line.queue = line.queue.then(job).catch(failed).finally(() => {
      line.waiting -= 1;
      this.#show();
    });
    this.#show();
  }

  #saveCall(line: Line): void {
    const { call } = line;
    const sent = JSON.stringify(callBody(call, this.channel.label));
    if (sent === line.sent && line.callError === null) return;
    line.sent = sent;
    this.#enqueue(line, () => this.#put(line, call));
  }

  /** Не узнали — пока решает сервер, а спросим снова со следующим сохранением. */
  #described(): Promise<ObjectDescribe | null> {
    this.#describe ??= api.describe(CALL_OBJECT, undefined, true).then(
      (describe) => {
        this.#show({ describe });
        return describe;
      },
      () => (this.#describe = null),
    );
    return this.#describe;
  }

  async #put(line: Line, call: CallSnapshot): Promise<void> {
    const describe = await this.#described();
    const saving = line.recordId === null ? 'create' : 'edit';
    const open = <T,>(fields: Record<string, T>) => (describe ? permitted(fields, describe, saving) : fields);
    // Связь — только пока записи нет: потом её мог поправить человек. Запись, с карточки которой набрали, назвать нельзя — не уходит
    // и её клиент: получив одного клиента, сервер контакт искать бы уже не стал.
    const link = open(saving === 'create' && line.link ? line.link : {});
    const main = line.link && ('contact_id' in line.link ? 'contact_id' : Object.keys(line.link)[0]);
    const body = { ...(main !== undefined && main in link && link), ...open(callBody(call, this.channel.label)) };
    try {
      const record = await api.saveRecordByKey(CALL_OBJECT, CALL_KEY, recordKey(this.channel.key, line.key), body);
      line.recordId = record.id;
      line.callError = null;
      // Звонок, переживший перезагрузку, приходит со своими заметками.
      if (!line.touched) line.notes = line.saved = { description: textIn(record, 'description'), outcome: textIn(record, 'outcome') };
      this.#remember(record);
    } catch (error) {
      line.callError = textOf(error);
    }
  }

  #flush(line: Line): void {
    clearTimeout(line.timer);
    if (isDirty(line)) this.#enqueue(line, () => this.#saveNotes(line));
  }

  async #saveNotes(line: Line): Promise<void> {
    if (line.callError !== null) await this.#put(line, line.call);
    const { notes } = line;
    const body = notesBody(line.saved, notes);
    if (body === null) line.notesError = null;
    // Записи нет — причина уже видна, а заметки ждут в панели.
    if (body === null || line.recordId === null) return;
    try {
      const record = await api.updateRecord(CALL_OBJECT, line.recordId, body);
      line.saved = notes;
      line.notesError = null;
      this.#remember(record);
    } catch (error) {
      line.notesError = textOf(error);
    }
  }

  #remember(record: RecordData): void {
    const at = Date.parse(String(record.system_modstamp ?? record.last_modified_date));
    this.#show({ saved: new Map(this.#state.saved).set(record.id, at) });
  }

  #tellTabs(): void {
    const live = [...this.#lines.values()].filter((line) => isLive(line.call) || line.waiting > 0);
    this.#tabs?.postMessage({ type: 'live', keys: live.map((line) => recordKey(this.channel.key, line.key)) } satisfies TabMessage);
  }

  #lookForOrphans(): void {
    this.#tabs?.postMessage({ type: 'who' } satisfies TabMessage);
    this.#orphans = setTimeout(() => {
      this.#closeOrphans().catch((error: unknown) => this.#show({ error: textOf(error) }));
    }, TABS_PAUSE);
  }

  /** Звонки, оборванные перезагрузкой: сами они уже не кончатся. */
  async #closeOrphans(): Promise<void> {
    // Раньше списка: вкладка, открытая заодно с этой, успела бы закрыть запись и убрать время, пока эта ждёт ответа сервера.
    const left = leftAt();
    const { records } = await api.listRecords(CALL_OBJECT, { filter: openCallsFilter(this.channel.key), limit: MAX_OPEN_CALLS });
    const describe = records.length > 0 ? await this.#described() : null;
    const closed: string[] = [];
    const failures: string[] = [];
    for (const record of records) {
      if (this.#closed) return;
      const key = String(record[CALL_KEY]);
      // Каждый раз заново: пока закрывали прежние, мог начаться новый.
      const alive = new Set([...this.#elsewhere, ...this.#heard.calls.map((call) => recordKey(this.channel.key, call.key))]);
      const whole = orphanBody(record, alive, left[key]);
      const body = whole && describe ? permitted(whole, describe, 'edit') : whole;
      // Статус роль править не даёт: один конец запись не закрыл бы, а сдвигался бы с каждым открытием CRM.
      if (!body || !('status' in body)) continue;
      try {
        this.#remember(await api.updateRecord(CALL_OBJECT, record.id, body));
        closed.push(key);
      } catch (error) {
        // Один отказ не оставляет открытыми остальных; этот звонок попробуют закрыть при следующем открытии.
        failures.push(textOf(error));
      }
    }
    forgetLeft(closed, Date.now());
    if (failures.length > 0) this.#show({ error: t('Could not close a call that was left open: {reason}', { reason: failures[0]! }) });
  }

  #show(changes: Partial<PhoneState> = {}): void {
    this.#state = {
      ...this.#state,
      ...changes,
      can: this.#heard.can,
      calls: [...this.#lines.values()].reverse().map((line) => ({
        call: line.call,
        recordId: line.recordId,
        notes: line.notes,
        callers: line.callers,
        finishing: line.finishing,
        unsaved: line.waiting > 0 || line.callError !== null || isDirty(line),
        errors: [line.callError, line.notesError].filter((text) => text !== null),
      })),
    };
    for (const listener of this.#listeners) listener();
  }
}
