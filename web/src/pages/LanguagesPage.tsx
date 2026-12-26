import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';

import { api, type LanguageInfo, type Languages } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { t } from '../lib/i18n';
import { restartInOwnLanguage } from '../lib/languages';
import { LABELS_PATH, languagePath } from '../lib/translations';

const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Языки CRM (маршрут `/languages`, docs/translations.md). Только для администратора. */
export function LanguagesPage() {
  const { data, error, setData } = useAsync((signal) => api.languages(signal), [], { keep: true });
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  if (!data) return error ? <ErrorBanner error={error} /> : <p className="empty">{t('Loading…')}</p>;
  const change = async (work: () => Promise<Languages>): Promise<boolean> => {
    setBusy(true);
    setFailed(null);
    try {
      setData(await work());
      return true;
    } catch (e) {
      setFailed(asError(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const activate = ({ code, name, locale, direction }: LanguageInfo, active: boolean) => api.saveLanguage(code, { name, locale, direction, active });
  return (
    <div className="page languages">
      <header className="page-header">
        <h1>{t('Languages')}</h1>
        <Link to={LABELS_PATH}>{t('Custom labels')}</Link>
      </header>
      <ErrorBanner error={failed ?? error} />
      <CompanyLanguage key={data.company} data={data} busy={busy} onSave={async (code) => {
        const saved = await change(() => api.setCompanyLanguage(code));
        // Без своего языка у администратора — язык компании.
        if (saved) await restartInOwnLanguage();
        return saved;
      }} />
      <section className="card">
        <h2>{t('Translations')}</h2>
        <p className="hint">
          {t('People choose an active language in My settings. What has no translation is shown as it is written in CRM. Names that you change here take the place of the translations that come with CRM.')}
        </p>
        <table className="plain" aria-label={t('Languages')}>
          <thead>
            <tr>
              <th>{t('Language')}</th>
              <th>{t('Code')}</th>
              <th>{t('Active')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.languages.map((language) => (
              <tr key={language.code}>
                <th scope="row" lang={language.code}>
                  <bdi>{language.name}</bdi>
                </th>
                <td>{language.code}</td>
                <td>
                  <input
                    type="checkbox"
                    aria-label={t('{language} is active', { language: language.name })}
                    checked={language.active}
                    disabled={busy || language.code === 'en' || language.code === data.company}
                    onChange={(e) => {
                      const active = e.target.checked;
                      void change(() => activate(language, active));
                    }}
                  />
                </td>
                <td>
                  <Link to={languagePath(language.code)} aria-label={t('Translations: {language}', { language: language.name })}>
                    {language.code === 'en' ? t('Change texts') : t('Translate')}
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <NewLanguage busy={busy} known={data.languages} onAdd={(code, body) => change(() => api.saveLanguage(code, body))} />
    </div>
  );
}

function CompanyLanguage({ data, busy, onSave }: { data: Languages; busy: boolean; onSave: (code: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState(data.company);
  return (
    <form
      className="card"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave(draft);
      }}
    >
      <h2>{t('Company language')}</h2>
      <div className="inline-form">
        <select aria-label={t('Company language')} value={draft} disabled={busy} onChange={(e) => setDraft(e.target.value)}>
          {data.languages
            .filter((language) => language.active || language.code === data.company)
            .map((language) => (
              <option key={language.code} value={language.code}>
                {language.name}
              </option>
            ))}
        </select>
        <button type="submit" className="primary" disabled={busy || draft === data.company}>
          {t('Save')}
        </button>
      </div>
      <p className="hint">{t('For people who have not chosen a language, for the sign-in page and for documents of customers without a language.')}</p>
    </form>
  );
}

const EMPTY = { code: '', name: '', direction: 'ltr' as LanguageInfo['direction'] };

function NewLanguage({ busy, known, onAdd }: { busy: boolean; known: LanguageInfo[]; onAdd: (code: string, body: Omit<LanguageInfo, 'code'>) => Promise<boolean> }) {
  const [draft, setDraft] = useState(EMPTY);
  const code = draft.code.trim();
  const taken = known.find((language) => language.code.toLowerCase() === code.toLowerCase());
  const add = async (event: FormEvent) => {
    event.preventDefault();
    // Включают, когда перевод готов.
    if (await onAdd(code, { name: draft.name, locale: null, direction: draft.direction, active: false })) setDraft(EMPTY);
  };
  return (
    <form className="card" onSubmit={add} aria-label={t('Add a language')}>
      <h2>{t('Add a language')}</h2>
      <div className="inline-form">
        <label>
          {t('Code')} <input value={draft.code} size={6} maxLength={20} required placeholder="de" /* not-translated */ disabled={busy} onChange={(e) => setDraft({ ...draft, code: e.target.value })} />
        </label>
        <label>
          {t('Its own name')} <input value={draft.name} maxLength={60} required placeholder="Deutsch" /* not-translated */ disabled={busy} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        </label>
        <label>
          {t('Direction')}{' '}
          <select value={draft.direction} disabled={busy} onChange={(e) => setDraft({ ...draft, direction: e.target.value as LanguageInfo['direction'] })}>
            <option value="ltr">{t('Left to right')}</option>
            <option value="rtl">{t('Right to left')}</option>
          </select>
        </label>
        <button type="submit" className="primary" disabled={busy || code === '' || draft.name.trim() === '' || taken !== undefined}>
          {t('Add')}
        </button>
      </div>
      <p className="hint" role="status">
        {taken ? t('This language is in the list already: {language}', { language: taken.name }) : t('It starts as inactive: translate it first, then turn it on.')}
      </p>
    </form>
  );
}
