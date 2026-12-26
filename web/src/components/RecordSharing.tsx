import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { useObjects } from '../App';
import { api, type RecordShare, type ShareAccess, type Sharing } from '../api';
import { USER_OBJECT } from '../lib/access';
import { focusAfterAction, focusAfterRemove, ignoreKeyRepeat, withRow, withoutRow } from '../lib/assignments';
import { t } from '../lib/i18n';
import {
  NO_SHARES,
  RECIPIENT_KINDS,
  RECIPIENT_OBJECT,
  SHARE_ACCESS_OPTIONS,
  SHARE_ROWS,
  canShareWith,
  defaultShareAccess,
  excludedRecipients,
  readAllHint,
  recipientLabel,
  recipientOf,
  shareProblem,
  type RecipientKind,
} from '../lib/sharing';
import { NEW_ROW, useAssignmentList } from '../lib/useAssignmentList';
import { ErrorBanner } from './ErrorBanner';
import { LookupInput } from './LookupInput';
import { SharedBy, ShareRecipient } from './ShareRecipient';

interface Props {
  object: string;
  recordId: string;
  /** Владелец записи: Id и название, если оно известно карточке. */
  owner: { id: string; name: string | undefined } | null;
  /** Настройка доступа объекта: при `read` все и так читают все записи. */
  sharing: Sharing | 'master';
  /** Подпись объекта — в подсказке про `read`. */
  objectLabel: string;
  onClose: () => void;
  /** Id панели: на неё ссылается кнопка Sharing (`aria-controls`). */
  id?: string;
}

/** У каждой строки перечня есть Remove. */
const everyRow = () => true;

/** Панель «Sharing» карточки записи: кому запись открыта вручную (docs/record-sharing.md). */
export function RecordSharing({ object, recordId, owner, sharing, objectLabel, onClose, id }: Props) {
  const { me } = useObjects();
  const { list: shares, loadError, error, pending, run, focus, headingRef, addButton, ids } = useAssignmentList(
    `${object}/${recordId}`,
    (signal) => api.listShares(object, recordId, signal),
  );
  /** Уровни, которые ждут ответа сервера: выбор строки показывает их, а не прежние. */
  const [expected, setExpected] = useState<ReadonlyMap<string, ShareAccess>>(() => new Map());
  /** Строка добавления: вид получателя, выбранный получатель и уровень. */
  const [kind, setKind] = useState<RecipientKind>('user');
  const [chosenId, setChosenId] = useState('');
  const [chosenName, setChosenName] = useState('');
  const [access, setAccess] = useState<ShareAccess>(() => defaultShareAccess(sharing));

  // Открытая панель забирает фокус: с кнопки Sharing клавиатура попадает сразу сюда.
  useEffect(() => headingRef.current?.focus(), [headingRef]);

  const list = shares ?? [];
  const ownerId = owner?.id ?? null;

  const change = async (share: RecordShare, level: ShareAccess) => {
    const key = recipientOf(share).id;
    setExpected((current) => new Map(current).set(key, level));
    const outcome = await run('change', key, async () => {
      const saved = await api.setShare(object, recordId, key, level);
      return (current) => withRow(SHARE_ROWS, current, saved);
    });
    setExpected((current) => {
      const next = new Map(current);
      next.delete(key);
      return next;
    });
    focus(focusAfterAction('change', outcome, key, null));
  };

  const remove = async (share: RecordShare) => {
    const key = recipientOf(share).id;
    const neighbour = focusAfterRemove(SHARE_ROWS, list, key, everyRow);
    const outcome = await run('remove', key, async () => {
      await api.removeShare(object, recordId, key);
      return (current) => withoutRow(SHARE_ROWS, current, key);
    });
    focus(focusAfterAction('remove', outcome, key, neighbour));
  };

  const add = async () => {
    const outcome = await run('add', NEW_ROW, async () => {
      const saved = await api.setShare(object, recordId, chosenId, access);
      return (current) => withRow(SHARE_ROWS, current, saved);
    });
    if (outcome === 'ok') {
      setChosenId('');
      setChosenName('');
    }
    focus(focusAfterAction('add', outcome, chosenId, null));
  };

  const adding = pending.has(NEW_ROW);
  const problem = shareProblem(kind, chosenId, ownerId, list);
  const hint = readAllHint(sharing, objectLabel);
  const legend = kind === 'user' ? t('Share with a user') : kind === 'role' ? t('Share with a role') : t('Share with a group');
  const searchLabel = kind === 'user' ? t('User to share with') : kind === 'role' ? t('Role to share with') : t('Group to share with');
  const accessName = kind === 'user' ? t('Access for the new user') : kind === 'role' ? t('Access for the new role') : t('Access for the new group');

  return (
    <>
      <ErrorBanner error={loadError ?? error} />
      <section className="card record-sharing" id={id} aria-labelledby={ids.title}>
        <div className="related-header">
          <h2 id={ids.title} ref={headingRef} tabIndex={-1}>
            {t('Sharing')}
          </h2>
          <button type="button" className="button" aria-label={t('Close sharing')} onClick={onClose} onKeyDown={ignoreKeyRepeat}>
            {t('Close')}
          </button>
        </div>
        <p className="sharing-owner">
          <span className="hint">{t('Owner')}</span>{' '}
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
          !loadError && <p className="hint">{t('Loading…')}</p>
        ) : (
          <>
            <table className="plain">
              <thead>
                <tr>
                  <th>{t('Shared with')}</th>
                  <th>{t('Access')}</th>
                  <th>{t('Shared by')}</th>
                  <th>
                    <span className="visually-hidden">{t('Actions')}</span>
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
                    const recipient = recipientOf(share);
                    const label = recipientLabel(recipient);
                    const busy = pending.has(recipient.id);
                    return (
                      <tr key={recipient.id}>
                        <td>
                          <ShareRecipient share={share} />
                        </td>
                        <td>
                          <select
                            id={ids.access(recipient.id)}
                            aria-label={t('Access for {name}', { name: label })}
                            value={expected.get(recipient.id) ?? share.access}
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
                          <SharedBy share={share} />
                        </td>
                        <td className="row-actions">
                          <button
                            type="button"
                            id={ids.remove(recipient.id)}
                            aria-label={t('Remove {name}', { name: label })}
                            disabled={busy}
                            onClick={() => remove(share)}
                            onKeyDown={ignoreKeyRepeat}
                          >
                            {t('Remove')}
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
                      <legend className="visually-hidden">{legend}</legend>
                      <select
                        aria-label={t('Share with')}
                        value={kind}
                        onChange={(e) => {
                          // Другой вид — другой поиск: выбранный получатель сбрасывается.
                          setKind(e.target.value as RecipientKind);
                          setChosenId('');
                          setChosenName('');
                        }}
                      >
                        {RECIPIENT_KINDS.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                      <LookupInput
                        id={ids.search}
                        object={RECIPIENT_OBJECT[kind]}
                        value={chosenId}
                        displayName={chosenName}
                        invalid={problem !== null}
                        label={searchLabel}
                        describedBy={problem === null ? undefined : ids.problem}
                        exclude={excludedRecipients(kind, list, ownerId, me?.system_user_id)}
                        onChange={(id, name) => {
                          setChosenId(id);
                          setChosenName(name);
                        }}
                      />
                    </fieldset>
                  </td>
                  <td>
                    <select
                      aria-label={accessName}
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
                      disabled={adding || !canShareWith(kind, chosenId, ownerId, list)}
                      aria-describedby={problem === null ? undefined : ids.problem}
                      onClick={add}
                      onKeyDown={ignoreKeyRepeat}
                    >
                      {adding ? t('Sharing…') : t('Share')}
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
            {hint !== null && <p className="hint">{hint}</p>}
          </>
        )}
      </section>
    </>
  );
}
