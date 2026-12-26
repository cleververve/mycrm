import { Fragment, useId, useState } from 'react';

import { api, type UserRights as Rights } from '../api';
import { useObjects } from '../App';
import { useAsync } from '../hooks';
import { PERMISSIONS } from '../lib/access';
import { t } from '../lib/i18n';
import {
  ADMIN_RIGHTS,
  FIELD_RIGHTS,
  NO_ROLES,
  NO_RIGHTS,
  OPEN_FIELDS_HINT,
  RIGHTS_HINT,
  givenBy,
  objectsWithRights,
} from '../lib/userRights';
import { ErrorBanner } from './ErrorBanner';

interface Props {
  userId: string;
  /** Растёт, когда перечень ролей пользователя изменили на этой же карточке: обзор перечитывается. */
  version: number;
}

/**
 * Обзор итоговых прав пользователя для администратора (docs/user-roles.md, MC-19) — только чтение:
 * что дают все роли вместе и какая роль дала каждое право. Меняют права на карточке роли.
 */
export function UserRights({ userId, version }: Props) {
  const { objects } = useObjects();
  const { data: rights, error } = useAsync((signal) => api.userRights(userId, signal), [userId, version]);
  /** Объекты, чьи поля раскрыты. */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const idBase = useId();

  const toggle = (object: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(object)) next.add(object);
      return next;
    });

  const table = (loaded: Rights) => {
    const shown = objectsWithRights(objects, loaded);
    if (shown.length === 0) return <p className="hint">{loaded.roles.length === 0 ? NO_ROLES : NO_RIGHTS}</p>;
    return (
      <>
        <table className="plain">
          <thead>
            <tr>
              <th>{t('Object')}</th>
              {PERMISSIONS.map((p) => (
                <th key={p.key}>{p.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((object) => {
              const open = expanded.has(object.name);
              const fieldsId = `${idBase}-${object.name}`;
              return (
                <Fragment key={object.name}>
                  <tr>
                    <td>
                      {object.label}{' '}
                      <button
                        type="button"
                        className="link"
                        aria-label={t('{object} fields', { object: object.label })}
                        aria-expanded={open}
                        aria-controls={open ? fieldsId : undefined}
                        onClick={() => toggle(object.name)}
                      >
                        {t('Fields')}
                      </button>
                    </td>
                    {PERMISSIONS.map(({ key }) => {
                      // Строки видны вместе с главной записью: «все записи» здесь ничего не меняет.
                      const follows = object.sharing === 'master' && (key === 'view_all' || key === 'modify_all');
                      return <td key={key}>{!follows && <GivenBy rights={loaded} roles={loaded.objects[object.name]?.[key] ?? []} />}</td>;
                    })}
                  </tr>
                  {open && (
                    <tr className="rights-fields-row">
                      <td id={fieldsId} colSpan={PERMISSIONS.length + 1}>
                        <FieldRights userId={userId} object={object.name} rights={loaded} version={version} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        <p className="hint">{RIGHTS_HINT}</p>
      </>
    );
  };

  return (
    <section className="card user-rights" aria-labelledby={`${idBase}-title`}>
      <h2 id={`${idBase}-title`}>{t('Effective permissions')}</h2>
      <ErrorBanner error={error} />
      {rights === null ? (
        !error && <p className="hint">{t('Loading…')}</p>
      ) : rights.is_admin ? (
        <p className="hint">{ADMIN_RIGHTS}</p>
      ) : (
        table(rights)
      )}
    </section>
  );
}

/** Роли, которые дали право, по названиям; никто не дал — прочерк. */
function GivenBy({ rights, roles }: { rights: Rights; roles: readonly string[] }) {
  const names = givenBy(rights, roles);
  return names === '' ? (
    <span className="hint">
      <span aria-hidden="true">—</span>
      <span className="visually-hidden">{t('No')}</span>
    </span>
  ) : (
    <>{names}</>
  );
}

/** Права на поля одного объекта; грузятся, когда строку раскрыли. */
function FieldRights({ userId, object, rights, version }: { userId: string; object: string; rights: Rights; version: number }) {
  const { data: fields, error } = useAsync((signal) => api.userFieldRights(userId, object, signal), [userId, object, version]);
  if (error) return <ErrorBanner error={error} />;
  if (fields === null) return <p className="hint">{t('Loading…')}</p>;
  return (
    <>
      {fields.length > 0 && (
        <table className="plain">
          <thead>
            <tr>
              <th>{t('Field')}</th>
              {FIELD_RIGHTS.map((r) => (
                <th key={r.key}>{r.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {fields.map((field) => (
              <tr key={field.name}>
                <td>{field.label}</td>
                {FIELD_RIGHTS.map(({ key }) => (
                  <td key={key}>
                    {key !== 'read' && field.read_only ? (
                      <span className="hint">{t('read-only for everyone')}</span>
                    ) : (
                      <GivenBy rights={rights} roles={field[key]} />
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="hint">{OPEN_FIELDS_HINT}</p>
    </>
  );
}
