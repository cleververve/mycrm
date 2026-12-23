import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type ConfigRule } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { describeAction } from '../lib/configRules';
import { describeDates, moved } from '../lib/priceRules';

/** Правила состава в том порядке, в каком они применяются к квоте. */
export function ConfigRules() {
  const { data: rules, error, setData, reload } = useAsync((signal) => api.listConfigRules(signal), []);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  const [status, setStatus] = useState('');

  const move = async (rule: ConfigRule, index: number, delta: number) => {
    if (!rules || busy) return;
    setBusy(true);
    setFailed(null);
    try {
      setData(await api.orderConfigRules(moved(rules, index, delta).map((r) => r.id)));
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
        <h1>Configuration rules</h1>
        <Link className="button primary" to="/config-rules/new">
          New configuration rule
        </Link>
      </header>
      <ErrorBanner error={failed ?? error} />
      <p className="hint">
        What a quote must have, what it cannot have and which values go together. Checked before prices are calculated. A
        change here reaches a quote the next time its lines are edited.
      </p>
      <p className="visually-hidden" role="status">
        {status}
      </p>
      {rules && rules.length === 0 && <p className="empty">No configuration rules yet: any products can be sold together.</p>}
      {rules && rules.length > 0 && (
        <section className="card">
          <table className="plain">
            <thead>
              <tr>
                <th>Order</th>
                <th>Name</th>
                <th>Active</th>
                <th>About</th>
                <th>Action</th>
                <th>Dates</th>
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
                  <td>
                    <Link to={`/config-rules/${rule.id}`}>{rule.label}</Link>
                  </td>
                  <td>{rule.active ? 'Yes' : 'No'}</td>
                  <td>{rule.scope === 'line' ? 'Each line' : 'The whole quote'}</td>
                  <td>
                    {describeAction(rule)}
                    {rule.message && <div className="hint">{rule.message}</div>}
                  </td>
                  <td>{describeDates(rule)}</td>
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
