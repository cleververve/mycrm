import { Link } from 'react-router-dom';

import { api, type OverdueAccount } from '../api';
import { LoadError } from '../components/LoadError';
import { useAsync } from '../hooks';
import { formatDate, formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import { reminderPath, reminderSteps } from '../lib/invoices';
import { money } from '../lib/quoteLines';

/** Кто просрочил оплату (docs/reminders.md). */
export function OverduePage() {
  const { data, error, loading, reload } = useAsync((signal) => api.overdue(signal), []);
  const isPaused = (account: OverdueAccount) => account.paused === account.invoices;
  const open = data?.accounts.filter((account) => !isPaused(account)) ?? [];
  const paused = data?.accounts.filter(isPaused) ?? [];
  return (
    <div className="page overdue-list">
      <header className="page-header">
        <h1>{t('Overdue')}</h1>
      </header>
      <p className="hint">{t('Accounts with invoices past their due date. Nothing is sent by itself: you see the letter first and send it yourself.')}</p>
      {error && <LoadError error={error} loading={loading} onRetry={reload} />}
      {!data && !error && <p className="empty">{t('Loading…')}</p>}
      {data?.accounts.length === 0 && <p className="empty">{t('Nobody is late with payment.')}</p>}
      {data && open.length > 0 && (
        <section className="card">
          <Accounts accounts={open} mayRemind={data.may_remind} />
        </section>
      )}
      {data && paused.length > 0 && (
        <section className="card" aria-labelledby="paused-accounts">
          <h2 id="paused-accounts">{t('On pause')}</h2>
          <p className="hint">{t('All overdue invoices of these accounts are not to be reminded of yet: see Do Not Remind Until in the invoice.')}</p>
          <Accounts accounts={paused} mayRemind={data.may_remind} />
        </section>
      )}
      {data && data.total > data.accounts.length && (
        <p className="notice">{t('Shown are the {shown} accounts that are late the longest, out of {total}.', { shown: data.accounts.length, total: data.total })}</p>
      )}
    </div>
  );
}

const pausedUntil = (date: string | null) => (date === null ? t('On pause') : t('On pause until {date}', { date: formatDate(date) }));

function Accounts({ accounts, mayRemind }: { accounts: OverdueAccount[]; mayRemind: boolean }) {
  return (
    <table className="plain">
      <thead>
        <tr>
          <th>{t('Account')}</th>
          <th className="number">{t('Overdue')}</th>
          <th>{t('Since')}</th>
          <th>{t('Invoices')}</th>
          <th>{t('Last reminder')}</th>
          {mayRemind && (
            <th>
              <span className="visually-hidden">{t('Actions')}</span>
            </th>
          )}
        </tr>
      </thead>
      <tbody>
        {accounts.map((account) => (
          <tr key={account.id}>
            <td>
              <Link to={`/o/account/${account.id}`}>{account.name}</Link>
            </td>
            <td className="number">
              {account.debts.map((debt) => (
                <div key={debt.currency}>{money(debt.amount, debt.currency)}</div>
              ))}
            </td>
            <td>
              {formatDate(account.since)} <span className="hint">{t('{count, plural, one {# day} other {# days}}', { count: account.days })}</span>
            </td>
            <td>
              {account.invoices}
              {account.paused > 0 && (
                <span className="hint">
                  {', '}
                  {account.paused === account.invoices
                    ? pausedUntil(account.paused_until)
                    : account.paused_until === null
                    ? t('{count, plural, one {# of them on pause} other {# of them on pause}}', { count: account.paused })
                    : t('{count, plural, one {# of them on pause until {date}} other {# of them on pause, until {date} the first}}', { count: account.paused, date: formatDate(account.paused_until) })}
                </span>
              )}
            </td>
            <td>{account.last ? `${reminderSteps()[account.last.step - 1]} · ${formatDateTime(account.last.created_date)}` : '—'}</td>
            {mayRemind && (
              <td>
                <Link className="button" to={reminderPath(account.id)} aria-label={t('Remind {account}…', { account: account.name })}>
                  {t('Remind…')}
                </Link>
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
