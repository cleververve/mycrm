import { Fragment, useId, useRef, useState } from 'react';

import { api, ApiError, type ObjectInfo, type RoleField, type RolePermissions as RoleRights } from '../api';
import { useObjects } from '../App';
import { useAsync } from '../hooks';
import {
  PERMISSIONS,
  columnState,
  fieldChecked,
  fieldEditHint,
  openFields,
  rebaseRights,
  rightsChanged,
  rolePermissionsInput,
  sharingLabel,
  togglePermission,
  withAllFields,
  withFieldAccess,
  type FieldColumn,
} from '../lib/access';
import { t } from '../lib/i18n';
import { ErrorBanner } from './ErrorBanner';
import { useUnsaved } from './LeaveGuard';

const FIELD_COLUMNS: { key: FieldColumn; label: string }[] = [
  { key: 'read', label: t('Read') },
  { key: 'edit', label: t('Edit') },
];

const OUTDATED = new Set(['unknown_field', 'validation_failed', 'not_found']);

/**
 * Сохранение отказало из-за того, что изменилось после загрузки карточки: поле удалили или сделали
 * всегда открытым, объект удалили, у роли отняли право, без которого новое не бывает. Сервер
 * называет поле или объект (`field`); у отказа о самой роли его нет.
 */
const cardOutdated = (error: Error) => error instanceof ApiError && OUTDATED.has(error.code) && error.field !== null;

/** Права роли на объекты и их поля: таблица флажков в карточке роли. */
export function RolePermissions({ roleId }: { roleId: string }) {
  const { objects } = useObjects();
  const saved = useAsync((signal) => api.rolePermissions(roleId, signal), [roleId]);
  /** Правки поверх сохранённого; `null` — правок нет. */
  const [draft, setDraft] = useState<RoleRights | null>(null);
  /** Объекты, чьи поля раскрыты. */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const idBase = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const changed = saved.data !== null && draft !== null && rightsChanged(saved.data, draft);
  useUnsaved(t('the permissions'), changed);

  if (saved.error) return <ErrorBanner error={saved.error} />;
  if (!saved.data) return null;
  const rights = draft ?? saved.data;
  const { permissions } = rights;
  const fieldsOf = (object: string) => rights.fields?.[object] ?? [];

  const loaded = saved.data;
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      // Уходит только изменённое: чужие правки, сделанные после загрузки, сервер не тронет.
      saved.setData(await api.changeRolePermissions(roleId, rolePermissionsInput(loaded, rights)));
      setDraft(null);
      // Кнопки сохранения исчезнут: фокус — в карточку, а не на `body`.
      heading.current?.focus();
    } catch (e) {
      const failure = e instanceof Error ? e : new Error(String(e));
      setError(failure);
      if (!cardOutdated(failure)) return;
      // Права карточки устарели: перечитать их и перенести на них правки администратора.
      try {
        const fresh = await api.rolePermissions(roleId);
        const rebased = rebaseRights(fresh, loaded, rights);
        const left = rightsChanged(fresh, rebased);
        saved.setData(fresh);
        setDraft(left ? rebased : null);
        // Правок не осталось, кнопка сохранения исчезнет: фокус — в карточку, а не на `body`.
        if (!left) heading.current?.focus();
        setError(
          new Error(
            `${failure.message}\n` +
              (left
                ? t('The permissions have changed since this card was opened. They are reloaded with your changes kept: save again.')
                : t('The permissions have changed since this card was opened. They are reloaded and none of your changes is left to save.')),
          ),
        );
      } catch {
        // Перечитать не вышло: остаётся отказ сохранения и правка как была.
      }
    } finally {
      setSaving(false);
    }
  };

  const setFields = (object: string, fields: RoleField[]) =>
    setDraft({ ...rights, fields: { ...rights.fields, [object]: fields } });
  const toggleExpanded = (object: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(object)) next.add(object);
      return next;
    });

  const fieldTable = (object: ObjectInfo, fields: RoleField[], editHint: string | null) => (
    <>
      <table className="plain role-fields">
        <thead>
          <tr>
            <th>{t('Field')}</th>
            <th>{t('API name')}</th>
            {FIELD_COLUMNS.map(({ key, label }) => {
              const state = columnState(fields, key);
              return (
                <th key={key} className="check">
                  <label>
                    <input
                      type="checkbox"
                      aria-label={t('{object}: {right} for all fields', { object: object.label, right: label })}
                      checked={state === 'all'}
                      ref={(input) => {
                        if (input) input.indeterminate = state === 'some';
                      }}
                      disabled={saving || state === null}
                      onChange={(e) => setFields(object.name, withAllFields(fields, key, e.target.checked))}
                    />{' '}
                    {label}
                  </label>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {fields.map((field) => (
            <tr key={field.name}>
              <td>{field.label}</td>
              <td>
                <code>{field.name}</code>
              </td>
              {FIELD_COLUMNS.map(({ key, label }) => (
                <td key={key} className="check">
                  <input
                    type="checkbox"
                    aria-label={`${object.label} › ${field.label}: ${label}`}
                    checked={fieldChecked(field, key)}
                    // Поле, которое по природе только для чтения, не меняет никто.
                    disabled={saving || (key === 'edit' && field.read_only)}
                    title={key === 'edit' && field.read_only ? t('This field is read-only for everyone') : undefined}
                    onChange={(e) => setFields(object.name, withFieldAccess(fields, field.name, key, e.target.checked))}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {editHint !== null && <p className="hint">{editHint}</p>}
      <p className="hint">{t('Name, required, master-detail, owner and system fields are always available.')}</p>
    </>
  );

  return (
    <section className="card role-permissions">
      <h2 ref={heading} tabIndex={-1}>
        {t('Object permissions')}
      </h2>
      <ErrorBanner error={error} />
      <table className="plain">
        <thead>
          <tr>
            <th>{t('Object')}</th>
            {PERMISSIONS.map((p) => (
              <th key={p.key} className="check">
                {p.label}
              </th>
            ))}
            <th>{t('Records of other users')}</th>
          </tr>
        </thead>
        <tbody>
          {objects.map((object) => {
            const row = permissions[object.name];
            // Пользователи и роли: права на них не настраиваются.
            if (!row) return null;
            const fields = fieldsOf(object.name);
            // Поля настраиваются у объекта, который роль читает; настройки остальных хранятся, но не действуют.
            const configurable = row.read && fields.length > 0;
            const open = configurable && expanded.has(object.name);
            const fieldsId = `${idBase}-${object.name}-fields`;
            const { open: opened, total } = openFields(fields);
            return (
              <Fragment key={object.name}>
                <tr>
                  <td>
                    {object.label}
                    {configurable && (
                      <>
                        {' '}
                        <button
                          type="button"
                          className="link"
                          aria-label={t('{object} fields: {opened} of {total} open', { object: object.label, opened, total })}
                          aria-expanded={open}
                          aria-controls={open ? fieldsId : undefined}
                          onClick={() => toggleExpanded(object.name)}
                        >
                          {t('Fields ({opened} of {total} open)', { opened, total })}
                        </button>
                      </>
                    )}
                  </td>
                  {PERMISSIONS.map(({ key, label }) => {
                    // Строки видны вместе с главной записью: «все записи» здесь ничего не меняет.
                    const follows = object.sharing === 'master' && (key === 'view_all' || key === 'modify_all');
                    return (
                      <td key={key} className="check">
                        {!follows && (
                          <input
                            type="checkbox"
                            aria-label={`${object.label}: ${label}`}
                            checked={row[key]}
                            disabled={saving}
                            onChange={(e) =>
                              setDraft({
                                ...rights,
                                permissions: { ...permissions, [object.name]: togglePermission(row, key, e.target.checked) },
                              })
                            }
                          />
                        )}
                      </td>
                    );
                  })}
                  <td className="hint">{sharingLabel(object)}</td>
                </tr>
                {open && (
                  <tr className="role-fields-row">
                    <td id={fieldsId} colSpan={PERMISSIONS.length + 2}>
                      {fieldTable(object, fields, fieldEditHint(row, object.label))}
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      <p className="hint">
        {t('“View all” and “Modify all” cover records of other users whatever the last column says, except records visible to their owner only. Managers have the owner\'s access to records of their subordinates unless the object leaves managers out. Details of another object follow their master record. Changes apply to everyone with this role at once.')}
      </p>
      {(changed || error) && (
        <div className="form-actions">
          {changed && (
            <button type="button" className="primary" disabled={saving} onClick={save}>
              {saving ? t('Saving…') : t('Save permissions')}
            </button>
          )}
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              setDraft(null);
              setError(null);
            }}
          >
            {changed ? t('Cancel') : t('Dismiss')}
          </button>
        </div>
      )}
    </section>
  );
}
