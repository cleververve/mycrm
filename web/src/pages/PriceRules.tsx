import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type PriceRule } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { locale, t } from '../lib/i18n';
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
      setStatus(t('{name} is now number {number} of {total}', { name: rule.label, number: index + delta + 1, total: rules.length }));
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
        <h1>{t('Price rules')}</h1>
        <Link className="button primary" to="/price-rules/new">
          {t('New price rule')}
        </Link>
      </header>
      <ErrorBanner error={failed ?? error} />
      <p className="hint">
        {t('Applied to every quote line from top to bottom, before the discount typed in the line. A change here reaches a quote the next time its lines are edited.')}
      </p>
      <p className="visually-hidden" role="status">
        {status}
      </p>
      {rules && rules.length === 0 && <p className="empty">{t('No price rules yet: quotes use list prices.')}</p>}
      {rules && rules.length > 0 && (
        <section className="card">
          <table className="plain">
            <thead>
              <tr>
                <th>{t('Order')}</th>
                <th>{t('Name')}</th>
                <th>{t('Active')}</th>
                <th>{t('Effect')}</th>
                <th>{t('Dates')}</th>
                <th>{t('Best of')}</th>
                <th>{t('Set', {}, 'rule set')}</th>
                <th>{t('Last changed')}</th>
              </tr>
            </thead>
            <tbody>
              {rules.map((rule, index) => (
                <tr key={rule.id}>
                  <td className="rule-order">
                    <button
                      type="button"
                      aria-label={t('Move {name} up', { name: rule.label })}
                      // Не `disabled`: у выключенной кнопки пропал бы фокус, и двигать дальше было бы нечем.
                      aria-disabled={busy || index === 0}
                      onClick={() => index > 0 && void move(rule, index, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label={t('Move {name} down', { name: rule.label })}
                      aria-disabled={busy || index === rules.length - 1}
                      onClick={() => index < rules.length - 1 && void move(rule, index, 1)}
                    >
                      ↓
                    </button>
                  </td>
                  <td>{rule.locked ? rule.label : <Link to={`/price-rules/${rule.id}`}>{rule.label}</Link>}</td>
                  <td>{rule.active ? t('Yes') : t('No')}</td>
                  <td>
                    {describePrice(rule)}
                    {rule.last && <div className="hint">{t('Then stop')}</div>}
                    {rule.locked && <div className="hint">{t('Uses fields hidden from you')}</div>}
                  </td>
                  <td>{describeDates(rule)}</td>
                  <td>{rule.best_of}</td>
                  <td>{rule.set}</td>
                  <td>
                    {new Date(rule.last_modified_date).toLocaleDateString(locale())}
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
