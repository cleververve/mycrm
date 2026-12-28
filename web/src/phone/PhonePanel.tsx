import { useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';

import type { ObjectDescribe } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { describeFor, picklistOptions } from '../lib/fields';
import { t } from '../lib/i18n';
import { dialAddress } from '../lib/phone';
import { CallButtons, Elapsed, phaseOf, stateText, useFocusAfterPress } from './CallParts';
import { CALL_OBJECT, callBody, isIncoming, isLive, otherNumber } from './calls';
import { usePhone, type Phone } from './context';
import type { PhoneCall } from './session';

/** Столько вмещают номера в записи звонка. */
const NUMBER_LENGTH = 40;

/** Нижняя панель оболочки с телефоном; без телефонного канала её нет. */
export function PhonePanel() {
  const phone = usePhone();
  return phone && <PhoneBar phone={phone} />;
}

function PhoneBar({ phone }: { phone: Phone }) {
  const { calls, open, partner } = phone;
  const panelId = useId();
  const button = useRef<HTMLButtonElement>(null);
  const dialInput = useRef<HTMLInputElement>(null);
  const [number, setNumber] = useState('');
  const [caller, setCaller] = useState('');
  const [mistake, setMistake] = useState<string | null>(null);
  // Заметки и итог дописывают в существующую запись.
  const describe = useMemo(() => phone.describe && describeFor(phone.describe, 'edit'), [phone.describe]);
  const onFinish = useFocusAfterPress(calls.length, () => dialInput.current);

  const incoming = calls.find(({ call }) => isIncoming(call));
  const talking = calls.find(({ call }) => phaseOf(call) === 'talking' && call.state === 'active') ?? calls.find(({ call }) => call.state === 'held');
  const calling = calls.some(({ call }) => call.state === 'ringing');

  const dial = (event: FormEvent) => {
    event.preventDefault();
    const address = dialAddress(number);
    setMistake(address === null ? t('There is no phone number here.') : null);
    if (address !== null) phone.dial(address.slice('tel:'.length));
  };

  return (
    <div
      className="phone"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        phone.setOpen(false);
        button.current?.focus();
      }}
    >
      {/* Всегда на месте: появись она вместе с текстом, читалка его не заметила бы. */}
      <p className="visually-hidden" role="alert">{incoming && announcement(incoming)}</p>
      <div className="phone-bar">
        <button type="button" ref={button} className={incoming ? 'ringing' : undefined} aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={() => phone.setOpen(!open)}>
          {t('Phone')}
          {incoming ? <span>{t('Incoming call')}</span> : talking ? <Elapsed call={talking.call} /> : calling && <span>{t('Calling…')}</span>}
        </button>
      </div>
      {open && (
        <section className="phone-panel" id={panelId} aria-label={t('Phone')}>
          <ErrorBanner error={phone.error} />
          {calls.map((item) => (
            <CallCard key={item.call.key} item={item} phone={phone} describe={describe} onFinish={onFinish} />
          ))}
          <form className="inline-form" onSubmit={dial}>
            <label>
              {t('Phone number')}
              <input ref={dialInput} id="phone-number" type="text" inputMode="tel" autoComplete="off" maxLength={NUMBER_LENGTH} value={number}
                onChange={(event) => {
                  setNumber(event.target.value);
                  setMistake(null);
                }}
              />
            </label>
            <button type="submit" className="primary">{t('Call', {}, 'verb')}</button>
          </form>
          {mistake && <p className="field-error" role="alert">{mistake}</p>}
          {partner && (
            <form className="inline-form phone-practice"
              onSubmit={(event) => {
                event.preventDefault();
                if (/\d/.test(caller)) partner.ring(caller.trim());
              }}
            >
              <p className="hint">{t('This is a practice phone: there is no sound, and you play the other side yourself.')}</p>
              <label>
                {t('Call me from')}
                <input id="phone-caller" type="text" inputMode="tel" autoComplete="off" maxLength={NUMBER_LENGTH} value={caller}
                  onChange={(event) => setCaller(event.target.value)}
                />
              </label>
              <button type="submit" disabled={!/\d/.test(caller)}>{t('Ring')}</button>
            </form>
          )}
        </section>
      )}
    </div>
  );
}

function announcement({ call, callers }: PhoneCall): string {
  const number = otherNumber(call);
  if (number === '') return t('Incoming call');
  const [only, ...others] = callers === null || callers === 'failed' ? [] : callers.matches;
  return only && others.length === 0 ? t('Incoming call from {name}, {number}', { name: only.name, number }) : t('Incoming call from {number}', { number });
}

function CallCard({ item, phone, describe, onFinish }: { item: PhoneCall; phone: Phone; describe: ObjectDescribe | null; onFinish: () => void }) {
  const { call, recordId, notes, finishing, errors } = item;
  const { partner } = phone;
  const root = useRef<HTMLElement>(null);
  const phase = phaseOf(call);
  const onPress = useFocusAfterPress(phase, () => root.current?.querySelector<HTMLElement>('textarea') ?? root.current?.querySelector('button'));
  const play = (move: (key: string) => void) => () => {
    onPress();
    move(call.key);
  };
  const field = (name: string) => describe?.fields.find((f) => f.name === name && !f.read_only);
  const outcome = field('outcome');
  const title = otherNumber(call) || t('Unknown number');

  return (
    <article className="phone-call" ref={root} aria-label={title}>
      <h3 className="call-number">{title}</h3>
      <p className="hint">
        {stateText(call)} <Elapsed call={call} />
      </p>
      <Callers item={item} />
      {errors.map((text, i) => (
        <ErrorBanner key={i} error={t('Not saved: {reason}', { reason: text })} />
      ))}
      {isLive(call) && (
        <div className="form-actions">
          <CallButtons call={call} phone={phone} onPress={onPress} />
        </div>
      )}
      {partner && isLive(call) && (
        <div className="form-actions phone-partner" role="group" aria-label={t('The other side')}>
          <span className="hint">{t('The other side')}</span>
          {/* У входящего, пока он звонит, трубку кладут не дождавшись: пропущенный звонок. */}
          {phase === 'ringing' && !isIncoming(call) ? (
            <>
              <button type="button" onClick={play(partner.answers)}>{t('Answers')}</button>
              <button type="button" onClick={play(partner.ignores)}>{t('Does not answer')}</button>
            </>
          ) : (
            <button type="button" onClick={play(partner.hangsUp)}>{t('Hangs up')}</button>
          )}
        </div>
      )}
      {!isIncoming(call) && (!describe || field('description')) && (
        <label className="field">
          <span className="label">{t('Notes')}</span>
          <textarea rows={3} value={notes.description} onChange={(event) => phone.write(call.key, { description: event.target.value })} />
        </label>
      )}
      {!isIncoming(call) && describe && outcome && (
        <label className="field">
          <span className="label">{t('Outcome')}</span>
          <select value={notes.outcome} onChange={(event) => phone.write(call.key, { outcome: event.target.value })}>
            <option value="">{t('— None —')}</option>
            {picklistOptions(outcome, { ...callBody(call, phone.channel.label), outcome: notes.outcome }, describe.fields).map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
        </label>
      )}
      {recordId !== null && (
        <p>
          <Link to={`/o/${CALL_OBJECT}/${recordId}`}>{t('Open the call record')}</Link>
        </p>
      )}
      {!isLive(call) && (
        <div className="form-actions">
          <button type="button" className="primary" aria-disabled={finishing}
            onClick={() => {
              onFinish();
              phone.done(call.key);
            }}
          >
            {finishing ? t('Saving…') : t('Done')}
          </button>
          {errors.length > 0 && (
            <button type="button"
              onClick={() => {
                onFinish();
                phone.discard(call.key);
              }}
            >
              {t('Close without saving')}
            </button>
          )}
        </div>
      )}
    </article>
  );
}

/** Чей это номер: записи, где он стоит. */
function Callers({ item: { call, callers } }: { item: PhoneCall }) {
  const { objects } = useObjects();
  if (callers === null || call.direction === 'internal') return null;
  if (callers === 'failed') return <p className="hint">{t('Could not find out whose number this is.')}</p>;
  if (callers.matches.length === 0) return <p className="hint">{t('No records with this number.')}</p>;
  return (
    <ul className="phone-callers">
      {callers.matches.map(({ object, id, name }) => (
        <li key={id}>
          <Link to={`/o/${object}/${id}`}>{name}</Link> <span className="hint">{objects.find((o) => o.name === object)?.label ?? object}</span>
        </li>
      ))}
      {callers.more && <li className="hint">{t('There are more records with this number.')}</li>}
    </ul>
  );
}
