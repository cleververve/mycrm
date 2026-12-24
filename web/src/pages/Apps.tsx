import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type AppSetup } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { APP_PAGES, APPS_PATH } from '../lib/apps';
import { homeSetupPath } from '../lib/home';
import { moved } from '../lib/priceRules';

/** Кому видно приложение. */
function seenBy({ audience, roles }: AppSetup): string {
  if (audience !== 'roles') return audience === 'everyone' ? 'Everyone' : 'Administrators';
  return roles.map((r) => r.name).join(', ') || 'Administrators: its roles are deleted';
}

/** Приложения в порядке переключателя (маршрут `/apps`). */
export function Apps() {
  const { objects, reload: reloadMenu } = useObjects();
  const { data: apps, error, setData, reload } = useAsync((signal) => api.appsSetup(signal), []);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  const [status, setStatus] = useState('');

  const move = async (app: AppSetup, index: number, delta: number) => {
    if (!apps || busy) return;
    setBusy(true);
    setFailed(null);
    try {
      setData(await api.orderApps(moved(apps, index, delta).map((a) => a.id)));
      setStatus(`${app.label} is now number ${index + delta + 1} of ${apps.length}`);
      reloadMenu();
    } catch (e) {
      setFailed(e instanceof Error ? e : new Error(String(e)));
      reload();
    } finally {
      setBusy(false);
    }
  };
  const labels = (app: AppSetup) =>
    app.tabs.map((tab) => (tab.type === 'page' ? APP_PAGES.find((p) => p.name === tab.name)?.label : objects.find((o) => o.name === tab.name)?.label) ?? tab.name);

  return (
    <div className="page price-rules">
      <header className="page-header">
        <h1>Apps</h1>
        <div className="actions">
          <Link className="button" to={homeSetupPath(null)}>
            Common home page
          </Link>
          <Link className="button primary" to={`${APPS_PATH}/new`}>
            New app
          </Link>
        </div>
      </header>
      <ErrorBanner error={failed ?? error} />
      <p className="hint">
        An app is a menu for one kind of work: its tabs, their order and its home page. People switch apps at the top of the menu; who has not
        chosen one starts with the first app they can see. An app does not change what a person may open: a tab without rights is not shown, and
        everything else is under “All items”.
      </p>
      <p className="visually-hidden" role="status">
        {status}
      </p>
      {apps && apps.length === 0 && <p className="empty">No apps yet: everyone has the full menu.</p>}
      {apps && apps.length > 0 && (
        <section className="card">
          <table className="plain">
            <thead>
              <tr>
                <th>Order</th>
                <th>Name</th>
                <th>Seen by</th>
                <th>Tabs</th>
                <th>Home page</th>
              </tr>
            </thead>
            <tbody>
              {apps.map((app, index) => (
                <tr key={app.id}>
                  <td className="rule-order">
                    <button
                      type="button"
                      aria-label={`Move ${app.label} up`}
                      // Не `disabled`: у выключенной кнопки пропал бы фокус.
                      aria-disabled={busy || index === 0}
                      onClick={() => index > 0 && void move(app, index, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label={`Move ${app.label} down`}
                      aria-disabled={busy || index === apps.length - 1}
                      onClick={() => index < apps.length - 1 && void move(app, index, 1)}
                    >
                      ↓
                    </button>
                  </td>
                  <td>
                    <Link to={`${APPS_PATH}/${app.id}`}>{app.label}</Link>
                  </td>
                  <td>{seenBy(app)}</td>
                  <td>{labels(app).join(', ')}</td>
                  <td>
                    {app.tabs.some((tab) => tab.type === 'page' && tab.name === 'home') ? (
                      <Link to={homeSetupPath(app.id)} aria-label={`Home page of ${app.label}`}>
                        {app.has_home ? 'Own' : 'Common'}
                      </Link>
                    ) : (
                      'No tab'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
