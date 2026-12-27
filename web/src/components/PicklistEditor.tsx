import { useState, type FormEvent } from 'react';

import { api, type FieldMeta, type ObjectDescribe, type PicklistValueInput, type StageOutcome } from '../api';
import { CATEGORY_LABELS, OPEN_CATEGORIES, STAGE_TYPES, stageInput, stageOfType, unusableProbability } from '../lib/forecast';
import { useUnloadWarning } from '../hooks';
import { t } from '../lib/i18n';
import { ErrorBanner } from './ErrorBanner';

interface PicklistEditorProps {
  object: string;
  field: FieldMeta;
  onSaved: (describe: ObjectDescribe) => void;
}

interface ValueRow {
  key: number;
  value: string;
  label: string;
  active: boolean;
  default: boolean;
  accepted?: boolean;
  stage?: StageOutcome;
}

/** Значения пиклиста: порядок, подписи, действующие и по умолчанию. */
export function PicklistEditor({ object, field, onSaved }: PicklistEditorProps) {
  const [rows, setRows] = useState<ValueRow[]>(() =>
    (field.picklist_values ?? []).map((v, index) => ({ key: index, ...v })),
  );
  const [nextKey, setNextKey] = useState(rows.length);
  const [saving, setSaving] = useState(false);
  /** Строки, какие есть на сервере: загруженные либо последние сохранённые. */
  const [stored, setStored] = useState(rows);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const multi = field.type === 'multipicklist';
  // Отметку «принята» сервер отдаёт только у статуса квоты.
  const accepting = (field.picklist_values ?? []).some((v) => v.accepted !== undefined);
  // Вероятность — только у стадии сделки.
  const staged = (field.picklist_values ?? []).some((v) => v.stage !== undefined);
  useUnloadWarning(rows !== stored);

  const patch = (key: number, change: Partial<ValueRow>) =>
    setRows((current) => current.map((r) => (r.key === key ? { ...r, ...change } : r)));

  const move = (index: number, delta: number) =>
    setRows((current) => {
      const target = index + delta;
      const moved = current[index];
      const other = current[target];
      if (!moved || !other) return current;
      const next = [...current];
      next[index] = other;
      next[target] = moved;
      return next;
    });

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const wrong = rows.find((r) => r.value.trim() !== '' && r.stage && unusableProbability(r.stage));
    if (wrong) {
      setError(new Error(t('The probability of “{value}” must be a whole number from 0 to 100.', { value: wrong.label || wrong.value })));
      return;
    }
    setSaving(true);
    setError(null);
    const values: PicklistValueInput[] = rows
      .filter((r) => r.value.trim() !== '')
      .map((r) => ({ value: r.value.trim(), label: r.label.trim() || r.value.trim(), active: r.active, default: r.default, ...(accepting ? { accepted: r.accepted ?? false } : {}), ...(staged && r.stage ? { stage: stageInput(r.stage) } : {}) }));
    try {
      onSaved(await api.replacePicklistValues(object, field.name, values));
      setStored(rows);
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card">
      <h2>{t('Values')}</h2>
      <p className="hint">
        {object === 'pricebook' && field.name === 'currency'
          ? t('These are the currencies of the whole CRM: of price books, contracted prices and product costs. A currency that records use can be made inactive, but not removed.')
          : t('The list only drives what the form offers: records keep whatever value they already have, and removing a value here does not change them.')}
      </p>
      {accepting && (
        <p className="hint">
          {t('A primary quote that gets a status marked Accepted creates and changes the subscriptions of its account, and its lines are closed for good.')}
        </p>
      )}
      {staged && (
        <p className="hint">
          {t('A deal takes the probability and the forecast category of its stage when it enters the stage; deals that are already there keep theirs. Changing the type of a stage closes or opens the deals in it.')}
        </p>
      )}
      <ErrorBanner error={error} />
      <form onSubmit={save}>
        <table className="plain picklist-values">
          <thead>
            <tr>
              <th>{t('Value')}</th>
              <th>{t('Label')}</th>
              <th>{t('Active')}</th>
              <th>{t('Default')}</th>
              {accepting && <th>{t('Accepted')}</th>}
              {staged && <th>{t('Type')}</th>}
              {staged && <th>{t('Probability, %')}</th>}
              {staged && <th>{t('Forecast category')}</th>}
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              // Строку называет её подпись; у новой, ещё пустой, — номер.
              const name = row.label.trim() || row.value.trim() || String(index + 1);
              const about = (column: string) => t('{name}: {value}', { name: column, value: name });
              return (
              <tr key={row.key}>
                <td>
                  <input
                    aria-label={t('{column}, row {number}', { column: t('Value'), number: index + 1 })}
                    value={row.value}
                    onChange={(e) => patch(row.key, { value: e.target.value })}
                  />
                </td>
                <td>
                  <input
                    aria-label={t('{column}, row {number}', { column: t('Label'), number: index + 1 })}
                    value={row.label}
                    placeholder={row.value}
                    onChange={(e) => patch(row.key, { label: e.target.value })}
                  />
                </td>
                <td>
                  <input
                    type="checkbox"
                    aria-label={about(t('Active'))}
                    checked={row.active}
                    onChange={(e) => patch(row.key, { active: e.target.checked })}
                  />
                </td>
                <td>
                  <input
                    type="checkbox"
                    aria-label={about(t('Default'))}
                    checked={row.default}
                    onChange={(e) =>
                      // У обычного пиклиста значение по умолчанию одно.
                      setRows((current) =>
                        current.map((r) =>
                          r.key === row.key
                            ? { ...r, default: e.target.checked }
                            : multi || !e.target.checked
                              ? r
                              : { ...r, default: false },
                        ),
                      )
                    }
                  />
                </td>
                {accepting && (
                  <td>
                    <input
                      type="checkbox"
                      aria-label={about(t('Accepted'))}
                      checked={row.accepted ?? false}
                      onChange={(e) => patch(row.key, { accepted: e.target.checked })}
                    />
                  </td>
                )}
                {row.stage && <StageCells stage={row.stage} about={about} onChange={(stage) => patch(row.key, { stage })} />}
                <td className="row-actions">
                  <button type="button" aria-label={t('Move {name} up', { name })} disabled={index === 0} onClick={() => move(index, -1)}>
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label={t('Move {name} down', { name })}
                    disabled={index === rows.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    aria-label={t('Remove {name}', { name })}
                    onClick={() => setRows((current) => current.filter((r) => r.key !== row.key))}
                  >
                    ×
                  </button>
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
        <div className="form-actions">
          <button
            type="button"
            onClick={() => {
              setRows((current) => [...current, { key: nextKey, value: '', label: '', active: true, default: false, ...(staged ? { stage: stageOfType('open') } : {}) }]);
              setNextKey((k) => k + 1);
            }}
          >
            {t('Add value')}
          </button>
          <button type="submit" className="primary" disabled={saving}>
            {t('Save values')}
          </button>
          {saved && rows === stored && (
            <span className="hint" role="status">
              {t('Saved.')}
            </span>
          )}
        </div>
      </form>
    </section>
  );
}

/** Что стадия значит для прогноза; у закрытой вероятность и категория — следствие типа. */
function StageCells({ stage, about, onChange }: { stage: StageOutcome; about: (column: string) => string; onChange: (stage: StageOutcome) => void }) {
  const open = stage.type === 'open';
  return (
    <>
      <td>
        <select
          aria-label={about(t('Type'))}
          value={stage.type}
          onChange={(e) => onChange(stageOfType(STAGE_TYPES.find((type) => type.value === e.target.value)!.value))}
        >
          {STAGE_TYPES.map((type) => (
            <option key={type.value} value={type.value}>
              {type.label}
            </option>
          ))}
        </select>
      </td>
      <td>
        <input
          type="number"
          aria-label={about(t('Probability'))}
          min={0}
          max={100}
          step={1}
          disabled={!open}
          value={Number.isNaN(stage.probability) ? '' : stage.probability}
          onChange={(e) => onChange({ ...stage, probability: e.target.value === '' ? NaN : Number(e.target.value) })}
        />
      </td>
      <td>
        <select aria-label={about(t('Forecast category'))} disabled={!open} value={stage.category} onChange={(e) => onChange({ ...stage, category: e.target.value })}>
          {(open ? OPEN_CATEGORIES : [stage.category]).map((category) => (
            <option key={category} value={category}>
              {CATEGORY_LABELS[category] ?? category}
            </option>
          ))}
        </select>
      </td>
    </>
  );
}
