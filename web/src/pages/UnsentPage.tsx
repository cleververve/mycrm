import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { api, type InvoiceStanding, type UnsentInvoice } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { LoadError } from '../components/LoadError';
import { Check, CheckAll, SendMany, SendResult } from '../components/SendMany';
import { useAsync } from '../hooks';
import { formatDate } from '../lib/fields';
import { rich, t } from '../lib/i18n';
import { INVOICE_OBJECT, isMoved, letterPath } from '../lib/invoices';
import { money } from '../lib/quoteLines';
import { Outdated, useChoice, useSendQueue, type Offer } from '../lib/sendQueue';

/** Столько записей берёт одно пакетное сохранение. */
const BATCH = 200;

/** Отменён, отменяет другой или оплачен: письмо может быть лишним, и сам счёт не отмечен. */
const isSettled = (one: InvoiceStanding) => one.credited_by !== null || one.credits !== null || one.is_paid === true;
const standingOf = (one: InvoiceStanding) => [one.credited_by !== null, one.credits !== null, one.is_paid].join();

/** Письмо, которое подготовила CRM, — если счёт всё ещё тот, что в строке. */
async function prepare(invoice: UnsentInvoice, sender: string | undefined) {
  const draft = await api.invoiceEmail(invoice.id);
  if (draft.skip_email) throw new Outdated(t('This invoice has been marked Do Not Email since this page was loaded.'));
  if (isMoved(draft.to, invoice.to)) throw new Outdated(t('The address of this customer has changed since this page was loaded: look at the row again.'));
  if (standingOf(draft) !== standingOf(invoice)) throw new Outdated(t('This invoice has been paid or cancelled since this page was loaded: look at the row again.'));
  const { subject, body } = draft;
  return () => api.sendInvoice(invoice.id, { to: invoice.to ?? '', subject, body, after: invoice.last?.id ?? null, template: draft.template, template_version: draft.template_version, unless_skipped: true, sender });
}


/** Выставленные счета, которые клиентам ещё не отправляли (docs/invoice-email.md). */
export function UnsentPage() {
  const { data, error, loading, reload } = useAsync((signal) => api.unsentInvoices(signal), [], { keep: true });
  const { me } = useObjects();
  const queue = useSendQueue((invoice: UnsentInvoice) => prepare(invoice, me?.id), (sent) => {
    choice.forget(sent);
    reload();
  });
  const invoices = data?.invoices ?? [];
  const isUnknown = (invoice: UnsentInvoice) => invoice.last?.status === 'unknown' || queue.outcomes.get(invoice.id)?.state === 'unknown';
  const choice = useChoice(
    invoices,
    (invoice): Offer => {
      const outcome = queue.outcomes.get(invoice.id)?.state;
      // Пока письмо отправляется, оно ещё может не уйти: снятый счёт из списка пропал бы.
      if (!invoice.may_send || outcome === 'sent' || invoice.last?.status === 'sending') return 'never';
      // Письма не будет, но снять со страницы можно: на бумаге отдают чаще всего тем, у кого адреса нет.
      if (!invoice.to || isUnknown(invoice)) return data?.may_skip ? 'aside' : 'never';
      return isSettled(invoice) ? 'no' : 'yes';
    },
    (invoice) => JSON.stringify([invoice.last?.id, invoice.last?.status, invoice.to, standingOf(invoice)]),
  );
  const isSending = queue.run?.isRunning === true;
  const picked = invoices.filter(choice.isChosen);
  // Адрес, который лишь скрыт от пользователя, у клиента есть: такие — только по одному.
  const unsendable = invoices.filter((invoice) => choice.offer(invoice) === 'aside' && (invoice.to === '' || isUnknown(invoice)));

  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Error | null>(null);
  /** Что отметили последним: вернуть можно сразу. */
  const [marked, setMarked] = useState<{ ids: string[]; said: string } | null>(null);
  const notice = useRef<HTMLParagraphElement>(null);
  // Нажатая кнопка уходит вместе со строками.
  useLayoutEffect(() => {
    if (marked) notice.current?.focus();
  }, [marked]);
  const mark = async (ids: string[], skip: boolean) => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    const done: string[] = [];
    const refused: string[] = [];
    try {
      for (let at = 0; at < ids.length; at += BATCH) {
        const part = ids.slice(at, at + BATCH);
        const results = await api.saveRecords(INVOICE_OBJECT, { records: part.map((id) => ({ id, skip_email: skip })) });
        results.forEach((result, n) => ('error' in result ? refused.push(result.error.message) : done.push(part[n]!)));
      }
    } catch (e) {
      setFailure(e instanceof Error ? e : new Error(String(e)));
    }
    if (refused.length > 0) setFailure(new Error(t('{count, plural, one {# invoice was not changed: {reason}} other {# invoices were not changed, the first because: {reason}}}', { count: refused.length, reason: refused[0]! })));
    const params = { count: done.length };
    if (skip && done.length > 0) setMarked({ ids: done, said: t('{count, plural, one {# invoice is marked Do Not Email and is no longer here.} other {# invoices are marked Do Not Email and are no longer here.}}', params) });
    if (!skip) {
      const kept = ids.filter((id) => !done.includes(id));
      setMarked({ ids: kept, said: t('{count, plural, one {# invoice is back in the list.} other {# invoices are back in the list.}}', params) });
    }
    setBusy(false);
    reload();
  };

  return (
    <div className="page overdue-list">
      <header className="page-header">
        <h1>{t('Ready to send')}</h1>
      </header>
      <p className="hint">{t('Issued invoices and credit notes that the customers have not been emailed yet. Nothing is sent by itself: choose what to send.')}</p>
      {error && <LoadError error={error} loading={loading} onRetry={reload} stale={data !== null} />}
      {!data && !error && <p className="empty">{t('Loading…')}</p>}
      {data?.from === null && <p className="notice">{t('Email is not set up yet. An administrator sees how to do it in Billing Settings.')}</p>}
      {data?.is_partial && <p className="notice">{t('Your roles do not show you all of an invoice, and the customer would get it without what is hidden. Ask a colleague who sees all of it to send these letters.')}</p>}
      <ErrorBanner error={failure} />
      <div className={marked ? 'form-actions' : undefined}>
        <p ref={notice} role="status" tabIndex={-1} className={marked ? undefined : 'visually-hidden'}>
          {marked?.said}
        </p>
        {marked && marked.ids.length > 0 && (
          <button type="button" disabled={busy || isSending} onClick={() => void mark(marked.ids, false)}>
            {t('Undo')}
          </button>
        )}
      </div>
      {data?.invoices.length === 0 && <p className="empty">{t('Every issued invoice is emailed or marked Do Not Email.')}</p>}
      {data && (invoices.length > 0 || queue.run) && (
        <SendMany
          queue={queue}
          choice={choice}
          customerOf={(invoice) => invoice.account?.id}
          label={t('Send letters ({count})', { count: choice.chosen.length })}
          disabled={busy || loading || error !== null || data.from === null || data.is_partial}
          listed={invoices}
          nameOf={(invoice) => invoice.name}
        >
          {data.may_skip && (
            <button type="button" disabled={busy || loading || picked.length === 0} onClick={() => void mark(picked.map((invoice) => invoice.id), true)}>
              {t('Do not email ({count})', { count: picked.length })}
            </button>
          )}
          {unsendable.length > 0 && (
            <button type="button" disabled={busy || loading} onClick={() => choice.only(unsendable)}>
              {t('Select only those that cannot be sent ({count})', { count: unsendable.length })}
            </button>
          )}
          <p role="status" className={choice.aside.length > 0 ? 'hint' : 'visually-hidden'}>
            {choice.aside.length > 0 &&
              t('Selected: {total}. Can be sent: {letters}. Can only be marked Do Not Email: {aside}. “Do not email” marks them all.', {
                total: picked.length,
                letters: choice.chosen.length,
                aside: choice.aside.length,
              })}
          </p>
        </SendMany>
      )}
      {data && invoices.length > 0 && (
        <section className="card">
          <table className="plain">
            <thead>
              <tr>
                <CheckAll choice={choice} rows={invoices} disabled={isSending || busy} label={t('Send every invoice that is neither paid nor cancelled')} />
                <th>{t('Invoice')}</th>
                <th>{t('Account')}</th>
                <th>{t('To', {}, 'email')}</th>
                <th className="number">{t('Total')}</th>
                <th>{t('Issued on')}</th>
                <th>{t('Due Date')}</th>
                <th>{t('Letter', {}, 'email')}</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((invoice) => (
                <tr key={invoice.id}>
                  <Check choice={choice} row={invoice} disabled={isSending || busy} label={choice.offer(invoice) === 'aside' ? t('Select {invoice} for Do Not Email', { invoice: invoice.name }) : t('Send {invoice}', { invoice: invoice.name })} />
                  <td>
                    <Link className="record-number" to={`/o/${INVOICE_OBJECT}/${invoice.id}`}>
                      {invoice.name}
                    </Link>
                    {invoice.kind === 'Credit note' && <div className="hint record-kind">{t('Credit note')}</div>}
                  </td>
                  <td>{invoice.account ? <Link to={`/o/account/${invoice.account.id}`}>{invoice.account.name ?? t('Account')}</Link> : '—'}</td>
                  <td>
                    <Address invoice={invoice} />
                  </td>
                  <td className="number">{money(invoice.total, invoice.currency)}</td>
                  <td>{invoice.issue_date && formatDate(invoice.issue_date)}</td>
                  <td>{invoice.due_date && formatDate(invoice.due_date)}</td>
                  <td>
                    {queue.outcomes.has(invoice.id) || queue.run?.current === invoice.id ? <SendResult queue={queue} id={invoice.id} /> : <Before invoice={invoice} />}
                    <Settled invoice={invoice} />
                    <div className="row-links">
                      {invoice.may_send && (
                        <Link to={letterPath(invoice.id)} aria-label={t('See the letter about {invoice}', { invoice: invoice.name })}>
                          {t('See the letter')}
                        </Link>
                      )}
                      {choice.offer(invoice) === 'aside' && (
                        <button type="button" className="link" disabled={isSending || busy} aria-label={t('Do not email {invoice}', { invoice: invoice.name })} onClick={() => void mark([invoice.id], true)}>
                          {t('Do not email')}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {data && data.total > invoices.length && (
        <p className="notice">{t('Shown are the {shown} oldest invoices out of {total}.', { shown: invoices.length, total: data.total })}</p>
      )}
    </div>
  );
}

function Address({ invoice }: { invoice: UnsentInvoice }) {
  if (invoice.to === null) return <span className="hint">{t('You do not see the address of this customer.')}</span>;
  if (invoice.to !== '') return <>{invoice.to}</>;
  return (
    <span className="hint">
      {rich('No address: <link>add Invoice Email</link> to the account, or send the letter from the invoice.', {
        link: (inside) => <Link to={`/o/account/${invoice.account?.id}`}>{inside}</Link>,
      })}
    </span>
  );
}

/** Почему письмо о счёте может быть лишним. */
function Settled({ invoice }: { invoice: UnsentInvoice }) {
  const { credited_by: by, credits, is_paid } = invoice;
  const other = by ?? credits;
  const link = (inside: ReactNode) => <Link to={`/o/${INVOICE_OBJECT}/${other?.id}`}>{inside}</Link>;
  let said: ReactNode;
  if (by) said = by.id ? rich('Cancelled by credit note <link>{number}</link>', { link, number: by.name }) : t('Cancelled by a credit note');
  else if (credits) said = credits.id ? rich('Cancels invoice <link>{number}</link>', { link, number: credits.name }) : t('Cancels another invoice');
  else if (is_paid) said = invoice.kind === 'Credit note' ? t('Nothing is left on this credit note') : t('Paid');
  return said ? <div className="hint">{said}</div> : null;
}

/** Чем кончилась прежняя попытка и почему строку не выбрать. */
function Before({ invoice }: { invoice: UnsentInvoice }) {
  const { last } = invoice;
  if (last?.status === 'failed') return <span className="email-problem">{last.error ? t('Not sent: {reason}', { reason: last.error }) : t('Not sent')}</span>;
  if (last?.status === 'sending') return <span className="hint">{t('A letter is being sent right now. How that ended is known in five minutes at most.')}</span>;
  if (last?.status === 'unknown') return <span className="email-problem">{t('Not known whether an earlier letter was sent: ask the customer, then send it from the invoice or mark it Do Not Email.')}</span>;
  if (!invoice.may_send) return <span className="hint">{t('You may not send this invoice.')}</span>;
  return null;
}
