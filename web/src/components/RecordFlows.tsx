import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { api, ApiError, type FlowButton, type FlowRun } from '../api';
import { useAsync, useTabVisible } from '../hooks';
import { ignoreKeyRepeat } from '../lib/assignments';
import { formatDateTime } from '../lib/fields';
import { eventLabel, isUnfinished, nextLook, runLabel } from '../lib/flows';
import { t } from '../lib/i18n';
import { isUncertain, uncertainError } from '../lib/uncertain';
import { ErrorBanner } from './ErrorBanner';
import { LoadError } from './LoadError';

interface Props {
  object: string;
  id: string;
  isAdmin: boolean;
}

/** Нажатие с этой страницы: `run` — его запуск, `null` — сервер ещё не ответил. */
interface Pressed {
  button: FlowButton;
  run: number | null;
}

/** Флоу на карточке (docs/flows.md): кнопки и последние запуски. Нет ни того, ни другого — нет и блока. */
export function RecordFlows({ object, id, isAdmin }: Props) {
  const { data, error, loading, reload } = useAsync((signal) => api.recordFlows(object, id, signal), [object, id], { keep: true });
  const [pressed, setPressed] = useState<Pressed | null>(null);
  const [failed, setFailed] = useState<Error | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { isTired, restart } = useLook(data?.runs.some(isUnfinished) === true, loading, reload);

  if (!data) return <LoadError error={error} loading={loading} onRetry={reload} />;
  if (data.buttons.length === 0 && data.runs.length === 0) return null;

  const run = pressed === null ? undefined : data.runs.find((r) => r.id === pressed.run);
  /** Сервер уже принял нажатие, а в перечне его ещё нет — кнопка всё ещё занята. */
  const isBusy = (button: FlowButton) => button.busy || (pressed?.button.id === button.id && !data.runs.some((r) => pressed.run !== null && r.id >= pressed.run));

  const press = async (button: FlowButton) => {
    if (isBusy(button)) return;
    setFailed(null);
    setPressed({ button, run: null });
    try {
      setPressed({ button, run: (await api.pressFlow(object, id, button.id)).id });
    } catch (e) {
      const why = e instanceof Error ? e : new Error(String(e));
      setPressed(null);
      setFailed(isUncertain(why) ? uncertainError(button.label, t('Check the runs below before you press it again.')) : why);
      if (e instanceof ApiError && e.code === 'unauthorized') return;
    }
    restart();
  };

  return (
    <section className="card record-flows" aria-label={t('Flows')}>
      <h2 ref={heading} tabIndex={-1}>
        {t('Flows')}
      </h2>
      <ErrorBanner error={failed} />
      <LoadError error={error} loading={loading} onRetry={restart} stale />
      {data.buttons.length > 0 && (
        <div className="form-actions">
          {data.buttons.map((button) => (
            // Не `disabled`: у выключенной кнопки пропал бы фокус.
            <button key={button.id} type="button" aria-disabled={isBusy(button)} onClick={() => void press(button)} onKeyDown={ignoreKeyRepeat}>
              {button.label}
            </button>
          ))}
        </div>
      )}
      <p className="visually-hidden" role="status">
        {pressed && `${pressed.button.label}: ${runLabel(run ?? { status: 'pending', run_status: null })}`}
      </p>
      {data.runs.length > 0 && <Runs object={object} runs={data.runs} isAdmin={isAdmin} />}
      {isTired && (
        <div className="form-actions">
          <button
            type="button"
            onClick={() => {
              restart();
              // Кнопка сейчас уйдёт.
              heading.current?.focus();
            }}
          >
            {t('Refresh')}
          </button>
          <span className="hint">{t('Some runs have not ended yet.')}</span>
        </div>
      )}
    </section>
  );
}

/**
 * Перечитывает блок, пока есть незаконченные запуски: всё реже и не без конца (`isTired`), а пока вкладка скрыта — совсем нет.
 * `restart` — перечитать сейчас и спрашивать заново.
 */
function useLook(isWaiting: boolean, loading: boolean, reload: () => void) {
  const isVisible = useTabVisible();
  /** Сколько раз уже спросили сами. */
  const [asked, setAsked] = useState(0);
  const answeredAt = useRef(0);
  useEffect(() => {
    if (!loading) answeredAt.current = Date.now();
  }, [loading]);
  const pause = isWaiting ? nextLook(asked) : null;
  useEffect(() => {
    if (pause === null || loading || !isVisible) return;
    // Вкладку открыли снова, а срок уже прошёл — спросить сразу.
    const timer = setTimeout(
      () => {
        setAsked((n) => n + 1);
        reload();
      },
      Math.max(0, answeredAt.current + pause - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [pause, loading, isVisible, reload]);
  const restart = () => {
    setAsked(0);
    reload();
  };
  return { isTired: isWaiting && pause === null, restart };
}

function Runs({ object, runs, isAdmin }: { object: string; runs: FlowRun[]; isAdmin: boolean }) {
  return (
    <table className="plain" aria-label={t('Latest runs')}>
      <thead>
        <tr>
          <th>{t('Flow')}</th>
          <th>{t('State')}</th>
          <th>{t('User')}</th>
          <th>{t('When')}</th>
          <th>{t('Ended')}</th>
          {isAdmin && <th>{t('Error')}</th>}
          {isAdmin && <th>{t('Flowman')}</th>}
        </tr>
      </thead>
      <tbody>
        {runs.map((run) => (
          <tr key={run.id}>
            <td>{isAdmin ? <Link to={`/setup/${object}/flows/${run.flow.id}`}>{run.flow.label}</Link> : run.flow.label}</td>
            <td>{runLabel(run)}</td>
            <td>
              {run.user?.name}
              {run.event !== 'requested' && <div className="hint">{eventLabel(run.event)}</div>}
            </td>
            <td>{formatDateTime(run.created_date)}</td>
            <td>{run.run_ended_at === null ? '–' : formatDateTime(run.run_ended_at)}</td>
            {isAdmin && <td>{[run.error, run.run_error].filter(Boolean).join('; ')}</td>}
            {isAdmin && (
              <td>
                <a href={run.flowman_url} target="_blank" rel="noreferrer">
                  {run.run_id == null ? t('Runs', {}, 'noun') : t('Run {number}', { number: run.run_id })}
                </a>
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
