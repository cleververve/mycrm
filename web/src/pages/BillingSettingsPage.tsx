import { useState, type FormEvent } from 'react';
import { useBlocker } from 'react-router-dom';

import { api, ApiError, type BillingSettings } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync, useUnloadWarning } from '../hooks';
import { t } from '../lib/i18n';

/** Номера счетов, срок оплаты и часовой пояс (`docs/billing.md`). */
export function BillingSettingsPage() {
  const loaded = useAsync((signal) => api.billingSettings(signal), []);
  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data) return <p className="empty">{t('Loading…')}</p>;
  return <SettingsForm loaded={loaded.data} />;
}

function SettingsForm({ loaded }: { loaded: BillingSettings }) {
  const [saved, setSaved] = useState(loaded);
  const [draft, setDraft] = useState(loaded);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);
  const wrong = error instanceof ApiError ? error.field : null;
  useUnloadWarning(changed);
  const blocker = useBlocker(changed);

  const patch = (change: Partial<BillingSettings>) => {
    setStatus('');
    setDraft((current) => ({ ...current, ...change }));
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const next = await api.saveBillingSettings(draft);
      setSaved(next);
      setDraft(next);
      setStatus(t('Saved'));
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };
  const input = (name: keyof BillingSettings, label: string, hint: string, type: 'text' | 'number' = 'text') => (
    <div className="field">
      <label htmlFor={`billing-${name}`}>{label}</label>
      <input
        id={`billing-${name}`}
        type={type}
        disabled={busy}
        required={name !== 'time_zone'}
        value={draft[name] ?? ''}
        aria-invalid={wrong === name}
        onChange={(e) => patch({ [name]: type === 'number' ? Number(e.target.value) : e.target.value || null })}
      />
      <div className="hint">{hint}</div>
    </div>
  );

  return (
    <form className="page billing-settings" onSubmit={save}>
      <header className="page-header">
        <h1>{t('Billing settings')}</h1>
        <button type="submit" className="primary" disabled={busy || !changed}>
          {t('Save')}
        </button>
      </header>
      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label={t('Unsaved changes')}>
          <span>{t('The settings have unsaved changes.')}</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            {t('Stay')}
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            {t('Discard them')}
          </button>
        </div>
      )}
      <ErrorBanner error={error} />
      <p className="hint" role="status">
        {status}
      </p>
      <section className="card fields">
        {input('invoice_format', t('Invoice number'), t('Zeros in braces are the number itself: {format} makes {number}.', { format: 'INV-{000000}', number: 'INV-000001' }))}
        {input('next_invoice', t('Next invoice'), t('It only goes up: earlier numbers are already used.'), 'number')}
        {input('credit_format', t('Credit note number'), t('Credit notes have numbers of their own.'))}
        {input('next_credit', t('Next credit note'), t('It only goes up: earlier numbers are already used.'), 'number')}
        {input('payment_days', t('Days to pay'), t('From the issue date to the due date. An account can have its own.'), 'number')}
        {input('time_zone', t('Time zone'), t('When a new day starts for invoices, for example Europe/Kyiv. Empty means UTC.'))}
      </section>
    </form>
  );
}
