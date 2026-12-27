import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';

import { api, ApiError, type RecordData } from '../api';
import { useAsync } from '../hooks';
import { EMAIL_HASH, INVOICE_OBJECT, PAYMENT_OBJECT, isCreditNote, isDraft, localToday, openBalance } from '../lib/invoices';
import { money } from '../lib/quoteLines';
import { isUncertain, uncertainError } from '../lib/uncertain';
import { ErrorBanner } from './ErrorBanner';
import { InvoiceEmailForm } from './InvoiceEmailForm';
import { useUnsaved } from './LeaveGuard';
import { LoadError } from './LoadError';
import { rich, t } from '../lib/i18n';

type Step = 'issue' | 'payment' | 'credit' | 'apply' | 'email';

interface Props {
  invoice: RecordData;
  canCreate: boolean;
  onChanged: () => Promise<void>;
}

/** Что делают со счётом: выставить, отметить оплату, выписать кредит-ноту, зачесть её. */
export function InvoiceActions({ invoice, canCreate, onChanged }: Props) {
  const navigate = useNavigate();
  // Ссылка со страницы «Ready to send» ведёт сразу к письму.
  const { hash } = useLocation();
  const [step, setStep] = useState<Step | null>(hash === EMAIL_HASH && !isDraft(invoice) ? 'email' : null);
  /** В открытой форме что-то набрали. */
  const [touched, setTouched] = useState(false);
  const page = useUnsaved(step === 'payment' ? t('the payment') : step === 'email' ? t('the letter') : t('the credit note'), step !== null && touched);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  /** Ответа на прошлую отправку не было: она могла и записаться. */
  const [uncertain, setUncertain] = useState(false);
  /** Почему карточку не удалось перечитать после сохранения. */
  const [unread, setUnread] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  const [payment, setPayment] = useState({ amount: '', paid_on: '', method: '', reference: '' });
  const [again, setAgain] = useState<boolean | null>(null);
  const [reason, setReason] = useState('');
  const [credit, setCredit] = useState({ id: '', amount: '' });

  const balance = openBalance(invoice);
  const isCredit = isCreditNote(invoice);
  const payments = useAsync((signal) => api.describe(PAYMENT_OBJECT, signal).catch(() => null), []);
  const canPay = payments.data?.permissions.create === true;
  // Кредит-ноты того же клиента с остатком; чужая валюта не подходит.
  const notes = useAsync(
    async (signal) => {
      if (isCredit || balance <= 0) return [];
      const page = await api.listRecords(
        INVOICE_OBJECT,
        {
          filter: {
            conditions: [
              { field: 'account_id', op: 'eq', value: String(invoice.account_id) },
              { field: 'currency', op: 'eq', value: String(invoice.currency) },
              { field: 'status', op: 'eq', value: 'Issued' },
              { field: 'balance', op: 'lt', value: 0 },
            ],
          },
          sort: 'issue_date',
          limit: 200,
        },
        signal,
      );
      return page.records;
    },
    [invoice],
  );
  const usable = notes.data ?? [];
  /** Выбранную ноту могли зачесть целиком, пока форма открыта. */
  const note = usable.some((n) => n.id === credit.id) ? credit.id : '';
  const credited = useAsync(
    async (signal) => {
      if (isCredit || isDraft(invoice)) return null;
      const page = await api.listRecords(
        INVOICE_OBJECT,
        { filter: { conditions: [{ field: 'credited_invoice_id', op: 'eq', value: invoice.id }] }, limit: 1 },
        signal,
      );
      return page.records[0] ?? null;
    },
    [invoice],
  );

  const open = (next: Step) => {
    setError(null);
    setUncertain(false);
    setStatus('');
    setStep(next);
    setTouched(false);
    if (next === 'payment') setPayment({ amount: String(balance), paid_on: localToday(), method: '', reference: '' });
    if (next === 'credit') {
      setAgain(null);
      setReason('');
    }
    if (next === 'apply') setCredit({ id: usable[0]?.id ?? '', amount: '' });
  };
  /** Перечитать карточку; не вышло — на ней прежние суммы, и об этом сказано. */
  const refresh = async () => {
    setSaving(true);
    try {
      await onChanged();
      setUnread(null);
    } catch (e) {
      setUnread(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setSaving(false);
    }
  };
  /** Повторить можно, только увидев, что стало со счётом. */
  const blind = uncertain && unread !== null;
  /** `said` нет — открывается другая запись, и эту перечитывать нельзя: она заняла бы место новой. */
  const run = async (action: () => Promise<unknown>, said?: string, what?: string) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setUncertain(false);
    try {
      await action();
      if (said === undefined) return;
      setStep(null);
      setStatus(said);
    } catch (e) {
      const failed = e instanceof Error ? e : new Error(String(e));
      if (what === undefined || !isUncertain(failed)) {
        setError(failed);
        setSaving(false);
        return;
      }
      setError(uncertainError(what, isCredit
        ? t('Check what is left to pay and the related lists of this credit note before you try again.')
        : t('Check what is left to pay and the related lists of this invoice before you try again.'), failed));
      setUncertain(true);
    }
    await refresh();
  };
  const issue = () =>
    run(async () => {
      try {
        await api.issueInvoice(invoice.id, invoice.total == null ? null : Number(invoice.total));
      } catch (e) {
        // CRM пересчитала черновик: показать, каким он стал.
        if (e instanceof ApiError && e.code === 'invoice_changed') await onChanged();
        throw e;
      }
    }, t(isCredit ? 'The credit note is issued.' : 'The invoice is issued.'));
  const cancel = (
    <button type="button" disabled={saving} onClick={() => setStep(null)}>
      {t('Cancel')}
    </button>
  );
  const left = (
    <span className="hint">
      {isDraft(invoice)
        ? t(isCredit ? 'This credit note is a draft: the customer owes nothing yet.' : 'This invoice is a draft: the customer owes nothing yet.')
        : balance === 0
          ? t('Nothing is left to pay.')
          : isCredit
            ? t('We owe the customer {amount}: refund it or apply it to an invoice.', { amount: money(-balance, invoice.currency) })
            : t('The customer owes {amount}.', { amount: money(balance, invoice.currency) })}
      {credited.data && (
        <>
          {' '}
          {rich('Credited by <link>{name}</link>.', {
            name: String(credited.data.name),
            link: (inside) => <Link to={`/o/${INVOICE_OBJECT}/${credited.data?.id}`}>{inside}</Link>,
          })}
        </>
      )}
    </span>
  );

  return (
    <section className="card invoice-actions" aria-label={t('What to do with it')}>
      <ErrorBanner error={error} />
      <p className={unread && status ? undefined : 'visually-hidden'} role="status">
        {status}
      </p>
      <LoadError error={unread} loading={saving} onRetry={refresh} stale />
      {step !== null && uncertain && !unread && <p>{left}</p>}
      {step === null && (
        <div className="form-actions">
          {isDraft(invoice) && (
            <button type="button" className="primary" onClick={() => open('issue')}>
              {t('Issue…')}
            </button>
          )}
          {balance !== 0 && canPay && (
            <button type="button" className="primary" onClick={() => open('payment')}>
              {isCredit ? t('Record a refund…') : t('Record a payment…')}
            </button>
          )}
          {balance > 0 && canPay && usable.length > 0 && (
            <button type="button" onClick={() => open('apply')}>
              {t('Apply a credit note…')}
            </button>
          )}
          {!isDraft(invoice) && (
            <button type="button" onClick={() => open('email')}>
              {t('Email…')}
            </button>
          )}
          {!isDraft(invoice) && !isCredit && canPay && canCreate && credited.data === null && (
            <button type="button" onClick={() => open('credit')}>
              {t('Credit this invoice…')}
            </button>
          )}
          {left}
        </div>
      )}
      {step === 'issue' && (
        <div className="form-actions">
          <span>
            {invoice.total == null
              ? t(isCredit
                ? 'The credit note gets its number and can no longer be changed. Issue it?'
                : 'The invoice gets its number and can no longer be changed. Issue it?')
              : t(isCredit
                ? 'The credit note for {amount} gets its number and can no longer be changed. Issue it?'
                : 'The invoice for {amount} gets its number and can no longer be changed. Issue it?', { amount: money(invoice.total, invoice.currency) })}
          </span>
          <button
            type="button"
            className="primary"
            autoFocus
            disabled={saving}
            onClick={issue}
          >
            {t('Issue')}
          </button>
          {cancel}
        </div>
      )}
      {step === 'email' && (
        <InvoiceEmailForm
          invoice={invoice}
          onTouched={setTouched}
          onSent={() => {
            setStep(null);
            setStatus(t(isCredit ? 'The credit note is on its way to the customer.' : 'The invoice is on its way to the customer.'));
            void refresh();
          }}
          onCancel={() => setStep(null)}
        />
      )}
      {step === 'payment' && (
        <form
          className="inline-form"
          onChange={() => setTouched(true)}
          onSubmit={(e) => {
            e.preventDefault();
            void run(
              () =>
                api.createRecord(PAYMENT_OBJECT, {
                  invoice_id: invoice.id,
                  amount: Number(payment.amount),
                  paid_on: payment.paid_on,
                  method: payment.method || null,
                  reference: payment.reference || null,
                }),
              t(isCredit ? 'The refund is recorded.' : 'The payment is recorded.'),
              t(isCredit ? 'the refund' : 'the payment'),
            );
          }}
        >
          <label>
            {t('Amount')}
            <input type="number" step="0.01" required autoFocus value={payment.amount} onChange={(e) => setPayment({ ...payment, amount: e.target.value })} />
          </label>
          <label>
            {t('Date')}
            <input type="date" required value={payment.paid_on} onChange={(e) => setPayment({ ...payment, paid_on: e.target.value })} />
          </label>
          <label>
            {t('Method')}
            <select value={payment.method} onChange={(e) => setPayment({ ...payment, method: e.target.value })}>
              <option value="" />
              {(payments.data?.fields.find((f) => f.name === 'method')?.picklist_values ?? [])
                .filter((v) => v.active && v.value !== 'Credit note')
                .map((v) => (
                  <option key={v.value} value={v.value}>
                    {v.label}
                  </option>
                ))}
            </select>
          </label>
          <label>
            {t('Reference')}
            <input type="text" maxLength={255} value={payment.reference} onChange={(e) => setPayment({ ...payment, reference: e.target.value })} />
          </label>
          <button type="submit" className="primary" disabled={saving || blind}>
            {uncertain ? t('Record again') : t('Record', {}, 'verb')}
          </button>
          {cancel}
          {isCredit && <p className="hint">{t('A refund is entered below 0: money goes back to the customer.')}</p>}
        </form>
      )}
      {step === 'credit' && (
        <form
          className="inline-form"
          onChange={() => setTouched(true)}
          onSubmit={(e) => {
            e.preventDefault();
            if (again === null) return;
            void run(async () => {
              const made = await api.creditInvoice(invoice.id, { again, reason: reason.trim() || null });
              page?.leave(t('the credit note'));
              navigate(`/o/${INVOICE_OBJECT}/${made.id}`);
            }, undefined, t('the credit note'));
          }}
        >
          <fieldset className="plain-fieldset">
            <legend>{t('A credit note for the whole invoice is issued at once. What happens to what it was for?')}</legend>
            <label>
              <input type="radio" name="again" required checked={again === true} onChange={() => setAgain(true)} /> {t('Invoice it again: this invoice was wrong')}
            </label>
            <label>
              <input type="radio" name="again" required checked={again === false} onChange={() => setAgain(false)} /> {t('Do not invoice it again: the customer does not pay for it')}
            </label>
          </fieldset>
          <label>
            {t('Reason')}
            <input type="text" maxLength={255} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <button type="submit" className="primary" disabled={saving || blind}>
            {uncertain ? t('Issue it again') : t('Issue the credit note')}
          </button>
          {cancel}
        </form>
      )}
      {step === 'apply' && (
        <form
          className="inline-form"
          onChange={() => setTouched(true)}
          onSubmit={(e) => {
            e.preventDefault();
            if (note === '') return;
            void run(
              () => api.applyCredit(invoice.id, { credit_note_id: note, amount: credit.amount === '' ? null : Number(credit.amount) }),
              t('The credit note is applied.'),
              t('the credit'),
            );
          }}
        >
          <label>
            {t('Credit note')}
            <select autoFocus required value={note} onChange={(e) => setCredit({ ...credit, id: e.target.value })}>
              {note === '' && <option value="">{t('— Choose —')}</option>}
              {usable.map((one) => (
                <option key={one.id} value={one.id}>
                  {t('{name}: {amount} left', { name: String(one.name), amount: money(-Number(one.balance), one.currency) })}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('Amount')}
            <input type="number" min={0} step="0.01" placeholder={t('As much as possible')} value={credit.amount} onChange={(e) => setCredit({ ...credit, amount: e.target.value })} />
          </label>
          <button type="submit" className="primary" disabled={saving || blind}>
            {uncertain ? t('Apply again') : t('Apply')}
          </button>
          {cancel}
        </form>
      )}
    </section>
  );
}
