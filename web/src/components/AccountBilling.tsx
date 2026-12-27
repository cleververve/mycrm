import { Link } from 'react-router-dom';

import { api, ApiError } from '../api';
import { useAsync } from '../hooks';
import { reminderPath } from '../lib/invoices';
import { money } from '../lib/quoteLines';
import { ErrorBanner } from './ErrorBanner';
import { t } from '../lib/i18n';
import { formatDate } from '../lib/fields';

/** Клиент: сколько должен и какие счета впереди. */
export function AccountBilling({ id, version }: { id: string; version: unknown }) {
  const { data, error } = useAsync(
    (signal) =>
      api.accountBilling(id, signal).catch((e) => {
        // Счета роли закрыты: блока нет.
        if (e instanceof ApiError && e.status === 403) return null;
        throw e;
      }),
    [id, version],
  );
  if (error) return <ErrorBanner error={error} />;
  if (!data) return null;
  const { on_hold, balances, upcoming, awaiting, may_remind } = data;
  if (!on_hold && balances.length + upcoming.length + awaiting.length === 0) return null;
  return (
    <section className="card account-billing" aria-label={t('Billing')}>
      <h2>{t('Billing')}</h2>
      {on_hold && <p className="notice">{t('Billing is on hold: CRM does not prepare new invoices for this account.')}</p>}
      <ul>
        {balances.map((b) => (
          <li key={`b${b.currency}`}>
            {t('Owes {amount}', { amount: money(b.due, b.currency) })}
            {Number(b.overdue) > 0 && <strong className="overdue">{t(', {amount} of it overdue', { amount: money(b.overdue, b.currency) })}</strong>}
            {Number(b.credit) > 0 && t('; {amount} left on credit notes', { amount: money(b.credit, b.currency) })}
          </li>
        ))}
        {awaiting.map((a) => (
          <li key={`a${a.currency}`}>{t('{amount} will be invoiced once fulfilled', { amount: money(a.amount, a.currency) })}</li>
        ))}
      </ul>
      {may_remind && balances.some((b) => Number(b.overdue) > 0) && (
        <p>
          <Link to={reminderPath(id)}>{t('Remind of the debt…')}</Link>
        </p>
      )}
      {upcoming.length > 0 && (
        <details>
          <summary>
            {t('Next invoice: {date}, {amount}', { date: formatDate(upcoming[0]?.date), amount: money(upcoming[0]?.amount, upcoming[0]?.currency) })}
          </summary>
          <table className="plain">
            <thead>
              <tr>
                <th>{t('Date')}</th>
                <th className="number">{t('Subscriptions')}</th>
              </tr>
            </thead>
            <tbody>
              {upcoming.map((u) => (
                <tr key={`${u.date} ${u.currency}`}>
                  <td>{formatDate(u.date)}</td>
                  <td className="number">{money(u.amount, u.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="hint">{t('The next 12 months of what is sold now, without renewals.')}</p>
        </details>
      )}
    </section>
  );
}
