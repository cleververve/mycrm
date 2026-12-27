// Письма нескольким клиентам: по одному, пока не кончатся или не случится то, после чего продолжать нельзя (docs/invoice-email.md).

import { useCallback, useEffect, useRef, useState } from 'react';

import { ApiError } from '../api';
import { t } from './i18n';
import { isUncertain } from './uncertain';

/** Чем кончилось письмо; `unknown` — ушло ли оно, неизвестно. `says` — причина уже говорит, что письмо не ушло, `code` — отказ сервера. */
export type Outcome = { state: 'sent' } | { state: 'refused' | 'unknown'; reason: string; says?: boolean; code?: string | null };

/** Готовит письмо и отдаёт то, что его отправит: пока этого не вызвали, ничего не ушло. */
export type Prepare<T> = (item: T) => Promise<() => Promise<unknown>>;

/** Письмо уже не то, на которое согласились: не отправлять его, а остальные — можно. */
export class Outdated extends Error {}

/** Письмо не принял почтовый сервер или не собрался документ: у следующих счетов будет то же. */
const REPEATED = ['mail_failed', 'template_failed'];
/** Столько таких отказов без единого принятого письма между ними — дело не в адресах. */
const MAX_REFUSALS = 3;

/** Дальше будет то же самое: сервер не отвечает, сеанса или почты нет, вошёл другой пользователь. */
const FINAL = ['mail_not_configured', 'sender_changed'];
const isHopeless = (e: unknown) =>
  !(e instanceof Outdated) && (!(e instanceof ApiError) || e.status >= 500 || e.status === 401 || FINAL.includes(e.code));

/** Ответ сервера об обогнавшем письме отсылает к списку писем формы — здесь его нет. */
const OVERTAKEN = ['already_emailed', 'already_reminded'];

const reasonOf = (e: Error): { reason: string; says: boolean } => {
  if (e instanceof ApiError && OVERTAKEN.includes(e.code)) return { reason: t('Another letter has been sent since this page was loaded, or is being sent right now: this one was not sent.'), says: true };
  // Ответ почты сервер отдаёт целой фразой: «the invoice was not sent: 550 …».
  if (e instanceof ApiError || e instanceof Outdated) return { reason: e.message, says: e instanceof ApiError && e.code === 'mail_failed' };
  return { reason: t('The server did not answer, and the letter was not sent.'), says: true };
};

/** Отправляет по одному; ответ — почему остановилась сама, `null` — дошла до конца или её остановили. */
export async function sendEach<T>(items: readonly T[], prepare: Prepare<T>, isStopped: () => boolean, onStart: (item: T) => void, onOutcome: (item: T, outcome: Outcome) => void): Promise<string | null> {
  let refusals = 0;
  for (const item of items) {
    if (isStopped()) return null;
    onStart(item);
    let send: (() => Promise<unknown>) | null = null;
    try {
      send = await prepare(item);
      // Остановили, пока письмо готовилось: оно не начато.
      if (isStopped()) return null;
      await send();
      refusals = 0;
      onOutcome(item, { state: 'sent' });
    } catch (e) {
      const failed = e instanceof Error ? e : new Error(String(e));
      if (send !== null && isUncertain(failed)) {
        const reason = failed instanceof ApiError ? failed.message : t('The answer did not arrive, so the letter may have been sent. Ask the customer or look in your mailbox before you send it again.');
        onOutcome(item, { state: 'unknown', reason });
        return reason;
      }
      const refusal = reasonOf(failed);
      onOutcome(item, { state: 'refused', ...refusal, code: failed instanceof ApiError ? failed.code : null });
      if (failed instanceof ApiError && REPEATED.includes(failed.code)) refusals += 1;
      if (isHopeless(failed) || refusals === MAX_REFUSALS) return refusal.reason;
    }
  }
  return null;
}

/** Одна отправка: что в ней было и чем она кончается. */
export interface SendRun<T> {
  items: readonly T[];
  /** Какое письмо отправляется сейчас. */
  current: string | null;
  isRunning: boolean;
  isStopping: boolean;
  /** Почему остановилась сама. */
  halted: string | null;
}

export interface SendQueue<T> {
  run: SendRun<T> | null;
  /** Итоги этой отправки и письма с неизвестным исходом из прежних: их не повторяют. */
  outcomes: ReadonlyMap<string, Outcome>;
  start: (items: readonly T[]) => void;
  /** Текущее письмо дойдёт, следующих не будет. */
  stop: () => void;
}

/** Очередь страницы: ушли с неё — следующих писем нет. `onDone` — отправка кончилась: Id отправленного; список пора перечитать. */
export function useSendQueue<T extends { id: string }>(prepare: Prepare<T>, onDone: (sent: string[]) => void): SendQueue<T> {
  const [run, setRun] = useState<SendRun<T> | null>(null);
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome>>(new Map());
  const busy = useRef(false);
  const stopped = useRef(false);
  const latest = useRef({ prepare, onDone });
  latest.current = { prepare, onDone };
  const isOpen = useRef(true);
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
    };
  }, []);

  const start = useCallback((items: readonly T[]) => {
    // Второе нажатие придёт раньше, чем кнопка исчезнет.
    if (busy.current || items.length === 0) return;
    busy.current = true;
    stopped.current = false;
    const patch = (change: Partial<SendRun<T>>) => setRun((now) => now && { ...now, ...change });
    const sent: string[] = [];
    setRun({ items, current: null, isRunning: true, isStopping: false, halted: null });
    setOutcomes((now) => new Map([...now].filter(([, outcome]) => outcome.state === 'unknown')));
    void sendEach(
      items,
      (item) => latest.current.prepare(item),
      () => stopped.current || !isOpen.current,
      (item) => patch({ current: item.id }),
      (item, outcome) => {
        if (outcome.state === 'sent') sent.push(item.id);
        setOutcomes((now) => new Map(now).set(item.id, outcome));
      },
    ).then((halted) => {
      busy.current = false;
      patch({ current: null, isRunning: false, halted });
      if (isOpen.current) latest.current.onDone(sent);
    });
  }, []);
  const stop = useCallback(() => {
    stopped.current = true;
    setRun((now) => now && { ...now, isStopping: true });
  }, []);
  return { run, outcomes, start, stop };
}

/** Можно ли выбрать строку: `yes` — выбрана сразу, `no` — только сам пользователь, `aside` — тоже сам, но не для письма, `never` — нельзя. */
export type Offer = 'yes' | 'no' | 'aside' | 'never';

export interface Choice<T> {
  /** Отмеченные, которым уйдёт письмо. */
  chosen: T[];
  /** Отмеченные, которым письма не будет: очередь их не видит. */
  aside: T[];
  offer: (row: T) => Offer;
  keyOf: (row: T) => string;
  isChosen: (row: T) => boolean;
  toggle: (row: T, on: boolean) => void;
  /** Выбрать всё, что предложено, или ничего. */
  toggleAll: (on: boolean) => void;
  /** Выбрать только эти. Появится в списке новая — сама не отметится, пока пользователь не тронет флажки. */
  only: (rows: readonly T[]) => void;
  /** Забыть, что отметил пользователь: письмо ушло, и второе по прежней отметке уходить не должно. */
  forget: (ids: readonly string[]) => void;
}

/**
 * Строки, отмеченные для отправки. Отметка — согласие на то, что было в строке: `keyOf` — всё, от чего зависит письмо; изменилось оно — отметки нет.
 * Снятое пользователем остаётся снятым. Отметка строки `aside` — согласие на другое: стало можно отправить — письмо по ней не уйдёт.
 */
export function useChoice<T extends { id: string }>(rows: readonly T[], offer: (row: T) => Offer, keyOf: (row: T) => string): Choice<T> {
  /** Id → что и для чего отметили, или `null` — сняли. */
  const [own, setOwn] = useState<ReadonlyMap<string, { key: string; aside: boolean } | null>>(new Map());
  /** Отмечено только то, что в `own`: предложенное само не отмечается. */
  const [closed, setClosed] = useState(false);
  const isChosen = (row: T) => {
    const offered = offer(row);
    const mark = own.get(row.id);
    if (offered === 'never' || mark === null) return false;
    const isSame = mark !== undefined && mark.key === keyOf(row) && mark.aside === (offered === 'aside');
    return isSame || (offered === 'yes' && !closed && !mark?.aside);
  };
  const picked = rows.filter(isChosen);
  const markOf = (row: T) => ({ key: keyOf(row), aside: offer(row) === 'aside' });
  return {
    chosen: picked.filter((row) => offer(row) !== 'aside'),
    aside: picked.filter((row) => offer(row) === 'aside'),
    offer,
    keyOf,
    isChosen,
    toggle: (row, on) => {
      // Что само не отметилось, не отметится и от чужого флажка.
      const kept = closed ? rows.filter((one) => !own.has(one.id)).map((one) => [one.id, null] as const) : [];
      setOwn((now) => new Map([...now, ...kept]).set(row.id, on ? markOf(row) : null));
      setClosed(false);
    },
    only: (wanted) => {
      setOwn(new Map(rows.map((row) => [row.id, wanted.includes(row) ? markOf(row) : null])));
      setClosed(true);
    },
    forget: (ids) => setOwn((now) => new Map([...now].filter(([id]) => !ids.includes(id)))),
    // «Все» — все предложенные: их и так выбрали бы, отдельная отметка им не нужна.
    toggleAll: (on) => {
      setOwn(new Map(on ? [] : rows.map((row) => [row.id, null])));
      setClosed(false);
    },
  };
}
