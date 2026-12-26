import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';

import { api, type ObjectDescribe } from '../api';
import { useObjects } from '../App';
import { useAsync } from '../hooks';
import { rich, t } from '../lib/i18n';
import { hasChanges, objectChanges, objectForm, objectRemovalEffects, type ObjectForm } from '../lib/schema';
import { ErrorBanner } from './ErrorBanner';
import { RemovalPanel } from './RemovalPanel';

interface ObjectSettingsProps {
  describe: ObjectDescribe;
  onSaved: (describe: ObjectDescribe) => void;
}

/** Сам объект в менеджере объектов: подпись, формат нумерации, удаление своего объекта. */
export function ObjectSettings({ describe, onSaved }: ObjectSettingsProps) {
  const { reload } = useObjects();
  const [form, setForm] = useState<ObjectForm>(() => objectForm(describe));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [removing, setRemoving] = useState(false);
  const { changes, problem } = objectChanges(describe, form);
  const numbered = describe.name_format !== null;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (problem) {
      setError(new Error(problem));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const next = await api.updateObject(describe.name, changes);
      onSaved(next);
      setForm(objectForm(next));
      // Подпись объекта стоит ещё и в меню.
      reload();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card">
      <h2>{t('Object')}</h2>
      <ErrorBanner error={error} />
      <form onSubmit={save} className="fields">
        <div className="field">
          <label htmlFor="object-edit-label">{t('Label')}</label>
          <input
            id="object-edit-label"
            value={form.label}
            required
            onChange={(e) => setForm((current) => ({ ...current, label: e.target.value }))}
          />
          <div className="hint">
            {rich('The API name <code>{name}</code> and the Id prefix <code>{prefix}</code> cannot be changed.', {
              name: describe.name,
              prefix: describe.key_prefix,
              code: (text) => <code>{text}</code>,
            })}
          </div>
        </div>
        <div className="field">
          <label htmlFor="object-edit-format">{t('Record name')}</label>
          {numbered ? (
            <>
              <input
                id="object-edit-format"
                value={form.nameFormat}
                required
                onChange={(e) => setForm((current) => ({ ...current, nameFormat: e.target.value }))}
              />
              <div className="hint">
                {rich('Numbered automatically; <code>{example}</code> is replaced by the number. A new format applies to new records, and the numbering continues.', {
                  example: '{0000}',
                  code: (text) => <code>{text}</code>,
                })}
              </div>
            </>
          ) : (
            <div className="hint" id="object-edit-format">
              {t('Typed in by the user. Automatic numbering can only be chosen when an object is created.')}
            </div>
          )}
        </div>
        <div className="form-actions wide">
          <button type="submit" className="primary" disabled={saving || (!problem && !hasChanges(changes))}>
            {t('Save object')}
          </button>
          {describe.custom && !removing && (
            <button type="button" disabled={saving} onClick={() => setRemoving(true)}>
              {t('Delete object…')}
            </button>
          )}
          {!describe.custom && <span className="hint">{t('A standard object can be renamed but not deleted.')}</span>}
        </div>
      </form>
      {removing && <ObjectRemoval describe={describe} onCancel={() => setRemoving(false)} />}
    </section>
  );
}

function ObjectRemoval({ describe, onCancel }: { describe: ObjectDescribe; onCancel: () => void }) {
  const { reload } = useObjects();
  const navigate = useNavigate();
  const usage = useAsync((signal) => api.objectUsage(describe.name, signal), [describe.name]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteObject(describe.name);
      reload();
      navigate('/setup');
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
      usage.reload();
    }
  };

  return (
    <RemovalPanel
      label={t('Delete object “{name}”', { name: describe.label })}
      question={t('Delete object “{name}”?', { name: describe.label })}
      name={describe.name}
      loading={!usage.data && !usage.error}
      error={error ?? usage.error}
      blockers={usage.data?.blockers ?? []}
      effects={usage.data ? objectRemovalEffects(usage.data) : []}
      mentions={usage.data?.mentions ?? []}
      mentionHint={t('These triggers of other objects mention “{name}” in their code and will fail if they still use it — check them:', { name: describe.name })}
      busy={busy}
      onConfirm={remove}
      onCancel={onCancel}
    />
  );
}
