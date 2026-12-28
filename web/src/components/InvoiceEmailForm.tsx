import { useRef, useState, type FormEvent } from 'react';

import { api, ApiError, type RecordData } from '../api';
import { useAsync } from '../hooks';
import { formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import { isCreditNote } from '../lib/invoices';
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
  /** Выбранный шаблон; `null` — не выбирали. */
  const [template, setTemplate] = useState<string | null>(null);
  /** Шаблон письма, которое на экране: перечитывают письмо по нему же, даже если обычным тем временем стал другой. */
  const shown = useRef<string | null>(null);
  const loaded = useAsync(
    async (signal) => {
      const draft = await api.invoiceEmail(invoice.id, template ?? shown.current, signal);
      if (!signal.aborted) shown.current = draft.template;
      return { template, draft };
    },
    [invoice.id, template],
    { keep: true },
  );
  /** Что в форме; пока ничего не правили — то, что подготовила CRM. */
  const [own, setOwn] = useState<Partial<LetterText>>({});
  /** Что подготовила CRM, когда тему или текст начали править: с тех пор другое — шаблон сменили, а исправленное осталось. */
  const [basis, setBasis] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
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
  const prepared = JSON.stringify([draft.subject, draft.body]);
  const change = (part: Partial<LetterText>) => {
    if (part.to === undefined && basis === null) setBasis(prepared);
    setOwn((current) => ({ ...current, ...part }));
    onTouched(true);
  };
  const choose = (id: string) => {
    setTemplate(id);
    setError(null);
  };
  const takeText = () => {
    setOwn(({ subject: _subject, body: _body, ...rest }) => rest);
    setBasis(null);
    onTouched(own.to !== undefined);
    // Кнопка сейчас исчезнет вместе с пояснением.
    form.current?.querySelector('textarea')?.focus();
  };
  const last = draft.emails[0];
  const isSending = last?.status === 'sending';
  const sentBefore = draft.emails.find((email) => email.status === 'sent');

  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || loaded.loading || isOld) return;
    setBusy(true);
    setError(null);
    try {
      await api.sendInvoice(invoice.id, { to, subject, body, after: last?.id ?? null, template: draft.template, template_version: draft.template_version });
      onTouched(false);
      onSent();
    } catch (e) {
      setError(letterError(e));
      // Шаблон удалили: дальше — письмо обычного.
      if (e instanceof ApiError && e.code === 'not_found') {
        shown.current = null;
        setTemplate(null);
      }
      loaded.reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form ref={form} className="invoice-email" aria-label={t('Letter to the customer')} onSubmit={send}>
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
          <select id="email-template" value={template ?? draft.template} disabled={busy} aria-describedby="email-template-hint" onChange={(e) => choose(e.target.value)}>
            {draft.templates.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
          <div className="hint" id="email-template-hint">
            {isCreditNote(invoice)
              ? t('The attached document comes from it. The text of a letter with a credit note is always the standard one.')
              : t('The attached document and the text of the letter come from it.')}
          </div>
        </div>
      )}
      <div role="status">
        {basis !== null && basis !== prepared && !isOld && (subject !== draft.subject || body !== draft.body) && (
          <p className="notice">
            {t('The text of the template is different now. The subject and the text you corrected stay as they are.')}{' '}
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
