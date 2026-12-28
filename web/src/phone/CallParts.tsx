// Общее для панели Phone и полосы на карточке звонка: состояние словами, время и кнопки.
import { Fragment, useEffect, useRef, useState } from 'react';

import { useFocusAfter } from '../hooks';
import { t } from '../lib/i18n';
import { clock, isIncoming, isLive, talkSeconds } from './calls';
import type { Phone } from './context';
import type { CallSnapshot } from './protocol';

/** Этап звонка: со сменой этапа меняются и кнопки. */
export const phaseOf = ({ state }: CallSnapshot) => (state === 'ringing' || state === 'ended' ? state : 'talking');

export function stateText(call: CallSnapshot): string {
  if (call.state === 'ringing') return isIncoming(call) ? t('Incoming call') : t('Calling…');
  if (call.state === 'active') return t('On the call');
  if (call.state === 'held') return t('On hold');
  switch (call.reason) {
    case 'missed':
      return t('Missed call');
    case 'declined':
      return t('Declined');
    case 'no_answer':
      return t('No answer');
    case 'failed':
      return t('The call failed');
    default:
      return t('Call ended');
  }
}

/**
 * Нажатая здесь кнопка ушла вместе со сменой `state` — фокус на `target`. Сменилось само (трубку положили там) — фокус остаётся
 * у страницы. Возвращает отметку «нажали здесь».
 */
export function useFocusAfterPress(state: unknown, target: () => HTMLElement | null | undefined): () => void {
  const pressed = useRef(false);
  useFocusAfter(state, () => {
    const here = pressed.current;
    pressed.current = false;
    return here ? target() : null;
  });
  return () => {
    pressed.current = true;
  };
}

/** Сколько говорят; тикает сама, не перерисовывая панель. */
export function Elapsed({ call }: { call: CallSnapshot }) {
  const [now, setNow] = useState(() => new Date());
  const ticking = isLive(call) && call.answeredAt !== null;
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  const seconds = talkSeconds(call, now);
  return seconds === null ? null : <span className="call-time">{clock(seconds)}</span>;
}

/** Кнопки идущего звонка — только то, что умеет телефония. `onPress` — нажали здесь (`useFocusAfterPress`). */
export function CallButtons({ call, phone, onPress }: { call: CallSnapshot; phone: Phone; onPress: () => void }) {
  const { can } = phone;
  const act = (...args: Parameters<Phone['act']>) => {
    onPress();
    phone.act(...args);
  };
  if (isIncoming(call)) {
    return (
      // Со своим ключом: иначе React сделал бы из нажатой Answer кнопку Hold, вместе с фокусом.
      <Fragment key="incoming">
        <button type="button" className="primary" onClick={() => act('answer', call.key)}>{t('Answer')}</button>
        <button type="button" className="danger" onClick={() => act('decline', call.key)}>{t('Decline')}</button>
      </Fragment>
    );
  }
  const held = call.state === 'held';
  return (
    <>
      {call.state !== 'ringing' && can.includes('hold') && (
        <button type="button" onClick={() => act(held ? 'unhold' : 'hold', call.key)}>{held ? t('Resume') : t('Hold')}</button>
      )}
      {call.state !== 'ringing' && can.includes('mute') && (
        <button type="button" onClick={() => act(call.muted ? 'unmute' : 'mute', call.key)}>{call.muted ? t('Unmute') : t('Mute')}</button>
      )}
      <button type="button" className="danger" onClick={() => act('hangup', call.key)}>{t('Hang up')}</button>
    </>
  );
}
