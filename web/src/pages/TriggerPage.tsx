import { useId, useMemo, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import {
  api,
  ApiError,
  type ObjectDescribe,
  type Trigger,
  type TriggerEvent,
  type TriggerInput,
  type TriggerScope,
  type TriggerTestResult,
} from '../api';
import { useObjects } from '../App';
import { CodeEditor } from '../components/CodeEditor';
import { ErrorBanner } from '../components/ErrorBanner';
import { LookupInput } from '../components/LookupInput';
import { useAsync, useUnloadWarning } from '../hooks';
import { t } from '../lib/i18n';
import {
  NEW_TRIGGER,
  TRIGGER_EVENTS,
  TRIGGER_SCOPES,
  eventsFor,
  isChanged,
  newTrigger,
  parseValues,
  shownValue,
  withScope,
} from '../lib/triggers';

/** Ошибка в коде, показанная на своей строке. */
type CodeError = { line: number; message: string } | null;

const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Триггер объекта: когда срабатывает, код и пробный запуск. */
export default function TriggerPage() {
  const { object = '', id = NEW_TRIGGER } = useParams();
  const navigate = useNavigate();
  const describe = useAsync((signal) => api.describe(object, signal), [object]);
  const triggers = useAsync((signal) => api.listTriggers(object, signal), [object]);

  const error = describe.error ?? triggers.error;
  if (error) return <ErrorBanner error={error} />;
  if (!describe.data || !triggers.data) return <p className="empty">{t('Loading…')}</p>;
  const list = triggers.data;
  const trigger = list.find((t) => t.id === id) ?? null;
  if (!trigger && id !== NEW_TRIGGER) return <p className="empty">{t('Trigger not found.')}</p>;

  return (
    <TriggerForm
      // Другой триггер — другое состояние формы и редактора.
      key={id}
      describe={describe.data}
      saved={trigger}
      onSaved={(next) => {
        triggers.setData([...list.filter((t) => t.id !== next.id), next]);
        if (!trigger) navigate(`/setup/${object}/triggers/${next.id}`, { replace: true });
      }}
      onDeleted={() => navigate(`/setup/${object}`)}
    />
  );
}

interface FormProps {
  describe: ObjectDescribe;
  /** Сохранённый триггер; `null` — новый. */
  saved: Trigger | null;
  onSaved: (trigger: Trigger) => void;
  onDeleted: () => void;
}

function TriggerForm({ describe, saved, onSaved, onDeleted }: FormProps) {
  const { objects } = useObjects();
  const [draft, setDraft] = useState<TriggerInput>(() => saved ?? newTrigger());
  /** Меняется, когда смена вида подставляет другую заготовку кода. */
  const [editorKey, setEditorKey] = useState(0);
  const [order, setOrder] = useState(String(draft.order));
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [codeError, setCodeError] = useState<CodeError>(null);
  const changed = isChanged(draft, saved);
  const fieldError = error instanceof ApiError ? error.field : null;
  const vocabulary = useMemo(
    () => ({ fields: describe.fields, objects, scope: draft.scope }),
    [describe, objects, draft.scope],
  );

  // Закрытие вкладки не должно молча терять написанный код.
  useUnloadWarning(changed);

  const patch = (change: Partial<TriggerInput>) => setDraft((current) => ({ ...current, ...change }));

  const toggleEvent = (event: TriggerEvent, on: boolean) =>
    patch({ events: on ? [...draft.events, event] : draft.events.filter((e) => e !== event) });

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(asError(e));
      const line = e instanceof ApiError && e.code === 'invalid_script' ? e.line : null;
      if (line !== null) setCodeError({ line, message: e instanceof Error ? e.message : '' });
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      setCodeError(null);
      const body: TriggerInput = {
        label: draft.label.trim(),
        active: draft.active,
        timing: draft.timing,
        events: draft.events,
        scope: draft.scope,
        order: draft.order,
        source: draft.source,
      };
      const next = saved
        ? await api.replaceTrigger(describe.name, saved.id, body)
        : await api.createTrigger(describe.name, body);
      onSaved(next);
    });

  const remove = () =>
    run(async () => {
      if (!saved) return;
      await api.deleteTrigger(describe.name, saved.id);
      onDeleted();
    });

  return (
    <div className="page">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/setup/${describe.name}`}>
            {t('{object}: triggers', { object: describe.label })}
          </Link>
          <h1>{saved ? saved.label : t('New trigger')}</h1>
        </div>
        {saved && !confirmingDelete && (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            {t('Delete…')}
          </button>
        )}
        {confirmingDelete && (
          <>
            <span className="hint">{t('Delete this trigger?')}</span>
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
      <ErrorBanner error={error} />

      <section className="card fields">
        <div className="field">
          <label htmlFor="trigger-label">{t('Name')}</label>
          <input
            id="trigger-label"
            value={draft.label}
            maxLength={80}
            aria-invalid={fieldError === 'label'}
            onChange={(e) => patch({ label: e.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor="trigger-timing">{t('When')}</label>
          <select
            id="trigger-timing"
            value={draft.timing}
            onChange={(e) => {
              const timing = e.target.value as TriggerInput['timing'];
              const allowed = eventsFor(timing);
              patch({ timing, events: draft.events.filter((event) => allowed.includes(event)) });
            }}
          >
            <option value="before">{t('Before the record is saved')}</option>
            <option value="after">{t('After the record is saved')}</option>
          </select>
          <div className="hint">
            {draft.timing === 'before'
              ? t('Can change fields of the record or reject the save.')
              : t('For changes in other records. An error still cancels everything.')}
          </div>
        </div>
        <div className="field">
          <label htmlFor="trigger-scope">{t('Runs')}</label>
          <select
            id="trigger-scope"
            value={draft.scope}
            aria-invalid={fieldError === 'scope'}
            onChange={(e) => {
              const next = withScope(draft, e.target.value as TriggerScope);
              // Редактор кода ведёт текст сам: новую заготовку он покажет только новым экземпляром.
              if (next.source !== draft.source) setEditorKey((key) => key + 1);
              setDraft(next);
            }}
          >
            {TRIGGER_SCOPES.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <div className="hint">
            {draft.scope === 'batch'
              ? t('Gets all records saved together (an import, a batch request) as records; fail(record, …) rejects one of them.')
              : t('Runs for each record in turn; a form saves one record.')}
          </div>
        </div>
        <fieldset className="field events" aria-invalid={fieldError === 'events'}>
          <legend>{t('On', {}, 'event')}</legend>
          {TRIGGER_EVENTS.map(({ value, label }) => (
            <label key={value}>
              <input
                type="checkbox"
                checked={draft.events.includes(value)}
                disabled={!eventsFor(draft.timing).includes(value)}
                onChange={(e) => toggleEvent(value, e.target.checked)}
              />{' '}
              {label}
            </label>
          ))}
        </fieldset>
        <div className="field">
          <label htmlFor="trigger-order">{t('Order')}</label>
          <input
            id="trigger-order"
            inputMode="numeric"
            value={order}
            onChange={(e) => {
              setOrder(e.target.value);
              const number = Number(e.target.value);
              if (Number.isInteger(number) && Math.abs(number) < 1e9) patch({ order: number });
            }}
            onBlur={() => setOrder(String(draft.order))}
          />
          <div className="hint">{t('Triggers of one object run from the lowest number to the highest.')}</div>
        </div>
        <div className="field">
          <label htmlFor="trigger-active">
            <input
              id="trigger-active"
              type="checkbox"
              checked={draft.active}
              onChange={(e) => patch({ active: e.target.checked })}
            />{' '}
            {t('Active')}
          </label>
        </div>
      </section>

      <section className="card">
        <h2>{t('Code', {}, 'source')}</h2>
        <CodeEditor
          key={editorKey}
          initial={draft.source}
          vocabulary={vocabulary}
          error={codeError}
          onChange={(source) => {
            patch({ source });
            setCodeError(null);
          }}
          onSave={() => {
            if (changed) void save();
          }}
        />
        <p className="hint">{t('JavaScript or TypeScript; types are not checked. To leave the editor with the keyboard, press Esc, then Tab.')}</p>
        <Reference scope={draft.scope} />
      </section>

      <TestPanel describe={describe} draft={draft} triggerId={saved?.id} onCodeError={setCodeError} />
    </div>
  );
}

interface TestProps {
  describe: ObjectDescribe;
  draft: TriggerInput;
  triggerId: string | undefined;
  onCodeError: (error: CodeError) => void;
}

/** Пробный запуск черновика на выбранной записи. */
function TestPanel({ describe, draft, triggerId, onCodeError }: TestProps) {
  const id = useId();
  const [chosen, setChosen] = useState<TriggerEvent>('update');
  const [record, setRecord] = useState({ id: '', name: '' });
  const [values, setValues] = useState('');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [result, setResult] = useState<TriggerTestResult | null>(null);

  const events = TRIGGER_EVENTS.filter((e) => draft.events.includes(e.value));
  const event = draft.events.includes(chosen) ? chosen : events[0]?.value;
  const withValues = event === 'insert' || event === 'update';
  const label = (name: string) => describe.fields.find((f) => f.name === name)?.label ?? name;

  const run = async (submit: FormEvent) => {
    submit.preventDefault();
    if (!event) return;
    setRunning(true);
    setError(null);
    setResult(null);
    onCodeError(null);
    try {
      const answer = await api.testTrigger(describe.name, {
        id: triggerId,
        timing: draft.timing,
        event,
        scope: draft.scope,
        source: draft.source,
        record_id: record.id || undefined,
        values: withValues ? parseValues(values) : undefined,
      });
      setResult(answer);
      if (answer.error?.line) onCodeError({ line: answer.error.line, message: answer.error.message });
    } catch (e) {
      setError(asError(e));
    } finally {
      setRunning(false);
    }
  };

  return (
    <section className="card">
      <h2>{t('Test')}</h2>
      <p className="hint">
        {t('Runs the code above, saved or not, together with the other active triggers. Nothing is saved: all changes are undone at the end.')}
      </p>
      <ErrorBanner error={error} />
      <form onSubmit={run}>
        <div className="fields">
          <div className="field">
            <label htmlFor={`${id}-event`}>{t('Event')}</label>
            <select id={`${id}-event`} value={event ?? ''} onChange={(e) => setChosen(e.target.value as TriggerEvent)}>
              {events.map((e) => (
                <option key={e.value} value={e.value}>
                  {e.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${id}-record`}>{event === 'insert' ? t('Copy values from (optional)') : t('Record')}</label>
            <LookupInput
              id={`${id}-record`}
              object={describe.name}
              value={record.id}
              displayName={record.name}
              fieldLabel={event === 'insert' ? t('Copy values from (optional)') : t('Record')}
              invalid={error instanceof ApiError && error.field === 'record_id'}
              onChange={(recordId, name) => setRecord({ id: recordId, name })}
            />
          </div>
          {withValues && (
            <div className="field">
              <label htmlFor={`${id}-values`}>{event === 'insert' ? t('Field values, JSON') : t('Changes, JSON')}</label>
              <textarea
                id={`${id}-values`}
                rows={2}
                spellCheck={false}
                placeholder='{ "phone": "555" }' // not-translated: пример кода
                value={values}
                onChange={(e) => setValues(e.target.value)}
              />
            </div>
          )}
        </div>
        <div className="form-actions">
          <button type="submit" disabled={running || !event}>
            {running ? t('Running…') : t('Run test')}
          </button>
          {!event && <span className="hint">{t('Choose at least one event above.')}</span>}
        </div>
      </form>
      {result && (
        <div className="test-result" role="status">
          {result.error ? (
            <p className="field-error">
              {result.error.line !== null && `${t('Line {line}:', { line: result.error.line })} `}
              {result.error.message}
              {result.error.field !== null && ` (${label(result.error.field)})`}
            </p>
          ) : (
            <p>{t('Completed without errors.')}</p>
          )}
          {result.changes.length > 0 && (
            <table className="plain">
              <thead>
                <tr>
                  <th>{t('Field')}</th>
                  <th>{t('Before')}</th>
                  <th>{t('After')}</th>
                </tr>
              </thead>
              <tbody>
                {result.changes.map((change) => (
                  <tr key={change.field}>
                    <td>{label(change.field)}</td>
                    <td>{shownValue(change.from)}</td>
                    <td>{shownValue(change.to)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {result.log.length > 0 && (
            <pre className="log" aria-label={t('Log')}>
              {result.log.map((entry) => `${entry.trigger}: ${entry.text}`).join('\n')}
            </pre>
          )}
        </div>
      )}
    </section>
  );
}

const RECORD_REFERENCE: { code: string; text: string }[] = [
  { code: 'record', text: t('The record. Before insert and update its fields can be changed; fields are named by API name.') },
  { code: 'old', text: t('The values before an update, otherwise null.') },
  { code: "changed('phone')", text: t('Whether the field differs from its previous value.') },
  { code: "fail('Message', 'phone')", text: t('Rejects the save and shows the message, next to the field if one is given.') },
];

const BATCH_REFERENCE: { code: string; text: string }[] = [
  {
    code: 'records',
    text: t('The records saved together, as an array. Before insert and update their fields can be changed; a form saves one record.'),
  },
  { code: 'old[r.id]', text: t('The values of a record before an update, by its Id; empty on insert.') },
  { code: "changed(r, 'phone')", text: t('Whether the field of this record differs from its previous value.') },
  {
    code: "fail(r, 'Message', 'phone')",
    text: t('Rejects this record only, next to the field if one is given; the code goes on with the others.'),
  },
];

const COMMON_REFERENCE: { code: string; text: string }[] = [
  { code: 'event, user', text: t("'insert', 'update', 'delete' or 'undelete'; the user: id, name, username, role, is_admin.") },
  { code: 'today(7)', text: t('A date in the format of date fields, here a week from now (UTC).') },
  { code: "db.get('contact', id)", text: t('A record or null.') },
  {
    code: "db.query('contact', { where: { account_id: record.id }, sort: '-name', limit: 10 })",
    text: t('Up to 500 records. Other conditions: {filter} and logic: "or". A date can be compared with "today", "this_month", "last_n_days:30" (UTC). Conditions and sort can use a field of a related record: "account_id.industry".', {
      filter: 'filter: [{ field, op, value }]', // not-translated: код
    }),
  },
  { code: "db.count('contact', { where: { account_id: record.id } })", text: t('The number of records.') },
  {
    code: "db.insert('contact', values), db.update('contact', id, values), db.delete('contact', id)",
    text: t('Change other records; their triggers run too.'),
  },
  {
    code: "db.insert('contact', [values, …]), db.update('contact', [{ id, …values }, …]), db.delete('contact', [id, …])",
    text: t('Up to 200 records at once, all or none, as one db call; an error tells the failed one in error.index.'),
  },
  {
    code: "label('Deal_won', { deal: record.name })",
    text: t('The text of a custom label in the language of the user; {placeholder} in it is replaced. Labels are kept on the page Custom labels.', { placeholder: '{deal}' }),
  },
  { code: 'console.log(record)', text: t('Shows a value in the test results and writes it to the server log.') },
];

function Reference({ scope }: { scope: TriggerScope }) {
  const items = [...(scope === 'batch' ? BATCH_REFERENCE : RECORD_REFERENCE), ...COMMON_REFERENCE];
  return (
    <details className="reference">
      <summary>{t('What is available in the code')}</summary>
      <dl>
        {items.map(({ code, text }) => (
          <div key={code}>
            <dt>
              <code>{code}</code>
            </dt>
            <dd>{text}</dd>
          </div>
        ))}
      </dl>
      <p className="hint">
        {t('The code sees all records whatever the user may access. If a trigger rejects a record, that record is not saved, and what its triggers did to other records through db is undone: the save is repeated without it. A trigger that only reads leaves the other records as they are. All triggers of one save may take up to 10 seconds and 1000 db calls; when records are saved together, these limits are for all of them. Records deleted along with their master and recalculated roll-ups do not run triggers. There is no access to the network, and async code is not needed: db functions return the result directly.')}
      </p>
    </details>
  );
}
