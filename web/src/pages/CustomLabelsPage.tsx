import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';

import { api, type CustomLabel, type LanguageInfo } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { LeaveGuard } from '../components/LeaveGuard';
import { useAsync } from '../hooks';
import { rich, t } from '../lib/i18n';
import { LANGUAGES_PATH } from '../lib/translations';

const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Свои надписи с переводами — для триггеров и шаблонов документов (маршрут `/custom-labels`). Только для администратора. */
export function CustomLabelsPage() {
  const { data, error, setData } = useAsync((signal) => api.customLabels(signal), [], { keep: true });
  const { data: languages, error: noLanguages } = useAsync((signal) => api.languages(signal), []);
  /** Имя открытой надписи; пустое — новая. */
  const [open, setOpen] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  if (!data || !languages) {
    const failed = error ?? noLanguages;
    return failed ? <ErrorBanner error={failed} /> : <p className="empty">{t('Loading…')}</p>;
  }
  const shown = languages.languages.filter((one) => one.code !== 'en' && (one.active || data.some((label) => label.translations[one.code])));
  const done = (labels: CustomLabel[], said: string) => {
    setData(labels);
    setOpen(null);
    setStatus(said);
  };
  return (
    <div className="page custom-labels">
      <header className="page-header">
        <h1>{t('Custom labels')}</h1>
        <Link to={LANGUAGES_PATH}>{t('Languages')}</Link>
        <button type="button" className="primary" disabled={open !== null} onClick={() => { setOpen(''); setStatus(''); }}>
          {t('New label')}
        </button>
      </header>
      <ErrorBanner error={error} />
      <p className="hint">
        {rich('Texts of your own that are shown in the language of the reader: a trigger takes one with <code>label(\'Name\')</code>, a document template with <code>label-text("Name")</code>.', {
          code: (inside) => <code>{inside}</code>,
        })}
      </p>
      <p className="hint" role="status">
        {status}
      </p>
      {open === '' && <Editor languages={shown} onCancel={() => setOpen(null)} onDone={done} />}
      {data.length === 0 && open === null && <p className="empty">{t('No labels yet.')}</p>}
      {data.map((label) =>
        open === label.name ? (
          <Editor key={label.name} label={label} languages={shown} onCancel={() => setOpen(null)} onDone={done} />
        ) : (
          <section key={label.name} className="card custom-label" aria-label={label.name}>
            <div className="custom-label-text">
              <code>{label.name}</code>
              <p>{label.value}</p>
              {label.description && <p className="hint">{label.description}</p>}
              <p className="hint">{translated(label, shown)}</p>
            </div>
            <button type="button" aria-label={t('Edit {name}', { name: label.name })} disabled={open !== null} onClick={() => { setOpen(label.name); setStatus(''); }}>
              {t('Edit')}
            </button>
          </section>
        ),
      )}
    </div>
  );
}

function translated(label: CustomLabel, languages: LanguageInfo[]): string {
  const missing = languages.filter((one) => !label.translations[one.code]).map((one) => one.name);
  const old = languages.filter((one) => label.translations[one.code]?.outdated).map((one) => one.name);
  return [
    missing.length === 0 ? t('Translated into all languages.') : t('Not translated: {languages}.', { languages: missing.join(', ') }),
    ...(old.length === 0 ? [] : [t('The text has changed since it was translated: {languages}.', { languages: old.join(', ') })]),
  ].join(' ');
}

interface EditorProps {
  label?: CustomLabel;
  languages: LanguageInfo[];
  onCancel: () => void;
  onDone: (labels: CustomLabel[], said: string) => void;
}

function Editor({ label, languages, onCancel, onDone }: EditorProps) {
  const start = {
    name: label?.name ?? '',
    value: label?.value ?? '',
    description: label?.description ?? '',
    texts: Object.fromEntries(languages.map((one) => [one.code, label?.translations[one.code]?.text ?? ''])),
  };
  const [draft, setDraft] = useState(start);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(start);
  const run = async (work: () => Promise<CustomLabel[]>, said: string) => {
    setBusy(true);
    setError(null);
    try {
      onDone(await work(), said);
    } catch (e) {
      setError(asError(e));
      setBusy(false);
    }
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    const { name, value, description } = draft;
    // Не тронутый перевод остаётся с отметкой, что исходный текст с тех пор изменился.
    const translations = Object.fromEntries(Object.entries(draft.texts).filter(([code, text]) => text !== start.texts[code]).map(([code, text]) => [code, text || null]));
    void run(() => api.saveCustomLabel(name.trim(), { value, description: description || null, translations }), t('Saved.'));
  };
  return (
    <form className="card" onSubmit={save} aria-label={label ? label.name : t('New label')}>
      {dirty && <LeaveGuard />}
      <h2>{label ? label.name : t('New label')}</h2>
      <ErrorBanner error={error} />
      {!label && (
        <div className="field">
          <label htmlFor="label-name">{t('Name')}</label>
          <input id="label-name" value={draft.name} required maxLength={80} pattern="[A-Za-z][A-Za-z0-9_]*" autoFocus disabled={busy} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          <p className="hint">{t('Latin letters, digits and underscores. It does not change later: scripts use it.')}</p>
        </div>
      )}
      <div className="field">
        <label htmlFor="label-value">{t('Text')}</label>
        <textarea id="label-value" rows={2} value={draft.value} required disabled={busy} onChange={(e) => setDraft({ ...draft, value: e.target.value })} />
        <p className="hint">{t('A name in curly braces, like {example}, is replaced by the script.', { example: '{deal}' })}</p>
      </div>
      {languages.map((one) => (
        <div className="field" key={one.code}>
          <label htmlFor={`label-${one.code}`}>
            <bdi>{one.name}</bdi>
          </label>
          <textarea
            id={`label-${one.code}`}
            lang={one.code}
            dir={one.direction}
            rows={2}
            value={draft.texts[one.code]}
            disabled={busy}
            onChange={(e) => setDraft({ ...draft, texts: { ...draft.texts, [one.code]: e.target.value } })}
          />
          {label?.translations[one.code]?.outdated && <p className="hint">{t('The text has changed since it was translated.')}</p>}
        </div>
      ))}
      <div className="field">
        <label htmlFor="label-description">{t('Where it is used')}</label>
        <input id="label-description" value={draft.description} disabled={busy} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
      </div>
      <div className="form-actions">
        <button type="submit" className="primary" disabled={busy || !dirty}>
          {busy ? t('Saving…') : t('Save')}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          {t('Cancel')}
        </button>
        {label &&
          (asking ? (
            <>
              <span className="hint">{t('Triggers and templates that use it will stop with an error.')}</span>
              <button type="button" className="danger" disabled={busy} onClick={() => void run(() => api.deleteCustomLabel(label.name), t('Deleted: {name}', { name: label.name }))}>
                {t('Delete the label')}
              </button>
              <button type="button" autoFocus disabled={busy} onClick={() => setAsking(false)}>
                {t('Keep it')}
              </button>
            </>
          ) : (
            <button type="button" disabled={busy} onClick={() => setAsking(true)}>
              {t('Delete…')}
            </button>
          ))}
      </div>
    </form>
  );
}
