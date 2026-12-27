import { useState, type FormEvent } from 'react';
import { useBlocker } from 'react-router-dom';

import { api, ApiError, type BillingSettings } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync, useUnloadWarning } from '../hooks';
import { t } from '../lib/i18n';
import { reminderSteps } from '../lib/invoices';

/** Номера счетов, срок оплаты, часовой пояс и сроки напоминаний (`docs/billing.md`). */
export function BillingSettingsPage() {
  const loaded = useAsync((signal) => api.billingSettings(signal), []);
  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data) return <p className="empty">{t('Loading…')}</p>;
  return (
    <>
      <SettingsForm loaded={loaded.data} />
      <div className="page">
        <MailStatus />
      </div>
    </>
  );
}

/** Почта, которой уходят счета: настраивают её на сервере, здесь только видно, работает ли она (`docs/invoice-email.md`). */
function MailStatus() {
  const loaded = useAsync((signal) => api.mailSettings(signal), []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  const mail = loaded.data;

  const check = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setStatus(t('Checking…'));
    try {
      await api.checkMail();
      setStatus(t('The mail server let CRM in.'));
    } catch (e) {
      setStatus('');
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card mail-status" aria-labelledby="mail-title">
      <h2 id="mail-title">{t('Email for invoices')}</h2>
      <ErrorBanner error={loaded.error ?? error} />
      {mail?.configured && (
        <p>
          {mail.user
            ? t('Invoices are sent from {from} through {server}, signed in as {user}.', { from: mail.from ?? '', server: mail.server ?? '', user: mail.user })
            : t('Invoices are sent from {from} through {server}.', { from: mail.from ?? '', server: mail.server ?? '' })}
        </p>
      )}
      {mail && !mail.configured && (
        <>
          <p>{mail.problem ? t('Email is off, its settings have a mistake: {problem}.', { problem: mail.problem }) : t('Email is not set up yet, so invoices cannot be sent from CRM.')}</p>
          <p className="hint">
            {t('Whoever looks after the server adds these lines to its settings file and restarts CRM. The password stays in that file.')}
          </p>
          <pre className="mail-example">{EXAMPLE}</pre>
        </>
      )}
      {mail?.configured && (
        <div className="form-actions">
          {/* Не `disabled`: у выключенной кнопки пропал бы фокус. */}
          <button type="button" aria-disabled={busy} onClick={check}>
            {t('Check the connection')}
          </button>
          <span className="hint" role="status">
            {status}
          </span>
        </div>
      )}
    </section>
  );
}

const EXAMPLE = `CRM_SMTP_HOST=smtp.example.com
CRM_SMTP_PORT=465
CRM_SMTP_USER=billing@example.com
CRM_SMTP_PASSWORD=…
CRM_SMTP_FROM="Example <billing@example.com>"`;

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
  const input = (name: Exclude<keyof BillingSettings, 'reminder_days'>, label: string, hint: string, type: 'text' | 'number' = 'text') => (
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
        <fieldset className="plain-fieldset wide reminder-days" aria-describedby="reminder-days-hint">
          <legend>{t('When it is time to remind of an overdue invoice')}</legend>
          {reminderSteps().map((step, n) => (
            <div key={step} className="field">
              <label htmlFor={`billing-reminder-${n}`}>{step}</label>
              <input
                id={`billing-reminder-${n}`}
                type="number"
                min={1}
                max={365}
                required
                disabled={busy}
                value={draft.reminder_days[n]}
                aria-invalid={wrong === 'reminder_days'}
                onChange={(e) => patch({ reminder_days: draft.reminder_days.map((days, at) => (at === n ? Number(e.target.value) : days)) as BillingSettings['reminder_days'] })}
              />
            </div>
          ))}
          <div className="hint" id="reminder-days-hint">
            {t('Days after the due date. CRM only shows who is due: you send the reminders yourself.')}
          </div>
        </fieldset>
      </section>
    </form>
  );
}
