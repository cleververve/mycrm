import { useEffect, useRef, useState, type ReactNode } from 'react';

import { useFocusAfter } from '../hooks';
import { t } from '../lib/i18n';
import type { Choice, Outcome, SendQueue } from '../lib/sendQueue';
import { LeaveGuard } from './LeaveGuard';

interface Props<T> {
  queue: SendQueue<T>;
  choice: Choice<T>;
  customerOf: (item: T) => string | undefined;
  /** Кнопка: «Send letters (3)». */
  label: string;
  /** Слать нечем, нельзя или список ещё перечитывается: об этом страница говорит сама. */
  disabled: boolean;
  /** Строки, которые сейчас в списке: у них исход виден на месте. */
  listed: readonly T[];
  nameOf: (item: T) => string;
  /** Что ещё сделать с отмеченным. */
  children?: ReactNode;
}

/** Отправка отмеченных писем: вопрос, ход с кнопкой Stop, итог. Настоящих писем обратно не вернуть, поэтому сначала вопрос. */
export function SendMany<T extends { id: string }>({ queue, choice, customerOf, label, disabled, listed, nameOf, children }: Props<T>) {
  const { run, outcomes, start, stop } = queue;
  const { chosen, keyOf } = choice;
  /** О каких письмах спросили: число в вопросе не меняется, а перестала хоть одна строка быть той же — вопрос закрыт. */
  const [asked, setAsked] = useState<readonly T[] | null>(null);
  const keys = new Map(chosen.map((item) => [item.id, keyOf(item)]));
  const isSame = asked !== null && asked.every((item) => keys.get(item.id) === keyOf(item));
  const phase = run?.isRunning ? 'sending' : isSame ? 'asking' : run ? 'done' : 'idle';
  const open = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const halt = useRef<HTMLButtonElement>(null);
  const summary = useRef<HTMLParagraphElement>(null);
  const answered = useRef(false);
  useFocusAfter(phase, () => {
    if (phase === 'asking') return cancel.current;
    if (phase === 'sending') return halt.current;
    // Письма отправлены — к итогу; передумали — к кнопке, с которой начали.
    return answered.current ? summary.current : open.current;
  });
  useEffect(() => {
    if (asked && !isSame) setAsked(null);
  }, [asked, isSame]);

  const ended = run?.items.filter((item) => outcomes.has(item.id)) ?? [];
  const count = (state: Outcome['state']) => ended.filter((item) => outcomes.get(item.id)?.state === state).length;
  const [sent, refused, unknown] = [count('sent'), count('refused'), count('unknown')];
  const left = run ? run.items.length - ended.length : 0;
  const said = run && [
    t('Sent {sent} of {total}.', { sent, total: run.items.length }),
    refused > 0 && t('{count, plural, one {# letter was not sent.} other {# letters were not sent.}}', { count: refused }),
    unknown > 0 && t('{count, plural, one {It is not known whether # letter was sent.} other {It is not known whether # letters were sent.}}', { count: unknown }),
    !run.isRunning && left > 0 && t('{count, plural, one {# letter was not started.} other {# letters were not started.}}', { count: left }),
  ];
  // Строка могла уйти из списка — например, счёт тем временем отправил коллега; почему письмо не ушло, скажет итог.
  const gone = run?.isRunning ? [] : ended.filter((item) => outcomes.get(item.id)?.state !== 'sent' && !listed.some((one) => one.id === item.id));

  return (
    <div className="send-many">
      {phase === 'sending' && (
        <LeaveGuard title={t('Letters are being sent')} question={t('Letters are being sent. If you leave, the one being sent now still goes, and the rest do not.')} stay={t('Stay')} />
      )}
      <p ref={summary} role="status" tabIndex={-1} className={run ? undefined : 'visually-hidden'}>
        {said && said.filter(Boolean).join(' ')}
      </p>
      {run?.halted && !run.isRunning && <p className="email-problem">{t('Sending has stopped: {reason}', { reason: run.halted })}</p>}
      {gone.length > 0 && (
        <ul className="hint">
          {gone.map((item) => (
            <li key={item.id}>
              {nameOf(item)}: <Reason outcome={outcomes.get(item.id)} />
            </li>
          ))}
        </ul>
      )}
      {/* Ключи: иначе React отдал бы место Stop вместе с фокусом кнопке отправки. */}
      {phase === 'sending' ? (
        <div key="stop" className="form-actions">
          <button ref={halt} type="button" aria-disabled={run?.isStopping} onClick={stop}>
            {run?.isStopping ? t('Stopping after this letter…') : t('Stop')}
          </button>
        </div>
      ) : asked && isSame ? (
        <div key="ask" className="card leave-question" role="alertdialog" aria-label={t('Send the letters?')}>
          <span>
            {t('{letters, plural, one {# letter} other {# letters}} to {customers, plural, one {# customer} other {# customers}} will be sent. A letter that is sent cannot be taken back.', { letters: asked.length, customers: new Set(asked.map(customerOf)).size })}
          </span>
          <button
            type="button"
            className="primary"
            disabled={disabled}
            onClick={() => {
              answered.current = true;
              setAsked(null);
              start(asked);
            }}
          >
            {t('{count, plural, one {Send # letter} other {Send # letters}}', { count: asked.length })}
          </button>
          {/* Фокус здесь: удержанный Enter не должен отправить письма. */}
          <button ref={cancel} type="button" onClick={() => setAsked(null)}>
            {t('Cancel')}
          </button>
        </div>
      ) : (
        <div key="open" className="form-actions">
          <button
            ref={open}
            type="button"
            className="primary"
            disabled={disabled || chosen.length === 0}
            onClick={() => {
              answered.current = false;
              setAsked(chosen);
            }}
          >
            {label}
          </button>
          {children}
        </div>
      )}
    </div>
  );
}

function Reason({ outcome }: { outcome: Outcome | undefined }) {
  return <>{outcome && outcome.state !== 'sent' && outcome.reason}</>;
}

/** Что стало с письмом строки в этой отправке. */
export function SendResult<T>({ queue, id }: { queue: SendQueue<T>; id: string }) {
  const outcome = queue.outcomes.get(id);
  if (queue.run?.current === id && !outcome) return <div>{t('Being sent')}</div>;
  if (!outcome) return null;
  if (outcome.state === 'sent') return <div>{t('Sent', {}, 'email')}</div>;
  if (outcome.state === 'refused') return <div className="email-problem">{outcome.says ? outcome.reason : t('Not sent: {reason}', { reason: outcome.reason })}</div>;
  return (
    <>
      <div className="email-problem">{t('Not known whether it was sent')}</div>
      <div className="hint">
        <Reason outcome={outcome} />
      </div>
    </>
  );
}

/** Флажок строки. */
export function Check<T>({ choice, row, label, disabled }: { choice: Choice<T>; row: T; label: string; disabled: boolean }) {
  return (
    <td className="check">
      <input type="checkbox" checked={choice.isChosen(row)} disabled={disabled || choice.offer(row) === 'never'} aria-label={label} onChange={(e) => choice.toggle(row, e.target.checked)} />
    </td>
  );
}

/** Флажок в шапке: всё, что предложено, или ничего. */
export function CheckAll<T>({ choice, rows, label, disabled }: { choice: Choice<T>; rows: readonly T[]; label: string; disabled: boolean }) {
  const offered = rows.filter((row) => choice.offer(row) === 'yes');
  const isAll = offered.length > 0 && offered.every(choice.isChosen);
  const isNone = choice.chosen.length + choice.aside.length === 0;
  return (
    <th className="check">
      <input
        type="checkbox"
        checked={isAll}
        ref={(box) => {
          if (box) box.indeterminate = !isAll && !isNone;
        }}
        disabled={disabled || (offered.length === 0 && isNone)}
        aria-label={label}
        onChange={() => choice.toggleAll(!isAll && isNone)}
      />
    </th>
  );
}
