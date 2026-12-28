import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';

import { useObjects } from '../App';
import { api, ApiError, type Flow, type FlowmanConnection, type FlowmanFlow, type ObjectInfo } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { LeaveGuard } from '../components/LeaveGuard';
import { LoadError } from '../components/LoadError';
import { useAsync } from '../hooks';
import { isAdminObject } from '../lib/access';
import { showFailure } from '../lib/formFocus';
import { rich, t } from '../lib/i18n';

const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Подключение Flowman, одно на CRM: адрес и токен (docs/flows.md). */
export function FlowmanPage() {
  const { data, error, loading, reload } = useAsync(async (signal) => ({ connection: await api.flowman(signal) }), []);
  if (error) return <LoadError error={error} loading={loading} onRetry={reload} />;
  if (!data) return <p className="empty">{t('Loading…')}</p>;
  return <ConnectionForm loaded={data.connection} />;
}

type Problems = Partial<Record<'url' | 'token', string>>;

/** Каким адрес станет после сохранения: `https://flows.example.com` и он же с косой чертой — одно. */
function normalized(url: string): string {
  return URL.canParse(url.trim()) ? new URL(url.trim()).href : url.trim();
}

function ConnectionForm({ loaded }: { loaded: FlowmanConnection | null }) {
  const [saved, setSaved] = useState(loaded);
  const [url, setUrl] = useState(loaded?.url ?? '');
  const [token, setToken] = useState('');
  /** Что сейчас делает сервер. */
  const [action, setAction] = useState<'saving' | 'disconnecting' | null>(null);
  const busy = action !== null;
  const [asking, setAsking] = useState(false);
  const [problems, setProblems] = useState<Problems>({});
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  const [check, setCheck] = useState<Check | null>(null);
  /** Адрес сменили, а список нового Flowman ещё не пришёл: какие подписки разошлись с ним, неизвестно. */
  const [moved, setMoved] = useState(false);
  /** Отключить не дали: флоу из списка ещё нужны. */
  const [inUse, setInUse] = useState(false);
  const isMoving = saved !== null && normalized(url) !== saved.url;
  const changed = url.trim() !== (saved?.url ?? '') || token !== '';

  const form = useRef<HTMLFormElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const disconnectButton = useRef<HTMLButtonElement>(null);
  /** Куда вернуть фокус: кнопка, на которой он стоял, выключена или ушла. */
  const next = useRef<'title' | 'failed' | 'disconnect' | null>(null);
  useLayoutEffect(() => {
    const where = next.current;
    next.current = null;
    if (where === 'title') title.current?.focus();
    if (where === 'disconnect') disconnectButton.current?.focus();
    if (where === 'failed') showFailure(form.current);
  });

  const checks = useRef(0);
  const runCheck = async () => {
    const asked = ++checks.current;
    setCheck({ state: 'asking' });
    const result = await api.connectedFlows().then(
      (flows): Check => ({ state: 'connected', flows }),
      (e: unknown): Check => ({ state: 'failed', error: asError(e) }),
    );
    // Подключение за это время могли сменить: ответ уже не о нём.
    if (checks.current === asked) setCheck(result);
  };
  useEffect(() => {
    if (loaded) void runCheck();
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- это счётчик, а не элемент: нужен последний
      checks.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- проверка сама — один раз при открытии
  }, []);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !changed) return;
    setError(null);
    setStatus('');
    const missing: Problems = {
      ...(url.trim() === '' && { url: t('Enter the address of Flowman.') }),
      ...(token.trim() === '' && saved === null && { token: t('Enter the access token.') }),
    };
    setProblems(missing);
    if (Object.keys(missing).length > 0) {
      next.current = 'failed';
      return;
    }
    setAction('saving');
    try {
      const connection = await api.connectFlowman({ url: url.trim(), ...(token.trim() !== '' && { token: token.trim() }) });
      setMoved(isMoving);
      setInUse(false);
      setSaved(connection);
      setUrl(connection.url);
      setToken('');
      setStatus(t('Saved.'));
      next.current = 'title';
      void runCheck();
    } catch (e) {
      const field = e instanceof ApiError ? e.field : null;
      if (field === 'url' || field === 'token') setProblems({ [field]: asError(e).message });
      else setError(asError(e));
      next.current = 'failed';
    } finally {
      setAction(null);
    }
  };

  const disconnect = async () => {
    setAction('disconnecting');
    setError(null);
    setStatus('');
    try {
      await api.disconnectFlowman();
      checks.current++;
      setSaved(null);
      setUrl('');
      setToken('');
      setCheck(null);
      setMoved(false);
      setInUse(false);
      setProblems({});
      setStatus(t('Flowman is disconnected.'));
      next.current = 'title';
    } catch (e) {
      if (e instanceof ApiError && e.code === 'in_use') setInUse(true);
      else setError(asError(e));
      next.current = 'disconnect';
    } finally {
      setAction(null);
      setAsking(false);
    }
  };

  const a11y = (field: keyof Problems) => ({
    'aria-invalid': problems[field] !== undefined,
    'aria-describedby': `flowman-${field}-hint${problems[field] === undefined ? '' : ` flowman-${field}-error`}`,
  });
  const problem = (field: keyof Problems) =>
    problems[field] !== undefined && (
      <div className="field-error" id={`flowman-${field}-error`}>
        {problems[field]}
      </div>
    );
  /** Чужой токен — ошибка и об адресе: исправляют любое из полей, и она уходит. */
  const fixed = () => {
    setStatus('');
    setProblems({});
  };

  return (
    <form ref={form} className="page flowman" noValidate onSubmit={save}>
      <header className="page-header">
        <h1 ref={title} tabIndex={-1}>
          {t('Flowman')}
        </h1>
        <button type="submit" className="primary" disabled={busy || !changed}>
          {action === 'saving' ? t('Saving…') : t('Save')}
        </button>
      </header>
      {changed && <LeaveGuard question={t('The settings have unsaved changes. Leave without saving?')} />}
      <ErrorBanner error={error} />
      <p className="hint" role="status">
        {status}
      </p>
      <section className="card">
        <p className="hint">
          {t('With Flowman connected, you choose a flow for the records of an object from a list. One connection serves the whole CRM.')}{' '}
          {rich('In Flowman, make a separate user with the role “editor” and an access token of this user. <b>The token lets CRM do everything this user can do.</b>', {
            b: (inside) => <strong>{inside}</strong>,
          })}
        </p>
        <fieldset className="plain-fieldset fields" disabled={busy} aria-label={t('Flowman connection')}>
          <div className="field">
            <label htmlFor="flowman-url">{t('Address of Flowman')}</label>
            <input
              id="flowman-url"
              type="text"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://flows.example.com" // not-translated: пример адреса
              value={url}
              {...a11y('url')}
              onChange={(e) => {
                fixed();
                setUrl(e.target.value);
              }}
            />
            <div className="hint" id="flowman-url-hint">
              {t('The address you open Flowman at.')}
            </div>
            {problem('url')}
          </div>
          <div className="field">
            <label htmlFor="flowman-token">{t('Access token')}</label>
            <input
              id="flowman-token"
              type="password"
              // Не `off`: поле пароля с ним Chrome заполняет сохранённым паролем самой CRM, а поле перед ним — логином.
              autoComplete="new-password"
              value={token}
              {...a11y('token')}
              onChange={(e) => {
                fixed();
                setToken(e.target.value);
              }}
            />
            <div className="hint" id="flowman-token-hint">
              {saved
                ? t('Saved: {token}. Leave blank to keep it; another server needs a new one.', { token: `••••${saved.token_tail}` })
                : t('It starts with {prefix} and is shown in Flowman once.', { prefix: 'flowman_pat_' })}
            </div>
            {problem('token')}
          </div>
        </fieldset>
        <div role="status">
          {isMoving || (moved && check?.state !== 'connected') ? <Affected why="moved" /> : saved && check?.state === 'connected' && <Strayed listed={check.flows} />}
        </div>
      </section>
      {saved && (
        <section className="card" aria-label={t('Connection')}>
          <h2>{t('Connection')}</h2>
          <ErrorBanner error={check?.state === 'failed' ? check.error : null} />
          <div role="status">{inUse && <Affected why="in_use" />}</div>
          <div className="form-actions">
            {/* Не `disabled`: у выключенной кнопки пропал бы фокус. */}
            <button type="button" aria-disabled={check?.state === 'asking'} onClick={() => check?.state !== 'asking' && void runCheck()}>
              {t('Check the connection')}
            </button>
            {asking ? (
              <div role="group" aria-label={t('Disconnect Flowman')}>
                <span className="hint">{t('Flows can no longer be chosen from the list.')}</span>{' '}
                <button type="button" className="danger" disabled={busy} onClick={() => void disconnect()}>
                  {t('Disconnect Flowman')}
                </button>{' '}
                <button
                  type="button"
                  autoFocus
                  disabled={busy}
                  onClick={() => {
                    next.current = 'disconnect';
                    setAsking(false);
                  }}
                >
                  {t('Keep it')}
                </button>
              </div>
            ) : (
              <button type="button" ref={disconnectButton} disabled={busy} onClick={() => setAsking(true)}>
                {t('Disconnect…')}
              </button>
            )}
            <span className="hint" role="status">
              {check?.state === 'asking' && t('Checking…')}
              {check?.state === 'connected' &&
                (check.flows.length === 0 ? t('Connected, no flows for records yet') : t('{count, plural, one {Connected, # flow} other {Connected, # flows}}', { count: check.flows.length }))}
            </span>
          </div>
        </section>
      )}
    </form>
  );
}

type Check = { state: 'asking' } | { state: 'connected'; flows: FlowmanFlow[] } | { state: 'failed'; error: Error };

/** Подписки объектов, у которых флоу выбран из списка подключённого Flowman. */
async function chosenFlows(objects: ObjectInfo[], signal: AbortSignal): Promise<{ object: ObjectInfo; flow: Flow }[]> {
  const found = await Promise.all(
    objects
      .filter((object) => !isAdminObject(object.name))
      .map(async (object) => (await api.listFlows(object.name, signal)).filter((flow) => flow.flow_id !== null && !flow.is_own).map((flow) => ({ object, flow }))),
  );
  return found.flat();
}

/** Кого заденет смена адреса или отключение. Перечня не получить — предупреждение остаётся без него. */
function Affected({ why }: { why: 'moved' | 'in_use' }) {
  const { objects } = useObjects();
  const { data: flows, error } = useAsync((signal) => chosenFlows(objects, signal), [objects]);
  // Выбранных нет — и предупреждать не о чем. Отказ сервера говорит, что есть.
  if (why === 'moved' && error === null && !flows?.length) return null;
  return (
    <div className="notice">
      <p>
        {why === 'moved'
          ? t('The flows chosen from the list keep their numbers, and in another Flowman the same numbers belong to other flows. If this is not the same Flowman, choose the flow again here:')
          : t('Flowman cannot be disconnected: flows chosen from its list are still used. Delete these flows or give them a webhook address first:')}
      </p>
      <ul>
        {flows?.map(({ object, flow }) => (
          <li key={flow.id}>
            <FlowLink object={object} flow={flow} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Подписки, чей флоу в списке Flowman называется иначе или пропал: так видно и другой Flowman, и когда бы его ни подключили. */
function Strayed({ listed }: { listed: FlowmanFlow[] }) {
  const { objects } = useObjects();
  const { data } = useAsync((signal) => chosenFlows(objects, signal), [objects]);
  const strayed = (data ?? [])
    .map((one) => ({ ...one, now: listed.find((flow) => flow.id === one.flow.flow_id)?.name.trim() }))
    .filter(({ flow, now }) => now !== flow.flow_name);
  if (strayed.length === 0) return null;
  return (
    <div className="notice">
      <p>{t('These flows are not the ones that were chosen: they are renamed or gone in Flowman, or this is another Flowman. Choose the flow again:')}</p>
      <ul>
        {strayed.map(({ object, flow, now }) => (
          <li key={flow.id}>
            <FlowLink object={object} flow={flow} />{' '}
            {now === undefined
              ? t('“{name}” is not in the list', { name: flow.flow_name ?? '' })
              : t('“{name}” is now “{now}”', { name: flow.flow_name ?? '', now })}
          </li>
        ))}
      </ul>
    </div>
  );
}

const FlowLink = ({ object, flow }: { object: ObjectInfo; flow: Flow }) => (
  <>
    {object.label}: <Link to={`/setup/${object.name}/flows/${flow.id}`}>{flow.label}</Link>
  </>
);
