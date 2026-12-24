import { useState, type FormEvent } from 'react';
import { useBlocker } from 'react-router-dom';

import { api, ApiError, type BillingSettings } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync, useUnloadWarning } from '../hooks';

/** Номера счетов, срок оплаты и часовой пояс (`docs/billing.md`). */
export function BillingSettingsPage() {
  const loaded = useAsync((signal) => api.billingSettings(signal), []);
  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data) return <p className="empty">Loading…</p>;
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
      setStatus('Saved');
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
        <h1>Billing settings</h1>
        <button type="submit" className="primary" disabled={busy || !changed}>
          Save
        </button>
      </header>
      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label="Unsaved changes">
          <span>The settings have unsaved changes.</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            Stay
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            Discard them
          </button>
        </div>
      )}
      <ErrorBanner error={error} />
      <p className="hint" role="status">
        {status}
      </p>
      <section className="card fields">
        {input('invoice_format', 'Invoice number', 'Zeros in braces are the number itself: INV-{000000} makes INV-000001.')}
        {input('next_invoice', 'Next invoice', 'It only goes up: earlier numbers are already used.', 'number')}
        {input('credit_format', 'Credit note number', 'Credit notes have numbers of their own.')}
        {input('next_credit', 'Next credit note', 'It only goes up: earlier numbers are already used.', 'number')}
        {input('payment_days', 'Days to pay', 'From the issue date to the due date. An account can have its own.', 'number')}
        {input('time_zone', 'Time zone', 'When a new day starts for invoices, for example Europe/Kyiv. Empty means UTC.')}
      </section>
    </form>
  );
}
