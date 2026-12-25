import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { api, ApiError, type RecordData } from '../api';
import { useAsync } from '../hooks';
import { INVOICE_OBJECT, PAYMENT_OBJECT, isCreditNote, isDraft, localToday, openBalance } from '../lib/invoices';
import { money } from '../lib/quoteLines';
import { isUncertain, uncertainError } from '../lib/uncertain';
import { ErrorBanner } from './ErrorBanner';
import { useUnsaved } from './LeaveGuard';
import { LoadError } from './LoadError';

type Step = 'issue' | 'payment' | 'credit' | 'apply';

interface Props {
  invoice: RecordData;
  canCreate: boolean;
  onChanged: () => Promise<void>;
}

/** Что делают со счётом: выставить, отметить оплату, выписать кредит-ноту, зачесть её. */
export function InvoiceActions({ invoice, canCreate, onChanged }: Props) {
  const navigate = useNavigate();
  const [step, setStep] = useState<Step | null>(null);
  /** В открытой форме что-то набрали. */
  const [touched, setTouched] = useState(false);
  const page = useUnsaved(step === 'payment' ? 'the payment' : 'the credit note', step !== null && touched);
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
  const word = isCredit ? 'credit note' : 'invoice';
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
      setError(uncertainError(what, `Check what is left to pay and the related lists of this ${word}`));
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
    }, `The ${word} is issued.`);
  const cancel = (
    <button type="button" disabled={saving} onClick={() => setStep(null)}>
      Cancel
    </button>
  );
  const left = (
    <span className="hint">
      {isDraft(invoice)
        ? `This ${word} is a draft: the customer owes nothing yet.`
        : balance === 0
          ? 'Nothing is left to pay.'
          : isCredit
            ? `We owe the customer ${money(-balance, invoice.currency)}: refund it or apply it to an invoice.`
            : `The customer owes ${money(balance, invoice.currency)}.`}
      {credited.data && (
        <>
          {' '}
          Credited by <Link to={`/o/${INVOICE_OBJECT}/${credited.data.id}`}>{credited.data.name}</Link>.
        </>
      )}
    </span>
  );

  return (
    <section className="card invoice-actions" aria-label="What to do with it">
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
              Issue…
            </button>
          )}
          {balance !== 0 && canPay && (
            <button type="button" className="primary" onClick={() => open('payment')}>
              {isCredit ? 'Record a refund…' : 'Record a payment…'}
            </button>
          )}
          {balance > 0 && canPay && usable.length > 0 && (
            <button type="button" onClick={() => open('apply')}>
              Apply a credit note…
            </button>
          )}
          {!isDraft(invoice) && !isCredit && canPay && canCreate && credited.data === null && (
            <button type="button" onClick={() => open('credit')}>
              Credit this invoice…
            </button>
          )}
          {left}
        </div>
      )}
      {step === 'issue' && (
        <div className="form-actions">
          <span>
            The {word}
            {invoice.total != null && ` for ${money(invoice.total, invoice.currency)}`} gets its number and can no longer be changed. Issue it?
          </span>
          <button
            type="button"
            className="primary"
            autoFocus
            disabled={saving}
            onClick={issue}
          >
            Issue
          </button>
          {cancel}
        </div>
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
              isCredit ? 'The refund is recorded.' : 'The payment is recorded.',
              isCredit ? 'the refund' : 'the payment',
            );
          }}
        >
          <label>
            Amount
            <input type="number" step="0.01" required autoFocus value={payment.amount} onChange={(e) => setPayment({ ...payment, amount: e.target.value })} />
          </label>
          <label>
            Date
            <input type="date" required value={payment.paid_on} onChange={(e) => setPayment({ ...payment, paid_on: e.target.value })} />
          </label>
          <label>
            Method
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
            Reference
            <input type="text" maxLength={255} value={payment.reference} onChange={(e) => setPayment({ ...payment, reference: e.target.value })} />
          </label>
          <button type="submit" className="primary" disabled={saving || blind}>
            {uncertain ? 'Record again' : 'Record'}
          </button>
          {cancel}
          {isCredit && <p className="hint">A refund is entered below 0: money goes back to the customer.</p>}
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
              page?.leave('the credit note');
              navigate(`/o/${INVOICE_OBJECT}/${made.id}`);
            }, undefined, 'the credit note');
          }}
        >
          <fieldset className="plain-fieldset">
            <legend>A credit note for the whole invoice is issued at once. What happens to what it was for?</legend>
            <label>
              <input type="radio" name="again" required checked={again === true} onChange={() => setAgain(true)} /> Invoice it again: this invoice was wrong
            </label>
            <label>
              <input type="radio" name="again" required checked={again === false} onChange={() => setAgain(false)} /> Do not invoice it again: the customer does not pay for it
            </label>
          </fieldset>
          <label>
            Reason
            <input type="text" maxLength={255} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <button type="submit" className="primary" disabled={saving || blind}>
            {uncertain ? 'Issue it again' : 'Issue the credit note'}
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
              'The credit note is applied.',
              'the credit',
            );
          }}
        >
          <label>
            Credit note
            <select autoFocus required value={note} onChange={(e) => setCredit({ ...credit, id: e.target.value })}>
              {note === '' && <option value="">— Choose —</option>}
              {usable.map((one) => (
                <option key={one.id} value={one.id}>
                  {one.name}: {money(-Number(one.balance), one.currency)} left
                </option>
              ))}
            </select>
          </label>
          <label>
            Amount
            <input type="number" min={0} step="0.01" placeholder="As much as possible" value={credit.amount} onChange={(e) => setCredit({ ...credit, amount: e.target.value })} />
          </label>
          <button type="submit" className="primary" disabled={saving || blind}>
            {uncertain ? 'Apply again' : 'Apply'}
          </button>
          {cancel}
        </form>
      )}
    </section>
  );
}
