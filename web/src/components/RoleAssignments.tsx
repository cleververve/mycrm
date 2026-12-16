import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type RoleAssignment } from '../api';
import { ROLE_OBJECT } from '../lib/access';
import { formatDateTime } from '../lib/fields';
import {
  focusAfterAction,
  ignoreKeyRepeat,
  loadedListApplies,
  type ActionOutcome,
  type FocusTarget,
} from '../lib/sharing';
import {
  MAIN_ROLE_HINT,
  MAIN_ROW_HINT,
  ROLES_PANELS,
  addProblem,
  addedByName,
  afterRoleError,
  assignedLabel,
  assignmentIds,
  canAdd,
  focusAfterRemove,
  rowKey,
  rowName,
  withAssignment,
  withoutAssignment,
  type RoleAction,
  type RolesPanel,
} from '../lib/roles';
import { ErrorBanner } from './ErrorBanner';
import { LookupInput } from './LookupInput';

type Props =
  | {
      /** Карточка пользователя: панель «Roles». */
      panel: 'user';
      recordId: string;
      /** Основная роль пользователя: Id и название, если оно известно карточке. */
      mainRole: { id: string; name: string | undefined } | null;
    }
  | {
      /** Карточка роли: панель «Users». */
      panel: 'role';
      recordId: string;
    };

/** Ключ строки добавления в наборе занятых строк: Id ролей и пользователей с ним не совпадают. */
const NEW_ROW = '';

/** Перечень после ответа сервера. */
type Update = (current: RoleAssignment[]) => RoleAssignment[];

const toError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

const listOf = (panel: RolesPanel, recordId: string, signal: AbortSignal) =>
  panel === 'user' ? api.listUserRoles(recordId, signal) : api.listRoleUsers(recordId, signal);

/**
 * Дополнительные роли (docs/user-roles.md): панель «Roles» карточки пользователя или «Users»
 * карточки роли. Только для администратора. Другая запись — новый `RecordView` (ключ) и новая панель.
 */
export function RoleAssignments(props: Props) {
  const { panel, recordId } = props;
  const mainRole = props.panel === 'user' ? props.mainRole : null;
  const texts = ROLES_PANELS[panel];
  /** Перечень; `null` — ещё не загружен или не загрузился. */
  const [list, setList] = useState<RoleAssignment[] | null>(null);
  const [loadError, setLoadError] = useState<Error | null>(null);
  /** Растёт, когда перечень надо перечитать. */
  const [version, setVersion] = useState(0);
  /** Строки, по которым идёт запрос: их ключи и `NEW_ROW`. */
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<Error | null>(null);
  const [chosenId, setChosenId] = useState('');
  const [chosenName, setChosenName] = useState('');
  const [focusTo, setFocusTo] = useState<FocusTarget | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  /** Сколько действий ответило успехом: по нему видно, что чтение перечня устарело. */
  const answered = useRef(0);
  const idBase = useId();
  const titleId = `${idBase}-title`;
  const searchId = `${idBase}-search`;
  const problemId = `${idBase}-problem`;
  const removeId = (key: string) => `${idBase}-remove-${key}`;

  useEffect(() => {
    const controller = new AbortController();
    const since = answered.current;
    // Пока шло чтение, ответило действие: снимок мог устареть и затёр бы его итог — читаем заново.
    const stale = () => {
      if (loadedListApplies(since, answered.current)) return false;
      setVersion((v) => v + 1);
      return true;
    };
    listOf(panel, recordId, controller.signal).then(
      (loaded) => {
        if (controller.signal.aborted || stale()) return;
        setList(loaded);
        setLoadError(null);
      },
      (e: unknown) => {
        if (controller.signal.aborted || stale()) return;
        // Перечитали, а пользователя или роли уже нет — ошибка вместо перечня.
        setList(null);
        setLoadError(toError(e));
      },
    );
    return () => controller.abort();
  }, [panel, recordId, version]);

  // Нажатая кнопка на время запроса заблокирована или вовсе ушла вместе со строкой, и фокус
  // потерялся бы; он переходит туда, где с панелью продолжают работать. Недоступное пропускается.
  useEffect(() => {
    if (focusTo === null) return;
    setFocusTo(null);
    const candidates = [
      focusTo === 'add'
        ? addButton.current
        : focusTo.remove === null
          ? null
          : document.getElementById(removeId(focusTo.remove)),
      document.getElementById(searchId),
      headingRef.current,
    ];
    candidates.find((el) => el !== null && !el.matches(':disabled'))?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTo]);

  const rows = list ?? [];
  const mainRoleId = mainRole?.id ?? null;

  /**
   * Запрос по одной строке: пока он идёт, строка заблокирована; ответ сразу меняет перечень
   * (обновлением от текущего, так что ответы подряд друг друга не затирают). Итог — `ok` или
   * что сделано с ошибкой (`afterRoleError`).
   */
  const run = async (action: RoleAction, row: string, request: () => Promise<Update>): Promise<ActionOutcome> => {
    setPending((current) => new Set(current).add(row));
    setError(null);
    try {
      const update = await request();
      answered.current += 1;
      setList((current) => current && update(current));
      return 'ok';
    } catch (e) {
      const outcome = afterRoleError(action, e);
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

  const remove = async (a: RoleAssignment) => {
    const key = rowKey(panel, a);
    const neighbour = focusAfterRemove(panel, rows, key);
    const outcome = await run('remove', key, async () => {
      await api.unassignRole(a.user_id, a.role_id);
      return (current) => withoutAssignment(panel, current, key);
    });
    setFocusTo(focusAfterAction('remove', outcome, key, neighbour));
  };

  const add = async () => {
    const { userId, roleId } = assignmentIds(panel, recordId, chosenId);
    const outcome = await run('add', NEW_ROW, async () => {
      const saved = await api.assignRole(userId, roleId);
      return (current) => withAssignment(panel, current, saved);
    });
    if (outcome === 'ok') {
      setChosenId('');
      setChosenName('');
    }
    setFocusTo(focusAfterAction('add', outcome, chosenId, null));
  };

  const adding = pending.has(NEW_ROW);
  const problem = addProblem(panel, chosenId, rows, mainRoleId);
  const columns = panel === 'role' ? 4 : 3;

  return (
    <>
      <ErrorBanner error={loadError ?? error} />
      <section className={`card ${texts.className}`} aria-labelledby={titleId}>
        <h2 id={titleId} ref={headingRef} tabIndex={-1}>
          {texts.title}
        </h2>
        {props.panel === 'user' && (
          <p className="main-role">
            <span className="hint">Main role</span>{' '}
            {mainRole === null ? (
              'None'
            ) : mainRole.name === undefined ? (
              // Названия нет, если роль лежит в корзине.
              <span className="hint">{mainRole.id}</span>
            ) : (
              <Link to={`/o/${ROLE_OBJECT}/${mainRole.id}`}>{mainRole.name}</Link>
            )}{' '}
            <span className="hint">{MAIN_ROLE_HINT}</span>
          </p>
        )}
        {list === null ? (
          !loadError && <p className="hint">Loading…</p>
        ) : (
          <table className="plain">
            <thead>
              <tr>
                <th>{texts.column}</th>
                {panel === 'role' && <th>Assigned</th>}
                <th>Added by</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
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
                        <Link to={`/o/${texts.rowObject}/${key}`}>{name}</Link>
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
                            id={removeId(key)}
                            aria-label={`Remove ${name}`}
                            disabled={busy}
                            onClick={() => remove(a)}
                            onKeyDown={ignoreKeyRepeat}
                          >
                            Remove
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
                    <legend className="visually-hidden">{panel === 'user' ? 'Add a role' : 'Add a user'}</legend>
                    <LookupInput
                      id={searchId}
                      object={texts.rowObject}
                      value={chosenId}
                      displayName={chosenName}
                      invalid={problem !== null}
                      label={texts.searchLabel}
                      describedBy={problem === null ? undefined : problemId}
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
                    aria-describedby={problem === null ? undefined : problemId}
                    onClick={add}
                    onKeyDown={ignoreKeyRepeat}
                  >
                    {adding ? 'Adding…' : 'Add'}
                  </button>
                </td>
              </tr>
              {problem !== null && (
                <tr>
                  <td colSpan={columns} className="hint" id={problemId}>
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
