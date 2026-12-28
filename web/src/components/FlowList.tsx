import { useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type Flow } from '../api';
import { useAsync } from '../hooks';
import { formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import { MAX_FLOWS, NEW_FLOW, eventLabel, hasDeliveries } from '../lib/flows';
import { LoadError } from './LoadError';
import { ErrorBanner } from './ErrorBanner';

/** Чем запускается флоу. */
function startedBy(flow: Flow): string {
  const events = flow.events.map(eventLabel).join(', ');
  if (flow.kind === 'before') return t('Before saving: {events}', { events });
  if (flow.kind === 'events') return t('After saving: {events}', { events });
  return flow.roles.length === 0 ? t('Button for administrators only') : t('Button for {roles}', { roles: flow.roles.map((role) => role.name).join(', ') });
}

/** Чего не станет вместе с подпиской. */
function leftBehind({ kind, counts }: Flow): string {
  const waiting = t('{count, plural, one {# waiting delivery will not be sent.} other {# waiting deliveries will not be sent.}}', { count: counts.pending });
  if (kind !== 'before') return counts.pending > 0 ? waiting : t('Deliveries still waiting will not be sent.');
  // Доставки остались от прежнего вида.
  const failed = t('{count, plural, one {# failed delivery cannot be retried any more.} other {# failed deliveries cannot be retried any more.}}', { count: counts.failed });
  return [t('Records will be saved without it.'), ...(counts.pending > 0 ? [waiting] : []), ...(counts.failed > 0 ? [failed] : [])].join(' ');
}

/** Подписки объекта: какие сохранения записей и кнопки карточки запускают флоу во Flowman (docs/flows.md). */
export function FlowList({ object }: { object: string }) {
  const { data: flows, error, loading, reload, setData } = useAsync((signal) => api.listFlows(object, signal), [object]);
  /** Подписка, об удалении которой спрашивают. */
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  /** Куда вернуть фокус: кнопки, на которой он стоял, больше нет. */
  const nextFocus = useRef<{ flow: string } | 'heading' | null>(null);
  useLayoutEffect(() => {
    const next = nextFocus.current;
    nextFocus.current = null;
    if (next === 'heading') heading.current?.focus();
    else if (next) document.getElementById(`flow-${next.flow}-delete`)?.focus();
  }, [asking]);

  const remove = async (flow: Flow) => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    setStatus('');
    try {
      await api.deleteFlow(object, flow.id);
      nextFocus.current = 'heading';
      setAsking(null);
      setStatus(t('{name} is deleted.', { name: flow.label }));
      setData((flows ?? []).filter((f) => f.id !== flow.id));
    } catch (e) {
      setFailed(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card approval-processes">
      <h2 ref={heading} tabIndex={-1}>
        {t('Flows')}
      </h2>
      <ErrorBanner error={failed} />
      <LoadError error={error} loading={loading} onRetry={reload} />
      <p className="visually-hidden" role="status">
        {status}
      </p>
      <p className="hint">{t('Run a flow in Flowman before or after a record is saved, or with a button on the record.')}</p>
      {flows && flows.length > 0 && (
        <table className="plain" aria-label={t('Flows')}>
          <thead>
            <tr>
              <th>{t('Name')}</th>
              <th>{t('Started by')}</th>
              <th>{t('Flow')}</th>
              <th>{t('Active')}</th>
              <th>{t('Waiting')}</th>
              <th>{t('Failed')}</th>
              <th>{t('Last delivered')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {flows.map((flow) => (
              <tr key={flow.id}>
                <td>
                  <Link to={`/setup/${object}/flows/${flow.id}`}>{flow.label}</Link>
                </td>
                <td>
                  {startedBy(flow)}
                  {flow.condition !== null && <div className="hint">{t('Only records that meet conditions')}</div>}
                </td>
                <td>{flow.flow_id === null ? t('Not chosen') : flow.flow_name}</td>
                <td>{flow.is_active ? t('Yes') : t('No')}</td>
                {/* У флоу до сохранения доставок обычно нет: ноль ничего бы не значил. */}
                <td>{hasDeliveries(flow) ? flow.counts.pending : '–'}</td>
                <td>{hasDeliveries(flow) ? flow.counts.failed : '–'}</td>
                <td>{flow.last_done_at === null ? '–' : formatDateTime(flow.last_done_at)}</td>
                <td>
                  {asking === flow.id ? (
                    <div role="group" aria-label={t('Delete {name}', { name: flow.label })}>
                      <span className="hint">{leftBehind(flow)}</span>{' '}
                      <button type="button" className="danger" disabled={busy} onClick={() => void remove(flow)}>
                        {t('Delete {name}', { name: flow.label })}
                      </button>{' '}
                      <button
                        type="button"
                        autoFocus
                        disabled={busy}
                        onClick={() => {
                          nextFocus.current = { flow: flow.id };
                          setAsking(null);
                        }}
                      >
                        {t('Keep it')}
                      </button>
                    </div>
                  ) : (
                    <button type="button" id={`flow-${flow.id}-delete`} aria-label={t('Delete {name}…', { name: flow.label })} disabled={busy} onClick={() => setAsking(flow.id)}>
                      {t('Delete…')}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {flows && (
        <div className="form-actions">
          {flows.length < MAX_FLOWS ? (
            <Link className="button" to={`/setup/${object}/flows/${NEW_FLOW}`}>
              {t('New flow')}
            </Link>
          ) : (
            <span className="hint">{t('{count, plural, one {An object can have up to # flow.} other {An object can have up to # flows.}}', { count: MAX_FLOWS })}</span>
          )}
        </div>
      )}
    </section>
  );
}
