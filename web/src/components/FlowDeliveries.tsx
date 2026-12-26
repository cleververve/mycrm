import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { api, ApiError, type DeliveryStatus, type FlowDelivery } from '../api';
import { useAsync } from '../hooks';
import { formatDateTime } from '../lib/fields';
import { DELIVERIES_PAGE, DELIVERY_STATUSES, eventLabel, plural, retryProblem, statusLabel } from '../lib/flows';
import { recordPath } from '../lib/search';
import { ErrorBanner } from './ErrorBanner';
import { LoadError } from './LoadError';

/** Доставки сохранённой подписки, новые сверху; недоставленную можно вернуть в очередь. */
export function FlowDeliveries({ object, flow }: { object: string; flow: string }) {
  const [status, setStatus] = useState<DeliveryStatus | null>(null);
  const [offset, setOffset] = useState(0);
  const { data, error, loading, reload } = useAsync(
    // Сдвиг — вместе со строками: пока грузится следующая страница, на экране прежняя.
    async (signal) => ({ offset, ...(await api.flowDeliveries(object, flow, { status, offset, limit: DELIVERIES_PAGE }, signal)) }),
    [object, flow, status, offset],
    { keep: true },
  );
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [done, setDone] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);

  // Строк стало меньше, и открытой страницы больше нет: показывается последняя.
  const beyond = data !== null && data.rows.length === 0 && data.total > 0;
  useEffect(() => {
    if (beyond) setOffset(Math.floor((data.total - 1) / DELIVERIES_PAGE) * DELIVERIES_PAGE);
  }, [beyond, data]);

  /** Строки, среди которых нажали Retry: в новых этой кнопки уже нет, а с ней и фокуса. */
  const retriedIn = useRef<typeof data>(null);
  useLayoutEffect(() => {
    if (retriedIn.current === null || retriedIn.current === data) return;
    retriedIn.current = null;
    const now = document.activeElement;
    if (now === null || now === document.body) heading.current?.focus();
  }, [data]);

  const run = async (action: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    setDone('');
    try {
      setDone(await action());
      reload();
    } catch (e) {
      setFailed(retryProblem(e));
      // Состояние строки на экране уже не то.
      if (e instanceof ApiError && e.status === 409) reload();
    } finally {
      setBusy(false);
    }
  };
  const retry = (delivery: FlowDelivery) =>
    run(async () => {
      retriedIn.current = data;
      await api.retryDelivery(object, flow, delivery.id);
      return 'The delivery is waiting to be sent again.';
    });
  const retryAll = () =>
    run(async () => {
      const count = await api.retryFailedDeliveries(object, flow);
      return count === 0
        ? 'There are no failed deliveries that can still be retried.'
        : `${plural(count, 'delivery is', 'deliveries are')} waiting to be sent again.`;
    });

  return (
    <section className="card approval-processes" aria-label="Deliveries" aria-busy={loading}>
      <h2 ref={heading} tabIndex={-1}>
        Deliveries
      </h2>
      <ErrorBanner error={failed} />
      <LoadError error={error} loading={loading} onRetry={reload} stale={data !== null} />
      <div className="inline-form">
        <label>
          Status
          <select
            value={status ?? ''}
            onChange={(e) => {
              setStatus(e.target.value === '' ? null : (e.target.value as DeliveryStatus));
              setOffset(0);
            }}
          >
            <option value="">All</option>
            {DELIVERY_STATUSES.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        {/* Не `disabled`: у выключенной кнопки пропал бы фокус. */}
        <button type="button" aria-disabled={loading} onClick={() => !loading && reload()}>
          Refresh
        </button>
        <button type="button" aria-disabled={busy} onClick={() => void retryAll()}>
          Retry all failed
        </button>
      </div>
      <p className="hint" role="status">
        {done}
      </p>
      {!data && !error && <p className="hint">Loading…</p>}
      {data && data.total === 0 && <p className="hint">{status === null ? 'Nothing has been sent yet.' : 'No deliveries with this status.'}</p>}
      {data && data.rows.length > 0 && (
        <table className="plain" aria-label="Deliveries">
          <thead>
            <tr>
              <th>Status</th>
              <th>Event</th>
              <th>Record</th>
              <th>Attempts</th>
              <th>Next attempt</th>
              <th>Error</th>
              <th>Run</th>
              <th>Created</th>
              <th>Finished</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row) => (
              <tr key={row.id}>
                <td>{statusLabel(row.status)}</td>
                <td>{eventLabel(row.event)}</td>
                <td>{row.record_name === null ? <code>{row.record_id}</code> : <Link to={recordPath(object, row.record_id)}>{row.record_name || row.record_id}</Link>}</td>
                <td>{row.attempts}</td>
                <td>{row.status === 'pending' && row.next_try_at !== null ? formatDateTime(row.next_try_at) : '–'}</td>
                <td>{row.error ?? ''}</td>
                <td>{row.run_id ?? '–'}</td>
                <td>{formatDateTime(row.created_date)}</td>
                <td>{row.finished_date === null ? '–' : formatDateTime(row.finished_date)}</td>
                <td>
                  {row.status === 'failed' && (
                    <button type="button" aria-label={`Retry ${eventLabel(row.event)} of ${row.record_name || row.record_id}`} aria-disabled={busy} onClick={() => void retry(row)}>
                      Retry
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data && data.total > DELIVERIES_PAGE && (
        <div className="form-actions">
          <button type="button" aria-disabled={loading || data.offset === 0} onClick={() => !loading && data.offset > 0 && setOffset(data.offset - DELIVERIES_PAGE)}>
            Previous
          </button>
          <span className="hint">
            {data.offset + 1}–{data.offset + data.rows.length} of {data.total}
          </span>
          <button
            type="button"
            aria-disabled={loading || data.offset + DELIVERIES_PAGE >= data.total}
            onClick={() => !loading && data.offset + DELIVERIES_PAGE < data.total && setOffset(data.offset + DELIVERIES_PAGE)}
          >
            Next
          </button>
        </div>
      )}
    </section>
  );
}
