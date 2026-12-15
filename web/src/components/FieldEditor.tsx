import { useState, type FormEvent } from 'react';

import { api, ApiError, type FieldMeta, type ObjectDescribe } from '../api';
import { useAsync } from '../hooks';
import {
  EXTERNAL_ID_HINT,
  fieldAbilities,
  fieldChanges,
  fieldForm,
  fieldRemovalEffects,
  hasChanges,
  historyTracking,
  searchOption,
  type FieldForm,
} from '../lib/schema';
import { ErrorBanner } from './ErrorBanner';
import { RemovalPanel } from './RemovalPanel';

interface FieldEditorProps {
  describe: ObjectDescribe;
  field: FieldMeta;
  onSaved: (describe: ObjectDescribe) => void;
  onDeleted: (describe: ObjectDescribe) => void;
  onClose: () => void;
}

/** Отказ сервера, относящийся к флажку (`track_history`, `searchable`, `external_id`): его показывают у флажка. */
const boxError = (error: Error | null, box: string) => (error instanceof ApiError && error.field === box ? error : null);

/**
 * Правка поля в менеджере объектов: подпись, свойства, «Track history», «Searchable»
 * и «External ID», а у своего поля ещё и удаление.
 */
export function FieldEditor({ describe, field, onSaved, onDeleted, onClose }: FieldEditorProps) {
  const [form, setForm] = useState<FieldForm>(() => fieldForm(field));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [removing, setRemoving] = useState(false);
  const abilities = fieldAbilities(field);
  const tracking = abilities.history ? historyTracking(field, describe.fields) : null;
  const trackError = boxError(error, 'track_history');
  const search = searchOption(field);
  const searchError = boxError(error, 'searchable');
  const keyError = boxError(error, 'external_id');
  const { changes, problem } = fieldChanges(field, form);
  const id = (part: string) => `edit-${field.name}-${part}`;
  const patch = (change: Partial<FieldForm>) => setForm((current) => ({ ...current, ...change }));

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (problem) {
      setError(new Error(problem));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      onSaved(await api.updateField(describe.name, field.name, changes));
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setSaving(false);
    }
  };

  return (
    <div className="field-editor">
      <ErrorBanner error={trackError || searchError || keyError ? null : error} />
      <form onSubmit={save} className="fields">
        <div className="field">
          <label htmlFor={id('label')}>Label</label>
          <input id={id('label')} value={form.label} required onChange={(e) => patch({ label: e.target.value })} />
          <div className="hint">
            The API name <code>{field.name}</code> and the type cannot be changed.
          </div>
        </div>
        {abilities.length && (
          <div className="field">
            <label htmlFor={id('length')}>Max length</label>
            <input
              id={id('length')}
              inputMode="numeric"
              placeholder={field.type === 'textarea' ? 'Unlimited' : undefined}
              value={form.length}
              onChange={(e) => patch({ length: e.target.value })}
            />
            <div className="hint">
              Cannot go below the longest text already stored.
              {field.type === 'textarea' && ' Leave empty for no limit.'}
            </div>
          </div>
        )}
        {abilities.digits && (
          <>
            <div className="field">
              <label htmlFor={id('precision')}>Total digits</label>
              <input
                id={id('precision')}
                inputMode="numeric"
                value={form.precision}
                onChange={(e) => patch({ precision: e.target.value })}
              />
            </div>
            <div className="field">
              <label htmlFor={id('scale')}>Decimal places</label>
              <input
                id={id('scale')}
                inputMode="numeric"
                value={form.scale}
                onChange={(e) => patch({ scale: e.target.value })}
              />
              <div className="hint">Stored values are never rounded or cut: they must fit the new digits.</div>
            </div>
          </>
        )}
        {abilities.required && (
          <div className="field">
            <label htmlFor={id('required')}>
              <input
                id={id('required')}
                type="checkbox"
                checked={form.required}
                onChange={(e) => patch({ required: e.target.checked })}
              />{' '}
              Required
            </label>
            <div className="hint">
              Can be switched on once every record, the recycle bin included, has a value in this field.
            </div>
          </div>
        )}
        {tracking && (
          <div className="field" data-track-history>
            <label htmlFor={id('history')}>
              <input
                id={id('history')}
                type="checkbox"
                checked={form.trackHistory}
                // Отмечено уже предельное число полей: это можно только снять с другого.
                disabled={tracking.blocked !== null && !form.trackHistory}
                aria-describedby={id('history-hint')}
                aria-invalid={trackError ? true : undefined}
                onChange={(e) => {
                  patch({ trackHistory: e.target.checked });
                  if (trackError) setError(null);
                }}
              />{' '}
              Track history
            </label>
            <div className="hint" id={id('history-hint')}>
              {tracking.hint}. {tracking.blocked ?? 'Changes are listed in the History list on the record page.'}
            </div>
            {trackError && (
              <div className="field-error" role="alert">
                {trackError.message}
              </div>
            )}
          </div>
        )}
        {search && (
          <div className="field" data-searchable>
            <label htmlFor={id('searchable')}>
              <input
                id={id('searchable')}
                type="checkbox"
                checked={search.locked || form.searchable}
                disabled={search.locked}
                aria-describedby={id('searchable-hint')}
                aria-invalid={searchError ? true : undefined}
                onChange={(e) => {
                  patch({ searchable: e.target.checked });
                  if (searchError) setError(null);
                }}
              />{' '}
              Searchable
            </label>
            <div className="hint" id={id('searchable-hint')}>
              {search.hint}
            </div>
            {searchError && (
              <div className="field-error" role="alert">
                {searchError.message}
              </div>
            )}
          </div>
        )}
        {abilities.externalId && (
          <div className="field" data-external-id>
            <label htmlFor={id('external-id')}>
              <input
                id={id('external-id')}
                type="checkbox"
                checked={form.externalId}
                aria-describedby={id('external-id-hint')}
                aria-invalid={keyError ? true : undefined}
                onChange={(e) => {
                  patch({ externalId: e.target.checked });
                  if (keyError) setError(null);
                }}
              />{' '}
              External ID
            </label>
            <div className="hint" id={id('external-id-hint')}>
              {EXTERNAL_ID_HINT}
            </div>
            {keyError && (
              <div className="field-error" role="alert">
                {keyError.message}
              </div>
            )}
          </div>
        )}
        {abilities.note && (
          <div className="field">
            <div className="hint">{abilities.note}</div>
          </div>
        )}
        <div className="form-actions wide">
          <button type="submit" className="primary" disabled={saving || (!problem && !hasChanges(changes))}>
            Save field
          </button>
          <button type="button" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          {abilities.remove && !removing && (
            <button type="button" disabled={saving} onClick={() => setRemoving(true)}>
              Delete field…
            </button>
          )}
        </div>
      </form>
      {removing && (
        <FieldRemoval describe={describe} field={field} onDeleted={onDeleted} onCancel={() => setRemoving(false)} />
      )}
    </div>
  );
}

interface FieldRemovalProps {
  describe: ObjectDescribe;
  field: FieldMeta;
  onDeleted: (describe: ObjectDescribe) => void;
  onCancel: () => void;
}

function FieldRemoval({ describe, field, onDeleted, onCancel }: FieldRemovalProps) {
  const usage = useAsync((signal) => api.fieldUsage(describe.name, field.name, signal), [describe.name, field.name]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      onDeleted(await api.deleteField(describe.name, field.name));
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
      // Отказ мог прийти из-за того, что появилось с прошлой проверки.
      usage.reload();
    }
  };

  return (
    <RemovalPanel
      what={`field “${field.label}”`}
      name={field.name}
      loading={!usage.data && !usage.error}
      error={error ?? usage.error}
      blockers={usage.data?.blockers ?? []}
      effects={usage.data ? fieldRemovalEffects(field, describe.label, usage.data) : []}
      mentions={usage.data?.triggers ?? []}
      mentionHint={`These triggers mention “${field.name}” in their code and will fail if they still use the field — check them:`}
      busy={busy}
      onConfirm={remove}
      onCancel={onCancel}
    />
  );
}
