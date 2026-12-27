import { useEffect, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom';

import { api, ApiError, type FieldMeta, type ObjectDescribe, type PlanAssignee, type PlanDates, type PlanTask, type PlanTemplate, type PlanTemplateInput } from '../api';
import { AddSelect } from '../components/AddSelect';
import { ErrorBanner } from '../components/ErrorBanner';
import { LookupInput } from '../components/LookupInput';
import { NumberInput } from '../components/NumberInput';
import { RepeatEditor } from '../components/RepeatEditor';
import { useAsync, useUnloadWarning } from '../hooks';
import {
  ASSIGNEE_KINDS,
  MAX_AFTER,
  MAX_PLAN_TASKS,
  NEW_TEMPLATE,
  newPlanTask,
  previewDates,
  repeatsWith,
  taskError,
  templateDraft,
  templateProblem,
  waitsFor,
  withAfter,
  withoutPlanTask,
} from '../lib/actionPlans';
import { t } from '../lib/i18n';
import { moved } from '../lib/priceRules';

/** Шаблон плана действий: какие задачи, когда, кому и в каком порядке. */
export function ActionPlanTemplatePage() {
  const { object = '', id = NEW_TEMPLATE } = useParams();
  const loaded = useAsync(
    async (signal) => {
      const [describe, task, list] = await Promise.all([api.describe(object, signal), api.describe('task', signal), api.listPlanTemplates(object, signal)]);
      return { key: `${object} ${id}`, describe, task, template: list.templates.find((t) => t.id === id) ?? null };
    },
    [object, id],
  );
  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data || loaded.data.key !== `${object} ${id}`) return <p className="empty">{t('Loading…')}</p>;
  const { key, describe, task, template } = loaded.data;
  if (!template && id !== NEW_TEMPLATE) return <p className="empty">{t('Action plan template not found.')}</p>;
  return <TemplateForm key={key} loaded={template} describe={describe} priority={task.fields.find((f) => f.name === 'priority')} />;
}

function TemplateForm({ loaded, describe, priority }: { loaded: PlanTemplate | null; describe: ObjectDescribe; priority: FieldMeta | undefined }) {
  const navigate = useNavigate();
  const object = describe.name;
  const [draft, setDraft] = useState(() => templateDraft(loaded));
  const [saved, setSaved] = useState(() => JSON.stringify(draft));
  const [title, setTitle] = useState(loaded?.label ?? null);
  /** Имена выбранных исполнителей. */
  const [users, setUsers] = useState(loaded?.users ?? {});
  const [dates, setDates] = useState<PlanDates | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  /** Куда перейти фокусу, когда задачу добавили или удалили. */
  const nextFocus = useRef<string | null>(null);
  useEffect(() => {
    if (nextFocus.current === null) return;
    document.getElementById(nextFocus.current)?.focus();
    nextFocus.current = null;
  }, [draft.tasks]);
  const leaving = useRef(false);
  const changed = JSON.stringify(draft) !== saved;
  const field = error instanceof ApiError ? error.field : null;
  const wrong = taskError(field);

  useUnloadWarning(changed);
  const blocker = useBlocker(() => changed && !leaving.current);

  const edit = (change: (current: PlanTemplateInput) => PlanTemplateInput) => {
    setStatus('');
    // Даты относились к прежним задачам.
    setDates(null);
    setDraft(change);
  };
  const patch = (change: Partial<PlanTemplateInput>) => edit((current) => ({ ...current, ...change }));

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setStatus('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };
  const checked = () => {
    const problem = templateProblem(draft);
    if (problem) throw new Error(problem);
    return draft;
  };
  const save = () =>
    run(async () => {
      if (!loaded) {
        const next = await api.createPlanTemplate(object, checked());
        leaving.current = true;
        navigate(`/setup/${object}/action-plans/${next.id}`, { replace: true });
        return;
      }
      const next = await api.replacePlanTemplate(object, loaded.id, checked());
      const stored = templateDraft(next);
      setDraft(stored);
      setSaved(JSON.stringify(stored));
      setTitle(next.label);
      setStatus(t('Saved. Plans already in progress keep the tasks they started with.'));
    });
  const remove = () =>
    run(async () => {
      if (!loaded) return;
      await api.deletePlanTemplate(object, loaded.id);
      leaving.current = true;
      navigate(`/setup/${object}`);
    });
  const preview = () =>
    run(async () => {
      setDates(await api.previewPlanTemplate(object, checked()));
    });

  const drop = (index: number) => {
    const id = draft.tasks[index]!.id;
    const neighbour = draft.tasks[index + 1] ?? draft.tasks[index - 1];
    // У последней оставшейся задачи кнопка удаления выключена.
    nextFocus.current = neighbour ? `task-${neighbour.id}-${draft.tasks.length > 2 ? 'remove' : 'subject'}` : null;
    patch({ tasks: withoutPlanTask(draft.tasks, id) });
  };
  const add = () => {
    const task = newPlanTask(draft.tasks);
    nextFocus.current = `task-${task.id}-subject`;
    patch({ tasks: [...draft.tasks, task] });
  };

  return (
    <div className="page price-rule price-procedure">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/setup/${object}`}>
            {t('{object}: action plans', { object: describe.label })}
          </Link>
          <h1>{title ?? t('New action plan template')}</h1>
        </div>
        {loaded && !confirmingDelete && (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            {t('Delete…')}
          </button>
        )}
        {confirmingDelete && (
          <>
            <span className="hint">{t('Delete this template? Plans already in progress go on.')}</span>
            <button type="button" className="danger" disabled={busy} onClick={remove}>
              {t('Delete')}
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              {t('Cancel')}
            </button>
          </>
        )}
        <button type="button" className="primary" disabled={busy || !changed} onClick={save}>
          {busy ? t('Saving…') : t('Save')}
        </button>
      </header>
      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label={t('Unsaved changes')}>
          <span>{t('The template has unsaved changes.')}</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            {t('Stay')}
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            {t('Discard them')}
          </button>
        </div>
      )}
      <ErrorBanner error={error && wrong ? t('Task {number}: {message}', { number: wrong.index + 1, message: error.message }) : error} />
      <p className="hint" role="status">
        {status}
      </p>

      <fieldset className="plain-fieldset" disabled={busy} aria-label={t('Action plan template')}>
        <section className="card fields">
          <div className="field">
            <label htmlFor="template-label">{t('Name')}</label>
            <input
              id="template-label"
              type="text"
              maxLength={80}
              value={draft.label}
              aria-invalid={field === 'label'}
              onChange={(e) => patch({ label: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="template-description">{t('When to use it')}</label>
            <textarea
              id="template-description"
              rows={2}
              maxLength={1000}
              value={draft.description ?? ''}
              onChange={(e) => patch({ description: e.target.value === '' ? null : e.target.value })}
            />
          </div>
          <div className="field">
            <label>
              <input type="checkbox" checked={draft.active} onChange={(e) => patch({ active: e.target.checked })} /> {t('Active')}
            </label>
            <div className="hint">{t('An inactive template cannot be started; plans already in progress go on.')}</div>
          </div>
          <div className="field">
            <label>
              <input type="checkbox" checked={draft.skip_weekends} onChange={(e) => patch({ skip_weekends: e.target.checked })} /> {t('Skip weekends')}
            </label>
            <div className="hint">{t('Days are counted as working days, and a repeat that falls on a weekend moves to Monday.')}</div>
          </div>
        </section>
        {draft.tasks.map((task, index) => (
          <TaskCard
            key={task.id}
            task={task}
            index={index}
            tasks={draft.tasks}
            priority={priority}
            users={users}
            invalid={wrong?.index === index ? wrong.property : null}
            dates={dates?.find((d) => d.task === task.id)?.dates ?? null}
            onUser={(id, name) => setUsers((current) => ({ ...current, [id]: name }))}
            onChange={(next) => edit((current) => ({ ...current, tasks: current.tasks.map((t) => (t.id === task.id ? next : t)) }))}
            onMove={(delta) => patch({ tasks: moved(draft.tasks, index, delta) })}
            onRemove={() => drop(index)}
          />
        ))}
        <div className="form-actions">
          <button type="button" disabled={draft.tasks.length >= MAX_PLAN_TASKS} onClick={add}>
            {t('Add a task')}
          </button>
          <button type="button" onClick={preview}>
            {t('Preview dates')}
          </button>
          {dates && <span className="hint">{t('Shown at each task: the dates of a plan started today.')}</span>}
        </div>
      </fieldset>
    </div>
  );
}

interface TaskProps {
  task: PlanTask;
  index: number;
  tasks: PlanTask[];
  priority: FieldMeta | undefined;
  users: Record<string, string>;
  /** Свойство, которое отверг сервер. */
  invalid: string | null;
  dates: string[] | null;
  onUser: (id: string, name: string) => void;
  onChange: (task: PlanTask) => void;
  onMove: (delta: number) => void;
  onRemove: () => void;
}

function TaskCard({ task, index, tasks, priority, users, invalid, dates, onUser, onChange, onMove, onRemove }: TaskProps) {
  const id = `task-${task.id}`;
  const count = tasks.length;
  const series = repeatsWith(tasks, task);
  const nameOf = (other: PlanTask) => other.subject.trim() || t('Task {number}', { number: tasks.indexOf(other) + 1 });
  const before = task.after.flatMap((a) => tasks.find((other) => other.id === a) ?? []);
  const selectable = tasks.filter((other) => other.id !== task.id && !task.after.includes(other.id) && !waitsFor(tasks, other, task.id));
  return (
    <section className="card" aria-label={t('Task {number}', { number: index + 1 })}>
      <div className="step-header">
        <h2>{t('Task {number}', { number: index + 1 })}</h2>
        <div className="form-actions">
          <button type="button" aria-label={t('Move task {number} up', { number: index + 1 })} aria-disabled={index === 0} onClick={() => index > 0 && onMove(-1)}>
            ↑
          </button>
          <button type="button" aria-label={t('Move task {number} down', { number: index + 1 })} aria-disabled={index === count - 1} onClick={() => index < count - 1 && onMove(1)}>
            ↓
          </button>
          <button type="button" id={`${id}-remove`} aria-label={t('Remove task {number}', { number: index + 1 })} disabled={count === 1} onClick={onRemove}>
            {t('Remove')}
          </button>
        </div>
      </div>
      <div className="fields">
        <div className="field">
          <label htmlFor={`${id}-subject`}>{t('Subject')}</label>
          <input
            id={`${id}-subject`}
            type="text"
            maxLength={255}
            value={task.subject}
            aria-invalid={invalid === 'subject'}
            onChange={(e) => onChange({ ...task, subject: e.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}-assignee`}>{t('Assigned to')}</label>
          <select
            id={`${id}-assignee`}
            value={task.assignee.kind}
            onChange={(e) => {
              const kind = e.target.value as PlanAssignee['kind'];
              onChange({ ...task, assignee: kind === 'user' ? { kind, id: '' } : { kind } });
            }}
          >
            {ASSIGNEE_KINDS.map((kind) => (
              <option key={kind.value} value={kind.value}>
                {kind.label}
              </option>
            ))}
          </select>
        </div>
        {task.assignee.kind === 'user' && (
          <div className="field">
            <label htmlFor={`${id}-user`}>{t('Person')}</label>
            <LookupInput
              id={`${id}-user`}
              object="app_user"
              value={task.assignee.id}
              displayName={users[task.assignee.id]}
              fieldLabel={t('Person')}
              invalid={invalid === 'assignee'}
              onChange={(chosen, name) => {
                onUser(chosen, name);
                onChange({ ...task, assignee: { kind: 'user', id: chosen } });
              }}
            />
          </div>
        )}
        {priority?.picklist_values && (
          <div className="field">
            <label htmlFor={`${id}-priority`}>{t('Priority')}</label>
            <select
              id={`${id}-priority`}
              value={task.priority ?? ''}
              aria-invalid={invalid === 'priority'}
              onChange={(e) => onChange({ ...task, priority: e.target.value === '' ? null : e.target.value })}
            >
              <option value="">{t('As usual')}</option>
              {priority.picklist_values.map((v) => (
                <option key={v.value} value={v.value}>
                  {v.label}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="field">
          <label htmlFor={`${id}-description`}>{t('Description')}</label>
          <textarea
            id={`${id}-description`}
            rows={2}
            maxLength={10000}
            value={task.description ?? ''}
            onChange={(e) => onChange({ ...task, description: e.target.value === '' ? null : e.target.value })}
          />
        </div>
        <div className="field">
          <label>
            <input type="checkbox" checked={task.required} onChange={(e) => onChange({ ...task, required: e.target.checked })} /> {t('Required')}
          </label>
          <div className="hint">{t('Cannot be deleted while the plan is in progress, only completed.')}</div>
        </div>
      </div>
      <h3>{t('After these tasks')}</h3>
      <div className="watched">
        {before.map((other) => (
          <span className="tag" key={other.id}>
            {nameOf(other)}{' '}
            <button
              type="button"
              className="link"
              aria-label={t('Do not wait for {task}', { task: nameOf(other) })}
              onClick={() => onChange(withAfter(task, task.after.filter((a) => a !== other.id)))}
            >
              ×
            </button>
          </span>
        ))}
        {selectable.length > 0 && task.after.length < MAX_AFTER && (
          <AddSelect
            label={t('Task that task {number} waits for', { number: index + 1 })}
            invalid={invalid === 'after'}
            onAdd={(other) => onChange(withAfter(task, [...task.after, other]))}
          >
            <option value="">{t('— Add a task —')}</option>
            {selectable.map((other) => (
              <option key={other.id} value={other.id}>
                {nameOf(other)}
              </option>
            ))}
          </AddSelect>
        )}
      </div>
      <p className="hint">
        {before.length === 0 ? t('Waits for nothing: created as soon as the plan starts.') : t('Created when all of them are done or deleted.')}
        {series && ` ${t('Repeats together with “{task}”.', { task: nameOf(series) })}`}
      </p>
      <h3>{t('Due')}</h3>
      <div className="fields">
        <div className="field">
          <label htmlFor={`${id}-days`}>{t('Days')}</label>
          <NumberInput id={`${id}-days`} min={0} max={3650} value={task.days} invalid={invalid === 'days'} onChange={(days) => onChange({ ...task, days })} />
        </div>
        <div className="field">
          <label htmlFor={`${id}-from`}>{t('Counted from')}</label>
          <select id={`${id}-from`} value={task.days_from} onChange={(e) => onChange({ ...task, days_from: e.target.value as PlanTask['days_from'] })}>
            <option value="start">{series ? t('the due date of “{task}”', { task: nameOf(series) }) : t('the start of the plan')}</option>
            {before.length > 0 && <option value="previous">{t('the day the tasks before it are done')}</option>}
          </select>
        </div>
      </div>
      {/* Повторения внутри повторения нет; оставшееся от прежнего порядка надо дать убрать. */}
      {(!series || task.repeat) && (
        <RepeatEditor id={id} value={task.repeat} invalid={invalid === 'repeat'} onChange={(repeat) => onChange({ ...task, repeat })} />
      )}
      {dates && (
        <p className="plan-dates">
          <strong>{t('Dates:')}</strong> {previewDates(task, dates)}
        </p>
      )}
    </section>
  );
}
