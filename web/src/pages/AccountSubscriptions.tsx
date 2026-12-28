import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import { ApiError, api, type ListFilter, type RecordData } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { LookupInput } from '../components/LookupInput';
import { useAsync } from '../hooks';
import { inSentence, t } from '../lib/i18n';
import { UNCHOSEN } from '../lib/lookup';
import { QUOTE_OBJECT, money, quantityText, termName } from '../lib/quoteLines';
import {
  ACCOUNT_OBJECT,
  ACTIONS,
  SUBSCRIPTION_OBJECT,
  hasEnded,
  isCancelled,
  today,
  todayText,
  unavailable,
  type SubscriptionAction,
} from '../lib/subscriptions';
import { formatDate } from '../lib/fields';
import { shiftDay } from '../lib/recycleBin';

/** Действующих подписок на экране не больше; столько же — отменённых вперёд. */
const LIMIT = 200;

/** В строке — последнее принятое, а под ним сегодняшнее, если изменение ещё не вступило. */
const Today = ({ text }: { text: string | null }) => (text === null ? null : <div className="hint">{text}</div>);

/** Поле условия скрыто от пользователя — сервер его не знает; прочие отказы остаются отказами. */
const unlessHidden = (e: unknown) => {
  if (e instanceof ApiError && e.code === 'unknown_field') return { records: [], total: 0 };
  throw e;
};

/** Последний день: у отменённой вперёд он раньше конца срока. */
const lastDay = (row: RecordData): string => {
  if (typeof row.cancelled_on === 'string') return formatDate(shiftDay(row.cancelled_on, -1));
  if (row.end_date) return formatDate(row.end_date);
  return row.selling_model === 'Evergreen' ? t('until cancelled') : '';
};

/** Действующие подписки клиента: отмеченные меняет, продлевает или отменяет новая квота. */
export function AccountSubscriptions() {
  const { id = '' } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const linked = search.getAll('subscription');
  const loaded = useAsync(
    async (signal) => {
      const own = (...more: ListFilter['conditions']): ListFilter => ({
        conditions: [{ field: 'account_id', op: 'eq', value: id }, ...more],
      });
      const active = { field: 'status', op: 'eq', value: 'Active' } as const;
      const read = (filter: ListFilter) =>
        api.listRecords(SUBSCRIPTION_OBJECT, { filter, sort: '-created_date', limit: LIMIT }, signal);
      const day = today();
      const [account, found, renewals, leaving] = await Promise.all([
        api.getRecord(ACCOUNT_OBJECT, id, signal),
        read(own(active)),
        // Без этого поля о продлении скажет сервер.
        read(own({ field: 'renewed_from_id', op: 'not_empty' })).catch(unlessHidden),
        // Отменены вперёд: до своего дня ещё действуют.
        read(own({ field: 'status', op: 'eq', value: 'Cancelled' }, { field: 'cancelled_on', op: 'gt', value: day })).catch(unlessHidden),
      ]);
      const renewed = new Set(renewals.records.map((r) => String(r.renewed_from_id)));
      // По ссылке с карточки приходят и за той, что в список не поместилась.
      const missing = linked.filter((one) => !found.records.some((r) => r.id === one));
      const extra =
        found.total > found.records.length
          ? (await Promise.all(missing.map((one) => read(own(active, { field: 'id', op: 'eq', value: one }))))).flatMap((r) => r.records)
          : [];
      // С закончившейся и уже продлённой делать нечего.
      const rows = [...extra, ...found.records].filter((r) => !(hasEnded(r, day) && renewed.has(r.id)));
      // Отменённая с первого же дня не начнётся.
      rows.push(...leaving.records.filter((r) => !(r.start_date && r.cancelled_on) || String(r.start_date) < String(r.cancelled_on)));
      const list = { rows, shown: found.records.length + leaving.records.length, total: found.total + leaving.total };
      const products = [...new Set(rows.flatMap((r) => (r.product_id ? [String(r.product_id)] : [])))];
      const names = products.length > 0 ? await api.names(products, signal) : {};
      return { account, list, names, renewed, day };
    },
    [id],
  );
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(linked));
  const [kind, setKind] = useState<SubscriptionAction>('change');
  const [start, setStart] = useState('');
  const [deal, setDeal] = useState({ id: '', name: '' });
  /** Набранное в поиске сделки, но не выбранное: с ним CRM завела бы вторую такую же. */
  const [typedDeal, setTypedDeal] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data) return <p className="empty">{t('Loading…')}</p>;
  const { account, list, names, renewed, day } = loaded.data;
  const reason = (row: (typeof list.rows)[number]) => unavailable(row, kind, renewed, day);
  const available = list.rows.filter((row) => reason(row) === null).map((row) => row.id);
  // Отметка остаётся и тогда, когда для этого действия подписка не годится: вернутся к прежнему — вернётся и она.
  const picked = available.filter((one) => chosen.has(one));

  const toggle = (ids: string[], on: boolean) => {
    const next = new Set(chosen);
    ids.forEach((one) => (on ? next.add(one) : next.delete(one)));
    setChosen(next);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || picked.length === 0) return;
    if (typedDeal.trim() !== '') {
      setError(new Error(t('Opportunity: {problem}', { problem: UNCHOSEN })));
      document.getElementById('subscription-deal')?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const made = await api.quoteSubscriptions({
        subscriptions: picked,
        kind,
        start_date: start || null,
        opportunity_id: deal.id || null,
      });
      navigate(`/o/${QUOTE_OBJECT}/${made.id}/lines`);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setBusy(false);
    }
  };

  return (
    <div className="page account-subscriptions">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/o/${ACCOUNT_OBJECT}/${id}`}>
            {t('Account {name}', { name: String(account.name) })}
          </Link>
          <h1>{t('Subscriptions')}</h1>
        </div>
      </header>
      <ErrorBanner error={error} />
      {list.rows.length === 0 ? (
        <p className="empty">{t('No active subscriptions. An accepted quote creates them.')}</p>
      ) : (
        <form onSubmit={submit}>
          <section className="card">
            <table className="plain">
              <thead>
                <tr>
                  <th>
                    <input
                      type="checkbox"
                      aria-label={t('Choose all')}
                      checked={available.length > 0 && picked.length === available.length}
                      disabled={available.length === 0}
                      onChange={(e) => toggle(available, e.target.checked)}
                    />
                  </th>
                  <th>{t('Subscription')}</th>
                  <th>{t('Product')}</th>
                  <th className="number">{t('Quantity')}</th>
                  <th className="number">{t('Net price')}</th>
                  <th>{t('From')}</th>
                  <th>{t('Last day')}</th>
                </tr>
              </thead>
              <tbody>
                {list.rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={t('Choose {name}', { name: String(row.name) })}
                        checked={picked.includes(row.id)}
                        disabled={reason(row) !== null}
                        aria-describedby={reason(row) !== null ? `why-${row.id}` : undefined}
                        onChange={(e) => toggle([row.id], e.target.checked)}
                      />
                    </td>
                    <td>
                      <Link to={`/o/${SUBSCRIPTION_OBJECT}/${row.id}`}>{row.name}</Link>
                      {reason(row) !== null && (
                        <div className="hint" id={`why-${row.id}`}>
                          {reason(row)}
                        </div>
                      )}
                    </td>
                    <td>{names[String(row.product_id)]?.name}</td>
                    <td className="number">
                      {quantityText(row.quantity)}
                      <Today text={todayText(row, 'quantity', quantityText)} />
                    </td>
                    <td className="number">
                      {money(row.unit_price, row.currency)}
                      {row.unit_price != null && row.billing_period != null && (
                        <span className="hint"> {t('per {period}', { period: inSentence(termName(row.billing_period)) })}</span>
                      )}
                      <Today text={todayText(row, 'unit_price', (value) => money(value, row.currency))} />
                    </td>
                    <td>{formatDate(row.start_date)}</td>
                    <td>{lastDay(row)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {list.total > list.shown && (
              <p className="hint">
                {t('Showing the latest {shown} of {total}.', { shown: list.shown, total: list.total })}
              </p>
            )}
          </section>
          {list.rows.some((row) => !isCancelled(row)) && (
            <section className="card">
              <h2>{t('Make a quote for the chosen ones')}</h2>
              <div className="fields">
                <div className="field">
                  <label htmlFor="subscription-kind">{t('What to do')}</label>
                  <select id="subscription-kind" value={kind} disabled={busy} onChange={(e) => setKind(e.target.value as SubscriptionAction)}>
                    {ACTIONS.map((action) => (
                      <option key={action.value} value={action.value}>
                        {action.label}
                      </option>
                    ))}
                  </select>
                  <div className="hint">{ACTIONS.find((a) => a.value === kind)?.hint}</div>
                </div>
                <div className="field">
                  <label htmlFor="subscription-start">{t('First day')}</label>
                  <input id="subscription-start" type="date" value={start} disabled={busy} onChange={(e) => setStart(e.target.value)} />
                  <div className="hint">{ACTIONS.find((a) => a.value === kind)?.start}</div>
                </div>
                <div className="field">
                  <label htmlFor="subscription-deal">{t('Opportunity')}</label>
                  <LookupInput
                    id="subscription-deal"
                    object="opportunity"
                    value={deal.id}
                    displayName={deal.name || undefined}
                    fieldLabel={t('Opportunity')}
                    invalid={false}
                    filter={{ conditions: [{ field: 'account_id', op: 'eq', value: id }] }}
                    onChange={(chosenId, name) => setDeal({ id: chosenId, name })}
                    onTyped={setTypedDeal}
                  />
                  <div className="hint">{t('Empty: a new one is created.')}</div>
                </div>
              </div>
              <div className="form-actions">
                <button type="submit" className="primary" disabled={busy || picked.length === 0}>
                  {busy ? t('Creating…') : t('Create the quote ({count})', { count: picked.length })}
                </button>
              </div>
            </section>
          )}
        </form>
      )}
    </div>
  );
}
