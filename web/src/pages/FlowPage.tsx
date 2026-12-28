import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import { useObjects } from '../App';
import { api, type FieldMeta, type Flow, type FlowmanConnection, type NameMap, type ObjectDescribe } from '../api';
import { ConditionsEditor, unfinishedControl } from '../components/ConditionsEditor';
import { Copyable } from '../components/Copyable';
import { ErrorBanner } from '../components/ErrorBanner';
import { FlowDeliveries } from '../components/FlowDeliveries';
import { FlowPicker } from '../components/FlowPicker';
import { LeaveGuard } from '../components/LeaveGuard';
import { LoadError } from '../components/LoadError';
import { LookupInput } from '../components/LookupInput';
import { RadioOptions } from '../components/RadioOptions';
import { useAsync } from '../hooks';
import { ROLE_OBJECT } from '../lib/access';
import { filterRecordIds } from '../lib/filters';
import {
  ANSWER_YAML,
  END_YAML,
  FLOWMAN_PATH,
  FLOWS_PATH,
  FLOW_KINDS,
  FLOW_SOURCES,
  MAX_SENT_FIELDS,
  NEW_FLOW,
  ON_FAILURE,
  RUNS_PATH,
  credentialName,
  draftKey,
  eventsOf,
  flowDraft,
  flowInput,
  flowProblems,
  flowSource,
  generateSecret,
  hasAddress,
  hasDeliveries,
  recordsYaml,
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
import { relatedObjects } from '../lib/relatedFields';
import { ruleFields, ruleOperators } from '../lib/rules';

/** Подписка объекта: когда флоу запускается, каким записям он нужен, какой это флоу и что ему отправить (docs/flows.md). */
export function FlowPage() {
  const { object = '', id = NEW_FLOW } = useParams();
  const { objects } = useObjects();
  const key = `${object} ${id}`;
  const { data, error, loading, reload, setData } = useAsync(
    async (signal) => {
      const [describe, flows, connection] = await Promise.all([api.describe(object, signal), api.listFlows(object, signal), api.flowman(signal)]);
      const related = await Promise.all(relatedObjects(describe, objects).map((name) => api.describe(name, signal)));
      const fields = ruleFields(describe, objects, related);
      const flow = flows.find((f) => f.id === id) ?? null;
      const names = flow?.condition ? await api.names(filterRecordIds(flow.condition, fields), signal) : {};
      return { key, describe, fields, flow, names, connection };
    },
    [object, objects, id],
  );
  if (error) return <LoadError error={error} loading={loading} onRetry={reload} />;
  if (!data || data.key !== key) return <p className="empty">{t('Loading…')}</p>;
  const { flow, connection } = data;
  if (!flow && id !== NEW_FLOW) return <p className="empty">{t('Flow not found.')}</p>;
  return (
    <div className="page" key={key}>
      <FlowForm loaded={flow} describe={data.describe} fields={data.fields} names={data.names} connection={connection} onSaved={(next) => setData({ ...data, flow: next })} />
      {flow?.kind === 'before' && <RunsInFlowman runs={flow.is_own ? RUNS_PATH : connection && new URL('/executions', connection.url).href} hasDeliveries={hasDeliveries(flow)} />}
      {flow && hasDeliveries(flow) && <FlowDeliveries object={object} flow={flow.id} />}
    </div>
  );
}

/** Флоу до сохранения сервер не доставляет, а спрашивает: в журнале у него только то, что осталось от прежнего вида. */
function RunsInFlowman({ runs, hasDeliveries }: { runs: string | null; hasDeliveries: boolean }) {
  return (
    <section className="card" aria-label={t('Runs', {}, 'noun')}>
      <h2>{t('Runs', {}, 'noun')}</h2>
      <p className="hint">
        {hasDeliveries
          ? t('A save waits for the answer of this flow. If the flow fails, the person sees why when saving. Look for its runs in Flowman, under Executions. The deliveries below are left from the time when it did not run before the save.')
          : t('A save waits for the answer of this flow, so there is no list of deliveries. If the flow fails, the person sees why when saving. Look for its runs in Flowman, under Executions.')}
      </p>
      {runs !== null && (
        <a href={runs} target="_blank" rel="noreferrer">
          {t('Open Executions in Flowman')}
        </a>
      )}
    </section>
  );
}

interface FormProps {
  loaded: Flow | null;
  describe: ObjectDescribe;
  /** Поля для условий: сама запись, её поля и поля связанных записей. */
  fields: FieldMeta[];
  /** Названия записей из сохранённого условия. */
  names: NameMap;
  /** `null` — отдельный Flowman не подключён. */
  connection: FlowmanConnection | null;
  onSaved: (flow: Flow) => void;
}

function FlowForm({ loaded, describe, fields, names: loadedNames, connection, onSaved }: FormProps) {
  const navigate = useNavigate();
  const object = describe.name;
  const { me } = useObjects();
  const hasOwn = me?.flows != null;
  /** Есть ли откуда взять список флоу. */
  const hasList = hasOwn || connection !== null;
  const [flow, setFlow] = useState(loaded);
  const [draft, setDraft] = useState(() => flowDraft(loaded, hasList));
  const [names, setNames] = useState(loadedNames);
  /** Сколько раз сохранили: редактор условий ведёт свои строки сам и после сохранения начинает заново. */
  const [saves, setSaves] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [problems, setProblems] = useState<FlowProblems>({});
  const [status, setStatus] = useState('');
  /** Секрет, который составила страница: показывается, пока его не сменили и не сохранили. */
  const [generated, setGenerated] = useState<string | null>(null);
  const changed = draftKey(draft) !== draftKey(flowDraft(flow, hasList));
  const isButton = draft.kind === 'button';
  const isListed = flowSource(draft) === 'list';
  /** Флоу — встроенного Flowman: выбран такой, или выбирать будут из них. */
  const isOwn = isListed && (draft.chosen?.is_own ?? hasOwn);
  const events = eventsOf(draft.kind);

  const form = useRef<HTMLFormElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const whichRecords = useRef<HTMLElement>(null);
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
    if (how !== 'failed') return;
    showFailure(form.current);
    // Ошибка условия — в его строке, а не в переключателе над ней.
    if (whichRecords.current?.contains(document.activeElement)) unfinishedControl(whichRecords.current)?.focus();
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
    const missing = flowProblems(draft, hasAddress(flow));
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
      setDraft(flowDraft(next, hasList));
      setSaves((n) => n + 1);
      if (shown.current) onSaved(next);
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
        <section className="card">
          <h2>{t('When')}</h2>
          <div className="record-form">
            <div className="field">
              <RadioOptions
                label={t('What starts the flow')}
                options={FLOW_KINDS}
                value={draft.kind}
                describedBy={a11y('kind')['aria-describedby']}
                onChange={(kind) => patch('kind', { kind })}
              />
              {problem('kind')}
            </div>
            {isButton && <Roles chosen={draft.roles} a11y={a11y('roles')} problem={problem('roles')} onChange={(roles) => patch('roles', { roles })} />}
            {!isButton && (
              <div className="field">
                <Checkboxes
                  label={t('Events')}
                  options={events}
                  chosen={draft.events.filter((event) => events.some((e) => e.value === event))}
                  a11y={a11y('events')}
                  // Событие, которого у этого вида нет, ждёт возврата к прежнему.
                  onChange={(chosen) => patch('events', { events: [...chosen, ...draft.events.filter((event) => !events.some((e) => e.value === event))] })}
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
            {draft.kind === 'before' && (
              <div className="field">
                <div className="label">{t('If the flow does not answer')}</div>
                <RadioOptions
                  label={t('If the flow does not answer')}
                  options={ON_FAILURE}
                  value={draft.on_failure}
                  describedBy={a11y('on_failure')['aria-describedby']}
                  onChange={(on_failure) => patch('on_failure', { on_failure })}
                />
                <div className="hint">{t('This is also for a flow that failed or answered something else. A refusal by the flow always counts.')}</div>
                {problem('on_failure')}
              </div>
            )}
            {!isButton && (
              <div className="field">
                <label htmlFor="flow-ignored">{t('Ignore changes made by')}</label>
                <LookupInput
                  id="flow-ignored"
                  object="app_user"
                  value={draft.ignored_user?.id ?? ''}
                  displayName={draft.ignored_user?.name}
                  fieldLabel={t('Ignore changes made by')}
                  invalid={problems.ignored_user_id !== undefined}
                  describedBy={problems.ignored_user_id === undefined ? 'flow-ignored-hint' : 'flow-ignored-hint flow-ignored_user_id-error'}
                  onChange={(id, name) => patch('ignored_user_id', { ignored_user: id === '' ? null : { id, name } })}
                />
                <div id="flow-ignored-hint">
                  <div className="hint">
                    {isOwn
                      ? t('Needed only for another program that writes to CRM as this user. The changes a flow makes do not start it again.')
                      : t('The user the flow itself works as, so that its changes do not start it again.')}
                  </div>
                  {draft.kind === 'events' && isListed && !isOwn && draft.ignored_user === null && watchesFields(draft) && (
                    <div className="hint">{t('If the flow changes the same record, it starts itself again and again until you choose here the user it writes as.')}</div>
                  )}
                </div>
                {problem('ignored_user_id')}
              </div>
            )}
          </div>
        </section>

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
              {INACTIVE[draft.kind]}
            </div>
            {problem('is_active')}
          </div>
        </section>

        {/* Скрыто, а не убрано: набранные условия ждут возврата к прежнему виду. */}
        <section ref={whichRecords} className="card" hidden={isButton}>
          <h2>{t('Which records')}</h2>
          <div className="field">
            <RadioOptions
              label={t('Which records')}
              options={WHICH_RECORDS}
              value={draft.is_filtered ? 'some' : 'all'}
              describedBy={a11y('condition')['aria-describedby']}
              onChange={(which) => patch('condition', { is_filtered: which === 'some' })}
            />
            {problem('condition')}
          </div>
          <div hidden={!draft.is_filtered}>
            <ConditionsEditor
              key={saves}
              id="flow-condition"
              fields={fields}
              value={draft.condition}
              names={names}
              onNames={(more) => setNames((current) => ({ ...current, ...more }))}
              onChange={(condition, unfinished) => patch('condition', { condition, unfinished })}
              operators={ruleOperators}
              emptyHint={t('Add at least one condition.')}
              unfinishedHint={t('A condition with a field needs a value.')}
            />
          </div>
        </section>

        <section className="card">
          <h2>{t('Flow')}</h2>
          <div className="record-form">
            {draft.kind === 'before' ? (
              <p className="hint">
                {isOwn
                  ? t('The steps that work with the records of this CRM are a part of this save: if it fails, nothing of them stays. The record itself is changed only by the answer, with “set”. Messages and calls to other systems belong to a flow after the save: this save may still fail.')
                  : t('The flow must not write the same record with a step: the record is locked until the flow answers. Let it answer with “set”. Messages and calls to other systems belong to a flow after the save: this save may still fail.')}
              </p>
            ) : (
              <RadioOptions label={t('Where the flow is')} options={FLOW_SOURCES} value={draft.source} onChange={(source) => patch('flow_id', { source })} />
            )}
            {isListed && (
              <div className="field">
                {hasList ? (
                  <FlowPicker chosen={draft.chosen} describedBy={a11y('flow_id')['aria-describedby']} onChoose={(chosen) => patch('flow_id', { chosen })} />
                ) : (
                  <p>
                    {t('Flowman is not connected yet.')} <Link to={FLOWMAN_PATH}>{t('Connect Flowman')}</Link>
                  </p>
                )}
                {problem('flow_id')}
              </div>
            )}
            {!isListed && (
              <div>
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
                    <div className="hint">{flow && hasAddress(flow) ? t('An address on {host} is saved; leave blank to keep.', { host: flow.host ?? '' }) : t('The address of the webhook of the flow in Flowman.')}</div>
                    {problem('url')}
                  </div>
                  <div className="field">
                    <label htmlFor="flow-secret">{t('Signing secret')}</label>
                    <input
                      id="flow-secret"
                      type="password"
                      // Не `off`: поле пароля с ним Chrome заполняет сохранённым паролем самой CRM, а поле перед ним — логином.
                      autoComplete="new-password"
                      value={draft.secret}
                      {...a11y('secret')}
                      onChange={(e) => {
                        setGenerated(null);
                        patch('secret', { secret: e.target.value });
                      }}
                    />
                    <div className="hint">{hasAddress(flow) ? t('Saved; leave blank to keep.') : t('16 to 200 characters; Flowman checks the signature with the same secret.')}</div>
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
            {draft.kind === 'before' && draft.sent_fields.length === 0 && (
              <div className="hint">{t('No fields are chosen: the flow does not see any values of the record.')}</div>
            )}
            <div className="hint">
              {isButton
                ? t('The record ID and who pressed the button are always sent. The fields are sent as they are saved, even if the user who pressed the button cannot see them.')
                : t('The record ID and the event are always sent. The fields are sent whoever made the change, even if that user cannot see them.')}
            </div>
            {problem('sent_fields')}
          </div>
        </section>
      </fieldset>

      <FlowmanSetup object={object} isListed={isListed} isOwn={isOwn} kind={draft.kind} />
    </form>
  );
}

const INACTIVE: Record<FlowDraft['kind'], string> = {
  before: t('Records are saved without an inactive flow.'),
  events: t('An inactive flow collects no new events; those already collected are still delivered.'),
  button: t('An inactive button is not shown; what is already requested is still delivered.'),
};

const WHICH_RECORDS = [
  { value: 'all' as const, label: t('All records') },
  { value: 'some' as const, label: t('Only records that meet conditions') },
];

/** Что вписать в описание флоу во Flowman. */
function FlowmanSetup({ object, isListed, isOwn, kind }: { object: string; isListed: boolean; isOwn: boolean; kind: FlowDraft['kind'] }) {
  const code = (inside: ReactNode) => <code>{inside}</code>;
  return (
    <section className="card">
      <h2>{t('Set up the flow in Flowman')}</h2>
      {isListed ? (
        <>
          {isOwn && (
            <p>
              <a href={FLOWS_PATH} target="_blank" rel="noreferrer">
                {t('Open the flows')}
              </a>
            </p>
          )}
          <p className="hint">{t('The list has the active flows that records may start. Paste this into the definition of the flow.')}</p>
          <Copyable label={t('Flow trigger')} text={recordsYaml(kind, isOwn)} button={t('Copy YAML')} />
          {kind !== 'before' && !isOwn && (
            <p className="hint">
              {rich('<code>mycrm</code> is a credential of the type “mycrm”: the address of this CRM and an API token. With it you see here and on the record how each run ended; without it a run stays “Started”.', { code })}
            </p>
          )}
          {kind === 'before' && (
            <>
              <p className="hint">
                {rich('The output of the flow is its answer: <code>set</code> writes the fields of a record, <code>reject</code> refuses it, and a record that is not named is saved as it is. Any other output is a mistake.', { code })}
              </p>
              <Copyable label={t('Example of an answer')} text={ANSWER_YAML} button={t('Copy the example')}>
                {t('Replace the fields of the example with your own. The flow sees only the fields chosen in “What to send”.')}
              </Copyable>
            </>
          )}
        </>
      ) : (
        <>
          <p className="hint">
            {rich('In Flowman, keep the signing secret as the API key of a credential named <code>{name}</code>, and paste this into the definition of the flow. If you name the credential differently, change the name here too.', {
              name: credentialName(object),
              code,
            })}
          </p>
          <Copyable label={t('Flow trigger')} text={webhookYaml(object)} button={t('Copy YAML')} />
          <p className="hint">
            {rich('To see here and on the record how each run ended, add this too. <code>mycrm</code> is a credential of the type “mycrm”: the address of this CRM and an API token. Without it a run stays “Started”.', { code })}
          </p>
          <Copyable label={t('Report of the end')} text={END_YAML} button={t('Copy the report YAML')} />
        </>
      )}
    </section>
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
