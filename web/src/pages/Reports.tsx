import { Link } from 'react-router-dom';

import { api } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { locale, t } from '../lib/i18n';
import { CHARTS, NEW_REPORT, REPORTS_PATH } from '../lib/reports';

/** Сохранённые отчёты: общие и свои. */
export function Reports() {
  const { objects } = useObjects();
  const { data: reports, error } = useAsync((signal) => api.reports(signal), []);

  return (
    <div className="page">
      <header className="page-header">
        <h1>{t('Reports')}</h1>
        {objects.length > 0 && (
          <Link className="button primary" to={`${REPORTS_PATH}/${NEW_REPORT}`}>
            {t('New report')}
          </Link>
        )}
      </header>
      <ErrorBanner error={error} />
      {!reports && !error && <p className="empty">{t('Loading…')}</p>}
      {reports?.length === 0 && <p className="empty">{t('No reports yet. A report counts records and shows them as a chart.')}</p>}
      {reports && reports.length > 0 && (
        <section className="card">
          <table className="plain">
            <thead>
              <tr>
                <th>{t('Name')}</th>
                <th>{t('Records')}</th>
                <th>{t('Chart')}</th>
                <th>{t('Who sees it')}</th>
                <th>{t('Last changed')}</th>
              </tr>
            </thead>
            <tbody>
              {reports.map((report) => (
                <tr key={report.id}>
                  <td>
                    {report.available || report.editable ? <Link to={`${REPORTS_PATH}/${report.id}`}>{report.label}</Link> : report.label}
                    {!report.available && <div className="hint">{t('Uses data you do not have access to')}</div>}
                  </td>
                  <td>{objects.find((o) => o.name === report.object)?.label ?? report.object}</td>
                  <td>{CHARTS.find((c) => c.value === report.definition?.chart)?.label}</td>
                  <td>{report.shared ? t('Everyone') : t('Only you')}</td>
                  <td>{new Date(report.last_modified_date).toLocaleDateString(locale())}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
