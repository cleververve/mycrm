import { Link } from 'react-router-dom';

import { api } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { CHARTS, NEW_REPORT, REPORTS_PATH } from '../lib/reports';

/** Сохранённые отчёты: общие и свои. */
export function Reports() {
  const { objects } = useObjects();
  const { data: reports, error } = useAsync((signal) => api.reports(signal), []);

  return (
    <div className="page">
      <header className="page-header">
        <h1>Reports</h1>
        {objects.length > 0 && (
          <Link className="button primary" to={`${REPORTS_PATH}/${NEW_REPORT}`}>
            New report
          </Link>
        )}
      </header>
      <ErrorBanner error={error} />
      {!reports && !error && <p className="empty">Loading…</p>}
      {reports?.length === 0 && <p className="empty">No reports yet. A report counts records and shows them as a chart.</p>}
      {reports && reports.length > 0 && (
        <section className="card">
          <table className="plain">
            <thead>
              <tr>
                <th>Name</th>
                <th>Records</th>
                <th>Chart</th>
                <th>Who sees it</th>
                <th>Last changed</th>
              </tr>
            </thead>
            <tbody>
              {reports.map((report) => (
                <tr key={report.id}>
                  <td>
                    {report.available || report.editable ? <Link to={`${REPORTS_PATH}/${report.id}`}>{report.label}</Link> : report.label}
                    {!report.available && <div className="hint">Uses data you do not have access to</div>}
                  </td>
                  <td>{objects.find((o) => o.name === report.object)?.label ?? report.object}</td>
                  <td>{CHARTS.find((c) => c.value === report.definition?.chart)?.label}</td>
                  <td>{report.shared ? 'Everyone' : 'Only you'}</td>
                  <td>{new Date(report.last_modified_date).toLocaleDateString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
