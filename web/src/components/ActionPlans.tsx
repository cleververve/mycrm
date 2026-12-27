import { useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type ActionPlan, type RecordData, type RecordPlans } from '../api';
import { useAsync } from '../hooks';
import { PLAN_STATUS, describeRepeat, planDay, planProgress, previewDates, stepState } from '../lib/actionPlans';
import { t } from '../lib/i18n';
import { localDay } from '../lib/periods';
import { staysUncertain, uncertainError } from '../lib/uncertain';
import { ErrorBanner } from './ErrorBanner';
import { LoadError } from './LoadError';

interface Props {
  object: string;
  record: RecordData;
  /** Меняется, когда ленту перечитали: задачу могли выполнить. */
  version: number;
  /** План начали или остановили: у записи другие задачи. */
  onChanged: () => void;
}

/** Планы действий записи: начать по шаблону, посмотреть, что сделано и чего ждёт, остановить. */
export function ActionPlans({ object, record, version, onChanged }: Props) {
  const loaded = useAsync((signal) => api.recordPlans(object, record.id, signal), [object, record, version], { keep: true });
  const [starting, setStarting] = useState(false);
  const [status, setStatus] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  /** Форму закрыли: фокус — на её кнопку. */
  const closed = useRef(false);
  useLayoutEffect(() => {
    if (starting || !closed.current) return;
    closed.current = false;
    (opener.current ?? heading.current)?.focus();
  }, [starting]);

  const { data } = loaded;
  // Перечитать не вышло — остаются прежние планы и начатая форма.
  const failed = <LoadError error={loaded.error} loading={loaded.loading} onRetry={loaded.reload} stale={data !== null} />;
  if (!data) return failed;
  if (!data.can_start && data.plans.length === 0) return null;
  const running = data.plans.filter((p) => p.status === 'active');
  const finished = data.plans.filter((p) => p.status !== 'active');
  const close = () => {
    closed.current = true;
    setStarting(false);
  };
  const changed = (text: string) => {
    setStatus(text);
    onChanged();
  };
  const view = (plan: ActionPlan) => <PlanView key={plan.id} plan={plan} onChanged={changed} onGone={() => heading.current?.focus()} />;
  return (
    <section className="action-plans" aria-label={t('Action plans')}>
      <div className="related-header">
        <h3 ref={heading} tabIndex={-1}>
          {t('Action plans')}
        </h3>
        {data.can_start && !starting && (
          <button type="button" className="button" ref={opener} onClick={() => setStarting(true)}>
            {t('Start action plan')}
          </button>
        )}
      </div>
      <p className="visually-hidden" role="status">
        {status}
      </p>
      {failed}
      {starting && (
        <StartForm
          object={object}
          record={record}
          templates={data.templates}
          onStarted={(plan) => {
            close();
            changed(t('“{name}” was started.', { name: plan.label }));
          }}
          onUncertain={onChanged}
          onCancel={close}
        />
      )}
      {running.map(view)}
      {finished.length > 0 && (
        <details>
          <summary>{t('Finished plans ({count})', { count: finished.length })}</summary>
          {finished.map(view)}
        </details>
      )}
    </section>
  );
}

interface StartProps {
  object: string;
  record: RecordData;
  templates: RecordPlans['templates'];
  onStarted: (plan: ActionPlan) => void;
  /** Ответ не дошёл: план мог и начаться. */
  onUncertain: () => void;
  onCancel: () => void;
}

function StartForm({ object, record, templates, onStarted, onUncertain, onCancel }: StartProps) {
  const today = localDay(new Date());
  const [chosen, setChosen] = useState(templates.length === 1 ? templates[0]!.id : '');
  const [start, setStart] = useState(today);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const template = templates.find((item) => item.id === chosen);
  const preview = useAsync(
    async (signal) => (chosen !== '' && start !== '' ? { key: `${chosen} ${start}`, steps: await api.previewPlan(object, record.id, chosen, start, signal) } : null),
    [object, record.id, chosen, start],
  );
  // Даты прежнего выбора не показываются под новым.
  const dates = preview.data?.key === `${chosen} ${start}` ? preview.data.steps : null;
  return (
    <form
      className="plan-start"
      aria-label={t('Start action plan')}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError(null);
        try {
          onStarted(await api.startPlan(object, record.id, { template_id: chosen, start_date: start }));
        } catch (failed) {
          const reason = failed instanceof Error ? failed : new Error(String(failed));
          const lost = staysUncertain(uncertain, reason);
          if (lost) setUncertain(true);
          setError(lost ? uncertainError(t('the plan'), t('Look for it in the list of plans before you try again.'), reason) : reason);
          setBusy(false);
          if (lost) onUncertain();
        }
      }}
    >
      <ErrorBanner error={error ?? preview.error} />
      <div className="fields columns">
        <div className="field">
          <label htmlFor="plan-template">{t('Template')}</label>
          <select id="plan-template" autoFocus required value={chosen} onChange={(e) => setChosen(e.target.value)}>
            <option value="" disabled>
              {t('— Choose a template —')}
            </option>
            {templates.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
          {template?.description && <div className="hint">{template.description}</div>}
        </div>
        <div className="field">
          <label htmlFor="plan-start">{t('Start date')}</label>
          <input id="plan-start" type="date" required min={today} value={start} onChange={(e) => setStart(e.target.value)} />
        </div>
      </div>
      {template && (
        <ol className="plan-steps" aria-label={t('Tasks of the plan')}>
          {template.tasks.map((task) => (
            <li key={task.id}>
              <span className="plan-step-name">{task.subject}</span>
              {dates && <span>{previewDates(task, dates.find((d) => d.task === task.id)?.dates ?? [])}</span>}
              {task.repeat && <span className="hint">{describeRepeat(task.repeat)}</span>}
            </li>
          ))}
        </ol>
      )}
      <div className="form-actions">
        <button type="submit" className="primary" disabled={busy || !template}>
          {busy ? t('Starting…') : uncertain ? t('Start again') : t('Start')}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          {t('Cancel')}
        </button>
      </div>
    </form>
  );
}

function PlanView({ plan, onChanged, onGone }: { plan: ActionPlan; onChanged: (text: string) => void; onGone: () => void }) {
  const [stopping, setStopping] = useState(false);
  const [withTasks, setWithTasks] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const open = plan.steps.some((s) => s.state === 'open');
  const failed = plan.steps.some((s) => s.state === 'failed');
  const run = async (action: () => Promise<unknown>, done: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      setStopping(false);
      onGone();
      onChanged(done);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <article className="plan" aria-label={plan.label}>
      <div className="plan-head">
        <strong>{plan.label}</strong>
        <span className="hint">
          {plan.status === 'active' ? planProgress(plan) : PLAN_STATUS[plan.status]} ·{' '}
          {plan.owner ? t('started {date} by {name}', { date: planDay(plan.start_date), name: plan.owner.name }) : t('started {date}', { date: planDay(plan.start_date) })}
        </span>
        {plan.can_retry && failed && (
          <button type="button" className="link" disabled={busy} onClick={() => void run(() => api.retryPlan(plan.id), t('“{name}”: tried again.', { name: plan.label }))}>
            {t('Try again')}
          </button>
        )}
        {plan.can_stop && !stopping && (
          <button type="button" className="link" disabled={busy} aria-label={t('Stop {name}', { name: plan.label })} onClick={() => setStopping(true)}>
            {t('Stop…')}
          </button>
        )}
      </div>
      <ErrorBanner error={error} />
      {stopping && (
        <div className="plan-stop form-actions" role="group" aria-label={t('Stop {name}?', { name: plan.label })}>
          <span>{t('Stop the plan? It will create no more tasks.')}</span>
          {open && (
            <label>
              <input type="checkbox" checked={withTasks} onChange={(e) => setWithTasks(e.target.checked)} /> {t('Move its open tasks to the recycle bin (those you cannot delete stay)')}
            </label>
          )}
          <button
            type="button"
            className="danger"
            autoFocus
            disabled={busy}
            onClick={() => void run(() => api.stopPlan(plan.id, withTasks), t('“{name}” was stopped.', { name: plan.label }))}
          >
            {t('Stop the plan')}
          </button>
          <button type="button" disabled={busy} onClick={() => setStopping(false)}>
            {t('Cancel')}
          </button>
        </div>
      )}
      <ol className="plan-steps">
        {plan.steps.map((step) => (
          <li key={step.task} data-state={step.state}>
            <span className="plan-step-name">{step.record_id ? <Link to={`/o/task/${step.record_id}`}>{step.subject}</Link> : step.subject}</span>
            <span>
              {stepState(step, plan.steps)}
              {step.state === 'open' && step.due_date && ` · ${t('due {date}', { date: planDay(step.due_date) })}`}
            </span>
            {step.repeat && <span className="hint">{describeRepeat(step.repeat)}</span>}
            {step.error && <span className="plan-step-error">{step.error}</span>}
          </li>
        ))}
      </ol>
    </article>
  );
}
