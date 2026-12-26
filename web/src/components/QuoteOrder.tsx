import { Link } from 'react-router-dom';

import { api } from '../api';
import { useAsync } from '../hooks';
import { ORDER_OBJECT } from '../lib/orders';
import { t } from '../lib/i18n';

/** Заказ принятой квоты: ссылка с её карточки. */
export function QuoteOrder({ quote }: { quote: string }) {
  const { data } = useAsync(
    (signal) => api.listRecords(ORDER_OBJECT, { filter: { conditions: [{ field: 'quote_id', op: 'eq', value: quote }] }, limit: 1 }, signal),
    [quote],
  );
  const order = data?.records[0];
  return order ? (
    <Link className="button" to={`/o/${ORDER_OBJECT}/${order.id}`}>
      {t('Order {name}', { name: String(order.name) })}
    </Link>
  ) : null;
}
