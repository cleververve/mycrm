import { useState, type FormEvent } from 'react';

import { api, type ListView, type ListViewInput, type ObjectDescribe } from '../api';
import { useObjects } from '../App';
import { t } from '../lib/i18n';
import type { ListFields } from '../lib/relatedFields';
import { ALL_VIEW, isModified, viewInput, type ListState } from '../lib/views';
import { ErrorBanner } from './ErrorBanner';

interface Props {
  describe: ObjectDescribe;
  fields: ListFields;
  views: ListView[];
  view: ListView;
  /** Что сейчас на экране: с этим сравнивается и это сохраняется. */
  state: ListState;
  onSelect: (id: string) => void;
  /** Вернуть список к сохранённому представлению. */
  onReset: () => void;
  /** Представления изменились на сервере; `id` — какое открыть, `null` — по умолчанию. */
  onChanged: (id: string | null) => Promise<void>;
}

/** Выбор представления и действия с ним: сохранить, сохранить как, переименовать, удалить. */
export function ViewBar({ describe, fields, views, view, state, onSelect, onReset, onChanged }: Props) {
  const [form, setForm] = useState<'create' | 'edit' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const object = describe.name;
  const modified = isModified(state, view, fields);
  const shared = views.filter((v) => v.shared);
  const own = views.filter((v) => !v.shared);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      setForm(null);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    run(async () => {
      const saved = await api.replaceView(object, view.id, viewInput(state, fields, view));
      await onChanged(saved.id);
      // Отличий больше нет, и в адресе страницы им не место.
      onReset();
    });
  const open = (next: 'create' | 'edit' | null) => {
    setError(null);
    setForm(next);
  };

  return (
    <>
      <div className="view-bar">
        <select aria-label={t('List view')} value={view.id} onChange={(e) => onSelect(e.target.value)}>
          <optgroup label={t('Shared')}>
            {[ALL_VIEW, ...shared].map((v) => (
              <option key={v.id} value={v.id}>
                {v.default ? t('{name} (default)', { name: v.label }) : v.label}
              </option>
            ))}
          </optgroup>
          {own.length > 0 && (
            <optgroup label={t('Only mine')}>
              {own.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        {modified && (
          <>
            <span className="hint">{t('Modified')}</span>
            {view.editable && (
              <button type="button" disabled={busy} onClick={save}>
                {t('Save')}
              </button>
            )}
            <button type="button" disabled={busy} onClick={onReset}>
              {t('Reset')}
            </button>
          </>
        )}
        <button type="button" disabled={busy} onClick={() => open('create')}>
          {t('Save as…')}
        </button>
        {view.editable && (
          <button type="button" disabled={busy} onClick={() => open('edit')}>
            {t('Edit view…')}
          </button>
        )}
      </div>
      {form === null ? (
        <ErrorBanner error={error} />
      ) : (
        <ViewForm
          key={form}
          view={form === 'edit' ? view : null}
          busy={busy}
          error={error}
          onCancel={() => open(null)}
          onSubmit={(props) =>
            run(async () => {
              if (form === 'create') {
                return onChanged((await api.createView(object, viewInput(state, fields, props))).id);
              }
              // Свойства меняются отдельно от содержимого: несохранённый отбор остаётся несохранённым.
              const { filter, sort, columns, filter_mode, board } = view;
              return onChanged(
                (await api.replaceView(object, view.id, { ...props, filter, sort, columns, filter_mode, board })).id,
              );
            })
          }
          onDelete={() =>
            run(async () => {
              await api.deleteView(object, view.id);
              return onChanged(null);
            })
          }
        />
      )}
    </>
  );
}

interface FormProps {
  /** Изменяемое представление; `null` — новое. */
  view: ListView | null;
  busy: boolean;
  error: Error | null;
  onSubmit: (props: Pick<ListViewInput, 'label' | 'shared' | 'default'>) => void;
  onDelete: () => void;
  onCancel: () => void;
}

function ViewForm({ view, busy, error, onSubmit, onDelete, onCancel }: FormProps) {
  const { me } = useObjects();
  const [label, setLabel] = useState(view?.label ?? '');
  const [shared, setShared] = useState(view?.shared ?? false);
  const [isDefault, setIsDefault] = useState(view?.default ?? false);
  const [confirming, setConfirming] = useState(false);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSubmit({ label: label.trim(), shared, default: shared && isDefault });
  };

  return (
    <form className="card view-form" onSubmit={submit} aria-label={view ? t('Edit list view') : t('New list view')}>
      <ErrorBanner error={error} />
      <div className="field">
        <label htmlFor="view-label">{t('View name')}</label>
        <input
          id="view-label"
          type="text"
          value={label}
          maxLength={80}
          required
          autoFocus
          onChange={(e) => setLabel(e.target.value)}
        />
      </div>
      {me?.is_admin && (
        <div className="multi">
          <label>
            <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
            {t('Visible to everyone')}
          </label>
          {shared && (
            <label>
              <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />
              {t('Open this view by default')}
            </label>
          )}
        </div>
      )}
      <div className="form-actions">
        <button type="submit" className="primary" disabled={busy || label.trim() === ''}>
          {t('Save')}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          {t('Cancel')}
        </button>
        {view &&
          (confirming ? (
            <>
              <span className="hint">{view.shared ? t('Delete this view for everyone?') : t('Delete this view?')}</span>
              <button type="button" className="danger" disabled={busy} onClick={onDelete}>
                {t('Delete')}
              </button>
              <button type="button" disabled={busy} onClick={() => setConfirming(false)}>
                {t('Keep')}
              </button>
            </>
          ) : (
            <button type="button" disabled={busy} onClick={() => setConfirming(true)}>
              {t('Delete view…')}
            </button>
          ))}
      </div>
    </form>
  );
}
