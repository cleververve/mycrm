import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type RecordShare, type ShareAccess } from '../api';
import { USER_OBJECT } from '../lib/access';
import { focusAfterAction, focusAfterRemove, ignoreKeyRepeat, withRow, withoutRow } from '../lib/assignments';
import { formatDateTime } from '../lib/fields';
import { NO_SHARES, SHARE_ACCESS_OPTIONS, SHARE_ROWS, canShareWith, shareProblem, sharedByName } from '../lib/sharing';
import { NEW_ROW, useAssignmentList } from '../lib/useAssignmentList';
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

/** У каждой строки перечня есть Remove. */
const everyRow = () => true;

/** Панель «Sharing» карточки записи: кому запись открыта вручную (docs/record-sharing.md). */
export function RecordSharing({ object, recordId, owner, onClose, id }: Props) {
  const { list: shares, loadError, error, pending, run, focus, headingRef, addButton, ids } = useAssignmentList(
    `${object}/${recordId}`,
    (signal) => api.listShares(object, recordId, signal),
  );
  /** Уровни, которые ждут ответа сервера: выбор строки показывает их, а не прежние. */
  const [expected, setExpected] = useState<ReadonlyMap<string, ShareAccess>>(() => new Map());
  const [userId, setUserId] = useState('');
  const [userName, setUserName] = useState('');
  const [access, setAccess] = useState<ShareAccess>('read');

  // Открытая панель забирает фокус: с кнопки Sharing клавиатура попадает сразу сюда.
  useEffect(() => headingRef.current?.focus(), [headingRef]);

  const list = shares ?? [];
  const ownerId = owner?.id ?? null;

  const change = async (share: RecordShare, level: ShareAccess) => {
    setExpected((current) => new Map(current).set(share.user_id, level));
    await run('change', share.user_id, async () => {
      const saved = await api.setShare(object, recordId, share.user_id, level);
      return (current) => withRow(SHARE_ROWS, current, saved);
    });
    setExpected((current) => {
      const next = new Map(current);
      next.delete(share.user_id);
      return next;
    });
  };

  const remove = async (share: RecordShare) => {
    const neighbour = focusAfterRemove(SHARE_ROWS, list, share.user_id, everyRow);
    const outcome = await run('remove', share.user_id, async () => {
      await api.removeShare(object, recordId, share.user_id);
      return (current) => withoutRow(SHARE_ROWS, current, share.user_id);
    });
    focus(focusAfterAction('remove', outcome, share.user_id, neighbour));
  };

  const add = async () => {
    const outcome = await run('add', NEW_ROW, async () => {
      const saved = await api.setShare(object, recordId, userId, access);
      return (current) => withRow(SHARE_ROWS, current, saved);
    });
    if (outcome === 'ok') {
      setUserId('');
      setUserName('');
    }
    focus(focusAfterAction('add', outcome, userId, null));
  };

  const adding = pending.has(NEW_ROW);
  const problem = shareProblem(userId, ownerId, list);

  return (
    <>
      <ErrorBanner error={loadError ?? error} />
      <section className="card record-sharing" id={id} aria-labelledby={ids.title}>
        <div className="related-header">
          <h2 id={ids.title} ref={headingRef} tabIndex={-1}>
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
        {shares === null ? (
          !loadError && <p className="hint">Loading…</p>
        ) : (
          <table className="plain">
            <thead>
              <tr>
                <th>User</th>
                <th>Access</th>
                <th>Shared by</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {shares.length === 0 ? (
                <tr>
                  <td colSpan={4} className="hint">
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
                          value={expected.get(share.user_id) ?? share.access}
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
                      <td>
                        {sharedByName(share)}{' '}
                        <span className="hint">{formatDateTime(share.created_date)}</span>
                      </td>
                      <td className="row-actions">
                        <button
                          type="button"
                          id={ids.remove(share.user_id)}
                          aria-label={`Remove ${share.user_name}`}
                          disabled={busy}
                          onClick={() => remove(share)}
                          onKeyDown={ignoreKeyRepeat}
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
                    <legend className="visually-hidden">Share with a user</legend>
                    <LookupInput
                      id={ids.search}
                      object={USER_OBJECT}
                      value={userId}
                      displayName={userName}
                      invalid={problem !== null}
                      label="User to share with"
                      describedBy={problem === null ? undefined : ids.problem}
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
                <td />
                <td className="row-actions">
                  <button
                    type="button"
                    ref={addButton}
                    disabled={adding || !canShareWith(userId, ownerId, list)}
                    aria-describedby={problem === null ? undefined : ids.problem}
                    onClick={add}
                    onKeyDown={ignoreKeyRepeat}
                  >
                    {adding ? 'Sharing…' : 'Share'}
                  </button>
                </td>
              </tr>
              {problem !== null && (
                <tr>
                  <td colSpan={4} className="hint" id={ids.problem}>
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
