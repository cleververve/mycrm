import { createContext, useContext } from 'react';

import type { Channel } from '../api';
import type { CallLink, CallNotes } from './calls';
import type { Partner } from './practice';
import type { CallCommand } from './protocol';
import type { PhoneState } from './session';

export type Dial = (number: string, link?: CallLink) => void;

export interface Phone extends PhoneState {
  channel: Channel;
  partner: Partner | null;
  setOpen: (open: boolean) => void;
  dial: Dial;
  act: (type: CallCommand, key: string) => void;
  write: (key: string, changes: Partial<CallNotes>) => void;
  done: (key: string) => void;
  discard: (key: string) => void;
}

export const PhoneContext = createContext<Phone | null>(null);
/** Отдельно от телефона: номеров на странице много, а звонок меняется с каждой буквой заметок. */
export const DialContext = createContext<Dial | null>(null);
/** Чья это карточка — вокруг собственных полей записи: набранный оттуда номер сразу привязан к ней. */
export const CallLinkContext = createContext<CallLink | undefined>(undefined);

/** Телефон сотрудника; `null` — телефонного канала у него нет. */
export const usePhone = (): Phone | null => useContext(PhoneContext);

/** Набор номера в панели Phone; `null` — номера набирает компьютер, как без CRM. */
export const useDial = (): Dial | null => useContext(DialContext);
