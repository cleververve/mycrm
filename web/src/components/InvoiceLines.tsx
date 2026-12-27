import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type RecordData } from '../api';
import { useAsync } from '../hooks';
import { INVOICE_LINE_OBJECT, isDraft } from '../lib/invoices';
import { amount } from '../lib/quoteLines';
import { ErrorBanner } from './ErrorBanner';
import { useUnsaved } from './LeaveGuard';
import { LoadError } from './LoadError';
import { t } from '../lib/i18n';
import { formatDate } from '../lib/fields';

const PAGE = 200;
const EMPTY = { description: '', quantity: '1', unit_price: '' };

interface Props {
  invoice: RecordData;
  canEdit: boolean;
  /** Строки изменились: у счёта другой итог. */
  onChanged: () => Promise<void>;
}

/** Строки счёта: за что и сколько. В черновик добавляют свои. */
export function InvoiceLines({ invoice, canEdit, onChanged }: Props) {
  const loaded = useAsync(
    async (signal) => {
      // Описание — вместе со строками.
      const described = api.describe(INVOICE_LINE_OBJECT, signal);
      described.catch(() => {});
      const lines: RecordData[] = [];
      for (;;) {
        const page = await api.listRecords(
          INVOICE_LINE_OBJECT,
          { filter: { conditions: [{ field: 'invoice_id', op: 'eq', value: invoice.id }] }, sort: 'sort_order', limit: PAGE, offset: lines.length },
          signal,
        );
        lines.push(...page.records);
        if (page.records.length === 0 || lines.length >= page.total) break;
      }
      return { describe: await described, lines };
    },
    [invoice],
    { keep: true },
  );
  const [adding, setAdding] = useState<typeof EMPTY | null>(null);
  useUnsaved(t('the new line'), adding !== null && JSON.stringify(adding) !== JSON.stringify(EMPTY));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const failed = <LoadError error={loaded.error} loading={loaded.loading} onRetry={loaded.reload} stale={loaded.data !== null} />;
  if (!loaded.data) return failed;
  const { describe, lines } = loaded.data;
  const mine = canEdit && isDraft(invoice);
  const canAdd = mine && describe.permissions.create;

  /** Строки перечитает карточка: у неё новый счёт. */
  const run = async (action: () => Promise<unknown>) => {
    setSaving(true);
    setError(null);
    try {
      await action();
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card invoice-lines" aria-label={t('Invoice lines')}>
      <div className="related-header">
        <h2>{t('Lines')}</h2>
        {canAdd && !adding && (
          <button type="button" className="button" disabled={saving} onClick={() => setAdding(EMPTY)}>
            {t('Add a line')}
          </button>
        )}
      </div>
      <ErrorBanner error={error} />
      {failed}
      {lines.length === 0 ? (
        <p className="hint">{t('No lines.')}</p>
      ) : (
        <table className="plain">
          <thead>
            <tr>
              <th>{t('Description')}</th>
              <th>{t('From')}</th>
              <th>{t('To')}</th>
              <th className="number">{t('Quantity')}</th>
              <th className="number">{t('Price')}</th>
              <th className="number">{t('Amount')}</th>
              {mine && <th aria-label={t('Actions')} />}
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => (
              <tr key={line.id}>
                <td>
                  <Link to={`/o/${INVOICE_LINE_OBJECT}/${line.id}`}>{String(line.description ?? line.name)}</Link>
                </td>
                <td>{formatDate(line.period_start)}</td>
                <td>{formatDate(line.period_end)}</td>
                <td className="number">{line.quantity != null && Number(line.quantity)}</td>
                <td className="number">{line.unit_price != null && amount(line.unit_price, invoice.currency)}</td>
                <td className="number">{line.amount != null && amount(line.amount, invoice.currency)}</td>
                {mine && (
                  <td>
                    {line.is_generated === false && describe.permissions.delete && (
                      <button
                        type="button"
                        className="link"
                        aria-label={t('Delete the line: {name}', { name: String(line.description) })}
                        disabled={saving}
                        onClick={() => run(() => api.deleteRecord(INVOICE_LINE_OBJECT, line.id))}
                      >
                        {t('Delete')}
                      </button>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {adding && (
        <form
          className="inline-form"
          aria-label={t('New line')}
          onSubmit={(e) => {
            e.preventDefault();
            // Форма закрывается, как только строка есть: сбой перечитывания не повод добавить её дважды.
            void run(() =>
              api.createRecord(INVOICE_LINE_OBJECT, {
                invoice_id: invoice.id,
                description: adding.description,
                quantity: Number(adding.quantity),
                unit_price: Number(adding.unit_price),
              }).then(() => setAdding(null)),
            );
          }}
        >
          <label>
            {t('Description')}
            <input type="text" required autoFocus maxLength={255} value={adding.description} onChange={(e) => setAdding({ ...adding, description: e.target.value })} />
          </label>
          <label>
            {t('Quantity')}
            <input type="number" required step="any" value={adding.quantity} onChange={(e) => setAdding({ ...adding, quantity: e.target.value })} />
          </label>
          <label>
            {t('Price')}
            <input type="number" required step="any" value={adding.unit_price} onChange={(e) => setAdding({ ...adding, unit_price: e.target.value })} />
          </label>
          <button type="submit" className="primary" disabled={saving}>
            {t('Add')}
          </button>
          <button type="button" disabled={saving} onClick={() => setAdding(null)}>
            {t('Cancel')}
          </button>
          <p className="hint">{t('A price below 0 is a discount.')}</p>
        </form>
      )}
    </section>
  );
}
