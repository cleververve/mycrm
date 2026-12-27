import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';

import { api, ApiError, type OverdueInvoice, type ReminderStep } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { LeaveGuard } from '../components/LeaveGuard';
import { BeingSent, LetterFields, letterError, SentLetters, type LetterText } from '../components/Letter';
import { LoadError } from '../components/LoadError';
import { useAsync } from '../hooks';
import { formatDate, formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import { INVOICE_OBJECT, OVERDUE_PATH, REMINDER_INVOICES, reminderDue, reminderSteps } from '../lib/invoices';
import { money } from '../lib/quoteLines';

/** Напомнить клиенту о долге: счета, ступень, письмо (docs/reminders.md). */
export function ReminderPage() {
  const { id = '' } = useParams();
  return <Reminder key={id} id={id} />;
}

function Reminder({ id }: { id: string }) {
  /** Что выбрал пользователь; `null` — предложенное CRM. */
  const [choice, setChoice] = useState<{ step: ReminderStep | null; invoices: string[] | null }>({ step: null, invoices: null });
  const loaded = useAsync((signal) => api.reminder(id, choice, signal), [id, choice], { keep: true });
  /** Что набрали сами; остальное подготовила CRM. */
  const [own, setOwn] = useState<Partial<LetterText>>({});
  /** Что было подготовлено, когда текст начали править. */
  const [prepared, setPrepared] = useState<Pick<LetterText, 'subject' | 'body'> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);

  const draft = loaded.data;
  const back = <Link to={OVERDUE_PATH}>{t('All overdue accounts')}</Link>;
  if (sentTo !== null) {
    return (
      <div className="page reminder">
        <header className="page-header">
          <h1>{t('Payment reminder')}</h1>
        </header>
        <p role="status">{t('The reminder is sent to {recipients}.', { recipients: sentTo })}</p>
        <p>
          {back} · <Link to={`/o/account/${id}`}>{draft?.account.name ?? t('Account')}</Link>
        </p>
      </div>
    );
  }
  if (!draft) {
    return (
      <div className="page reminder">
        {loaded.error ? <LoadError error={loaded.error} loading={loaded.loading} onRetry={loaded.reload} /> : <p className="empty">{t('Loading…')}</p>}
      </div>
    );
  }

  const letter: LetterText = { to: draft.to ?? '', subject: draft.subject, body: draft.body, ...own };
  // Оплаченный или поставленный на паузу счёт из выбора уходит, снятый в него не возвращается.
  const chosen = draft.invoices.filter((one) => (choice.invoices ?? draft.chosen).includes(one.id) && one.may_remind && !one.is_paused).map((one) => one.id);
  const step = choice.step ?? draft.step;
  const field = error instanceof ApiError ? error.field : null;
  const last = draft.emails[0];
  const isSending = last?.status === 'sending';
  const before = draft.emails.find((email) => email.status === 'sent' || email.status === 'unknown');
  // Свои слова — о прежнем выборе: подготовленные с тех пор стали другими.
  const isStale = prepared !== null && (prepared.subject !== draft.subject || prepared.body !== draft.body);
  const change = (part: Partial<LetterText>) => {
    if (part.to !== undefined) return setOwn({ ...own, ...part });
    // Тема и текст — об одном и том же: поправили что-то одно — остаются оба.
    setOwn({ ...own, subject: letter.subject, body: letter.body, ...part });
    if (prepared === null) setPrepared({ subject: draft.subject, body: draft.body });
  };
  const toggle = (invoice: OverdueInvoice, on: boolean) =>
    setChoice({ ...choice, invoices: draft.invoices.map((one) => one.id).filter((one) => (one === invoice.id ? on : chosen.includes(one))) });

  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const invoices = draft.invoices.filter((one) => chosen.includes(one.id)).map(({ id: invoice, balance }) => ({ id: invoice, balance }));
      await api.sendReminder(id, { ...letter, step, invoices, after: last?.id ?? null });
      setOwn({});
      setSentTo(letter.to);
    } catch (e) {
      setError(letterError(e));
      loaded.reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page reminder">
      {Object.keys(own).length > 0 && <LeaveGuard question={t('The letter is not sent. Leave the page?')} />}
      <header className="page-header">
        <h1>{t('Payment reminder')}</h1>
      </header>
      <p>
        <Link to={`/o/account/${id}`}>{draft.account.name ?? t('Account')}</Link> · {back}
      </p>
      <ErrorBanner error={error} />
      {loaded.error && <LoadError error={loaded.error} loading={loaded.loading} onRetry={loaded.reload} stale />}
      {draft.invoices.length === 0 ? (
        <p className="empty">{t('This account has no overdue invoices.')}</p>
      ) : (
        <form className="invoice-email" aria-label={t('Letter to the customer')} onSubmit={send}>
          <section className="card" aria-label={t('Overdue invoices')}>
            <table className="plain">
              <thead>
                <tr>
                  <th>
                    <span className="visually-hidden">{t('In the letter')}</span>
                  </th>
                  <th>{t('Invoice')}</th>
                  <th>{t('Due Date')}</th>
                  <th className="number">{t('To pay')}</th>
                  <th className="number">{t('Reminded', {}, 'times')}</th>
                </tr>
              </thead>
              <tbody>
                {draft.invoices.map((one) => (
                  <InvoiceRow key={one.id} invoice={one} isChosen={chosen.includes(one.id)} onToggle={(on) => toggle(one, on)} />
                ))}
              </tbody>
            </table>
          </section>
          {chosen.length === 0 && <p className="notice">{t('Choose at least one invoice. An invoice on pause can be reminded of again once you clear Do Not Remind Until in it.')}</p>}
          {chosen.length > REMINDER_INVOICES && <p className="notice">{t('A letter reminds of at most {count} invoices: send another one about the rest.', { count: REMINDER_INVOICES })}</p>}
          {draft.credit.length > 0 && (
            <p className="notice">
              {t('This customer has {amount} left on credit notes: apply them to the invoices first, or the letter asks for more than is owed.', { amount: draft.credit.map((c) => money(c.amount, c.currency)).join(' + ') })}
            </p>
          )}
          {draft.from === null && <p className="notice">{t('Email is not set up yet. An administrator sees how to do it in Billing Settings.')}</p>}
          {draft.is_partial && (
            <p className="notice">{t('Your roles do not show you all of these invoices, and the customer would get them without what is hidden. Ask a colleague who sees all of them to send the reminder.')}</p>
          )}
          {before && (
            <p className="notice">
              {t('Last reminded on {date}: {step}.', { date: formatDateTime(before.created_date), step: reminderSteps()[before.step - 1]! })}
            </p>
          )}
          {isSending && <BeingSent loading={loaded.loading} onCheck={loaded.reload} />}
          <div className="field reminder-step">
            <label htmlFor="reminder-step">{t('Which reminder')}</label>
            <select id="reminder-step" value={step} onChange={(e) => setChoice({ ...choice, step: Number(e.target.value) as ReminderStep })}>
              {reminderSteps().map((name, n) => (
                <option key={name} value={n + 1}>
                  {n + 1 === draft.next_step ? t('{step} (next)', { step: name }) : name}
                </option>
              ))}
            </select>
            {chosen.length > 0 && <div className="hint">{reminderDue(draft.remind_on === null ? null : draft.next_step, draft.remind_on, draft.is_due)}</div>}
          </div>
          {isStale && (
            <p className="notice">
              {t('You have changed the text, so it stays the same when you choose other invoices or another reminder: check what it says.')}{' '}
              <button
                type="button"
                onClick={() => {
                  setOwn(own.to === undefined ? {} : { to: own.to });
                  setPrepared(null);
                }}
              >
                {t('Take the prepared text')}
              </button>
            </p>
          )}
          <LetterFields letter={letter} draft={draft} field={field} rows={16} focus={false} onChange={change}>
            {t('{count, plural, one {The PDF of # invoice is attached.} other {The PDFs of # invoices are attached.}}', { count: chosen.length })}
            {draft.from !== null && ` ${t('The letter goes from {from}.', { from: draft.from })}`}
          </LetterFields>
          <div className="form-actions">
            <button
              type="submit"
              className="primary"
              disabled={busy || loaded.loading || loaded.error !== null || isSending || draft.is_partial || draft.from === null || chosen.length === 0 || chosen.length > REMINDER_INVOICES}
            >
              {busy ? t('Sending…') : t('Send the reminder')}
            </button>
          </div>
        </form>
      )}
      <SentLetters emails={draft.emails} about={(email) => [reminderSteps()[email.step - 1], email.invoices.join(', ')].filter(Boolean).join(': ')} />
    </div>
  );
}

function InvoiceRow({ invoice, isChosen, onToggle }: { invoice: OverdueInvoice; isChosen: boolean; onToggle: (on: boolean) => void }) {
  const note = invoice.is_paused
    ? [invoice.remind_after === null ? t('On pause') : t('On pause until {date}', { date: formatDate(invoice.remind_after) }), invoice.remind_note].filter(Boolean).join(': ')
    : !invoice.may_remind && t('You may not change this invoice, so you cannot remind of it.');
  return (
    <tr className={isChosen ? undefined : 'not-chosen'}>
      <td className="check">
        <input
          type="checkbox"
          checked={isChosen}
          disabled={invoice.is_paused || !invoice.may_remind}
          aria-label={t('Remind of {invoice}', { invoice: invoice.name })}
          onChange={(e) => onToggle(e.target.checked)}
        />
      </td>
      <td>
        <Link className="record-number" to={`/o/${INVOICE_OBJECT}/${invoice.id}`}>{invoice.name}</Link>
        {note && <div className="hint">{note}</div>}
      </td>
      <td>
        {formatDate(invoice.due_date)} <span className="hint">{t('{count, plural, one {# day} other {# days}}', { count: invoice.days })}</span>
      </td>
      <td className="number">{money(invoice.balance, invoice.currency)}</td>
      <td className="number">{invoice.reminders || '—'}</td>
    </tr>
  );
}
