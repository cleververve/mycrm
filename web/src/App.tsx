import { createContext, useContext, useEffect, useState } from 'react';
import { NavLink, Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom';

import { api, ApiError, setUnauthorizedHandler, type CurrentUser, type ObjectInfo } from './api';
import { ErrorBanner } from './components/ErrorBanner';
import { GlobalSearch } from './components/GlobalSearch';
import { useAsync } from './hooks';
import { isAdminObject, menuObjects } from './lib/access';
import { APPROVALS_PATH, ApprovalsChanged } from './lib/approvals';
import { binObjects } from './lib/recycleBin';
import { Login } from './pages/Login';

interface ObjectsContextValue {
  /** Объекты, записи которых пользователю можно читать. */
  objects: ObjectInfo[];
  /** Пользователь, который вошёл в приложение. */
  me: CurrentUser | null;
  /** Перечитать список, например после создания объекта. */
  reload: () => void;
}

const ObjectsContext = createContext<ObjectsContextValue>({ objects: [], me: null, reload: () => {} });

export function useObjects(): ObjectsContextValue {
  return useContext(ObjectsContext);
}

type Session =
  | { status: 'loading' }
  | { status: 'anonymous' }
  | { status: 'user'; me: CurrentUser }
  | { status: 'error'; error: Error };

/** Решает, что показать: вход или приложение вошедшего пользователя. */
export function App() {
  const [session, setSession] = useState<Session>({ status: 'loading' });

  useEffect(() => {
    // Любой запрос, на который сервер ответил «сессии нет», возвращает на экран входа.
    setUnauthorizedHandler(() => setSession({ status: 'anonymous' }));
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
      return <p className="empty">Loading…</p>;
    case 'error':
      return (
        <div className="login">
          <ErrorBanner error={session.error} />
        </div>
      );
    case 'anonymous':
      return <Login onSignedIn={(me) => setSession({ status: 'user', me })} />;
    case 'user':
      // key: после входа другого пользователя ничего из загруженного прежним не остаётся.
      return (
        <Shell key={session.me.id} me={session.me} onSignedOut={() => setSession({ status: 'anonymous' })} />
      );
  }
}

function Shell({ me, onSignedOut }: { me: CurrentUser; onSignedOut: () => void }) {
  const { data, error, loading, reload } = useAsync((signal) => api.listObjects(signal), []);
  const objects = data ?? [];
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const navigate = useNavigate();
  // Счётчик свежий на каждой странице и после возвращения в окно. По таймеру не спрашивается:
  // забытая вкладка держала бы сеанс открытым.
  const { pathname } = useLocation();
  const { data: waiting, reload: recount } = useAsync((signal) => api.approvalCount(signal), [pathname]);
  useEffect(() => {
    window.addEventListener('focus', recount);
    return () => window.removeEventListener('focus', recount);
  }, [recount]);

  const signOut = async () => {
    setSignOutError(null);
    try {
      await api.logout();
      // Следующий, кто войдёт, начинает со стартовой страницы, а не с чужой.
      navigate('/', { replace: true });
      onSignedOut();
    } catch {
      // Сессия на сервере осталась: делать вид, что выход удался, нельзя.
      setSignOutError('Could not sign out. Try again.');
    }
  };

  return (
    <ObjectsContext.Provider value={{ objects, me, reload }}>
      <div className="shell">
        <nav className="sidebar" aria-label="Objects">
          <div className="brand">mycrm</div>
          <ul>
            {menuObjects(objects, me).map((o) => (
              <li key={o.name}>
                <NavLink to={`/o/${o.name}`}>{o.label}</NavLink>
              </li>
            ))}
          </ul>
          <div className="sidebar-footer">
            <NavLink to={APPROVALS_PATH}>
              My Approvals
              {waiting !== null && waiting > 0 && <span className="menu-count">{waiting}</span>}
            </NavLink>
            <NavLink to="/dashboards">Dashboards</NavLink>
            <NavLink to="/reports">Reports</NavLink>
            {binObjects(objects).length > 0 && <NavLink to="/recycle-bin">Recycle Bin</NavLink>}
            {me.manages_pricing && <NavLink to="/price-rules">Price Rules</NavLink>}
            {me.manages_pricing && <NavLink to="/price-procedures">Price Procedures</NavLink>}
            {me.is_admin && <NavLink to="/config-rules">Configuration Rules</NavLink>}
            {me.is_admin && <NavLink to="/quote-templates">Quote Templates</NavLink>}
            {me.is_admin && <NavLink to="/setup">Object Manager</NavLink>}
            <div className="whoami">
              Signed in as {me.name}
              {me.is_admin && ' (administrator)'}
            </div>
            <NavLink to="/password">Change password</NavLink>
            <button type="button" onClick={signOut}>
              Sign out
            </button>
            {signOutError && (
              <div className="whoami field-error" role="alert">
                {signOutError}
              </div>
            )}
          </div>
        </nav>
        <main className="content">
          <header className="topbar">
            <GlobalSearch />
          </header>
          <div className="content-body">
            <ApprovalsChanged.Provider value={recount}>
              {loading && !data ? <p className="empty">Loading…</p> : error ? <ErrorBanner error={error} /> : <Outlet />}
            </ApprovalsChanged.Provider>
          </div>
        </main>
      </div>
    </ObjectsContext.Provider>
  );
}

/** Страницы только для администратора; остальным — объяснение вместо страницы. */
export function AdminOnly() {
  const { me } = useObjects();
  return me?.is_admin ? <Outlet /> : <p className="empty">Only an administrator can open this page.</p>;
}

/** Страницы для тех, кто ведёт правила цены. */
export function PricingOnly() {
  const { me } = useObjects();
  return me?.manages_pricing ? <Outlet /> : <p className="empty">Your roles do not allow you to manage price rules.</p>;
}

/** Стартовая страница: список первого объекта. */
export function Home() {
  const { objects } = useObjects();
  const first = objects.find((o) => !isAdminObject(o.name));
  if (first) return <Navigate to={`/o/${first.name}`} replace />;
  return (
    <p className="empty">
      You do not have access to any records yet. Ask an administrator to give you a role, then reload the page.
    </p>
  );
}
