import { Link } from 'react-router-dom';

import { api } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { locale, t } from '../lib/i18n';
import { DASHBOARDS_PATH, NEW_DASHBOARD } from '../lib/dashboards';

/** Дашборды: общие и свои. */
export function Dashboards() {
  const { data: dashboards, error } = useAsync((signal) => api.dashboards(signal), []);

  return (
    <div className="page">
      <header className="page-header">
        <h1>{t('Dashboards')}</h1>
        <Link className="button primary" to={`${DASHBOARDS_PATH}/${NEW_DASHBOARD}`}>
          {t('New dashboard')}
        </Link>
      </header>
      <ErrorBanner error={error} />
      {!dashboards && !error && <p className="empty">{t('Loading…')}</p>}
      {dashboards?.length === 0 && <p className="empty">{t('No dashboards yet. A dashboard shows several reports on one page.')}</p>}
      {dashboards && dashboards.length > 0 && (
        <section className="card">
          <table className="plain">
            <thead>
              <tr>
                <th>{t('Name')}</th>
                <th>{t('Who sees it')}</th>
                <th>{t('Last changed')}</th>
              </tr>
            </thead>
            <tbody>
              {dashboards.map((dashboard) => (
                <tr key={dashboard.id}>
                  <td>
                    <Link to={`${DASHBOARDS_PATH}/${dashboard.id}`}>{dashboard.label}</Link>
                  </td>
                  <td>{dashboard.shared ? t('Everyone') : t('Only you')}</td>
                  <td>{new Date(dashboard.last_modified_date).toLocaleDateString(locale())}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
