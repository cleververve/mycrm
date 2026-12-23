import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import { api } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { LookupInput } from '../components/LookupInput';
import { useAsync } from '../hooks';
import { QUOTE_OBJECT, money } from '../lib/quoteLines';
import { ACCOUNT_OBJECT, ACTIONS, SUBSCRIPTION_OBJECT, today, type SubscriptionAction } from '../lib/subscriptions';

/** Подписок на экране не больше. */
const LIMIT = 200;

/** Действующие подписки клиента: отмеченные меняет, продлевает или отменяет новая квота. */
export function AccountSubscriptions() {
  const { id = '' } = useParams();
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const loaded = useAsync(
    async (signal) => {
      const [account, list] = await Promise.all([
        api.getRecord(ACCOUNT_OBJECT, id, signal),
        api.listRecords(
          SUBSCRIPTION_OBJECT,
          {
            filter: {
              conditions: [
                { field: 'account_id', op: 'eq', value: id },
                { field: 'status', op: 'eq', value: 'Active' },
              ],
            },
            limit: LIMIT,
          },
          signal,
        ),
      ]);
      const products = [...new Set(list.records.flatMap((r) => (r.product_id ? [String(r.product_id)] : [])))];
      const names = products.length > 0 ? await api.names(products, signal) : {};
      return { account, list, names };
    },
    [id],
  );
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(search.getAll('subscription')));
  const [kind, setKind] = useState<SubscriptionAction>('change');
  const [start, setStart] = useState(today);
  const [deal, setDeal] = useState({ id: '', name: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data) return <p className="empty">Loading…</p>;
  const { account, list, names } = loaded.data;
  // Отмеченная по ссылке подписка могла закончиться: её в списке нет.
  const picked = list.records.filter((r) => chosen.has(r.id)).map((r) => r.id);

  const choose = (action: SubscriptionAction) => {
    setKind(action);
    // Продление по умолчанию начинается, когда кончается подписка, — у каждой в свой день.
    setStart(action === 'renew' ? '' : today());
  };
  const toggle = (ids: string[], on: boolean) => {
    const next = new Set(chosen);
    ids.forEach((one) => (on ? next.add(one) : next.delete(one)));
    setChosen(next);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || picked.length === 0) return;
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
            Account {account.name}
          </Link>
          <h1>Subscriptions</h1>
        </div>
      </header>
      <ErrorBanner error={error} />
      {list.records.length === 0 ? (
        <p className="empty">No active subscriptions. An accepted quote creates them.</p>
      ) : (
        <form onSubmit={submit}>
          <section className="card">
            <table className="plain">
              <thead>
                <tr>
                  <th>
                    <input
                      type="checkbox"
                      aria-label="Choose all"
                      checked={picked.length === list.records.length}
                      onChange={(e) => toggle(list.records.map((r) => r.id), e.target.checked)}
                    />
                  </th>
                  <th>Subscription</th>
                  <th>Product</th>
                  <th className="number">Quantity</th>
                  <th className="number">Net price</th>
                  <th>From</th>
                  <th>Last day</th>
                </tr>
              </thead>
              <tbody>
                {list.records.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`Choose ${row.name}`}
                        checked={chosen.has(row.id)}
                        onChange={(e) => toggle([row.id], e.target.checked)}
                      />
                    </td>
                    <td>
                      <Link to={`/o/${SUBSCRIPTION_OBJECT}/${row.id}`}>{row.name}</Link>
                    </td>
                    <td>{names[String(row.product_id)]?.name}</td>
                    <td className="number">{row.quantity != null && Number(row.quantity)}</td>
                    <td className="number">
                      {money(row.unit_price, row.currency)}
                      {row.unit_price != null && row.billing_period != null && (
                        <span className="hint"> per {String(row.billing_period).toLowerCase()}</span>
                      )}
                    </td>
                    <td>{String(row.start_date ?? '')}</td>
                    <td>{row.end_date ? String(row.end_date) : row.selling_model === 'Evergreen' ? 'until cancelled' : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {list.total > list.records.length && (
              <p className="hint">
                Showing the first {list.records.length} of {list.total}.
              </p>
            )}
          </section>
          <section className="card">
            <h2>Make a quote for the chosen ones</h2>
            <div className="fields">
              <div className="field">
                <label htmlFor="subscription-kind">What to do</label>
                <select id="subscription-kind" value={kind} disabled={busy} onChange={(e) => choose(e.target.value as SubscriptionAction)}>
                  {ACTIONS.map((action) => (
                    <option key={action.value} value={action.value}>
                      {action.label}
                    </option>
                  ))}
                </select>
                <div className="hint">{ACTIONS.find((a) => a.value === kind)?.hint}</div>
              </div>
              <div className="field">
                <label htmlFor="subscription-start">First day</label>
                <input id="subscription-start" type="date" value={start} disabled={busy} onChange={(e) => setStart(e.target.value)} />
                {kind === 'renew' && <div className="hint">Empty: the day after each subscription ends.</div>}
              </div>
              <div className="field">
                <label htmlFor="subscription-deal">Opportunity</label>
                <LookupInput
                  id="subscription-deal"
                  object="opportunity"
                  value={deal.id}
                  displayName={deal.name || undefined}
                  invalid={false}
                  filter={{ conditions: [{ field: 'account_id', op: 'eq', value: id }] }}
                  onChange={(chosenId, name) => setDeal({ id: chosenId, name })}
                />
                <div className="hint">Empty: a new one is created.</div>
              </div>
            </div>
            <div className="form-actions">
              <button type="submit" className="primary" disabled={busy || picked.length === 0}>
                {busy ? 'Creating…' : `Create the quote (${picked.length})`}
              </button>
            </div>
          </section>
        </form>
      )}
    </div>
  );
}
