import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type RecordData } from '../api';
import { useAsync } from '../hooks';
import { formatDate, formatValue, lookupIds } from '../lib/fields';
import { ORDER_LINE_OBJECT, editedLine, isOpen, orderTree, shownLine, type LineDraft } from '../lib/orders';
import { quantityText } from '../lib/quoteLines';
import { ErrorBanner } from './ErrorBanner';
import { useUnsaved } from './LeaveGuard';
import { LoadError } from './LoadError';
import { t } from '../lib/i18n';

/** Строк за запрос и в одном сохранении: предел сервера. */
const PAGE = 200;

interface Props {
  id: string;
  /** Меняется, когда строки мог изменить кто-то кроме этой таблицы: задачи плана. */
  version: number;
  /** Строки сохранены: у заказа может быть другое состояние. */
  onChanged: () => Promise<void>;
}

/** Строки заказа: что сделать по каждой и сколько сделано. */
export function OrderLines({ id, version, onChanged }: Props) {
  const loaded = useAsync(
    async (signal) => {
      // Описание — вместе со строками.
      const described = api.describe(ORDER_LINE_OBJECT, signal);
      described.catch(() => {});
      const lines: RecordData[] = [];
      for (;;) {
        const page = await api.listRecords(
          ORDER_LINE_OBJECT,
          { filter: { conditions: [{ field: 'sales_order_id', op: 'eq', value: id }] }, sort: 'name', limit: PAGE, offset: lines.length, access: true },
          signal,
        );
        lines.push(...page.records);
        if (page.records.length === 0 || lines.length >= page.total) break;
      }
      const describe = await described;
      const shown = describe.fields.filter((f) => f.name === 'product_id' || f.name === 'quote_group_id');
      const ids = lookupIds(shown, lines);
      return { describe, lines, names: ids.length > 0 ? await api.names(ids, signal) : {} };
    },
    [id, version],
    { keep: true },
  );
  const [drafts, setDrafts] = useState<Record<string, LineDraft>>({});
  const [saving, setSaving] = useState(false);
  /** Спрошено, завершить ли все строки. */
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');

  const dirty = Object.keys(drafts).length > 0;
  useUnsaved(t('the lines'), dirty);

  const failed = <LoadError error={loaded.error} loading={loaded.loading} onRetry={loaded.reload} stale={loaded.data !== null} />;
  if (!loaded.data) return failed;
  const { describe, lines, names } = loaded.data;
  const field = (name: string) => describe.fields.find((f) => f.name === name);
  const statusField = field('status');
  const doneField = field('fulfilled_quantity');
  const actionField = field('action');
  const editable = (line: RecordData, name: string) => line._access?.edit === true && field(name)?.read_only === false;
  const open = lines.filter((line) => isOpen(line) && editable(line, 'status'));

  const edit = (line: RecordData, change: LineDraft) => {
    setStatus('');
    setAsking(false);
    setDrafts(({ [line.id]: current = {}, ...rest }) => {
      const next = editedLine(line, current, change);
      return next ? { ...rest, [line.id]: next } : rest;
    });
  };
  const save = async (records: Record<string, unknown>[], said: string) => {
    setSaving(true);
    setError(null);
    setStatus('');
    try {
      for (let from = 0; from < records.length; from += PAGE) {
        const results = await api.saveRecords(ORDER_LINE_OBJECT, { all_or_none: true, records: records.slice(from, from + PAGE) });
        const failed = results.findIndex((r) => 'error' in r && r.error.code !== 'rolled_back');
        const result = results[failed];
        if (result && 'error' in result) {
          const line = lines.find((l) => l.id === records[from + failed]?.id);
          throw new Error(`${names[String(line?.product_id)]?.name ?? line?.name}: ${result.error.message}`);
        }
      }
      setDrafts({});
      setStatus(said);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    }
    // И после отказа: большой заказ сохраняется порциями, и первые могли пройти.
    loaded.reload();
    await onChanged().catch(() => {});
    setSaving(false);
  };

  return (
    <section className="card order-lines" aria-label={t('Order lines')}>
      <div className="related-header">
        <h2>{t('What to fulfil')}</h2>
        {open.length > 0 && !dirty && !asking && (
          <button type="button" className="button" disabled={saving} onClick={() => setAsking(true)}>
            {t('Complete all…')}
          </button>
        )}
      </div>
      {asking && !dirty && open.length > 0 && (
        <div className="form-actions">
          <span>
            {t(
              '{count, plural, one {Mark # line as completed in full? What is invoiced when it is fulfilled becomes ready to invoice.} other {Mark # lines as completed in full? What is invoiced when it is fulfilled becomes ready to invoice.}}',
              { count: open.length },
            )}
          </span>
          <button
            type="button"
            className="primary"
            disabled={saving}
            onClick={async () => {
              await save(open.map((l) => ({ id: l.id, status: 'Completed' })), t('All lines are completed.'));
              setAsking(false);
            }}
          >
            {t('Complete all')}
          </button>
          <button type="button" autoFocus disabled={saving} onClick={() => setAsking(false)}>
            {t('Cancel')}
          </button>
        </div>
      )}
      <ErrorBanner error={error} />
      {failed}
      <p className="visually-hidden" role="status">
        {status}
      </p>
      {lines.length === 0 ? (
        <p className="hint">{t('No lines.')}</p>
      ) : (
        <table className="plain">
          <thead>
            <tr>
              <th>{t('Product')}</th>
              <th>{t('To do')}</th>
              <th className="number">{t('Fulfilled')}</th>
              <th className="number">{t('Of')}</th>
              <th>{t('Status')}</th>
              <th>{t('From')}</th>
              <th>{t('Last day')}</th>
            </tr>
          </thead>
          <tbody>
            {orderTree(lines).map(({ line, depth }) => {
              const now = shownLine(line, drafts[line.id]);
              const product = names[String(line.product_id)]?.name ?? line.name;
              const nothing = Number(line.quantity) === 0;
              const group = names[String(line.quote_group_id)]?.name;
              return (
                <tr key={line.id}>
                  <td style={{ paddingInlineStart: `calc(${depth} * 1.5em + 8px)` }}>
                    <Link to={`/o/${ORDER_LINE_OBJECT}/${line.id}`}>{product}</Link>
                    {group && <div className="hint">{group}</div>}
                  </td>
                  <td>{nothing ? t('Nothing: only the price or the term changes') : actionField && formatValue(actionField, line.action)}</td>
                  <td className="number">
                    {!doneField || nothing ? null : editable(line, 'fulfilled_quantity') ? (
                      <input
                        type="number"
                        min={0}
                        max={Number(line.quantity)}
                        step="any"
                        aria-label={t('Fulfilled: {name}', { name: String(product) })}
                        value={now.fulfilled}
                        disabled={saving}
                        onChange={(e) => edit(line, { fulfilled_quantity: e.target.value })}
                      />
                    ) : (
                      quantityText(now.fulfilled)
                    )}
                  </td>
                  <td className="number">{!nothing && quantityText(line.quantity)}</td>
                  <td>
                    {!statusField || nothing ? null : editable(line, 'status') ? (
                      <select aria-label={t('Status: {name}', { name: String(product) })} value={now.status} disabled={saving} onChange={(e) => edit(line, { status: e.target.value })}>
                        {(statusField.picklist_values ?? [])
                          .filter((v) => v.active || v.value === now.status)
                          .map((v) => (
                            <option key={v.value} value={v.value}>
                              {v.label}
                            </option>
                          ))}
                      </select>
                    ) : (
                      formatValue(statusField, now.status)
                    )}
                  </td>
                  <td>{formatDate(line.start_date)}</td>
                  <td>{formatDate(line.end_date)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {dirty && (
        <div className="form-actions">
          <button
            type="button"
            className="primary"
            disabled={saving || Object.values(drafts).some((d) => d.fulfilled_quantity === '')}
            onClick={() => save(Object.entries(drafts).map(([lineId, draft]) => ({ id: lineId, ...draft })), t('Saved.'))}
          >
            {saving ? t('Saving…') : t('Save')}
          </button>
          <button type="button" disabled={saving} onClick={() => setDrafts({})}>
            {t('Cancel')}
          </button>
        </div>
      )}
    </section>
  );
}
