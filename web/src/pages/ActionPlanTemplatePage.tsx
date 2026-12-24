import { useEffect, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom';

import { api, ApiError, type FieldMeta, type ObjectDescribe, type PlanAssignee, type PlanDates, type PlanTask, type PlanTemplate, type PlanTemplateInput } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { LookupInput } from '../components/LookupInput';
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
  if (!loaded.data || loaded.data.key !== `${object} ${id}`) return <p className="empty">Loading…</p>;
  const { key, describe, task, template } = loaded.data;
  if (!template && id !== NEW_TEMPLATE) return <p className="empty">Action plan template not found.</p>;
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
      setStatus('Saved. Plans already in progress keep the tasks they started with.');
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
            {describe.label}: action plans
          </Link>
          <h1>{title ?? 'New action plan template'}</h1>
        </div>
        {loaded && !confirmingDelete && (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            Delete…
          </button>
        )}
        {confirmingDelete && (
          <>
            <span className="hint">Delete this template? Plans already in progress go on.</span>
            <button type="button" className="danger" disabled={busy} onClick={remove}>
              Delete
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              Cancel
            </button>
          </>
        )}
        <button type="button" className="primary" disabled={busy || !changed} onClick={save}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </header>
      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label="Unsaved changes">
          <span>The template has unsaved changes.</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            Stay
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            Discard them
          </button>
        </div>
      )}
      <ErrorBanner error={error && wrong ? `Task ${wrong.index + 1}: ${error.message}` : error} />
      <p className="hint" role="status">
        {status}
      </p>

      <fieldset className="plain-fieldset" disabled={busy} aria-label="Action plan template">
        <section className="card fields">
          <div className="field">
            <label htmlFor="template-label">Name</label>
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
            <label htmlFor="template-description">When to use it</label>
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
              <input type="checkbox" checked={draft.active} onChange={(e) => patch({ active: e.target.checked })} /> Active
            </label>
            <div className="hint">An inactive template cannot be started; plans already in progress go on.</div>
          </div>
          <div className="field">
            <label>
              <input type="checkbox" checked={draft.skip_weekends} onChange={(e) => patch({ skip_weekends: e.target.checked })} /> Skip weekends
            </label>
            <div className="hint">Days are counted as working days, and a repeat that falls on a weekend moves to Monday.</div>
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
            Add a task
          </button>
          <button type="button" onClick={preview}>
            Preview dates
          </button>
          {dates && <span className="hint">Shown at each task: the dates of a plan started today.</span>}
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
  const nameOf = (t: PlanTask) => t.subject.trim() || `Task ${tasks.indexOf(t) + 1}`;
  const before = task.after.flatMap((a) => tasks.find((t) => t.id === a) ?? []);
  const selectable = tasks.filter((t) => t.id !== task.id && !task.after.includes(t.id) && !waitsFor(tasks, t, task.id));
  return (
    <section className="card" aria-label={`Task ${index + 1}`}>
      <div className="step-header">
        <h2>Task {index + 1}</h2>
        <div className="form-actions">
          <button type="button" aria-label={`Move task ${index + 1} up`} aria-disabled={index === 0} onClick={() => index > 0 && onMove(-1)}>
            ↑
          </button>
          <button type="button" aria-label={`Move task ${index + 1} down`} aria-disabled={index === count - 1} onClick={() => index < count - 1 && onMove(1)}>
            ↓
          </button>
          <button type="button" id={`${id}-remove`} aria-label={`Remove task ${index + 1}`} disabled={count === 1} onClick={onRemove}>
            Remove
          </button>
        </div>
      </div>
      <div className="fields">
        <div className="field">
          <label htmlFor={`${id}-subject`}>Subject</label>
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
          <label htmlFor={`${id}-assignee`}>Assigned to</label>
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
            <label htmlFor={`${id}-user`}>Person</label>
            <LookupInput
              id={`${id}-user`}
              object="app_user"
              value={task.assignee.id}
              displayName={users[task.assignee.id]}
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
            <label htmlFor={`${id}-priority`}>Priority</label>
            <select
              id={`${id}-priority`}
              value={task.priority ?? ''}
              aria-invalid={invalid === 'priority'}
              onChange={(e) => onChange({ ...task, priority: e.target.value === '' ? null : e.target.value })}
            >
              <option value="">As usual</option>
              {priority.picklist_values.map((v) => (
                <option key={v.value} value={v.value}>
                  {v.label}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="field">
          <label htmlFor={`${id}-description`}>Description</label>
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
            <input type="checkbox" checked={task.required} onChange={(e) => onChange({ ...task, required: e.target.checked })} /> Required
          </label>
          <div className="hint">Cannot be deleted while the plan is in progress, only completed.</div>
        </div>
      </div>
      <h3>After these tasks</h3>
      <div className="watched">
        {before.map((t) => (
          <span className="tag" key={t.id}>
            {nameOf(t)}{' '}
            <button
              type="button"
              className="link"
              aria-label={`Do not wait for ${nameOf(t)}`}
              onClick={() => onChange(withAfter(task, task.after.filter((a) => a !== t.id)))}
            >
              ×
            </button>
          </span>
        ))}
        {selectable.length > 0 && task.after.length < MAX_AFTER && (
          <select
            aria-label={`Task that task ${index + 1} waits for`}
            aria-invalid={invalid === 'after'}
            value=""
            onChange={(e) => onChange(withAfter(task, [...task.after, e.target.value]))}
          >
            <option value="" disabled>
              — Add a task —
            </option>
            {selectable.map((t) => (
              <option key={t.id} value={t.id}>
                {nameOf(t)}
              </option>
            ))}
          </select>
        )}
      </div>
      <p className="hint">
        {before.length === 0 ? 'Waits for nothing: created as soon as the plan starts.' : 'Created when all of them are done or deleted.'}
        {series && ` Repeats together with “${nameOf(series)}”.`}
      </p>
      <h3>Due</h3>
      <div className="fields">
        <div className="field">
          <label htmlFor={`${id}-days`}>Days</label>
          <input
            id={`${id}-days`}
            type="number"
            min={0}
            max={3650}
            value={task.days}
            aria-invalid={invalid === 'days'}
            onChange={(e) => onChange({ ...task, days: Math.min(3650, Math.max(0, Math.trunc(Number(e.target.value)) || 0)) })}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}-from`}>Counted from</label>
          <select id={`${id}-from`} value={task.days_from} onChange={(e) => onChange({ ...task, days_from: e.target.value as PlanTask['days_from'] })}>
            <option value="start">{series ? `the due date of “${nameOf(series)}”` : 'the start of the plan'}</option>
            {before.length > 0 && <option value="previous">the day the tasks before it are done</option>}
          </select>
        </div>
      </div>
      {/* Повторения внутри повторения нет; оставшееся от прежнего порядка надо дать убрать. */}
      {(!series || task.repeat) && (
        <RepeatEditor id={id} value={task.repeat} invalid={invalid === 'repeat'} onChange={(repeat) => onChange({ ...task, repeat })} />
      )}
      {dates && (
        <p className="plan-dates">
          <strong>Dates:</strong> {previewDates(task, dates)}
        </p>
      )}
    </section>
  );
}
