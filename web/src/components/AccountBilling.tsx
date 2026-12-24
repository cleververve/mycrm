import { api, ApiError } from '../api';
import { useAsync } from '../hooks';
import { money } from '../lib/quoteLines';
import { ErrorBanner } from './ErrorBanner';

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
  const { on_hold, balances, upcoming, awaiting } = data;
  if (!on_hold && balances.length + upcoming.length + awaiting.length === 0) return null;
  return (
    <section className="card account-billing" aria-label="Billing">
      <h2>Billing</h2>
      {on_hold && <p className="notice">Billing is on hold: CRM does not prepare new invoices for this account.</p>}
      <ul>
        {balances.map((b) => (
          <li key={`b${b.currency}`}>
            Owes {money(b.due, b.currency)}
            {Number(b.overdue) > 0 && <strong className="overdue">, {money(b.overdue, b.currency)} of it overdue</strong>}
            {Number(b.credit) > 0 && `; ${money(b.credit, b.currency)} left on credit notes`}
          </li>
        ))}
        {awaiting.map((a) => (
          <li key={`a${a.currency}`}>{money(a.amount, a.currency)} will be invoiced once fulfilled</li>
        ))}
      </ul>
      {upcoming.length > 0 && (
        <details>
          <summary>
            Next invoice: {upcoming[0]?.date}, {money(upcoming[0]?.amount, upcoming[0]?.currency)}
          </summary>
          <table className="plain">
            <thead>
              <tr>
                <th>Date</th>
                <th className="number">Subscriptions</th>
              </tr>
            </thead>
            <tbody>
              {upcoming.map((u) => (
                <tr key={`${u.date} ${u.currency}`}>
                  <td>{u.date}</td>
                  <td className="number">{money(u.amount, u.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="hint">The next 12 months of what is sold now, without renewals.</p>
        </details>
      )}
    </section>
  );
}
