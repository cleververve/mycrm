import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type RecordShare, type ShareAccess } from '../api';
import { useAsync } from '../hooks';
import { USER_OBJECT } from '../lib/access';
import { NO_SHARES, SHARE_ACCESS_OPTIONS, canShareWith, shareProblem, withShare, withoutShare } from '../lib/sharing';
import { ErrorBanner } from './ErrorBanner';
import { LookupInput } from './LookupInput';

interface Props {
  object: string;
  recordId: string;
  /** Владелец записи: Id и название, если оно известно карточке. */
  owner: { id: string; name: string | undefined } | null;
  onClose: () => void;
  /** Id панели: на неё ссылается кнопка Sharing (`aria-controls`). */
  id?: string;
}

/** Ключ строки добавления в наборе занятых строк: Id пользователей с ним не совпадают. */
const NEW_ROW = '';

/** Панель «Sharing» карточки записи: кому запись открыта вручную (docs/record-sharing.md). */
export function RecordSharing({ object, recordId, owner, onClose, id }: Props) {
  const loaded = useAsync((signal) => api.listShares(object, recordId, signal), [object, recordId]);
  /** Строки, по которым идёт запрос: Id пользователей и `NEW_ROW`. */
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<Error | null>(null);
  const [userId, setUserId] = useState('');
  const [userName, setUserName] = useState('');
  const [access, setAccess] = useState<ShareAccess>('read');
  const headingRef = useRef<HTMLHeadingElement>(null);
  const idBase = useId();

  // Открытая панель забирает фокус: с кнопки Sharing клавиатура попадает сразу сюда.
  useEffect(() => headingRef.current?.focus(), []);

  const shares = loaded.data ?? [];
  const ownerId = owner?.id ?? null;
  /**
   * Перечень с учётом всех пришедших ответов: два ответа подряд, без перерисовки между
   * ними, иначе применились бы к одному и тому же `loaded.data` и первый потерялся бы.
   */
  const latest = useRef(shares);
  latest.current = shares;

  /** Запрос по одной строке: пока он идёт, строка заблокирована; ответ сразу меняет перечень. */
  const run = async (row: string, action: () => Promise<(current: RecordShare[]) => RecordShare[]>) => {
    setPending((current) => new Set(current).add(row));
    setError(null);
    try {
      const update = await action();
      latest.current = update(latest.current);
      loaded.setData(latest.current);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      return false;
    } finally {
      setPending((current) => {
        const next = new Set(current);
        next.delete(row);
        return next;
      });
    }
  };

  const change = (share: RecordShare, level: ShareAccess) =>
    run(share.user_id, async () => {
      const saved = await api.setShare(object, recordId, share.user_id, level);
      return (current) => withShare(current, saved);
    });

  const remove = (share: RecordShare) =>
    run(share.user_id, async () => {
      await api.removeShare(object, recordId, share.user_id);
      return (current) => withoutShare(current, share.user_id);
    });

  const add = async () => {
    const done = await run(NEW_ROW, async () => {
      const saved = await api.setShare(object, recordId, userId, access);
      return (current) => withShare(current, saved);
    });
    if (done) {
      setUserId('');
      setUserName('');
    }
  };

  const adding = pending.has(NEW_ROW);
  const problem = shareProblem(userId, ownerId, shares);
  const userFieldId = `${idBase}-user`;
  const problemId = `${idBase}-problem`;

  return (
    <>
      <ErrorBanner error={loaded.error ?? error} />
      <section className="card record-sharing" id={id} aria-label="Sharing">
        <div className="related-header">
          <h2 ref={headingRef} tabIndex={-1}>
            Sharing
          </h2>
          <button type="button" className="button" aria-label="Close sharing" onClick={onClose}>
            Close
          </button>
        </div>
        <p className="sharing-owner">
          <span className="hint">Owner</span>{' '}
          {owner === null ? (
            <span className="hint">—</span>
          ) : owner.name === undefined ? (
            // Названия нет, если пользователь лежит в корзине.
            <span className="hint">{owner.id}</span>
          ) : (
            <Link to={`/o/${USER_OBJECT}/${owner.id}`}>{owner.name}</Link>
          )}
        </p>
        {loaded.data === null ? (
          !loaded.error && <p className="hint">Loading…</p>
        ) : (
          <table className="plain">
            <thead>
              <tr>
                <th>User</th>
                <th>Access</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shares.length === 0 ? (
                <tr>
                  <td colSpan={3} className="hint">
                    {NO_SHARES}
                  </td>
                </tr>
              ) : (
                shares.map((share) => {
                  const busy = pending.has(share.user_id);
                  return (
                    <tr key={share.user_id}>
                      <td>
                        <Link to={`/o/${USER_OBJECT}/${share.user_id}`}>{share.user_name}</Link>
                      </td>
                      <td>
                        <select
                          aria-label={`Access for ${share.user_name}`}
                          value={share.access}
                          disabled={busy}
                          onChange={(e) => change(share, e.target.value as ShareAccess)}
                        >
                          {SHARE_ACCESS_OPTIONS.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td className="row-actions">
                        <button
                          type="button"
                          aria-label={`Remove ${share.user_name}`}
                          disabled={busy}
                          onClick={() => remove(share)}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
            <tfoot>
              <tr className="sharing-add">
                <td>
                  <fieldset disabled={adding}>
                    <LookupInput
                      id={userFieldId}
                      object={USER_OBJECT}
                      value={userId}
                      displayName={userName}
                      invalid={problem !== null}
                      label="User to share with"
                      describedBy={problem === null ? undefined : problemId}
                      onChange={(id, name) => {
                        setUserId(id);
                        setUserName(name);
                      }}
                    />
                  </fieldset>
                </td>
                <td>
                  <select
                    aria-label="Access for the new user"
                    value={access}
                    disabled={adding}
                    onChange={(e) => setAccess(e.target.value as ShareAccess)}
                  >
                    {SHARE_ACCESS_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="row-actions">
                  <button
                    type="button"
                    disabled={adding || !canShareWith(userId, ownerId, shares)}
                    aria-describedby={problem === null ? undefined : problemId}
                    onClick={add}
                  >
                    {adding ? 'Sharing…' : 'Share'}
                  </button>
                </td>
              </tr>
              {problem !== null && (
                <tr>
                  <td colSpan={3} className="hint" id={problemId}>
                    {problem}
                  </td>
                </tr>
              )}
            </tfoot>
          </table>
        )}
      </section>
    </>
  );
}
