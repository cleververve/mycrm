import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import { api, type FieldMeta, type Flow, type ObjectDescribe } from '../api';
import { Copyable } from '../components/Copyable';
import { ErrorBanner } from '../components/ErrorBanner';
import { FlowDeliveries } from '../components/FlowDeliveries';
import { LeaveGuard } from '../components/LeaveGuard';
import { LoadError } from '../components/LoadError';
import { LookupInput } from '../components/LookupInput';
import { useAsync } from '../hooks';
import { ROLE_OBJECT } from '../lib/access';
import {
  END_YAML,
  FLOW_EVENTS,
  FLOW_KINDS,
  MAX_SENT_FIELDS,
  NEW_FLOW,
  credentialName,
  flowDraft,
  flowInput,
  flowProblems,
  generateSecret,
  refusedField,
  sendableFields,
  watchableFields,
  watchesFields,
  webhookYaml,
  type FlowDraft,
  type FlowField,
  type FlowProblems,
} from '../lib/flows';
import { rich, t } from '../lib/i18n';
import { showFailure } from '../lib/formFocus';

/** Подписка объекта: какие события записей или кнопка для кого, что отправить и какому флоу во Flowman (docs/flows.md). */
export function FlowPage() {
  const { object = '', id = NEW_FLOW } = useParams();
  const key = `${object} ${id}`;
  const { data, error, loading, reload } = useAsync(
    async (signal) => {
      const [describe, flows] = await Promise.all([api.describe(object, signal), api.listFlows(object, signal)]);
      return { key, describe, flow: flows.find((f) => f.id === id) ?? null };
    },
    [object, id],
  );
  if (error) return <LoadError error={error} loading={loading} onRetry={reload} />;
  if (!data || data.key !== key) return <p className="empty">{t('Loading…')}</p>;
  if (!data.flow && id !== NEW_FLOW) return <p className="empty">{t('Flow not found.')}</p>;
  return (
    <div className="page" key={key}>
      <FlowForm loaded={data.flow} describe={data.describe} />
      {data.flow && <FlowDeliveries object={object} flow={data.flow.id} />}
    </div>
  );
}

function FlowForm({ loaded, describe }: { loaded: Flow | null; describe: ObjectDescribe }) {
  const navigate = useNavigate();
  const object = describe.name;
  const [flow, setFlow] = useState(loaded);
  const [draft, setDraft] = useState(() => flowDraft(loaded));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [problems, setProblems] = useState<FlowProblems>({});
  const [status, setStatus] = useState('');
  /** Секрет, который составила страница: показывается, пока его не сменили и не сохранили. */
  const [generated, setGenerated] = useState<string | null>(null);
  const changed = JSON.stringify(draft) !== JSON.stringify(flowDraft(flow));
  const isButton = draft.kind === 'button';

  const form = useRef<HTMLFormElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const leaving = useRef(false);
  /** Со страницы не ушли: поздний ответ никуда не ведёт. */
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  /** Чем кончилось сохранение: кнопка Save всё это время была выключена и фокус потеряла. */
  const finished = useRef<'saved' | 'failed' | null>(null);
  useLayoutEffect(() => {
    const how = finished.current;
    finished.current = null;
    if (how === 'saved') title.current?.focus();
    if (how === 'failed') showFailure(form.current);
  });

  const patch = (field: FlowField, change: Partial<FlowDraft>) => {
    setStatus('');
    setProblems(({ [field]: _fixed, ...rest }) => rest);
    setDraft((current) => ({ ...current, ...change }));
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !changed) return;
    setError(null);
    setStatus('');
    const missing = flowProblems(draft, flow === null);
    setProblems(missing);
    if (Object.keys(missing).length > 0) {
      finished.current = 'failed';
      return;
    }
    setBusy(true);
    try {
      if (!flow) {
        const created = await api.createFlow(object, flowInput(draft));
        if (!shown.current) return;
        leaving.current = true;
        navigate(`/setup/${object}/flows/${created.id}`, { replace: true });
        return;
      }
      const next = await api.replaceFlow(object, flow.id, flowInput(draft));
      setFlow(next);
      setDraft(flowDraft(next));
      setGenerated(null);
      setStatus(t('Saved.'));
      finished.current = 'saved';
    } catch (e) {
      const refused = refusedField(e, draft);
      if (refused) setProblems(refused);
      else setError(e instanceof Error ? e : new Error(String(e)));
      finished.current = 'failed';
    } finally {
      setBusy(false);
    }
  };

  /** Что связывает поле с его ошибкой. */
  const a11y = (field: FlowField) => ({
    'aria-invalid': problems[field] !== undefined,
    'aria-describedby': problems[field] === undefined ? undefined : `flow-${field}-error`,
  });
  const problem = (field: FlowField) =>
    problems[field] !== undefined && (
      <div className="field-error" id={`flow-${field}-error`}>
        {problems[field]}
      </div>
    );

  return (
    <form ref={form} className="record-form price-rule" noValidate onSubmit={save}>
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/setup/${object}`}>
            {t('{object}: flows', { object: describe.label })}
          </Link>
          <h1 ref={title} tabIndex={-1}>
            {flow?.label ?? t('New flow')}
          </h1>
        </div>
        <button type="submit" className="primary" disabled={busy || !changed}>
          {busy ? t('Saving…') : t('Save')}
        </button>
      </header>
      {changed && <LeaveGuard question={t('The flow has unsaved changes. Leave without saving?')} leaving={leaving} />}
      <ErrorBanner error={error} />
      <p className="hint" role="status">
        {status}
      </p>
      <fieldset className="plain-fieldset" disabled={busy} aria-label={t('Flow')}>
        <section className="card fields">
          <div className="field">
            <label htmlFor="flow-label">{t('Name')}</label>
            <input id="flow-label" type="text" maxLength={80} value={draft.label} {...a11y('label')} onChange={(e) => patch('label', { label: e.target.value })} />
            {problem('label')}
          </div>
          <div className="field">
            <label>
              <input type="checkbox" checked={draft.is_active} onChange={(e) => patch('is_active', { is_active: e.target.checked })} /> {t('Active')}
            </label>
            <div className="hint">
              {isButton ? t('An inactive button is not shown; what is already requested is still delivered.') : t('An inactive flow collects no new events; those already collected are still delivered.')}
            </div>
            {problem('is_active')}
          </div>
          {!isButton && (
            <div className="field">
              <label htmlFor="flow-ignored">{t('Ignore changes made by')}</label>
              <LookupInput
                id="flow-ignored"
                object="app_user"
                value={draft.ignored_user?.id ?? ''}
                displayName={draft.ignored_user?.name}
                invalid={problems.ignored_user_id !== undefined}
                describedBy={problems.ignored_user_id === undefined ? undefined : 'flow-ignored_user_id-error'}
                onChange={(id, name) => patch('ignored_user_id', { ignored_user: id === '' ? null : { id, name } })}
              />
              <div className="hint">{t('The user the flow itself works as, so that its changes do not start it again.')}</div>
              {problem('ignored_user_id')}
            </div>
          )}
        </section>

        <section className="card">
          <h2>{t('When')}</h2>
          <div className="record-form">
            <div className="field">
              <div className="multi" role="radiogroup" aria-label={t('What starts the flow')}>
                {FLOW_KINDS.map((kind) => (
                  <label key={kind.value}>
                    <input type="radio" name="flow-kind" checked={draft.kind === kind.value} onChange={() => patch('kind', { kind: kind.value })} />
                    {kind.label}
                  </label>
                ))}
              </div>
              {problem('kind')}
            </div>
            {isButton && <Roles chosen={draft.roles} a11y={a11y('roles')} problem={problem('roles')} onChange={(roles) => patch('roles', { roles })} />}
            {!isButton && (
              <div className="field">
                <Checkboxes
                  label={t('Events')}
                  options={FLOW_EVENTS}
                  chosen={draft.events}
                  a11y={a11y('events')}
                  onChange={(events) => patch('events', { events })}
                />
                {problem('events')}
              </div>
            )}
            {watchesFields(draft) && (
              <div className="field">
                <Checkboxes
                  label={t('Changed fields to watch')}
                  options={fieldOptions(watchableFields(describe), describe, draft.watched_fields)}
                  chosen={draft.watched_fields}
                  a11y={a11y('watched_fields')}
                  onChange={(watched_fields) => patch('watched_fields', { watched_fields })}
                />
                <div className="hint">{draft.watched_fields.length === 0 ? t('None chosen: any change starts the flow.') : t('Other changes do not start the flow.')}</div>
                {problem('watched_fields')}
              </div>
            )}
          </div>
        </section>

        <section className="card">
          <h2>{t('What to send')}</h2>
          <div className="field">
            <Checkboxes
              label={t('Record fields to send')}
              options={fieldOptions(sendableFields(describe), describe, draft.sent_fields)}
              chosen={draft.sent_fields}
              max={MAX_SENT_FIELDS}
              a11y={a11y('sent_fields')}
              onChange={(sent_fields) => patch('sent_fields', { sent_fields })}
            />
            <div className="hint">
              {isButton
                ? t('The record ID and who pressed the button are always sent. The fields are sent as they are saved, even if the user who pressed the button cannot see them.')
                : t('The record ID and the event are always sent. The fields are sent whoever made the change, even if that user cannot see them.')}
            </div>
            {problem('sent_fields')}
          </div>
        </section>

        <section className="card">
          <h2>{t('Where to send')}</h2>
          <div className="fields">
            <div className="field">
              <label htmlFor="flow-url">{t('Webhook URL')}</label>
              <input
                id="flow-url"
                type="text"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://flows.example.com/webhook/…" // not-translated: пример адреса
                value={draft.url}
                {...a11y('url')}
                onChange={(e) => patch('url', { url: e.target.value })}
              />
              <div className="hint">{flow ? t('An address on {host} is saved; leave blank to keep.', { host: flow.host }) : t('The address of the webhook of the flow in Flowman.')}</div>
              {problem('url')}
            </div>
            <div className="field">
              <label htmlFor="flow-secret">{t('Signing secret')}</label>
              <input
                id="flow-secret"
                type="password"
                autoComplete="off"
                value={draft.secret}
                {...a11y('secret')}
                onChange={(e) => {
                  setGenerated(null);
                  patch('secret', { secret: e.target.value });
                }}
              />
              <div className="hint">{flow ? t('Saved; leave blank to keep.') : t('16 to 200 characters; Flowman checks the signature with the same secret.')}</div>
              {problem('secret')}
              <div className="form-actions">
                <button
                  type="button"
                  onClick={() => {
                    const secret = generateSecret();
                    setGenerated(secret);
                    patch('secret', { secret });
                  }}
                >
                  {t('Generate')}
                </button>
              </div>
            </div>
          </div>
          {generated !== null && (
            <Copyable label={t('Generated secret')} text={generated} button={t('Copy secret')}>
              {t('Copy it into Flowman now: it is not shown again after you save.')}
            </Copyable>
          )}
        </section>
      </fieldset>

      <section className="card">
        <h2>{t('Set up the flow in Flowman')}</h2>
        <p className="hint">
          {rich('In Flowman, keep the signing secret as the API key of a credential named <code>{name}</code>, and paste this into the definition of the flow. If you name the credential differently, change the name here too.', {
            name: credentialName(object),
            code: (inside) => <code>{inside}</code>,
          })}
        </p>
        <Copyable label={t('Flow trigger')} text={webhookYaml(object)} button={t('Copy YAML')} />
        <p className="hint">
          {rich('To see here and on the record how each run ended, add this too. <code>mycrm</code> is a credential of the type “mycrm”: the address of this CRM and an API token. Without it a run stays “Started”.', {
            code: (inside) => <code>{inside}</code>,
          })}
        </p>
        <Copyable label={t('Report of the end')} text={END_YAML} button={t('Copy the report YAML')} />
      </section>
    </form>
  );
}

interface RolesProps {
  chosen: Flow['roles'];
  a11y: { 'aria-invalid': boolean; 'aria-describedby': string | undefined };
  problem: ReactNode;
  onChange: (roles: Flow['roles']) => void;
}

/** Кому видна кнопка. */
function Roles({ chosen, a11y, problem, onChange }: RolesProps) {
  return (
    <div className="field">
      <label htmlFor="flow-role">{t('Roles that see the button')}</label>
      <ul className="app-roles">
        {chosen.map((role) => (
          <li key={role.id}>
            {role.name}{' '}
            <button
              type="button"
              aria-label={t('Remove role {name}', { name: role.name })}
              onClick={() => {
                onChange(chosen.filter((r) => r.id !== role.id));
                // Кнопки больше нет: фокус — туда, где роль выбирают.
                document.getElementById('flow-role')?.focus();
              }}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      <LookupInput
        id="flow-role"
        object={ROLE_OBJECT}
        value=""
        displayName={undefined}
        exclude={chosen.map((role) => role.id)}
        invalid={a11y['aria-invalid']}
        describedBy={a11y['aria-describedby']}
        onChange={(id, name) => {
          if (id !== '' && !chosen.some((role) => role.id === id)) onChange([...chosen, { id, name }]);
        }}
      />
      <div className="hint">{t('Administrators see every button.')}</div>
      {problem}
    </div>
  );
}

interface Option<T extends string> {
  value: T;
  label: string;
}

/** Предлагаемые поля и выбранные раньше, которых среди них нет: иначе их не убрать. */
function fieldOptions(offered: FieldMeta[], describe: ObjectDescribe, chosen: string[]): Option<string>[] {
  const known = new Set(offered.map((f) => f.name));
  return [
    ...offered.map((f) => ({ value: f.name, label: f.label })),
    ...chosen.filter((name) => !known.has(name)).map((name) => ({ value: name, label: describe.fields.find((f) => f.name === name)?.label ?? name })),
  ];
}

interface CheckboxesProps<T extends string> {
  label: string;
  options: Option<T>[];
  chosen: T[];
  max?: number;
  a11y: { 'aria-invalid': boolean; 'aria-describedby': string | undefined };
  onChange: (chosen: T[]) => void;
}

function Checkboxes<T extends string>({ label, options, chosen, max = Infinity, a11y, onChange }: CheckboxesProps<T>) {
  return (
    <>
      <div className="label">{label}</div>
      <div className="multi" role="group" aria-label={label} aria-describedby={a11y['aria-describedby']}>
        {options.map(({ value, label: text }) => {
          const checked = chosen.includes(value);
          return (
            <label key={value}>
              <input
                type="checkbox"
                checked={checked}
                aria-invalid={a11y['aria-invalid']}
                disabled={!checked && chosen.length >= max}
                // В порядке показа, а не щелчков: убранное и возвращённое — не изменение.
                onChange={() => onChange(options.map((o) => o.value).filter((v) => (v === value ? !checked : chosen.includes(v))))}
              />
              {text}
            </label>
          );
        })}
      </div>
      {chosen.length >= max && <div className="hint">{t('{count, plural, one {No more than # field.} other {No more than # fields.}}', { count: max })}</div>}
    </>
  );
}
