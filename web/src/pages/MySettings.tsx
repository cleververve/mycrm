import { useState } from 'react';

import { api } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { t } from '../lib/i18n';
import { restartInOwnLanguage } from '../lib/languages';
import { ChangePassword } from './ChangePassword';

/** Что пользователь настраивает себе сам (маршрут `/my-settings`). */
export function MySettings() {
  return (
    <div className="page narrow">
      <header className="page-header">
        <h1>{t('My settings')}</h1>
      </header>
      <OwnLanguage />
      <OwnCurrency />
      <ChangePassword />
    </div>
  );
}

function OwnLanguage() {
  const { data, error } = useAsync((signal) => api.languages(signal), []);
  const [picked, setPicked] = useState<string | null>(null);
  const own = data?.own ?? '';
  const value = picked ?? own;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  const company = data?.languages.find((one) => one.code === data.company)?.name;
  const save = async () => {
    setBusy(true);
    setFailed(null);
    try {
      await api.setOwnLanguage(value || null);
      // Тот же язык, что был у компании, — перезапускать нечего.
      if (!(await restartInOwnLanguage())) window.location.reload();
    } catch (e) {
      setFailed(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  };
  return (
    <form
      className="card"
      aria-label={t('Language')}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h2>{t('Language')}</h2>
      <ErrorBanner error={failed ?? error} />
      <div className="field">
        <label htmlFor="own-language">{t('My language')}</label>
        <select id="own-language" value={value} disabled={!data || busy} onChange={(e) => setPicked(e.target.value)}>
          <option value="">{company ? t('The company language, {language}', { language: company }) : t('The company language')}</option>
          {(data?.languages ?? []).filter((one) => one.active || one.code === own).map((one) => (
            <option key={one.code} value={one.code} lang={one.code}>
              {one.name}
            </option>
          ))}
        </select>
      </div>
      <p className="hint">{t('Dates and numbers follow the language too. What is not translated yet stays in English.')}</p>
      <div className="form-actions">
        <button type="submit" className="primary" disabled={busy || !data || value === own}>
          {t('Save')}
        </button>
      </div>
    </form>
  );
}

function OwnCurrency() {
  const { updateMe } = useObjects();
  const { data, error, setData } = useAsync((signal) => api.currencies(signal), []);
  /** Выбранное, но не сохранённое. */
  const [picked, setPicked] = useState<string | null>(null);
  const own = data?.own ?? '';
  const value = picked ?? own;
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  const save = async () => {
    if (!data) return;
    setBusy(true);
    setFailed(null);
    try {
      const me = await api.setOwnCurrency(value || null);
      updateMe(me);
      setData({ ...data, own: me.currency });
      setPicked(null);
      setDone(true);
    } catch (e) {
      setFailed(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="card"
      aria-label={t('Currency')}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h2>{t('Currency')}</h2>
      <ErrorBanner error={failed ?? error} />
      <div className="field">
        <label htmlFor="own-currency">{t('My currency')}</label>
        <select
          id="own-currency"
          value={value}
          disabled={!data || busy}
          onChange={(e) => {
            setPicked(e.target.value);
            setDone(false);
          }}
        >
          <option value="">{data ? t('The company currency, {currency}', { currency: data.company }) : t('The company currency')}</option>
          {(data?.currencies ?? []).filter((c) => c.active || c.code === own).map((c) => (
            <option key={c.code} value={c.code}>
              {c.label}
            </option>
          ))}
        </select>
      </div>
      <p className="hint">{t('Reports, dashboards and the forecast show their totals in this currency. Records keep their own currency.')}</p>
      <div className="form-actions">
        <button type="submit" className="primary" disabled={busy || !data || value === own}>
          {t('Save')}
        </button>
        <span className="hint" role="status">
          {done && t('Saved.')}
        </span>
      </div>
    </form>
  );
}
