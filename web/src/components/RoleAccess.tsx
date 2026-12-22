import type { FieldAccess, FieldRole } from '../api';

const LEVELS: { value: FieldAccess; label: string }[] = [
  { value: 'none', label: 'Hidden' },
  { value: 'read', label: 'Read' },
  { value: 'edit', label: 'Read and edit' },
];

interface Props {
  objectLabel: string;
  roles: readonly FieldRole[];
  level: (role: FieldRole) => FieldAccess;
  /** Значение поля вычисляется: выше чтения не бывает. */
  readOnly: boolean;
  disabled?: boolean;
  onChange: (levels: Record<string, FieldAccess>) => void;
}

/** Что каждой роли видно и доступно в поле: строка — роль, колонка — уровень. */
export function RoleAccess({ objectLabel, roles, level, readOnly, disabled, onChange }: Props) {
  if (roles.length === 0) {
    return <p className="hint">No role can read {objectLabel} records yet, so only administrators will see the field.</p>;
  }
  const levels = LEVELS.filter((l) => !readOnly || l.value !== 'edit');
  // Право на правку поля роли, которая записей не меняет, ничего не даёт; уже выданное видно.
  const allowed = (role: FieldRole, value: FieldAccess) => value !== 'edit' || role.edit || level(role) === 'edit';
  const setAll = (value: FieldAccess) =>
    onChange(Object.fromEntries(roles.map((r) => [r.id, allowed(r, value) ? value : 'read'])));
  return (
    <fieldset className="role-access" disabled={disabled}>
      <legend className="visually-hidden">Role access</legend>
      <table className="plain">
        <thead>
          <tr>
            <th scope="col">Role</th>
            {levels.map((l) => (
              <th scope="col" key={l.value}>
                {l.label}{' '}
                {roles.length > 1 && (
                  <button type="button" className="link" aria-label={`${l.label} for all roles`} onClick={() => setAll(l.value)}>
                    all
                  </button>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {roles.map((role) => (
            <tr key={role.id}>
              <th scope="row">{role.name}</th>
              {levels.map((l) => (
                <td key={l.value}>
                  <input
                    type="radio"
                    name={`access-${role.id}`}
                    aria-label={`${role.name}: ${l.label}`}
                    checked={level(role) === l.value}
                    disabled={!allowed(role, l.value)}
                    onChange={() => onChange({ [role.id]: l.value })}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="hint">
        {!readOnly && roles.some((r) => !r.edit) && `Roles that cannot change ${objectLabel} records can only read the field. `}
        Roles that cannot read {objectLabel} records are not listed. Administrators see and change every field.
      </p>
    </fieldset>
  );
}
