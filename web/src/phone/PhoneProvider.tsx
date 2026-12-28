import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

import { api, type CurrentUser } from '../api';
import { useAsync, useUnloadWarning } from '../hooks';
import { language } from '../lib/i18n';
import { isLive } from './calls';
import { DialContext, PhoneContext, type Phone } from './context';
import { PhoneSession, phoneChannel, type PhoneState } from './session';

const NEVER = () => () => {};
const NOTHING = (): PhoneState | null => null;

/**
 * Телефон сотрудника над страницами: переходы по CRM звонка не рвут. Канала нет или узнать о нём не удалось — всё работает как без
 * телефона. `asleep` — сеанс кончился, и поверх CRM показан вход.
 */
export function PhoneProvider({ me, asleep, children }: { me: CurrentUser; asleep: boolean; children: ReactNode }) {
  const { data: channel } = useAsync(async (signal) => phoneChannel(await api.channels(signal)), []);
  const [session, setSession] = useState<PhoneSession | null>(null);
  // Имя поменяли в настройках — разговор из-за этого не начинается заново.
  const user = useRef(me);
  user.current = me;
  useEffect(() => {
    if (!channel) return;
    const started = new PhoneSession(channel, { name: user.current.name, language: language().code });
    started.start();
    setSession(started);
    return () => {
      started.close();
      setSession(null);
    };
  }, [channel]);

  const state = useSyncExternalStore(session?.subscribe ?? NEVER, session?.state ?? NOTHING);
  useEffect(() => {
    if (!asleep) session?.retry();
  }, [asleep, session]);
  useUnloadWarning(state?.calls.some(({ call, unsaved }) => isLive(call) || unsaved) === true);

  const phone = useMemo<Phone | null>(() => {
    if (!session || !state) return null;
    const { channel, partner, setOpen, dial, act, write, done, discard } = session;
    return { ...state, channel, partner, setOpen, dial, act, write, done, discard };
  }, [session, state]);

  return (
    <DialContext.Provider value={session?.dial ?? null}>
      <PhoneContext.Provider value={phone}>{children}</PhoneContext.Provider>
    </DialContext.Provider>
  );
}
