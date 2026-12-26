import { useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';

import { useObjects } from '../App';
import { api, ApiError, type ApiToken, type NewApiToken } from '../api';
import { useAsync } from '../hooks';
import {
  COPY_NOW,
  DEFAULT_EXPIRY,
  EXPIRY_OPTIONS,
  INACTIVE_USER_HINT,
  MAX_TOKEN_NAME,
  NO_END_HINT,
  NO_TOKENS,
  REVOKE_QUESTION,
  SYSTEM_USER_HINT,
  TOKENS_HINT,
  expiryDays,
  expiryLabel,
  lastUsedLabel,
} from '../lib/apiTokens';
import { ignoreKeyRepeat } from '../lib/assignments';
import { t } from '../lib/i18n';
import { Copyable } from './Copyable';
import { ErrorBanner } from './ErrorBanner';
import { LoadError } from './LoadError';

/** Отказ сервера; прочее — неизвестно, что вышло, и перечень на экране мог устареть. */
const isRefusal = (e: unknown) => e instanceof ApiError && e.status >= 400 && e.status < 500;

interface Props {
  userId: string;
  isActive: boolean;
}

/** Токены программ, которые входят от имени пользователя (docs/program-access.md). Только для администратора. */
export function ApiTokens({ userId, isActive }: Props) {
  const { me } = useObjects();
  const { data: tokens, error: loadError, loading, reload, setData } = useAsync((signal) => api.listTokens(userId, signal), [userId], { keep: true });
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState<string>(DEFAULT_EXPIRY);
  /** Только что созданный токен: другого случая его увидеть не будет. */
  const [made, setMade] = useState<NewApiToken | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [done, setDone] = useState('');
  const id = useId();
  const ids = { title: `${id}-title`, name: `${id}-name`, problem: `${id}-problem`, revoke: (token: string) => `${id}-revoke-${token}` };

  const heading = useRef<HTMLHeadingElement>(null);
  /** Кому отдать фокус, когда нажатая кнопка уйдёт с экрана. */
  const focusOn = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (focusOn.current === null) return;
    (document.getElementById(focusOn.current) ?? heading.current)?.focus();
    focusOn.current = null;
  });

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setDone('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      if (!isRefusal(e)) reload();
    } finally {
      setBusy(false);
    }
  };

  const create = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      const saved = await api.createToken(userId, name.trim(), expiryDays(expiry));
      const { token: _, ...row } = saved;
      setMade(saved);
      setData([row, ...(tokens ?? [])]);
      setName('');
      setExpiry(DEFAULT_EXPIRY);
      focusOn.current = `${id}-made`;
    });
  };

  const revoke = (token: ApiToken) =>
    run(async () => {
      await api.revokeToken(userId, token.id).catch((e: unknown) => {
        // Его уже отозвали в другом месте.
        if (!(e instanceof ApiError && e.status === 404)) throw e;
      });
      setData((tokens ?? []).filter((other) => other.id !== token.id));
      setRevoking(null);
      if (made?.id === token.id) setMade(null);
      setDone(t('The token “{name}” is revoked.', { name: token.name }));
      focusOn.current = ids.title;
    });

  const nameProblem = error instanceof ApiError && error.field === 'name' ? error.message : null;
  const closed = userId === me?.system_user_id ? SYSTEM_USER_HINT : isActive ? null : INACTIVE_USER_HINT;
  const now = Date.now();

  return (
    <section className="card api-tokens" aria-labelledby={ids.title} aria-busy={loading || busy}>
      <h2 id={ids.title} ref={heading} tabIndex={-1}>
        {t('API tokens')}
      </h2>
      <p className="hint">{TOKENS_HINT}</p>
      <LoadError error={loadError} loading={loading} onRetry={reload} stale={tokens !== null} />
      <ErrorBanner error={nameProblem === null ? error : null} />
      {made && (
        <div className="notice new-token" role="group" aria-labelledby={`${id}-made`}>
          <h3 id={`${id}-made`} tabIndex={-1}>
            {t('Token “{name}” is created', { name: made.name })}
          </h3>
          <p>{COPY_NOW}</p>
          <Copyable label={t('API token')} text={made.token} button={t('Copy token')} />
          <div className="form-actions">
            <button
              type="button"
              onClick={() => {
                setMade(null);
                focusOn.current = ids.name;
              }}
            >
              {t('I have copied it')}
            </button>
          </div>
        </div>
      )}
      <p className="hint" role="status">
        {done}
      </p>
      {tokens === null
        ? !loadError && <p className="hint">{t('Loading…')}</p>
        : tokens.length === 0
          ? <p className="hint">{NO_TOKENS}</p>
          : (
            <div className="tokens-table">
              <table className="plain" aria-labelledby={ids.title}>
                <thead>
                  <tr>
                    <th>{t('Name')}</th>
                    <th>{t('Token')}</th>
                    <th>{t('Expires')}</th>
                    <th>{t('Last used')}</th>
                    <th>
                      <span className="visually-hidden">{t('Actions')}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((token) => (
                    <tr key={token.id}>
                      <td className="token-name">{token.name}</td>
                      <td>
                        <code>…{token.hint}</code>
                      </td>
                      <td>{expiryLabel(token, now)}</td>
                      <td>{lastUsedLabel(token)}</td>
                      <td>
                        {revoking === token.id ? (
                          <div className="form-actions" role="group" aria-label={t('Revoke {name}?', { name: token.name })}>
                            <span id={`${id}-question`}>{REVOKE_QUESTION}</span>
                            <button type="button" className="danger" aria-describedby={`${id}-question`} aria-disabled={busy} onClick={() => void revoke(token)} onKeyDown={ignoreKeyRepeat}>
                              {t('Revoke token')}
                            </button>
                            <button
                              type="button"
                              id={`${id}-keep`}
                              onClick={() => {
                                setRevoking(null);
                                focusOn.current = ids.revoke(token.id);
                              }}
                              // Иначе удержанный на Revoke Enter тут же закрыл бы вопрос.
                              onKeyDown={ignoreKeyRepeat}
                            >
                              {t('Cancel')}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            id={ids.revoke(token.id)}
                            aria-label={t('Revoke {name}', { name: token.name })}
                            onClick={() => {
                              setRevoking(token.id);
                              // Не на красной: удержанный Enter отозвал бы токен без вопроса.
                              focusOn.current = `${id}-keep`;
                            }}
                            onKeyDown={ignoreKeyRepeat}
                          >
                            {t('Revoke')}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      {closed !== null ? (
        <p className="hint">{closed}</p>
      ) : (
        // Пока новый токен на экране, второго не создать: он убрал бы первый, возможно ещё не скопированный.
        tokens !== null && !made && (
          <form className="inline-form" aria-label={t('New API token')} onSubmit={create}>
            <label>
              {t('Name')}
              <input
                id={ids.name}
                value={name}
                required
                maxLength={MAX_TOKEN_NAME}
                autoComplete="off"
                aria-invalid={nameProblem !== null || undefined}
                aria-describedby={nameProblem === null ? undefined : ids.problem}
                onChange={(e) => {
                  setName(e.target.value);
                  if (nameProblem !== null) setError(null);
                }}
              />
            </label>
            <label>
              {t('Expires')}
              <select value={expiry} onChange={(e) => setExpiry(e.target.value)}>
                {EXPIRY_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            {/* Не `disabled`: у выключенной кнопки пропал бы фокус. */}
            <button type="submit" aria-disabled={busy}>
              {t('Create token')}
            </button>
            {expiry === '' && <p className="hint">{NO_END_HINT}</p>}
            {nameProblem !== null && (
              <p className="field-error" id={ids.problem} role="alert">
                {nameProblem}
              </p>
            )}
          </form>
        )
      )}
    </section>
  );
}
