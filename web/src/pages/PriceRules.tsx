import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type PriceRule } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { describeDates, describePrice, moved } from '../lib/priceRules';

/** Правила цены в том порядке, в каком они применяются к строке квоты. */
export function PriceRules() {
  const { data: rules, error, setData, reload } = useAsync((signal) => api.listPriceRules(signal), []);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  const [status, setStatus] = useState('');

  const move = async (rule: PriceRule, index: number, delta: number) => {
    if (!rules || busy) return;
    setBusy(true);
    setFailed(null);
    try {
      setData(await api.orderPriceRules(moved(rules, index, delta).map((r) => r.id)));
      setStatus(`${rule.label} is now number ${index + delta + 1} of ${rules.length}`);
    } catch (e) {
      setFailed(e instanceof Error ? e : new Error(String(e)));
      reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page price-rules">
      <header className="page-header">
        <h1>Price rules</h1>
        <Link className="button primary" to="/price-rules/new">
          New price rule
        </Link>
      </header>
      <ErrorBanner error={failed ?? error} />
      <p className="hint">
        Applied to every quote line from top to bottom, before the discount typed in the line. A change here reaches a
        quote the next time its lines are edited.
      </p>
      <p className="visually-hidden" role="status">
        {status}
      </p>
      {rules && rules.length === 0 && <p className="empty">No price rules yet: quotes use list prices.</p>}
      {rules && rules.length > 0 && (
        <section className="card">
          <table className="plain">
            <thead>
              <tr>
                <th>Order</th>
                <th>Name</th>
                <th>Active</th>
                <th>Effect</th>
                <th>Dates</th>
                <th>Best of</th>
                <th>Set</th>
                <th>Last changed</th>
              </tr>
            </thead>
            <tbody>
              {rules.map((rule, index) => (
                <tr key={rule.id}>
                  <td className="rule-order">
                    <button
                      type="button"
                      aria-label={`Move ${rule.label} up`}
                      // Не `disabled`: у выключенной кнопки пропал бы фокус, и двигать дальше было бы нечем.
                      aria-disabled={busy || index === 0}
                      onClick={() => index > 0 && void move(rule, index, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label={`Move ${rule.label} down`}
                      aria-disabled={busy || index === rules.length - 1}
                      onClick={() => index < rules.length - 1 && void move(rule, index, 1)}
                    >
                      ↓
                    </button>
                  </td>
                  <td>{rule.locked ? rule.label : <Link to={`/price-rules/${rule.id}`}>{rule.label}</Link>}</td>
                  <td>{rule.active ? 'Yes' : 'No'}</td>
                  <td>
                    {describePrice(rule)}
                    {rule.last && <div className="hint">Then stop</div>}
                    {rule.locked && <div className="hint">Uses fields hidden from you</div>}
                  </td>
                  <td>{describeDates(rule)}</td>
                  <td>{rule.best_of}</td>
                  <td>{rule.set}</td>
                  <td>
                    {new Date(rule.last_modified_date).toLocaleDateString()}
                    {rule.last_modified_by && <div className="hint">{rule.last_modified_by}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
