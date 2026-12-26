import { useState } from 'react';
import { Link } from 'react-router-dom';

import { useObjects } from '../App';
import { api, type RoleAssignment } from '../api';
import { ROLE_OBJECT } from '../lib/access';
import {
  LIST_CHANGED_HINT,
  focusAfterAction,
  focusAfterRemove,
  ignoreKeyRepeat,
  withRow,
  withoutRow,
} from '../lib/assignments';
import { formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import {
  MAIN_ROLE_HINT,
  MAIN_ROW_HINT,
  ROLES_PANELS,
  ROLE_ROWS,
  addProblem,
  addedByName,
  assignedLabel,
  assignmentIds,
  canAdd,
  excludedFromSearch,
  removable,
  rowKey,
  rowName,
  type RolesPanel,
} from '../lib/roles';
import { NEW_ROW, useAssignmentList } from '../lib/useAssignmentList';
import { ErrorBanner } from './ErrorBanner';
import { LookupInput } from './LookupInput';

type Props =
  | {
      /** Карточка пользователя: панель «Roles». */
      panel: 'user';
      recordId: string;
      /** Основная роль пользователя: Id и название, если оно известно карточке. */
      mainRole: { id: string; name: string | undefined } | null;
      /** Роль добавили или сняли: права пользователя изменились. */
      onChange?: () => void;
    }
  | {
      /** Карточка роли: панель «Users». */
      panel: 'role';
      recordId: string;
    };

const listOf = (panel: RolesPanel, recordId: string, signal: AbortSignal, page: { offset: number; limit: number }) =>
  panel === 'user' ? api.listUserRoles(recordId, signal) : api.listRoleUsers(recordId, page, signal);

/**
 * Дополнительные роли (docs/user-roles.md): панель «Roles» карточки пользователя или «Users»
 * карточки роли. Только для администратора. Другая запись — новый `RecordView` (ключ) и новая панель.
 */
export function RoleAssignments(props: Props) {
  const { panel, recordId } = props;
  const mainRole = props.panel === 'user' ? props.mainRole : null;
  const onChange = props.panel === 'user' ? props.onChange : undefined;
  const texts = ROLES_PANELS[panel];
  const { me } = useObjects();
  const shape = ROLE_ROWS[panel];
  const { list, total, hasMore, changed, more, showMore, moreButton, loadError, error, pending, run, focus, headingRef, addButton, ids } =
    useAssignmentList(`${panel}/${recordId}`, (signal, page) => listOf(panel, recordId, signal, page), shape);
  const [chosenId, setChosenId] = useState('');
  const [chosenName, setChosenName] = useState('');

  const rows = list ?? [];
  const mainRoleId = mainRole?.id ?? null;

  const remove = async (a: RoleAssignment) => {
    const key = rowKey(panel, a);
    const neighbour = focusAfterRemove(shape, rows, key, removable);
    const outcome = await run('remove', key, async () => {
      await api.unassignRole(a.user_id, a.role_id);
      return (current) => withoutRow(shape, current, key);
    });
    // Перечитывание — тоже повод: роль уже сняли в другом месте.
    if (outcome !== 'show') onChange?.();
    focus(focusAfterAction('remove', outcome, key, neighbour));
  };

  const add = async () => {
    const { userId, roleId } = assignmentIds(panel, recordId, chosenId);
    const outcome = await run('add', NEW_ROW, async () => {
      const saved = await api.assignRole(userId, roleId);
      return (current) => withRow(shape, current, saved);
    });
    if (outcome === 'ok') {
      setChosenId('');
      setChosenName('');
      onChange?.();
    }
    focus(focusAfterAction('add', outcome, chosenId, null));
  };

  const adding = pending.has(NEW_ROW);
  const problem = addProblem(panel, chosenId, rows, mainRoleId);
  const columns = panel === 'role' ? 4 : 3;

  return (
    <>
      <ErrorBanner error={loadError ?? error} />
      <section className={`card ${texts.className}`} aria-labelledby={ids.title}>
        <h2 id={ids.title} ref={headingRef} tabIndex={-1}>
          {texts.title}
        </h2>
        {props.panel === 'user' && (
          <p className="main-role">
            <span className="hint">{t('Main role')}</span>{' '}
            {mainRole === null ? (
              t('None')
            ) : mainRole.name === undefined ? (
              // Названия нет, если роль лежит в корзине.
              <span className="hint">{t('{name} in recycle bin', { name: mainRole.id })}</span>
            ) : (
              <Link to={`/o/${ROLE_OBJECT}/${mainRole.id}`}>{mainRole.name}</Link>
            )}{' '}
            <span className="hint">{MAIN_ROLE_HINT}</span>
          </p>
        )}
        {list === null ? (
          !loadError && <p className="hint">{t('Loading…')}</p>
        ) : (
          <table className="plain">
            <thead>
              <tr>
                <th>{texts.column}</th>
                {panel === 'role' && <th>{t('Assigned')}</th>}
                <th>{t('Added by')}</th>
                <th>
                  <span className="visually-hidden">{t('Actions')}</span>
                </th>
              </tr>
            </thead>
            {/* После «Show more» фокус встаёт на ссылку новой строки: удержанный Enter открыл бы её. */}
            <tbody onKeyDown={ignoreKeyRepeat}>
              {list.length === 0 ? (
                <tr>
                  <td colSpan={columns} className="hint">
                    {texts.empty}
                  </td>
                </tr>
              ) : (
                list.map((a) => {
                  const key = rowKey(panel, a);
                  const name = rowName(panel, a);
                  const busy = pending.has(key);
                  return (
                    <tr key={key}>
                      <td>
                        {panel === 'user' && a.role_deleted ? (
                          // Ссылка вела бы на «не найдено».
                          <>
                            {name} <span className="hint">{t('in recycle bin')}</span>
                          </>
                        ) : (
                          <Link id={ids.row(key)} to={`/o/${texts.rowObject}/${key}`}>
                            {name}
                          </Link>
                        )}
                      </td>
                      {panel === 'role' && <td>{assignedLabel(a)}</td>}
                      <td>
                        {addedByName(a)}
                        {a.created_date !== null && (
                          <>
                            {' '}
                            <span className="hint">{formatDateTime(a.created_date)}</span>
                          </>
                        )}
                      </td>
                      <td className="row-actions">
                        {a.main ? (
                          <span className="hint">{MAIN_ROW_HINT}</span>
                        ) : (
                          <button
                            type="button"
                            id={ids.remove(key)}
                            aria-label={t('Remove {name}', { name })}
                            disabled={busy}
                            onClick={() => remove(a)}
                          >
                            {t('Remove')}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
            <tfoot>
              <tr className="roles-add">
                <td colSpan={columns - 1}>
                  <fieldset disabled={adding}>
                    <legend className="visually-hidden">{panel === 'user' ? t('Add a role') : t('Add a user')}</legend>
                    <LookupInput
                      id={ids.search}
                      object={texts.rowObject}
                      value={chosenId}
                      displayName={chosenName}
                      invalid={problem !== null}
                      label={texts.searchLabel}
                      describedBy={problem === null ? undefined : ids.problem}
                      exclude={excludedFromSearch(panel, rows, mainRoleId, me?.system_user_id)}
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
                    disabled={adding || !canAdd(panel, chosenId, rows, mainRoleId)}
                    aria-describedby={problem === null ? undefined : ids.problem}
                    onClick={add}
                    onKeyDown={ignoreKeyRepeat}
                  >
                    {adding ? t('Adding…') : t('Add')}
                  </button>
                </td>
              </tr>
              {problem !== null && (
                <tr>
                  <td colSpan={columns} className="hint" id={ids.problem}>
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
            {t('Showing {shown} of {total}.', { shown: rows.length, total })}{' '}
            <button
              type="button"
              className="link"
              ref={moreButton}
              disabled={more.busy}
              onClick={showMore}
              onKeyDown={ignoreKeyRepeat}
            >
              {more.busy ? t('Loading…') : t('Show more')}
            </button>
          </p>
        )}
      </section>
    </>
  );
}
