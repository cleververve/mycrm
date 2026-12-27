import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { api, ApiError, type DeliveryStatus, type FlowDelivery } from '../api';
import { useAsync } from '../hooks';
import { formatDateTime } from '../lib/fields';
import { DELIVERIES_PAGE, DELIVERY_STATUSES, eventLabel, retryProblem, runStatusLabel, statusLabel } from '../lib/flows';
import { t } from '../lib/i18n';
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
      return t('The delivery is waiting to be sent again.');
    });
  const retryAll = () =>
    run(async () => {
      const count = await api.retryFailedDeliveries(object, flow);
      return count === 0
        ? t('There are no failed deliveries that can still be retried.')
        : t('{count, plural, one {# delivery is waiting to be sent again.} other {# deliveries are waiting to be sent again.}}', { count });
    });

  return (
    <section className="card approval-processes" aria-label={t('Deliveries')} aria-busy={loading}>
      <h2 ref={heading} tabIndex={-1}>
        {t('Deliveries')}
      </h2>
      <ErrorBanner error={failed} />
      <LoadError error={error} loading={loading} onRetry={reload} stale={data !== null} />
      <div className="inline-form">
        <label>
          {t('Status')}
          <select
            value={status ?? ''}
            onChange={(e) => {
              setStatus(e.target.value === '' ? null : (e.target.value as DeliveryStatus));
              setOffset(0);
            }}
          >
            <option value="">{t('All')}</option>
            {DELIVERY_STATUSES.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        {/* Не `disabled`: у выключенной кнопки пропал бы фокус. */}
        <button type="button" aria-disabled={loading} onClick={() => !loading && reload()}>
          {t('Refresh')}
        </button>
        <button type="button" aria-disabled={busy} onClick={() => void retryAll()}>
          {t('Retry all failed')}
        </button>
      </div>
      {data && data.rows.length > 0 && (
        <p className="hint" id="flow-calls">
          {t('Records that were changed together go to the flow in one call. Retry sends the whole call again, with all its records.')}
        </p>
      )}
      <p className="hint" role="status">
        {done}
      </p>
      {!data && !error && <p className="hint">{t('Loading…')}</p>}
      {data && data.total === 0 && <p className="hint">{status === null ? t('Nothing has been sent yet.') : t('No deliveries with this status.')}</p>}
      {data && data.rows.length > 0 && (
        <table className="plain" aria-label={t('Deliveries')}>
          <thead>
            <tr>
              <th>{t('Status')}</th>
              <th>{t('Event')}</th>
              <th>{t('Record')}</th>
              <th>{t('Attempts')}</th>
              <th>{t('Next attempt')}</th>
              <th>{t('Error')}</th>
              <th>{t('Run', {}, 'noun')}</th>
              <th>{t('Created')}</th>
              <th>{t('Finished')}</th>
              <th>{t('Call', {}, 'flow')}</th>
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
                <td>{[row.error, row.run_error].filter((text) => text !== null).join('; ')}</td>
                <td>
                  {row.run_id ?? '–'}
                  {row.run_status !== null && (
                    <div className="hint">
                      {runStatusLabel(row.run_status)} {row.run_ended_at !== null && formatDateTime(row.run_ended_at)}
                    </div>
                  )}
                </td>
                <td>{formatDateTime(row.created_date)}</td>
                <td>{row.finished_date === null ? '–' : formatDateTime(row.finished_date)}</td>
                <td>{row.call_id === null ? '–' : <code title={row.call_id}>{row.call_id.slice(0, 8)}</code>}</td>
                <td>
                  {row.status === 'failed' && (
                    <button type="button" aria-label={t('Retry {event} of {record}', { event: eventLabel(row.event), record: row.record_name || row.record_id })} aria-describedby="flow-calls" aria-disabled={busy} onClick={() => void retry(row)}>
                      {t('Retry')}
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
            {t('Previous')}
          </button>
          <span className="hint">
            {t('{from}–{to} of {count}', { from: data.offset + 1, to: data.offset + data.rows.length, count: data.total })}
          </span>
          <button
            type="button"
            aria-disabled={loading || data.offset + DELIVERIES_PAGE >= data.total}
            onClick={() => !loading && data.offset + DELIVERIES_PAGE < data.total && setOffset(data.offset + DELIVERIES_PAGE)}
          >
            {t('Next')}
          </button>
        </div>
      )}
    </section>
  );
}
