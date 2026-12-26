import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import {
  api,
  type FieldAccess,
  type FieldAccessInfo,
  type FieldMeta,
  type FormulaResult,
  type ObjectDescribe,
} from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { FieldProperties, isPropertyError } from '../components/FieldProperties';
import { FieldRemoval } from '../components/FieldRemoval';
import { PicklistEditor } from '../components/PicklistEditor';
import { RoleAccess } from '../components/RoleAccess';
import { useAsync, useFormulaCheck, useUnloadWarning } from '../hooks';
import { accessChanges, alwaysOpenReason } from '../lib/fieldWizard';
import { fieldAbilities, fieldChanges, fieldForm, hasChanges, type FieldForm } from '../lib/schema';
import { formulaInput } from '../lib/formula';
import { rich, t } from '../lib/i18n';
import { fieldTypeLabel } from '../lib/setup';

const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Поля, чей список значений — копия списка валют прайс-листа. */
const CURRENCY_COPIES = new Set(['contracted_price.currency', 'product.cost_currency', 'app_user.currency']);

/** Страница поля: свойства, значения пиклиста, права ролей, удаление (docs/field-wizard.md). */
export function FieldPage() {
  const { object = '', field: name = '' } = useParams();
  const navigate = useNavigate();
  const describe = useAsync((signal) => api.describe(object, signal), [object]);
  const [removing, setRemoving] = useState<string | null>(null);

  if (describe.error) return <ErrorBanner error={describe.error} />;
  if (!describe.data || describe.data.name !== object) return <p className="empty">{t('Loading…')}</p>;
  const data = describe.data;
  const field = data.fields.find((f) => f.name === name);
  if (!field) return <p className="empty">{t('Field not found.')}</p>;

  return (
    <div className="page">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/setup/${object}`}>
            {t('{object}: fields', { object: data.label })}
          </Link>
          <h1>{field.label}</h1>
        </div>
        {fieldAbilities(field).remove && removing !== name && (
          <button type="button" onClick={() => setRemoving(name)}>
            {t('Delete field…')}
          </button>
        )}
      </header>
      {removing === name && (
        <FieldRemoval
          key={name}
          describe={data}
          field={field}
          onDeleted={() => navigate(`/setup/${object}`)}
          onCancel={() => setRemoving(null)}
        />
      )}

      {/* Другое поле — другое состояние форм. */}
      <PropertiesForm key={`properties-${name}`} describe={data} field={field} onSaved={describe.setData} />
      {field.picklist_values &&
        (CURRENCY_COPIES.has(`${object}.${name}`) ? (
          <section className="card">
            <h2>{t('Values')}</h2>
            <p className="hint">
              {rich('These are the currencies of price books: change them in <link>{path}</link>.', {
                path: 'Price Book › Currency', // not-translated: названия объекта и поля
                link: (text) => <Link to="/setup/pricebook/fields/currency">{text}</Link>,
              })}
            </p>
          </section>
        ) : (
          <PicklistEditor key={`values-${name}`} object={object} field={field} onSaved={describe.setData} />
        ))}
      {/* Обязательность открывает поле всем: права перечитываются. */}
      <AccessForm key={`access-${name}-${field.required}`} describe={data} field={field} />
    </div>
  );
}

interface PropertiesProps {
  describe: ObjectDescribe;
  field: FieldMeta;
  onSaved: (describe: ObjectDescribe) => void;
}

function PropertiesForm({ describe, field, onSaved }: PropertiesProps) {
  /** Только правки: свойство, которого не касались, всегда как у поля — и после чужого изменения. */
  const [edits, setEdits] = useState<Partial<FieldForm>>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const form: FieldForm = { ...fieldForm(field), ...edits };
  const { changes, problem } = fieldChanges(field, form);
  const { note } = fieldAbilities(field);
  const changed = problem !== null || hasChanges(changes);
  useUnloadWarning(changed);
  // Проверяется и сохранённая формула: права ролей могли измениться после неё.
  const { checked, failed } = useFormulaCheck(
    describe.name,
    field.formula === null ? null : formulaInput(form, field.type as FormulaResult, field.name),
  );

  const patch = (change: Partial<FieldForm>) => {
    setEdits((current) => ({ ...current, ...change }));
    setSaved(false);
    setError(null);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || !changed) return;
    if (problem) {
      setError(new Error(problem));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      onSaved(await api.updateField(describe.name, field.name, changes));
      setEdits({});
      setSaved(true);
    } catch (e) {
      setError(asError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card">
      <h2>{t('Properties')}</h2>
      <ErrorBanner error={isPropertyError(error) ? null : error} />
      <form onSubmit={save}>
        <fieldset className="fields plain-fieldset" disabled={saving}>
          <div className="field">
            <label htmlFor="field-label">{t('Label')}</label>
            <input id="field-label" value={form.label} required onChange={(e) => patch({ label: e.target.value })} />
          </div>
          <div className="field">
            <div className="label">{t('API name and type')}</div>
            <div>
              <code>{field.name}</code>, {fieldTypeLabel(field)}
            </div>
            <div className="hint">{t('Cannot be changed.')}</div>
          </div>
          <FieldProperties
            field={field}
            fields={describe.fields}
            form={form}
            isNew={false}
            formula={{ object: describe, checked, failed }}
            error={error}
            onChange={patch}
          />
          {note && <p className="hint wide">{note}</p>}
        </fieldset>
        <div className="form-actions">
          <button type="submit" className="primary" disabled={saving || !changed}>
            {saving ? t('Saving…') : t('Save properties')}
          </button>
          {saved && (
            <span className="hint" role="status">
              {t('Saved.')}
            </span>
          )}
        </div>
      </form>
    </section>
  );
}

function AccessForm({ describe, field }: { describe: ObjectDescribe; field: FieldMeta }) {
  const access = useAsync((signal) => api.fieldAccess(describe.name, field.name, signal), [describe.name, field.name]);
  const [edited, setEdited] = useState<Record<string, FieldAccess>>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const info: FieldAccessInfo | null = access.data;
  const changes = info ? accessChanges(info.roles, edited) : {};
  const changed = Object.keys(changes).length > 0;
  useUnloadWarning(changed);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      access.setData(await api.changeFieldAccess(describe.name, field.name, changes));
      setEdited({});
      setSaved(true);
    } catch (e) {
      setError(asError(e));
      // Роль могли удалить, а поле — открыть всем: показываем, что есть сейчас; правки остаются.
      access.reload();
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card">
      <h2>{t('Role access')}</h2>
      <ErrorBanner error={error ?? access.error} />
      {!info && !access.error && <p className="hint">{t('Loading…')}</p>}
      {info?.open && (
        <p className="hint">
          {alwaysOpenReason(describe.name, field.required) ?? t('This field is open to every role that works with the object.')}
        </p>
      )}
      {info && !info.open && (
        <>
          <RoleAccess
            objectLabel={describe.label}
            roles={info.roles}
            level={(role) => edited[role.id] ?? role.access}
            readOnly={field.read_only}
            disabled={saving}
            onChange={(levels) => {
              setEdited((current) => ({ ...current, ...levels }));
              setSaved(false);
            }}
          />
          {info.roles.length > 0 && (
            <div className="form-actions">
              <button type="button" className="primary" disabled={saving || !changed} onClick={save}>
                {saving ? t('Saving…') : t('Save access')}
              </button>
              {saved && (
                <span className="hint" role="status">
                  {t('Saved.')}
                </span>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
