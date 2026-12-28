import { Link } from 'react-router-dom';

import type { SubscriptionChange } from '../api';
import { QUOTE_OBJECT, amount, money, quantityText } from '../lib/quoteLines';
import { ErrorBanner } from './ErrorBanner';
import { t } from '../lib/i18n';
import { formatDate } from '../lib/fields';

/** Какой подписка была после каждой принятой квоты; историю читает карточка: по ней же она говорит, что изменится. */
export function SubscriptionChanges({ changes, error, currency }: { changes: SubscriptionChange[] | null; error: Error | null; currency: unknown }) {
  if (error) return <ErrorBanner error={error} />;
  if (!changes) return null;
  return (
    <section className="card subscription-changes">
      <h2>{t('Changes')}</h2>
      <table className="plain">
        <thead>
          <tr>
            <th>{t('From')}</th>
            <th>{t('Quote')}</th>
            <th className="number">{t('Quantity')}</th>
            <th className="number">{t('Net price')}</th>
            <th className="number">{t('Per period')}</th>
            <th className="number">{t('Charged by the quote')}</th>
          </tr>
        </thead>
        <tbody>
          {changes.map((change) => (
            <tr key={change.version}>
              <td>{formatDate(change.changed_on)}</td>
              <td>{change.quote_id && <Link to={`/o/${QUOTE_OBJECT}/${change.quote_id}`}>{change.quote}</Link>}</td>
              <td className="number">{quantityText(change.quantity)}</td>
              <td className="number">{amount(change.unit_price, currency)}</td>
              <td className="number">{amount(change.period_total, currency)}</td>
              <td className="number">{money(change.amount, currency)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
