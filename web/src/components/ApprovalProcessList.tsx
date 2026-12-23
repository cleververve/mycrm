import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type ApprovalProcess, type ObjectDescribe } from '../api';
import { useAsync } from '../hooks';
import { NEW_PROCESS, describeApprover } from '../lib/approvals';
import { formatDateTime } from '../lib/fields';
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
      setStatus(`${list[index]?.label} is now number ${index + delta + 1}`);
    } catch (e) {
      setFailed(e instanceof Error ? e : new Error(String(e)));
      reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card approval-processes">
      <h2>Approval processes</h2>
      <ErrorBanner error={failed ?? error} />
      <p className="visually-hidden" role="status">
        {status}
      </p>
      <p className="hint">
        Who has to approve a record, and when. A record uses the first active process whose conditions it meets.
      </p>
      {processes && processes.length > 0 && (
        <table className="plain">
          <thead>
            <tr>
              <th>Order</th>
              <th>Name</th>
              <th>Active</th>
              <th>Levels</th>
              <th>Last changed</th>
            </tr>
          </thead>
          <tbody>
            {processes.map((process, index) => (
              <tr key={process.id}>
                <td className="rule-order">
                  <button
                    type="button"
                    aria-label={`Move ${process.label} up`}
                    // Не `disabled`: у выключенной кнопки пропал бы фокус.
                    aria-disabled={busy || index === 0}
                    onClick={() => index > 0 && void move(processes, index, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label={`Move ${process.label} down`}
                    aria-disabled={busy || index === processes.length - 1}
                    onClick={() => index < processes.length - 1 && void move(processes, index, 1)}
                  >
                    ↓
                  </button>
                </td>
                <td>
                  <Link to={`/setup/${object}/approvals/${process.id}`}>{process.label}</Link>
                </td>
                <td>{process.active ? 'Yes' : 'No'}</td>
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
          New approval process
        </Link>
      </div>
    </section>
  );
}
