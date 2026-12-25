import { useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import { api, ApiError, type FieldRole, type FormulaResult, type ObjectDescribe, type RollupFunction, type SavedLayout } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { FieldProperties, isPropertyError } from '../components/FieldProperties';
import { RoleAccess } from '../components/RoleAccess';
import { Reveals } from '../components/FormulaEditor';
import { useAsync, useFormulaCheck, useUnloadWarning, type FormulaCheck } from '../hooks';
import {
  FORMULA_RESULTS,
  NEW_FIELD_TYPES,
  STEPS,
  apiName,
  detailsProblem,
  draftAccess,
  draftMeta,
  draftOpenReason,
  isCalculated,
  isPicklist,
  newDraft,
  newFieldBody,
  reachableStep,
  stepOfError,
  withType,
  type FieldDraft,
} from '../lib/fieldWizard';
import { rollupSourceFields } from '../lib/fields';
import { formulaInput } from '../lib/formula';
import { pageSections } from '../lib/page';

const ROLLUP_FUNCTIONS: { value: RollupFunction; label: string }[] = [
  { value: 'count', label: 'Count' },
  { value: 'sum', label: 'Sum' },
  { value: 'min', label: 'Min' },
  { value: 'max', label: 'Max' },
];

/** Мастер нового поля: тип → свойства → права ролей → форма записи (docs/field-wizard.md). */
export function NewFieldPage() {
  const { object = '' } = useParams();
  const loaded = useAsync(
    async (signal) => {
      const [describe, layout] = await Promise.all([api.describe(object, signal), api.getLayout(object, signal)]);
      return { describe, layout };
    },
    [object],
  );
  const roles = useAsync((signal) => api.listObjectRoles(object, signal), [object]);
  // Роли перечитывают посреди мастера: сбой не должен уносить черновик, поэтому прежние остаются.
  const [known, setKnown] = useState<FieldRole[] | null>(null);
  if (roles.data && roles.data !== known) setKnown(roles.data);

  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!known && roles.error) return <ErrorBanner error={roles.error} />;
  if (!loaded.data || !known || loaded.data.describe.name !== object) return <p className="empty">Loading…</p>;
  return (
    <Wizard
      // Другой объект — другой черновик.
      key={object}
      describe={loaded.data.describe}
      layout={loaded.data.layout}
      roles={known}
      rolesError={roles.error}
      onRolesOutdated={roles.reload}
    />
  );
}

interface WizardProps {
  describe: ObjectDescribe;
  /** Настроенная форма записи; `null` — стандартная. */
  layout: SavedLayout | null;
  roles: FieldRole[];
  /** Перечитать роли не удалось. */
  rolesError: Error | null;
  onRolesOutdated: () => void;
}

function Wizard({ describe, layout, roles, rolesError, onRolesOutdated }: WizardProps) {
  const navigate = useNavigate();
  const [draft, setDraft] = useState<FieldDraft>(newDraft);
  const [step, setStep] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const shown = useRef(step);
  const last = STEPS.length - 1;
  const reachable = reachableStep(draft, describe);
  useUnloadWarning(draft.type !== null);
  const formula = useFormulaCheck(
    describe.name,
    draft.type === 'formula' ? formulaInput(draft.form, draft.formulaResult, null) : null,
  );
  const [checking, setChecking] = useState(false);
  /** Дальше шага с формулой — только с проверенной: на шаге прав стоит предупреждение из проверки. */
  const unchecked = draft.type === 'formula' && (!formula.checked || formula.checked.error !== null);

  // Новый шаг начинается с заголовка: иначе фокус остался бы на кнопке под ним.
  useLayoutEffect(() => {
    if (shown.current !== step) heading.current?.focus();
    shown.current = step;
  }, [step]);

  const patch = (change: Partial<FieldDraft>) => {
    setDraft((current) => ({ ...current, ...change }));
    setError(null);
  };

  const go = (next: number) => {
    setError(null);
    setStep(next);
  };

  const create = async () => {
    setSaving(true);
    try {
      await api.createField(describe.name, newFieldBody(draft, describe.name, roles));
      navigate(`/setup/${describe.name}`);
    } catch (e) {
      setSaving(false);
      setError(e instanceof Error ? e : new Error(String(e)));
      // Отказ в самом поле — на шаг, где это правят; сбой связи шага не меняет.
      if (e instanceof ApiError && e.status >= 400 && e.status < 500) {
        setStep(stepOfError(e.field));
        if (e.field === 'access') onRolesOutdated();
      }
    }
  };

  const next = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || checking) return;
    if (step === 0 && draft.type === null) return setError(new Error('Choose a type.'));
    const problem = step === 0 ? null : detailsProblem(draft, describe);
    if (problem) {
      setStep(1);
      return setError(new Error(problem));
    }
    // Ошибку в формуле показать здесь, а не после остальных шагов.
    if (step === 1 && draft.type === 'formula' && !formula.checked) {
      setChecking(true);
      const { error: refused, current } = await formula.run();
      setChecking(false);
      // Отказ виден под формулой; изменённую за это время проверит следующее нажатие.
      if (refused || !current) return;
    } else if (step === 1 && formula.checked?.error) return;
    if (step === last) void create();
    else go(step + 1);
  };

  const typeLabel = NEW_FIELD_TYPES.find((t) => t.value === draft.type)?.label;
  return (
    <div className="page">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/setup/${describe.name}`}>
            {describe.label}: fields
          </Link>
          <h1>New field</h1>
        </div>
      </header>
      <nav aria-label="Steps">
        <ol className="wizard-steps">
          {STEPS.map((title, index) => (
            <li key={title}>
              <button
                type="button"
                aria-current={index === step ? 'step' : undefined}
                disabled={saving || checking || index > reachable || (index > 1 && unchecked)}
                onClick={() => go(index)}
              >
                {index + 1}. {title}
              </button>
            </li>
          ))}
        </ol>
      </nav>
      <form className="card" onSubmit={next} noValidate>
        <h2 ref={heading} tabIndex={-1}>
          {STEPS[step]}
          {step > 0 && typeLabel ? `: ${typeLabel}` : ''}
        </h2>
        <ErrorBanner error={step === 1 && isPropertyError(error) ? null : error} />
        {step === 2 && <ErrorBanner error={rolesError} />}
        {step === 0 && (
          <fieldset className="field-types">
            <legend className="visually-hidden">Type</legend>
            {NEW_FIELD_TYPES.map((t) => (
              <label key={t.value}>
                <input
                  type="radio"
                  name="field-type"
                  value={t.value}
                  aria-label={t.label}
                  aria-describedby={`type-hint-${t.value}`}
                  checked={draft.type === t.value}
                  onChange={() => patch(withType(draft, t.value))}
                />
                <span>{t.label}</span>
                <span className="hint" id={`type-hint-${t.value}`}>
                  {t.hint}
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {step === 1 && <Details draft={draft} describe={describe} error={error} checked={formula.checked} failed={formula.failed} onChange={patch} />}
        {step === 2 && <Reveals reveals={formula.checked?.reveals ?? []} object={describe.name} />}
        {step === 2 && <Access draft={draft} describe={describe} roles={roles} onChange={patch} />}
        {step === 3 && <Placement draft={draft} describe={describe} layout={layout} onChange={patch} />}
        <div className="form-actions">
          {step > 0 && (
            <button type="button" disabled={saving || checking} onClick={() => go(step - 1)}>
              Back
            </button>
          )}
          <button type="submit" className="primary" disabled={saving || checking}>
            {checking ? 'Checking…' : step < last ? 'Next' : saving ? 'Creating…' : 'Create field'}
          </button>
          <Link className="button" to={`/setup/${describe.name}`}>
            Cancel
          </Link>
        </div>
      </form>
    </div>
  );
}

interface StepProps {
  draft: FieldDraft;
  describe: ObjectDescribe;
  onChange: (change: Partial<FieldDraft>) => void;
}

function Details({
  draft,
  describe,
  error,
  checked,
  failed,
  onChange,
}: StepProps & { error: Error | null; checked: FormulaCheck | null; failed: Error | null }) {
  const { objects } = useObjects();
  const { type } = draft;
  const link = type === 'lookup' || type === 'masterdetail';
  return (
    <div className="fields">
      <div className="field">
        <label htmlFor="field-label">Label</label>
        <input
          id="field-label"
          value={draft.form.label}
          onChange={(e) => onChange({ form: { ...draft.form, label: e.target.value } })}
        />
      </div>
      <div className="field">
        <label htmlFor="field-name">API name</label>
        <input id="field-name" value={apiName(draft)} onChange={(e) => onChange({ name: e.target.value })} />
        <div className="hint">Used by the API, triggers and imports. Cannot be changed later.</div>
      </div>
      {link && (
        <div className="field">
          <label htmlFor="field-references">{type === 'masterdetail' ? 'Master object' : 'Related object'}</label>
          <select
            id="field-references"
            value={draft.references}
            onChange={(e) => onChange({ references: e.target.value })}
          >
            <option value="">— Select —</option>
            {/* Объект не бывает главным для самого себя. */}
            {objects
              .filter((o) => type !== 'masterdetail' || o.name !== describe.name)
              .map((o) => (
                <option key={o.name} value={o.name}>
                  {o.label}
                </option>
              ))}
          </select>
        </div>
      )}
      {type === 'masterdetail' && (
        <p className="hint wide">
          Always required and cannot be changed after a record is created. Deleting the master record deletes its detail
          records too. Can only be added while the object has no records, the recycle bin included.
        </p>
      )}
      {type === 'rollup' && <Rollup draft={draft} describe={describe} onChange={onChange} />}
      {type === 'formula' && (
        <div className="field">
          <label htmlFor="formula-result">Result type</label>
          <select
            id="formula-result"
            value={draft.formulaResult}
            onChange={(e) => onChange({ formulaResult: e.target.value as FormulaResult })}
          >
            {FORMULA_RESULTS.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
          <div className="hint">What the formula gives. Cannot be changed later.</div>
        </div>
      )}
      {isPicklist(type) && (
        <div className="field wide">
          <label htmlFor="field-values">Values, one per line</label>
          <textarea
            id="field-values"
            rows={8}
            value={draft.values}
            onChange={(e) => onChange({ values: e.target.value })}
          />
          <label htmlFor="field-first-default">
            <input
              id="field-first-default"
              type="checkbox"
              checked={draft.firstIsDefault}
              onChange={(e) => onChange({ firstIsDefault: e.target.checked })}
            />{' '}
            Use the first value as the default
          </label>
          <div className="hint">Labels, the order and inactive values are set on the page of the field.</div>
        </div>
      )}
      <FieldProperties
        field={draftMeta(draft)}
        fields={describe.fields}
        form={draft.form}
        isNew
        formula={{ object: describe, checked, failed }}
        error={error}
        onChange={(change) => onChange({ form: { ...draft.form, ...change } })}
      />
    </div>
  );
}

function Rollup({ draft, describe, onChange }: StepProps) {
  const { objects } = useObjects();
  const { rollupFunction } = draft;
  const source = draft.rollupSource.split('.')[0] ?? '';
  const child = useAsync(
    (signal) => (source ? api.describe(source, signal) : Promise.resolve(null)),
    [source],
  );
  const summarizable = child.data && child.data.name === source ? rollupSourceFields(child.data, rollupFunction) : [];
  const objectLabel = (name: string) => objects.find((o) => o.name === name)?.label ?? name;
  /** Итог сумм — сумма: признак «Money» следует за выбранным полем, снять его можно. */
  const withField = (name: string): Partial<FieldDraft> => ({
    rollupField: name,
    form: { ...draft.form, money: summarizable.some((f) => f.name === name && f.money) },
  });
  return (
    <>
      <div className="field">
        <label htmlFor="rollup-source">Summarized object</label>
        <select
          id="rollup-source"
          value={draft.rollupSource}
          onChange={(e) => onChange({ rollupSource: e.target.value, ...withField('') })}
        >
          <option value="">— Select —</option>
          {describe.child_relationships.map((r) => (
            <option key={`${r.object}.${r.field}`} value={`${r.object}.${r.field}`}>
              {objectLabel(r.object)} ({r.field})
            </option>
          ))}
        </select>
        {describe.child_relationships.length === 0 && (
          <div className="hint">
            No object refers to {describe.label} yet. Add a lookup or master-detail field pointing here to the object
            whose records you want to summarize.
          </div>
        )}
      </div>
      <div className="field">
        <label htmlFor="rollup-function">Function</label>
        <select
          id="rollup-function"
          value={rollupFunction}
          onChange={(e) => onChange({ rollupFunction: e.target.value as RollupFunction, ...withField('') })}
        >
          {ROLLUP_FUNCTIONS.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </select>
      </div>
      {rollupFunction !== 'count' && (
        <div className="field">
          <label htmlFor="rollup-field">Field to summarize</label>
          <select id="rollup-field" value={draft.rollupField} onChange={(e) => onChange(withField(e.target.value))}>
            <option value="">— Select —</option>
            {summarizable.map((f) => (
              <option key={f.name} value={f.name}>
                {f.label}
              </option>
            ))}
          </select>
          <div className="hint">
            {rollupFunction === 'sum' ? 'Integer and decimal fields.' : 'Integer, decimal, date and date-time fields.'}
          </div>
          <ErrorBanner error={child.error} />
        </div>
      )}
      <p className="hint wide">
        Calculated from the related records that are not in the recycle bin and kept up to date automatically. The field
        is read-only.
      </p>
    </>
  );
}

function Access({ draft, describe, roles, onChange }: StepProps & { roles: FieldRole[] }) {
  const reason = draftOpenReason(draft, describe.name);
  if (reason) return <p className="hint">{reason}</p>;
  return (
    <RoleAccess
      objectLabel={describe.label}
      roles={roles}
      level={(role) => draftAccess(draft, role)}
      readOnly={isCalculated(draft.type)}
      onChange={(levels) => onChange({ access: { ...draft.access, ...levels } })}
    />
  );
}

function Placement({ draft, describe, layout, onChange }: StepProps & { layout: SavedLayout | null }) {
  if (!layout) {
    return (
      <p className="hint">
        {describe.label} uses the standard record form: it shows every field, so the new one appears at the end of
        Details.
      </p>
    );
  }
  const [section] = pageSections(layout.page);
  if (!section) {
    return (
      <p className="hint">
        The record form has no section to put the field in. Add one in the form editor, then place the field there.
      </p>
    );
  }
  return (
    <div className="field">
      <label htmlFor="field-on-form">
        <input
          id="field-on-form"
          type="checkbox"
          checked={draft.onForm}
          onChange={(e) => onChange({ onForm: e.target.checked })}
        />{' '}
        Add to the record form
      </label>
      <div className="hint">
        The field goes to the end of the first section{section.label ? `, “${section.label}”` : ''}. Move it in the form
        editor.
      </div>
    </div>
  );
}
