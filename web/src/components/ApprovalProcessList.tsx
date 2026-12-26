import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type ApprovalProcess, type ObjectDescribe } from '../api';
import { useAsync } from '../hooks';
import { NEW_PROCESS, describeApprover } from '../lib/approvals';
import { formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import { moved } from '../lib/priceRules';
import { ErrorBanner } from './ErrorBanner';

/** Процессы согласования объекта в том порядке, в каком запись выбирает свой. */
export function ApprovalProcessList({ describe }: { describe: ObjectDescribe }) {
  const object = describe.name;
  const { data: processes, error, setData, reload } = useAsync((signal) => api.listApprovalProcesses(object, signal), [object]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  const [status, setStatus] = useState('');

  const move = async (list: ApprovalProcess[], index: number, delta: number) => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    try {
      setData(await api.orderApprovalProcesses(object, moved(list, index, delta).map((p) => p.id)));
      setStatus(t('{name} is now number {number}', { name: list[index]?.label ?? '', number: index + delta + 1 }));
    } catch (e) {
      setFailed(e instanceof Error ? e : new Error(String(e)));
      reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card approval-processes">
      <h2>{t('Approval processes')}</h2>
      <ErrorBanner error={failed ?? error} />
      <p className="visually-hidden" role="status">
        {status}
      </p>
      <p className="hint">
        {t('Who has to approve a record, and when. A record uses the first active process whose conditions it meets.')}
      </p>
      {processes && processes.length > 0 && (
        <table className="plain">
          <thead>
            <tr>
              <th>{t('Order')}</th>
              <th>{t('Name')}</th>
              <th>{t('Active')}</th>
              <th>{t('Levels')}</th>
              <th>{t('Last changed')}</th>
            </tr>
          </thead>
          <tbody>
            {processes.map((process, index) => (
              <tr key={process.id}>
                <td className="rule-order">
                  <button
                    type="button"
                    aria-label={t('Move {name} up', { name: process.label })}
                    // Не `disabled`: у выключенной кнопки пропал бы фокус.
                    aria-disabled={busy || index === 0}
                    onClick={() => index > 0 && void move(processes, index, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label={t('Move {name} down', { name: process.label })}
                    aria-disabled={busy || index === processes.length - 1}
                    onClick={() => index < processes.length - 1 && void move(processes, index, 1)}
                  >
                    ↓
                  </button>
                </td>
                <td>
                  <Link to={`/setup/${object}/approvals/${process.id}`}>{process.label}</Link>
                </td>
                <td>{process.active ? t('Yes') : t('No')}</td>
                <td>
                  <ol className="procedure-steps">
                    {process.levels.map((level) => (
                      <li key={level.id}>
                        {level.label}: {describeApprover(level, describe.fields)}
                      </li>
                    ))}
                  </ol>
                </td>
                <td>
                  {formatDateTime(process.last_modified_date)}
                  {process.last_modified_by && <div className="hint">{process.last_modified_by}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="form-actions">
        <Link className="button" to={`/setup/${object}/approvals/${NEW_PROCESS}`}>
          {t('New approval process')}
        </Link>
      </div>
    </section>
  );
}
