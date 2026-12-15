import { useState } from 'react';

import { api, type Permissions } from '../api';
import { useObjects } from '../App';
import { useAsync } from '../hooks';
import { PERMISSIONS, sharingLabel, togglePermission } from '../lib/access';
import { ErrorBanner } from './ErrorBanner';

type PermissionMap = Record<string, Permissions>;

/** Права роли на объекты: таблица флажков в карточке роли. */
export function RolePermissions({ roleId }: { roleId: string }) {
  const { objects } = useObjects();
  const saved = useAsync((signal) => api.rolePermissions(roleId, signal), [roleId]);
  /** Правки поверх сохранённого; `null` — правок нет. */
  const [draft, setDraft] = useState<PermissionMap | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  if (saved.error) return <ErrorBanner error={saved.error} />;
  if (!saved.data) return null;
  const permissions = draft ?? saved.data;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      saved.setData(await api.replaceRolePermissions(roleId, permissions));
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card role-permissions">
      <h2>Object permissions</h2>
      <ErrorBanner error={error} />
      <table className="plain">
        <thead>
          <tr>
            <th>Object</th>
            {PERMISSIONS.map((p) => (
              <th key={p.key} className="check">
                {p.label}
              </th>
            ))}
            <th>Records of other users</th>
          </tr>
        </thead>
        <tbody>
          {objects.map((object) => {
            const row = permissions[object.name];
            // Пользователи и роли: права на них не настраиваются.
            if (!row) return null;
            return (
              <tr key={object.name}>
                <td>{object.label}</td>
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
                            setDraft({ ...permissions, [object.name]: togglePermission(row, key, e.target.checked) })
                          }
                        />
                      )}
                    </td>
                  );
                })}
                <td className="hint">{sharingLabel(object)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="hint">
        “View all” and “Modify all” cover records of other users whatever the last column says. Managers have the owner's access to records of their subordinates. Details of
        another object follow their master record. Changes apply to everyone with this role at once.
      </p>
      {draft && (
        <div className="form-actions">
          <button type="button" className="primary" disabled={saving} onClick={save}>
            {saving ? 'Saving…' : 'Save permissions'}
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              setDraft(null);
              setError(null);
            }}
          >
            Cancel
          </button>
        </div>
      )}
    </section>
  );
}
