import { useState } from 'react';

import { useObjects } from '../App';
import { api, type GroupMember } from '../api';
import {
  LIST_CHANGED_HINT,
  focusAfterAction,
  focusAfterRemove,
  ignoreKeyRepeat,
  withRow,
  withoutRow,
} from '../lib/assignments';
import { MEMBERS_HINT, MEMBER_ROWS, NO_MEMBERS, excludedMembers, memberOf, memberProblem } from '../lib/groups';
import { RECIPIENT_KINDS, RECIPIENT_OBJECT, recipientLabel, type RecipientKind } from '../lib/sharing';
import { NEW_ROW, useAssignmentList } from '../lib/useAssignmentList';
import { ErrorBanner } from './ErrorBanner';
import { LookupInput } from './LookupInput';
import { RecipientName, SharedBy } from './ShareRecipient';

/** У каждой строки состава есть Remove. */
const everyRow = () => true;

/**
 * Панель «Members» карточки группы (docs/user-groups.md): пользователи, роли и вложенные группы.
 * Только для администратора. Другая группа — новый `RecordView` (ключ) и новая панель.
 */
export function GroupMembers({ groupId }: { groupId: string }) {
  const { me } = useObjects();
  const { list, total, hasMore, changed, more, showMore, moreButton, loadError, error, pending, run, focus, headingRef, addButton, ids } =
    useAssignmentList(groupId, (signal, page) => api.listGroupMembers(groupId, page, signal), MEMBER_ROWS);
  /** Строка добавления: вид участника и выбранный. */
  const [kind, setKind] = useState<RecipientKind>('user');
  const [chosenId, setChosenId] = useState('');
  const [chosenName, setChosenName] = useState('');

  const rows = list ?? [];

  const remove = async (member: GroupMember) => {
    const { id } = memberOf(member);
    const neighbour = focusAfterRemove(MEMBER_ROWS, rows, id, everyRow);
    const outcome = await run('remove', id, async () => {
      await api.removeGroupMember(groupId, id);
      return (current) => withoutRow(MEMBER_ROWS, current, id);
    });
    focus(focusAfterAction('remove', outcome, id, neighbour));
  };

  const add = async () => {
    const outcome = await run('add', NEW_ROW, async () => {
      const saved = await api.addGroupMember(groupId, chosenId);
      return (current) => withRow(MEMBER_ROWS, current, saved);
    });
    if (outcome === 'ok') {
      setChosenId('');
      setChosenName('');
    }
    focus(focusAfterAction('add', outcome, chosenId, null));
  };

  const adding = pending.has(NEW_ROW);
  const problem = memberProblem(kind, chosenId, rows);
  const kindName = RECIPIENT_KINDS.find((k) => k.value === kind)?.label;

  return (
    <>
      <ErrorBanner error={loadError ?? error} />
      <section className="card group-members" aria-labelledby={ids.title}>
        <h2 id={ids.title} ref={headingRef} tabIndex={-1}>
          Members
        </h2>
        {list === null ? (
          !loadError && <p className="hint">Loading…</p>
        ) : (
          <table className="plain">
            <thead>
              <tr>
                <th>Member</th>
                <th>Added by</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            {/* После «Show more» фокус встаёт на ссылку новой строки: удержанный Enter открыл бы её. */}
            <tbody onKeyDown={ignoreKeyRepeat}>
              {list.length === 0 ? (
                <tr>
                  <td colSpan={3} className="hint">
                    {NO_MEMBERS}
                  </td>
                </tr>
              ) : (
                list.map((m) => {
                  const member = memberOf(m);
                  return (
                    <tr key={member.id}>
                      <td>
                        <RecipientName recipient={member} deleted={m.deleted} id={ids.row(member.id)} />
                      </td>
                      <td>
                        <SharedBy share={m} />
                      </td>
                      <td className="row-actions">
                        <button
                          type="button"
                          id={ids.remove(member.id)}
                          aria-label={`Remove ${recipientLabel(member)}`}
                          disabled={pending.has(member.id)}
                          onClick={() => remove(m)}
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
              <tr>
                <td colSpan={2}>
                  <fieldset disabled={adding}>
                    <legend className="visually-hidden">Add a member</legend>
                    <select
                      aria-label="Kind of member"
                      value={kind}
                      onChange={(e) => {
                        // Другой вид — другой поиск: выбранный участник сбрасывается.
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
                      label={`${kindName} to add`}
                      describedBy={problem === null ? undefined : ids.problem}
                      exclude={excludedMembers(groupId, rows, me?.system_user_id)}
                      onChange={(id, name) => {
                        setChosenId(id);
                        setChosenName(name);
                      }}
                    />
                  </fieldset>
                </td>
                <td className="row-actions">
                  <button
                    type="button"
                    ref={addButton}
                    disabled={adding || chosenId === '' || problem !== null}
                    aria-describedby={problem === null ? undefined : ids.problem}
                    onClick={add}
                    onKeyDown={ignoreKeyRepeat}
                  >
                    {adding ? 'Adding…' : 'Add'}
                  </button>
                </td>
              </tr>
              {problem !== null && (
                <tr>
                  <td colSpan={3} className="hint" id={ids.problem}>
                    {problem}
                  </td>
                </tr>
              )}
            </tfoot>
          </table>
        )}
        <ErrorBanner error={more.error} />
        {changed && <p className="hint">{LIST_CHANGED_HINT}</p>}
        {hasMore && (
          <p className="hint">
            Showing {rows.length} of {total}.{' '}
            <button
              type="button"
              className="link"
              ref={moreButton}
              disabled={more.busy}
              onClick={showMore}
              onKeyDown={ignoreKeyRepeat}
            >
              {more.busy ? 'Loading…' : 'Show more'}
            </button>
          </p>
        )}
        <p className="hint">{MEMBERS_HINT}</p>
      </section>
    </>
  );
}
