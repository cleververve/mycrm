import { useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import {
  api,
  ApiError,
  type FieldMeta,
  type NameMap,
  type ObjectDescribe,
  type ValidationRule,
  type ValidationRuleInput,
} from '../api';
import { useObjects } from '../App';
import { ConditionsEditor } from '../components/ConditionsEditor';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync, useUnloadWarning } from '../hooks';
import { filterRecordIds } from '../lib/filters';
import { t } from '../lib/i18n';
import { relatedObjects } from '../lib/relatedFields';
import { NEW_RULE, errorFields, isRuleChanged, newRule, ruleFields, ruleOperatorsOf } from '../lib/rules';

const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Правило проверки объекта: условие ошибки, сообщение и где его показать. */
export function RulePage() {
  const { object = '', id = NEW_RULE } = useParams();
  const navigate = useNavigate();
  const { objects } = useObjects();
  const loaded = useAsync(
    async (signal) => {
      const [describe, rules] = await Promise.all([api.describe(object, signal), api.listRules(object, signal)]);
      const related = await Promise.all(relatedObjects(describe, objects).map((name) => api.describe(name, signal)));
      const fields = ruleFields(describe, objects, related);
      const rule = rules.find((r) => r.id === id) ?? null;
      const names = rule ? await api.names(filterRecordIds(rule.condition, fields), signal) : {};
      return { describe, rules, fields, names };
    },
    [object, objects, id],
  );

  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data || loaded.data.describe.name !== object) return <p className="empty">{t('Loading…')}</p>;
  const { describe, rules, fields, names } = loaded.data;
  const rule = rules.find((r) => r.id === id) ?? null;
  if (!rule && id !== NEW_RULE) return <p className="empty">{t('Validation rule not found.')}</p>;

  return (
    <RuleForm
      // Другое правило — другое состояние формы и редактора условий.
      key={id}
      describe={describe}
      fields={fields}
      names={names}
      saved={rule}
      onSaved={(next) => {
        loaded.setData({ ...loaded.data!, rules: [...rules.filter((r) => r.id !== next.id), next] });
        if (!rule) navigate(`/setup/${object}/rules/${next.id}`, { replace: true });
      }}
      onDeleted={() => navigate(`/setup/${object}`)}
    />
  );
}

interface FormProps {
  describe: ObjectDescribe;
  /** Поля для условий: сама запись, её поля и поля связанных записей. */
  fields: FieldMeta[];
  names: NameMap;
  /** Сохранённое правило; `null` — новое. */
  saved: ValidationRule | null;
  onSaved: (rule: ValidationRule) => void;
  onDeleted: () => void;
}

function RuleForm({ describe, fields, names: loadedNames, saved, onSaved, onDeleted }: FormProps) {
  const [draft, setDraft] = useState<ValidationRuleInput>(() => saved ?? newRule());
  const [names, setNames] = useState(loadedNames);
  /** Номер условия, где поле выбрано, а годного значения нет. */
  const [unfinished, setUnfinished] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const operators = useMemo(() => ruleOperatorsOf(describe), [describe]);
  const changed = isRuleChanged(draft, saved) || unfinished !== null;
  const fieldError = error instanceof ApiError ? error.field : null;

  // Закрытие вкладки не должно молча терять несохранённое правило.
  useUnloadWarning(changed);

  const patch = (change: Partial<ValidationRuleInput>) => setDraft((current) => ({ ...current, ...change }));

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(asError(e));
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      if (unfinished !== null) throw new Error(t('Condition {number} has no usable value: finish it or remove it.', { number: unfinished }));
      const body: ValidationRuleInput = {
        label: draft.label.trim(),
        active: draft.active,
        description: draft.description.trim(),
        condition: draft.condition,
        message: draft.message.trim(),
        error_field: draft.error_field,
      };
      const next = saved
        ? await api.replaceRule(describe.name, saved.id, body)
        : await api.createRule(describe.name, body);
      setDraft(next);
      onSaved(next);
    });

  const remove = () =>
    run(async () => {
      if (!saved) return;
      await api.deleteRule(describe.name, saved.id);
      onDeleted();
    });

  return (
    <div className="page">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/setup/${describe.name}`}>
            {t('{object}: validation rules', { object: describe.label })}
          </Link>
          <h1>{saved ? saved.label : t('New validation rule')}</h1>
        </div>
        {saved && !confirmingDelete && (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            {t('Delete…')}
          </button>
        )}
        {confirmingDelete && (
          <>
            <span className="hint">{t('Delete this rule?')}</span>
            <button type="button" className="danger" disabled={busy} onClick={remove}>
              {t('Delete')}
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              {t('Cancel')}
            </button>
          </>
        )}
        <button type="button" className="primary" disabled={busy || !changed} onClick={save}>
          {busy ? t('Saving…') : t('Save')}
        </button>
      </header>
      <ErrorBanner error={error} />

      <section className="card fields">
        <div className="field">
          <label htmlFor="rule-label">{t('Name')}</label>
          <input
            id="rule-label"
            value={draft.label}
            maxLength={80}
            aria-invalid={fieldError === 'label'}
            onChange={(e) => patch({ label: e.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor="rule-active">
            <input
              id="rule-active"
              type="checkbox"
              checked={draft.active}
              onChange={(e) => patch({ active: e.target.checked })}
            />{' '}
            {t('Active')}
          </label>
        </div>
        <div className="field wide">
          <label htmlFor="rule-description">{t('Description *')}</label>
          <textarea
            id="rule-description"
            rows={4}
            maxLength={1000}
            required
            value={draft.description}
            aria-invalid={fieldError === 'description'}
            aria-describedby="rule-description-hint"
            onChange={(e) => patch({ description: e.target.value })}
          />
          <p className="hint" id="rule-description-hint">
            {t('For someone who did not write this rule: what it protects, what goes wrong without it, and what to do when an exception is needed. Only administrators see it.')}
          </p>
        </div>
      </section>

      <section className="card">
        <h2>{t('The change is refused when')}</h2>
        <ConditionsEditor
          id="rule-condition"
          fields={fields}
          value={draft.condition.conditions.length > 0 ? draft.condition : null}
          names={names}
          onNames={(more) => setNames((current) => ({ ...current, ...more }))}
          onChange={(condition, row) => {
            setUnfinished(row);
            patch({ condition: condition ?? { conditions: [] } });
          }}
          operators={operators}
          emptyHint={t('Add at least one condition.')}
          unfinishedHint={t('A condition with a field needs a value.')}
        />
        <p className="hint">
          {t('Checked whenever a record is created or changed: on the form, in an import, through the API and from triggers — after before-triggers, so their changes count. A rule about deleting or restoring needs the condition “Record is being deleted” or “is being restored”. Fields of related records are seen whatever the user’s access.')}
        </p>
      </section>

      <section className="card fields">
        <div className="field wide">
          <label htmlFor="rule-message">{t('Error message')}</label>
          <textarea
            id="rule-message"
            rows={2}
            maxLength={255}
            value={draft.message}
            aria-invalid={fieldError === 'message'}
            onChange={(e) => patch({ message: e.target.value })}
          />
        </div>
        <div className="field">
          <label htmlFor="rule-error-field">{t('Show the message')}</label>
          <select
            id="rule-error-field"
            value={draft.error_field ?? ''}
            aria-invalid={fieldError === 'error_field'}
            onChange={(e) => patch({ error_field: e.target.value === '' ? null : e.target.value })}
          >
            <option value="">{t('At the top of the form')}</option>
            {errorFields(describe).map((f) => (
              <option key={f.name} value={f.name}>
                {t('At the field {field}', { field: f.label })}
              </option>
            ))}
          </select>
        </div>
      </section>
    </div>
  );
}
