import type { FieldAccess, FieldRole } from '../api';
import { t } from '../lib/i18n';

const LEVELS: { value: FieldAccess; label: string }[] = [
  { value: 'none', label: t('Hidden') },
  { value: 'read', label: t('Read') },
  { value: 'edit', label: t('Read and edit') },
];

/** Имя кнопки «all» целой фразой на каждый уровень. */
const FOR_ALL: Record<FieldAccess, () => string> = {
  none: () => t('Hidden for all roles'),
  read: () => t('Read for all roles'),
  edit: () => t('Read and edit for all roles'),
};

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
    return <p className="hint">{t('No role can read {object} records yet, so only administrators will see the field.', { object: objectLabel })}</p>;
  }
  const levels = LEVELS.filter((l) => !readOnly || l.value !== 'edit');
  // Право на правку поля роли, которая записей не меняет, ничего не даёт; уже выданное видно.
  const allowed = (role: FieldRole, value: FieldAccess) => value !== 'edit' || role.edit || level(role) === 'edit';
  const setAll = (value: FieldAccess) =>
    onChange(Object.fromEntries(roles.map((r) => [r.id, allowed(r, value) ? value : 'read'])));
  return (
    <fieldset className="role-access" disabled={disabled}>
      <legend className="visually-hidden">{t('Role access')}</legend>
      <table className="plain">
        <thead>
          <tr>
            <th scope="col">{t('Role')}</th>
            {levels.map((l) => (
              <th scope="col" key={l.value}>
                {l.label}{' '}
                {roles.length > 1 && (
                  <button type="button" className="link" aria-label={FOR_ALL[l.value]()} onClick={() => setAll(l.value)}>
                    {t('all')}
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
        {!readOnly && roles.some((r) => !r.edit) && `${t('Roles that cannot change {object} records can only read the field.', { object: objectLabel })} `}
        {t('Roles that cannot read {object} records are not listed. Administrators see and change every field.', { object: objectLabel })}
      </p>
    </fieldset>
  );
}
