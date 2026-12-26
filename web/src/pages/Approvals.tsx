import { Link } from 'react-router-dom';

import { api } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';

/** Что ждёт решения пользователя. Решают на карточке записи: там видно, что согласуют. */
export function Approvals() {
  const { data: approvals, error } = useAsync((signal) => api.waitingApprovals(signal), []);
  return (
    <div className="page">
      <header className="page-header">
        <h1>{t('My approvals')}</h1>
      </header>
      <ErrorBanner error={error} />
      {!approvals && !error && <p className="empty">{t('Loading…')}</p>}
      {approvals?.length === 0 && <p className="empty">{t('Nothing is waiting for your decision.')}</p>}
      {approvals && approvals.length > 0 && (
        <section className="card related-list">
          <p className="hint">{t('Open a record to see it and to approve or reject it.')}</p>
          <table className="plain">
            <thead>
              <tr>
                <th>{t('Record')}</th>
                <th>{t('Object')}</th>
                <th>{t('Level')}</th>
                <th>{t('Submitted by')}</th>
                <th>{t('Submitted')}</th>
                <th>{t('Comment')}</th>
              </tr>
            </thead>
            <tbody>
              {approvals.map((item) => (
                <tr key={item.request}>
                  <td>
                    <Link to={`/o/${item.object}/${item.record_id}`}>{item.record_name}</Link>
                  </td>
                  <td>{item.object_label}</td>
                  <td>
                    {item.level_label}
                    <div className="hint">{item.process}</div>
                  </td>
                  <td>{item.submitted_by?.name ?? t('deleted user')}</td>
                  <td>{formatDateTime(item.submitted_date)}</td>
                  <td>{item.comment}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
