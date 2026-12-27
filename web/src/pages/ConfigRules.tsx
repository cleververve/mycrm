import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type ConfigRule } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { describeAction } from '../lib/configRules';
import { locale, t } from '../lib/i18n';
import { describeDates, LINE_OBJECT, moved } from '../lib/priceRules';

/** Правила состава в том порядке, в каком они применяются к квоте. */
export function ConfigRules() {
  const { data: rules, error, setData, reload } = useAsync((signal) => api.listConfigRules(signal), []);
  // Не ответит — правила видны и без него.
  const { data: line } = useAsync((signal) => api.describe(LINE_OBJECT, signal), []);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  const [status, setStatus] = useState('');

  const move = async (rule: ConfigRule, index: number, delta: number) => {
    if (!rules || busy) return;
    setBusy(true);
    setFailed(null);
    try {
      setData(await api.orderConfigRules(moved(rules, index, delta).map((r) => r.id)));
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
        <h1>{t('Configuration rules')}</h1>
        <Link className="button primary" to="/config-rules/new">
          {t('New configuration rule')}
        </Link>
      </header>
      <ErrorBanner error={failed ?? error} />
      <p className="hint">
        {t('What a quote must have, what it cannot have and which values go together. Checked before prices are calculated. A change here reaches a quote the next time its lines are edited.')}
      </p>
      <p className="visually-hidden" role="status">
        {status}
      </p>
      {rules && rules.length === 0 && <p className="empty">{t('No configuration rules yet: any products can be sold together.')}</p>}
      {rules && rules.length > 0 && (
        <section className="card">
          <table className="plain">
            <thead>
              <tr>
                <th>{t('Order')}</th>
                <th>{t('Name')}</th>
                <th>{t('Active')}</th>
                <th>{t('About', {}, 'rule')}</th>
                <th>{t('Action')}</th>
                <th>{t('Dates')}</th>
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
                  <td>
                    <Link to={`/config-rules/${rule.id}`}>{rule.label}</Link>
                  </td>
                  <td>{rule.active ? t('Yes') : t('No')}</td>
                  <td>{rule.scope === 'line' ? t('Each line') : t('The whole quote')}</td>
                  <td>
                    {describeAction(rule, line)}
                    {rule.message && <div className="hint">{rule.message}</div>}
                  </td>
                  <td>{describeDates(rule)}</td>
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
