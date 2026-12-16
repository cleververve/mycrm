import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type RecordShare, type ShareAccess } from '../api';
import { USER_OBJECT } from '../lib/access';
import { formatDateTime } from '../lib/fields';
import {
  NO_SHARES,
  SHARE_ACCESS_OPTIONS,
  afterShareError,
  canShareWith,
  focusAfterAction,
  focusAfterRemove,
  ignoreKeyRepeat,
  loadedListApplies,
  shareProblem,
  sharedByName,
  withShare,
  withoutShare,
  type ActionOutcome,
  type FocusTarget,
  type ShareAction,
} from '../lib/sharing';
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

/** Перечень после ответа сервера. */
type Update = (current: RecordShare[]) => RecordShare[];

const toError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Панель «Sharing» карточки записи: кому запись открыта вручную (docs/record-sharing.md). */
export function RecordSharing({ object, recordId, owner, onClose, id }: Props) {
  /** Перечень; `null` — ещё не загружен или не загрузился. */
  const [shares, setShares] = useState<RecordShare[] | null>(null);
  const [loadError, setLoadError] = useState<Error | null>(null);
  /** Растёт, когда перечень надо перечитать. */
  const [version, setVersion] = useState(0);
  /** Строки, по которым идёт запрос: Id пользователей и `NEW_ROW`. */
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  /** Уровни, которые ждут ответа сервера: выбор строки показывает их, а не прежние. */
  const [expected, setExpected] = useState<ReadonlyMap<string, ShareAccess>>(() => new Map());
  const [error, setError] = useState<Error | null>(null);
  const [userId, setUserId] = useState('');
  const [userName, setUserName] = useState('');
  const [access, setAccess] = useState<ShareAccess>('read');
  const [focusTo, setFocusTo] = useState<FocusTarget | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const shareButton = useRef<HTMLButtonElement>(null);
  /** Сколько действий ответило успехом: по нему видно, что чтение перечня устарело. */
  const answered = useRef(0);
  const idBase = useId();
  const titleId = `${idBase}-title`;
  const userFieldId = `${idBase}-user`;
  const problemId = `${idBase}-problem`;
  const removeId = (user: string) => `${idBase}-remove-${user}`;

  // Открытая панель забирает фокус: с кнопки Sharing клавиатура попадает сразу сюда.
  useEffect(() => headingRef.current?.focus(), []);

  useEffect(() => {
    const controller = new AbortController();
    const since = answered.current;
    // Пока шло чтение, ответило действие: снимок мог устареть и затёр бы его итог — читаем заново.
    const stale = () => {
      if (loadedListApplies(since, answered.current)) return false;
      setVersion((v) => v + 1);
      return true;
    };
    api.listShares(object, recordId, controller.signal).then(
      (list) => {
        if (controller.signal.aborted || stale()) return;
        setShares(list);
        setLoadError(null);
      },
      (e: unknown) => {
        if (controller.signal.aborted || stale()) return;
        // Перечитали, а записи уже нет или она больше не видна — ошибка вместо перечня.
        setShares(null);
        setLoadError(toError(e));
      },
    );
    return () => controller.abort();
  }, [object, recordId, version]);

  // Нажатая кнопка на время запроса заблокирована или вовсе ушла вместе со строкой, и фокус
  // потерялся бы; он переходит туда, где с панелью продолжают работать. Недоступное пропускается.
  useEffect(() => {
    if (focusTo === null) return;
    setFocusTo(null);
    const candidates = [
      focusTo === 'add'
        ? shareButton.current
        : focusTo.remove === null
          ? null
          : document.getElementById(removeId(focusTo.remove)),
      document.getElementById(userFieldId),
      headingRef.current,
    ];
    candidates.find((el) => el !== null && !el.matches(':disabled'))?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTo]);

  const list = shares ?? [];
  const ownerId = owner?.id ?? null;

  /**
   * Запрос по одной строке: пока он идёт, строка заблокирована; ответ сразу меняет перечень
   * (обновлением от текущего, так что ответы подряд друг друга не затирают). Итог — `ok` или
   * что сделано с ошибкой (`afterShareError`).
   */
  const run = async (action: ShareAction, row: string, request: () => Promise<Update>): Promise<ActionOutcome> => {
    setPending((current) => new Set(current).add(row));
    setError(null);
    try {
      const update = await request();
      answered.current += 1;
      setShares((current) => current && update(current));
      return 'ok';
    } catch (e) {
      const outcome = afterShareError(action, e);
      if (outcome === 'reload') setVersion((v) => v + 1);
      else setError(toError(e));
      return outcome;
    } finally {
      setPending((current) => {
        const next = new Set(current);
        next.delete(row);
        return next;
      });
    }
  };

  const change = async (share: RecordShare, level: ShareAccess) => {
    setExpected((current) => new Map(current).set(share.user_id, level));
    await run('change', share.user_id, async () => {
      const saved = await api.setShare(object, recordId, share.user_id, level);
      return (current) => withShare(current, saved);
    });
    setExpected((current) => {
      const next = new Map(current);
      next.delete(share.user_id);
      return next;
    });
  };

  const remove = async (share: RecordShare) => {
    const neighbour = focusAfterRemove(list, share.user_id);
    const outcome = await run('remove', share.user_id, async () => {
      await api.removeShare(object, recordId, share.user_id);
      return (current) => withoutShare(current, share.user_id);
    });
    setFocusTo(focusAfterAction('remove', outcome, share.user_id, neighbour));
  };

  const add = async () => {
    const outcome = await run('add', NEW_ROW, async () => {
      const saved = await api.setShare(object, recordId, userId, access);
      return (current) => withShare(current, saved);
    });
    if (outcome === 'ok') {
      setUserId('');
      setUserName('');
    }
    setFocusTo(focusAfterAction('add', outcome, userId, null));
  };

  const adding = pending.has(NEW_ROW);
  const problem = shareProblem(userId, ownerId, list);

  return (
    <>
      <ErrorBanner error={loadError ?? error} />
      <section className="card record-sharing" id={id} aria-labelledby={titleId}>
        <div className="related-header">
          <h2 id={titleId} ref={headingRef} tabIndex={-1}>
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
                          id={removeId(share.user_id)}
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
                <td />
                <td className="row-actions">
                  <button
                    type="button"
                    ref={shareButton}
                    disabled={adding || !canShareWith(userId, ownerId, list)}
                    aria-describedby={problem === null ? undefined : problemId}
                    onClick={add}
                    onKeyDown={ignoreKeyRepeat}
                  >
                    {adding ? 'Sharing…' : 'Share'}
                  </button>
                </td>
              </tr>
              {problem !== null && (
                <tr>
                  <td colSpan={4} className="hint" id={problemId}>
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
