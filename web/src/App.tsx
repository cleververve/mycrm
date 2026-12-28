import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate, useNavigationType } from 'react-router-dom';

import { api, ApiError, setUnauthorizedHandler, type AppInfo, type CurrentUser, type ObjectInfo } from './api';
import { AppSwitch } from './components/AppSwitch';
import { ErrorBanner } from './components/ErrorBanner';
import { GlobalSearch } from './components/GlobalSearch';
import { LoadError } from './components/LoadError';
import { retryAfterSignIn, useAsync, usePageTitle } from './hooks';
import { APPROVALS_PATH, ApprovalsChanged } from './lib/approvals';
import { ALL_ITEMS, appMenu, fullMenu, HOME_PATH, isOutside, rememberApp, rememberedApp, type MenuItem } from './lib/apps';
import { backupWarning } from './lib/backups';
import { language, t } from './lib/i18n';
import { requestLanguage, restartInOwnLanguage } from './lib/languages';
import { watchNumberPaste } from './lib/pastedNumber';
import { binObjects } from './lib/recycleBin';
import { Login } from './pages/Login';
import { isLive } from './phone/calls';
import { usePhone } from './phone/context';
import { PhonePanel } from './phone/PhonePanel';
import { PhoneProvider } from './phone/PhoneProvider';

interface ObjectsContextValue {
  /** Объекты, записи которых пользователю можно читать. */
  objects: ObjectInfo[];
  /** Пользователь, который вошёл в приложение. */
  me: CurrentUser | null;
  /** Открытое приложение (docs/apps.md); `null` — полный список. */
  app: AppInfo | null;
  /** Пункты его меню. */
  menu: MenuItem[];
  /** Пользователь изменил свои настройки. */
  updateMe: (me: CurrentUser) => void;
  /** Перечитать объекты и приложения, например после создания объекта. */
  reload: () => void;
}

const ObjectsContext = createContext<ObjectsContextValue>({ objects: [], me: null, app: null, menu: [], updateMe: () => {}, reload: () => {} });

export function useObjects(): ObjectsContextValue {
  return useContext(ObjectsContext);
}

type Session =
  | { status: 'loading' }
  | { status: 'anonymous' }
  /** `expired` — сеанс кончился: вход поверх приложения, а открытое в нём остаётся как было. */
  | { status: 'user'; me: CurrentUser; expired?: boolean }
  | { status: 'error'; error: Error };

/** Решает, что показать: вход или приложение вошедшего пользователя. */
export function App() {
  const [session, setSession] = useState<Session>({ status: 'loading' });
  useEffect(watchNumberPaste, []);

  useEffect(() => {
    // Любой запрос, на который сервер ответил «сессии нет», просит войти.
    setUnauthorizedHandler(() => setSession((now) => (now.status === 'user' ? { ...now, expired: true } : { status: 'anonymous' })));
    const controller = new AbortController();
    api.me(controller.signal).then(
      (me) => setSession({ status: 'user', me }),
      (error: unknown) => {
        if (controller.signal.aborted || (error instanceof ApiError && error.status === 401)) return;
        setSession({ status: 'error', error: error instanceof Error ? error : new Error(String(error)) });
      },
    );
    return () => {
      controller.abort();
      setUnauthorizedHandler(null);
    };
  }, []);

  switch (session.status) {
    case 'loading':
      return <p className="empty">{t('Loading…')}</p>;
    case 'error':
      return (
        <div className="login">
          <ErrorBanner error={session.error} />
        </div>
      );
    case 'anonymous':
      return (
        <Login
          onSignedIn={(me) => {
            // Вошедший видит CRM на своём языке: вход показан на языке компании.
            void restartInOwnLanguage().then((restarting) => !restarting && setSession({ status: 'user', me }));
          }}
        />
      );
    case 'user':
      // key: после входа другого пользователя ничего из загруженного прежним не остаётся.
      return (
        <>
          <Shell key={session.me.id} me={session.me} asleep={session.expired === true} onMe={(me) => setSession((now) => (now.status === 'user' ? { ...now, me } : now))} onSignedOut={() => setSession({ status: 'anonymous' })} />
          {session.expired && (
            <div className="session-ended">
              <Login
                expired={session.me}
                onSignedIn={(me) => {
                  setSession({ status: 'user', me });
                  if (me.id === session.me.id) retryAfterSignIn();
                  // Прежнему пользователю страницу заново не открываем: его несохранённое ещё на ней.
                  else void restartInOwnLanguage();
                }}
              />
            </div>
          )}
        </>
      );
  }
}

/**
 * Выход оборвал бы разговор и оставил бы запись звонка незакрытой, а после конца — потерял бы недописанное: то же, о чём спрашивает
 * закрытие вкладки. Отдельно от оболочки: звонок меняется с каждой буквой заметок.
 */
function SignOutButton({ onSignOut, onRefused }: { onSignOut: () => void; onRefused: (why: string | null) => void }) {
  const calls = usePhone()?.calls ?? [];
  const why = calls.some(({ call }) => isLive(call))
    ? t('Finish the call before signing out.')
    : calls.some(({ unsaved }) => unsaved)
      ? t('The call is not saved yet. Finish with it in the Phone panel, then sign out.')
      : null;
  // Причина ушла или стала другой — прежнего отказа на экране нет.
  const refused = useRef<string | null>(null);
  const clear = useRef(onRefused);
  clear.current = onRefused;
  useEffect(() => {
    if (refused.current === null || refused.current === why) return;
    refused.current = null;
    clear.current(null);
  }, [why]);
  const press = () => {
    if (why === null) return onSignOut();
    refused.current = why;
    onRefused(why);
  };
  return (
    <button type="button" onClick={press}>
      {t('Sign out')}
    </button>
  );
}

function Shell({ me, asleep, onMe, onSignedOut }: { me: CurrentUser; asleep: boolean; onMe: (me: CurrentUser) => void; onSignedOut: () => void }) {
  const { pathname, state, key } = useLocation();
  // Настройке нужны сами названия объектов, а меню и там на языке пользователя.
  const original = language().code !== 'en' && requestLanguage(pathname) === null;
  const { data: fresh, error, loading, reload } = useAsync(async (signal) => {
    const [named, apps, objects] = await Promise.all([api.listObjects(signal, true), api.apps(signal, true), original ? api.listObjects(signal) : null]);
    return { named, apps, objects, original };
  }, [original]);
  // Не удалось перечитать — меню и открытая страница остаются как были.
  const last = useRef(fresh);
  if (fresh) last.current = fresh;
  const data = fresh ?? last.current;
  const named = data?.named ?? [];
  const objects = data?.objects ?? named;
  // Приложение меняется вместе с переходом на его первую вкладку: страница с несохранённым может перехода и не отпустить.
  // Оно помнится у каждой записи истории: «Назад» возвращает и страницу, и меню. Адрес мог остаться от другого
  // пользователя — его выбор не в счёт.
  const picked = state as { app?: string; user?: string } | null;
  const asked = picked?.user === me.id ? picked.app : undefined;
  const pushed = useNavigationType() === 'PUSH';
  const [chosen, setChosen] = useState(() => rememberedApp(me.id));
  const [visited, setVisited] = useState<Readonly<Record<string, string | null>>>({});
  // Во время отрисовки, а не эффектом: иначе новая страница успела бы увидеть прежнее меню.
  const here = key in visited ? visited[key]! : (asked ?? chosen);
  if (!(key in visited)) setVisited({ ...visited, [key]: here });
  if (here !== chosen) setChosen(here);
  useEffect(() => {
    if (here !== null) rememberApp(me.id, here, pushed && asked !== undefined);
  }, [asked, here, key, pushed, me.id]);
  // Приложение, в котором пользователю нечего открыть, ему не предлагается.
  const apps = (data?.apps ?? []).map((app) => ({ app, menu: appMenu(app, named, me) })).filter(({ menu }) => menu.length > 0);
  const full = fullMenu(named, me);
  // Выбранного уже нет — открывается первое.
  const current = chosen === ALL_ITEMS ? undefined : (apps.find(({ app }) => app.id === chosen) ?? apps[0]);
  const menu = current?.menu ?? full;
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const navigate = useNavigate();
  const body = useRef<HTMLDivElement>(null);
  usePageTitle(body);
  // Перешли на другую страницу: дальше Tab и чтение идут с неё, а не с нажатой ссылки. Фокус, который новая страница
  // поставила сама, остаётся: он уже не там, где был перед переходом.
  const before = useRef<{ pathname: string; focus?: Element | null }>({ pathname });
  if (before.current.pathname !== pathname) before.current = { pathname, focus: document.activeElement };
  useEffect(() => {
    const { focus } = before.current;
    if (focus === undefined) return;
    const now = document.activeElement;
    // Пока страница открывалась, человек начал печатать в общем поиске.
    if (now?.matches('input, textarea, select')) return;
    if (now === focus || !body.current?.contains(now)) body.current?.focus();
  }, [pathname]);
  // На узком экране меню спрятано за кнопкой; выбрали в нём страницу — закрывается.
  const [menuAt, setMenuAt] = useState<string | null>(null);
  const menuOpen = menuAt === key;
  // Счётчик свежий на каждой странице и после возвращения в окно. По таймеру не спрашивается:
  // забытая вкладка держала бы сеанс открытым.
  const { data: waiting, reload: recount } = useAsync((signal) => api.approvalCount(signal), [pathname]);
  // Копии базы остановились — об этом говорится на каждой странице, пока их не починят.
  const { data: backups } = useAsync((signal) => (me.is_admin ? api.backups(signal) : Promise.resolve(null)), [me.is_admin, pathname]);
  const warnings = [
    backups && backupWarning(backups),
    // Расписания и webhook молчат: само это незаметно.
    me.is_admin && me.flows === false && t('Flows do not work. The reason is in the log of the server.'),
  ].filter((text) => typeof text === 'string');
  // Пока вход не повторён, спрашивать сервер не о чем.
  useEffect(() => {
    if (asleep) return;
    window.addEventListener('focus', recount);
    return () => window.removeEventListener('focus', recount);
  }, [recount, asleep]);

  const openApp = (id: string) => {
    setMenuAt(null);
    navigate((apps.find(({ app }) => app.id === id)?.menu ?? full).find((item) => !isOutside(item))?.path ?? HOME_PATH, { state: { app: id, user: me.id } });
  };

  // Сначала переход на стартовую страницу, потом выход: страница с несохранённым успевает спросить, а следующий, кто
  // войдёт, начинает не с чужой. Отметка этого выхода — у перехода: остались на странице — она ни на что не влияет.
  const leaving = useRef<number | null>(null);
  const signOut = () => {
    setMenuAt(null);
    setSignOutError(null);
    leaving.current = Math.random();
    navigate('/', { replace: true, state: { signOut: leaving.current } });
  };
  const arrived = (state as { signOut?: number } | null)?.signOut;
  useEffect(() => {
    if (arrived === undefined || arrived !== leaving.current) return;
    leaving.current = null;
    // Сессия на сервере осталась: делать вид, что выход удался, нельзя.
    api.logout().then(onSignedOut, () => setSignOutError(t('Could not sign out. Try again.')));
  }, [arrived, onSignedOut]);

  return (
    <ObjectsContext.Provider value={{ objects, me, app: current?.app ?? null, menu, updateMe: onMe, reload }}>
      <PhoneProvider me={me} asleep={asleep}>
      <div className="shell" inert={asleep}>
        <nav className="sidebar" aria-label={t('Objects')} data-open={menuOpen || undefined}
          // И когда страница с несохранённым не отпустила: её вопрос под открытым меню не виден.
          onClick={(e) => e.target instanceof Element && e.target.closest('a') && setMenuAt(null)}
        >
          <div className="sidebar-top">
            <div className="brand">mycrm</div>
            <button type="button" className="menu-toggle" aria-expanded={menuOpen} onClick={() => setMenuAt(menuOpen ? null : key)}>
              {t('Menu')}
            </button>
          </div>
          {apps.length > 0 && (
            <AppSwitch apps={apps.map(({ app }) => app)} current={current?.app.id ?? ALL_ITEMS} onOpen={openApp} />
          )}
          <ul>
            {data &&
              menu.map((item) => (
                <li key={item.key}>
                  {isOutside(item) ? (
                    <a href={item.path}>{item.label}</a>
                  ) : (
                    <NavLink to={item.path} end={item.path === HOME_PATH}>
                      {item.label}
                    </NavLink>
                  )}
                </li>
              ))}
          </ul>
          <div className="sidebar-footer">
            <NavLink to={APPROVALS_PATH}>
              {t('My Approvals')}
              {waiting !== null && waiting > 0 && <span className="menu-count">{waiting}</span>}
            </NavLink>
            {binObjects(objects).length > 0 && <NavLink to="/recycle-bin">{t('Recycle Bin')}</NavLink>}
            <div className="whoami">
              {me.is_admin ? t('Signed in as {name} (administrator)', { name: me.name }) : t('Signed in as {name}', { name: me.name })}
            </div>
            <NavLink to="/my-settings">{t('My settings')}</NavLink>
            <SignOutButton
              onSignOut={signOut}
              onRefused={(why) => {
                setMenuAt(null);
                setSignOutError(why);
              }}
            />
          </div>
        </nav>
        <main className="content">
          <header className="topbar">
            <GlobalSearch />
          </header>
          {/* Вне прокрутки: страница списка занимает всю оставшуюся высоту. */}
          {warnings.map((text) => (
            <div key={text} className="error-banner" role="status">
              {text}
            </div>
          ))}
          <div className="content-body" ref={body} tabIndex={-1}>
            {/* Не в меню: на узком экране оно уже закрыто. */}
            <ErrorBanner error={signOutError} />
            <ApprovalsChanged.Provider value={recount}>
              <LoadError error={error} loading={loading} onRetry={reload} />
              {data?.original === original ? <Outlet /> : !error && <p className="empty">{t('Loading…')}</p>}
            </ApprovalsChanged.Provider>
          </div>
          <PhonePanel />
        </main>
      </div>
      </PhoneProvider>
    </ObjectsContext.Provider>
  );
}

/** Страницы только для администратора; остальным — объяснение вместо страницы. */
export function AdminOnly() {
  const { me } = useObjects();
  return me?.is_admin ? <Outlet /> : <p className="empty">{t('Only an administrator can open this page.')}</p>;
}

/** Страницы для тех, кто ведёт правила цены. */
export function PricingOnly() {
  const { me } = useObjects();
  return me?.manages_pricing ? <Outlet /> : <p className="empty">{t('Your roles do not allow you to manage price rules.')}</p>;
}
