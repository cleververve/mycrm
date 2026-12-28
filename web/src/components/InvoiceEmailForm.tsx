import { useState, type FormEvent } from 'react';

import { api, ApiError, type RecordData } from '../api';
import { useAsync } from '../hooks';
import { formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import { ErrorBanner } from './ErrorBanner';
import { BeingSent, LetterFields, letterError, SentLetters, type LetterText } from './Letter';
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
  /** Выбранный шаблон; `null` — обычный. */
  const [template, setTemplate] = useState<string | null>(null);
  const loaded = useAsync(async (signal) => ({ template, draft: await api.invoiceEmail(invoice.id, template, signal) }), [invoice.id, template], { keep: true });
  /** Что в форме; пока ничего не правили — то, что подготовила CRM. */
  const [own, setOwn] = useState<Partial<LetterText>>({});
  /** Шаблон сменили, когда тему или текст уже исправили: исправленное осталось. */
  const [kept, setKept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  if (!loaded.data) {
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
  const { draft } = loaded.data;
  // Письмо ещё от прежнего шаблона: отправить его нельзя.
  const isOld = loaded.data.template !== template;
  const { to, subject, body } = { to: draft.to ?? '', subject: draft.subject, body: draft.body, ...own };
  const field = error instanceof ApiError ? error.field : null;
  const change = (part: Partial<LetterText>) => {
    setOwn((current) => ({ ...current, ...part }));
    onTouched(true);
  };
  const choose = (id: string) => {
    setTemplate(id);
    setKept(own.subject !== undefined || own.body !== undefined);
  };
  const takeText = () => {
    setOwn(({ subject: _subject, body: _body, ...rest }) => rest);
    setKept(false);
    onTouched(own.to !== undefined);
  };
  const last = draft.emails[0];
  const isSending = last?.status === 'sending';
  const sentBefore = draft.emails.find((email) => email.status === 'sent');

  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || isOld) return;
    setBusy(true);
    setError(null);
    try {
      await api.sendInvoice(invoice.id, { to, subject, body, after: last?.id ?? null, ...(template !== null && { template }) });
      onTouched(false);
      onSent();
    } catch (e) {
      setError(letterError(e));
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
      {draft.skip_email && <p className="notice">{t('This invoice is marked Do Not Email.')}</p>}
      {isSending && <BeingSent loading={loaded.loading} onCheck={loaded.reload} />}
      {draft.templates.length > 1 && (
        <div className="field">
          <label htmlFor="email-template">{t('Template')}</label>
          <select id="email-template" value={template ?? draft.templates[0]?.id} disabled={busy} aria-describedby="email-template-hint" onChange={(e) => choose(e.target.value)}>
            {draft.templates.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
          <div className="hint" id="email-template-hint">
            {t('The attached document and the text of the letter come from it.')}
          </div>
        </div>
      )}
      <div role="status">
        {kept && !isOld && (subject !== draft.subject || body !== draft.body) && (
          <p className="notice">
            {t('The document comes from the template you chose. The subject and the text you corrected stay as they are.')}{' '}
            <button type="button" disabled={busy} onClick={takeText}>
              {t('Use the text of the template')}
            </button>
          </p>
        )}
      </div>
      <LetterFields letter={{ to, subject, body }} draft={draft} field={field} onChange={change}>
        {draft.from === null ? t('Attached: {file}.', { file: draft.file }) : t('Attached: {file}. The letter goes from {from}.', { file: draft.file, from: draft.from })}
      </LetterFields>
      <div className="form-actions">
        <button type="submit" className="primary" disabled={busy || loaded.loading || isOld || isSending || draft.is_partial || draft.from === null}>
          {busy ? t('Sending…') : draft.emails.length > 0 ? t('Send again') : t('Send', {}, 'email')}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          {t('Cancel')}
        </button>
      </div>
      <SentLetters emails={draft.emails} />
    </form>
  );
}
