import { useState } from 'react';

import { api, type RecordTranslations as Texts } from '../api';
import { useAsync } from '../hooks';
import { t } from '../lib/i18n';
import { ErrorBanner } from './ErrorBanner';
import { useUnsaved } from './LeaveGuard';

interface Props {
  object: string;
  id: string;
  canEdit: boolean;
  /** Меняется вместе с записью: исходный текст мог стать другим. */
  version: string;
}

/** На карточке продукта и того, из чего он состоит: его названия и описания на других языках (docs/translations.md). */
export function RecordTranslations({ object, id, canEdit, version }: Props) {
  const { data, error, setData } = useAsync((signal) => api.recordTranslations(object, id, signal), [object, id, version], { keep: true });
  const [code, setCode] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  if (!data) return error ? <ErrorBanner error={error} /> : null;
  if (data.columns.length === 0 || data.languages.length === 0) return null;
  const current = data.languages.find((one) => one.code === code) ?? data.languages[0]!;
  const done = (language: string) => data.columns.every(({ name, source }) => !source || (data.texts[language]?.[name] && !data.texts[language][name].outdated));
  return (
    <section className="card record-translations" aria-label={t('Translations')}>
      <h2>{t('Translations')}</h2>
      <ErrorBanner error={error} />
      <div className="inline-form">
        <select
          aria-label={t('Language')}
          value={current.code}
          disabled={dirty}
          title={dirty ? t('Save or cancel the translation first') : undefined}
          onChange={(e) => setCode(e.target.value)}
        >
          {data.languages.map((one) => (
            <option key={one.code} value={one.code}>
              {done(one.code) ? `${one.name} ✓` : one.name}
            </option>
          ))}
        </select>
      </div>
      <Editor key={current.code} language={current.code} data={data} canEdit={canEdit} onDirty={setDirty} onSave={async (texts) => setData(await api.saveRecordTranslations(object, id, current.code, texts))} />
    </section>
  );
}

interface EditorProps {
  language: string;
  data: Texts;
  canEdit: boolean;
  onDirty: (dirty: boolean) => void;
  onSave: (texts: Record<string, string | null>) => Promise<void>;
}

function Editor({ language, data, canEdit, onDirty, onSave }: EditorProps) {
  const saved = (name: string) => data.texts[language]?.[name]?.text ?? '';
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  const dirty = Object.keys(drafts).length > 0;
  useUnsaved(t('the translation'), dirty);
  const type = (next: Readonly<Record<string, string>>) => {
    setDrafts(next);
    onDirty(Object.keys(next).length > 0);
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave(Object.fromEntries(Object.entries(drafts).map(([name, text]) => [name, text.trim() || null])));
      type({});
      setStatus(t('Saved.'));
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <ErrorBanner error={error} />
      <div className="fields">
        {data.columns
          .filter(({ source }) => source)
          .map(({ name, label, source }) => (
            <div className="field" key={name}>
              <label htmlFor={`translation-${name}`}>{label}</label>
              <textarea
                id={`translation-${name}`}
                lang={language}
                dir="auto"
                rows={name === 'name' ? 1 : Math.min(8, source!.split('\n').length + 1)}
                value={drafts[name] ?? saved(name)}
                disabled={!canEdit || busy}
                onChange={(e) => {
                  setStatus('');
                  const { [name]: _, ...rest } = drafts;
                  type(e.target.value === saved(name) && !data.texts[language]?.[name]?.outdated ? rest : { ...rest, [name]: e.target.value });
                }}
              />
              <p className="hint translation-source">{source}</p>
              {data.texts[language]?.[name]?.outdated && (
                <p className="hint">
                  {t('The text has changed since it was translated.')}{' '}
                  {canEdit && drafts[name] === undefined && (
                    <button type="button" className="link" disabled={busy} onClick={() => type({ ...drafts, [name]: saved(name) })}>
                      {t('The translation is still right')}
                    </button>
                  )}
                </p>
              )}
            </div>
          ))}
      </div>
      {canEdit && (
        <div className="form-actions">
          <button type="button" className="primary" disabled={busy || !dirty} onClick={() => void save()}>
            {busy ? t('Saving…') : t('Save translation')}
          </button>
          {dirty && (
            <button type="button" disabled={busy} onClick={() => type({})}>
              {t('Cancel')}
            </button>
          )}
          <span className="hint" role="status">
            {status}
          </span>
        </div>
      )}
    </>
  );
}
