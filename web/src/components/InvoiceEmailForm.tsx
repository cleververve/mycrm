import { useEffect, useRef, useState, type FormEvent } from 'react';

import { api, ApiError, type InvoiceEmail, type RecordData } from '../api';
import { useAsync } from '../hooks';
import { formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import { isUncertain } from '../lib/uncertain';
import { ErrorBanner } from './ErrorBanner';
import { LoadError } from './LoadError';

interface Props {
  invoice: RecordData;
  /** Набрали ли в форме что-то своё. */
  onTouched: (touched: boolean) => void;
  onSent: () => void;
  onCancel: () => void;
}

/** Письмо со счётом: кому, тема, текст. Ниже — письма, которые уже отправляли (docs/invoice-email.md). */
export function InvoiceEmailForm({ invoice, onTouched, onSent, onCancel }: Props) {
  const loaded = useAsync((signal) => api.invoiceEmail(invoice.id, signal), [invoice.id], { keep: true });
  /** Что в форме; пока ничего не правили — то, что подготовила CRM. */
  const [own, setOwn] = useState<{ to?: string; subject?: string; body?: string }>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const first = useRef<HTMLInputElement>(null);
  const ready = loaded.data !== null;
  useEffect(() => first.current?.focus(), [ready]);

  const draft = loaded.data;
  if (!draft) {
    return (
      <>
        {loaded.error ? <LoadError error={loaded.error} loading={loaded.loading} onRetry={loaded.reload} /> : <p className="empty">{t('Loading…')}</p>}
        <div className="form-actions">
          <button type="button" onClick={onCancel}>
            {t('Cancel')}
          </button>
        </div>
      </>
    );
  }
  const { to, subject, body } = { to: draft.to ?? '', subject: draft.subject, body: draft.body, ...own };
  const field = error instanceof ApiError ? error.field : null;
  const change = (part: typeof own) => {
    setOwn((current) => ({ ...current, ...part }));
    onTouched(true);
  };
  const last = draft.emails[0];
  const isSending = last?.status === 'sending';
  const sentBefore = draft.emails.find((email) => email.status === 'sent');

  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.sendInvoice(invoice.id, { to, subject, body, after: last?.id ?? null });
      onTouched(false);
      onSent();
    } catch (e) {
      const failed = e instanceof Error ? e : new Error(String(e));
      // Ответа не было — что стало с письмом, скажет список ниже.
      setError(!(failed instanceof ApiError) && isUncertain(failed) ? new Error(t('The answer did not arrive: see below whether the letter was sent before you send it again.')) : failed);
      loaded.reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="invoice-email" aria-label={t('Letter to the customer')} onSubmit={send}>
      <ErrorBanner error={error} />
      {loaded.error && <LoadError error={loaded.error} loading={loaded.loading} onRetry={loaded.reload} stale />}
      {draft.from === null && <p className="notice">{t('Email is not set up yet. An administrator sees how to do it in Billing Settings.')}</p>}
      {draft.is_partial && (
        <p className="notice">{t('Your roles do not show you all of this invoice, and the customer would get it without what is hidden. Ask a colleague who sees all of it to send it.')}</p>
      )}
      {sentBefore && (
        <p className="notice">
          {sentBefore.recipients.length > 0
            ? t('Already sent on {date} to {recipients}.', { date: formatDateTime(sentBefore.created_date), recipients: sentBefore.recipients.join(', ') })
            : t('Already sent on {date}.', { date: formatDateTime(sentBefore.created_date) })}
        </p>
      )}
      {isSending && (
        <p className="notice" role="status">
          {t('A letter is being sent right now. How that ended is known in five minutes at most.')}{' '}
          <button type="button" disabled={loaded.loading} onClick={loaded.reload}>
            {t('Check again')}
          </button>
        </p>
      )}
      <div className="field">
        <label htmlFor="email-to">{t('To', {}, 'email')}</label>
        <input ref={first} id="email-to" type="text" required value={to} aria-invalid={field === 'to'} aria-describedby="email-to-hint" onChange={(e) => change({ to: e.target.value })} />
        <div className="hint" id="email-to-hint">
          {draft.to === null ? t('You do not see the address for invoices of this account. Several addresses are separated by commas.') : draft.to === '' ? t('The account has no address for invoices: fill in its field Invoice Email, and it will be here next time.') : t('Several addresses are separated by commas.')}
        </div>
        {draft.contacts.length > 0 && (
          <select
            aria-label={t('Add a contact')}
            value=""
            onChange={(e) => {
              const email = e.target.value;
              if (!to.toLowerCase().split(/[,;\s]+/).includes(email.toLowerCase())) change({ to: to.trim() === '' ? email : `${to.trim().replace(/[,;]$/, '')}, ${email}` });
            }}
          >
            <option value="">{t('Add a contact…')}</option>
            {draft.contacts.map((contact) => (
              <option key={`${contact.name} ${contact.email}`} value={contact.email}>
                {`${contact.name} — ${contact.email}`}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="field">
        <label htmlFor="email-subject">{t('Subject', {}, 'email')}</label>
        <input id="email-subject" type="text" required maxLength={300} value={subject} aria-invalid={field === 'subject'} onChange={(e) => change({ subject: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="email-body">{t('Text', {}, 'email')}</label>
        <textarea id="email-body" required rows={8} maxLength={20000} value={body} aria-invalid={field === 'body'} onChange={(e) => change({ body: e.target.value })} />
        <div className="hint">
          {draft.from === null ? t('Attached: {file}.', { file: draft.file }) : t('Attached: {file}. The letter goes from {from}.', { file: draft.file, from: draft.from })}
        </div>
      </div>
      <div className="form-actions">
        <button type="submit" className="primary" disabled={busy || loaded.loading || isSending || draft.is_partial || draft.from === null}>
          {busy ? t('Sending…') : draft.emails.length > 0 ? t('Send again') : t('Send', {}, 'email')}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          {t('Cancel')}
        </button>
      </div>
      {draft.emails.length > 0 && (
        <>
          <h3>{t('Letters sent earlier')}</h3>
          <ul className="sent-emails">
            {draft.emails.map((email) => (
              <li key={email.id}>
                <SentEmail email={email} />
              </li>
            ))}
          </ul>
        </>
      )}
    </form>
  );
}

function SentEmail({ email }: { email: InvoiceEmail }) {
  const outcome = {
    sending: t('Being sent'),
    sent: t('Sent', {}, 'email'),
    failed: email.error ? t('Not sent: {reason}', { reason: email.error }) : t('Not sent'),
    unknown: t('Not known whether it was sent'),
  }[email.status];
  return (
    <details>
      <summary>
        <span className={email.status === 'sent' ? undefined : 'email-problem'}>{outcome}</span>
        <span className="hint">
          {[formatDateTime(email.created_date), email.sent_by, email.recipients.join(', ')].filter(Boolean).join(' · ')}
        </span>
      </summary>
      {email.body === null ? (
        <p className="hint">{t('The text is not shown: it names what your roles do not show you.')}</p>
      ) : (
        <>
          <p>{email.subject}</p>
          <p className="email-text">{email.body}</p>
        </>
      )}
    </details>
  );
}
