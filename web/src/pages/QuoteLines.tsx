import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useParams } from 'react-router-dom';

import { api, ApiError, type ObjectDescribe, type PriceStep, type QuoteCalculation, type RecordData } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { LookupInput } from '../components/LookupInput';
import { useAsync, useDebounced, useUnloadWarning } from '../hooks';
import { describeFor } from '../lib/fields';
import {
  QUOTE_LINE_OBJECT,
  QUOTE_OBJECT,
  calculatedLines,
  draftError,
  lineDraft,
  linesRequest,
  money,
  newLine,
  type DiscountKind,
  type LineDraft,
} from '../lib/quoteLines';

interface Loaded {
  quote: RecordData;
  answer: QuoteCalculation;
  drafts: LineDraft[];
  describe: ObjectDescribe;
}

async function load(id: string, signal?: AbortSignal): Promise<Loaded> {
  const [quote, answer, describe] = await Promise.all([
    api.getRecord(QUOTE_OBJECT, id, signal),
    api.quoteLines(id, signal),
    api.describe(QUOTE_LINE_OBJECT, signal),
  ]);
  const entries = [...new Set(answer.lines.map((line) => String(line.pricebook_entry_id)))];
  const names = entries.length > 0 ? await api.names(entries, signal) : {};
  return { quote, answer, describe, drafts: answer.lines.map((line) => lineDraft(line, names)) };
}

/** Строки квоты: правка таблицей с мгновенной ценой (маршрут `/o/quote/:id/lines`). */
export function QuoteLines() {
  const { id = '' } = useParams();
  const loaded = useAsync((signal) => load(id, signal), [id]);
  if (loaded.error) {
    return (
      <div className="page">
        <ErrorBanner error={loaded.error} />
        <Link to={`/o/${QUOTE_OBJECT}`}>Back to list</Link>
      </div>
    );
  }
  if (!loaded.data) return <p className="empty">Loading…</p>;
  return <Editor key={id} id={id} loaded={loaded.data} onSaved={loaded.setData} />;
}

/** Ответ сервера на правки: посчитанные строки либо отказ. */
interface Preview {
  /** Запрос, на который он отвечает. */
  request: string;
  answer: QuoteCalculation | null;
  keys: string[];
  error: Error | null;
}

const failure = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)));

function Editor({ id, loaded, onSaved }: { id: string; loaded: Loaded; onSaved: (loaded: Loaded) => void }) {
  const { quote, describe } = loaded;
  const [drafts, setDrafts] = useState(loaded.drafts);
  const [reprice, setReprice] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [explained, setExplained] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const created = useRef(0);

  const canEdit = quote._access?.edit === true;
  const fields = useMemo(() => describeFor(describe, 'edit').fields, [describe]);
  const writable = (name: string) => canEdit && fields.some((f) => f.name === name && !f.read_only);
  const readable = (name: string) => fields.some((f) => f.name === name);

  const request = useMemo(() => linesRequest(drafts, loaded.drafts, reprice), [drafts, loaded.drafts, reprice]);
  const dirty = request !== null;
  const wrong = drafts.map((draft) => ({ key: draft.key, message: draftError(draft) })).find((d) => d.message !== null);
  // Негодную строку не посылаем: сервер отказал бы всей квоте словами базы.
  const requestText = wrong ? 'null' : JSON.stringify(request);
  const settled = useDebounced(requestText, 300);

  // Каждая правка считается на сервере тем же кодом, что и сохранение.
  useEffect(() => {
    if (settled === 'null') return;
    const { body, keys } = JSON.parse(settled) as NonNullable<typeof request>;
    const controller = new AbortController();
    api.calculateQuote(id, { ...body, preview: true }, controller.signal).then(
      (answer) => {
        if (!controller.signal.aborted) setPreview({ request: settled, answer, keys, error: null });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setPreview({ request: settled, answer: null, keys, error: failure(error) });
      },
    );
    return () => controller.abort();
  }, [id, settled]);

  useUnloadWarning(dirty);
  const blocker = useBlocker(dirty);

  /** Ответ на то, что сейчас на экране; прежние цены до него показываются приглушёнными. */
  const current = preview?.request === requestText ? preview : null;
  const answer = dirty ? (preview?.answer ?? loaded.answer) : loaded.answer;
  const stale = dirty && current?.answer == null;
  const calculated = useMemo(() => calculatedLines(answer, preview?.keys ?? []), [answer, preview]);
  const before = useMemo(() => new Map(loaded.answer.lines.map((line) => [line.id, line])), [loaded.answer]);
  const refused = dirty ? (current?.error ?? null) : null;
  const error = wrong ? new Error(wrong.message ?? '') : refused;
  const errorKey = wrong ? wrong.key : error instanceof ApiError && error.line !== null ? current?.keys[error.line] : undefined;

  const change = (key: string, patch: Partial<LineDraft>) => {
    setStatus('');
    setDrafts((list) => list.map((line) => (line.key === key ? { ...line, ...patch } : line)));
  };
  const remove = (key: string) => {
    setStatus('');
    setDrafts((list) => list.filter((line) => line.key !== key));
  };
  const add = (entryId: string, name: string) => {
    if (entryId === '') return;
    created.current += 1;
    setStatus('');
    const line = newLine(`new-${created.current}`, entryId, name);
    setDrafts((list) => [...list, line]);
  };
  const reset = () => {
    setDrafts(loaded.drafts);
    setReprice(false);
    setPreview(null);
  };

  const save = async () => {
    if (!request || saving) return;
    setSaving(true);
    setStatus('');
    try {
      await api.calculateQuote(id, request.body);
    } catch (e) {
      setPreview({ request: requestText, answer: null, keys: request.keys, error: failure(e) });
      setSaving(false);
      return;
    }
    try {
      const fresh = await load(id);
      onSaved(fresh);
      setDrafts(fresh.drafts);
      setReprice(false);
      setPreview(null);
      setStatus('Saved');
    } catch (e) {
      // Сохранено, но не перечиталось: повторный Save добавил бы строки ещё раз.
      setDrafts(loaded.drafts);
      setReprice(false);
      setStatus(`Saved, but the page could not be refreshed: ${failure(e).message}. Reload it.`);
    } finally {
      setSaving(false);
    }
  };

  const currency = answer.quote?.currency;
  const showTerm = readable('term');
  const showDiscount = readable('discount_percent') || readable('discount_amount');
  const columns = 4 + Number(showTerm) + Number(readable('list_price')) + Number(showDiscount) + Number(readable('unit_price'));

  return (
    <div className="page quote-lines">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/o/${QUOTE_OBJECT}/${id}`}>
            Quote {quote.name}
          </Link>
          <h1>Quote lines</h1>
        </div>
        {canEdit && (
          <div className="actions">
            <button type="button" disabled={saving || reprice || loaded.drafts.length === 0} onClick={() => setReprice(true)}>
              Update prices
            </button>
            <button type="button" disabled={saving || !dirty} onClick={reset}>
              Cancel
            </button>
            <button type="button" className="primary" disabled={saving || !dirty || error !== null} onClick={save}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        )}
      </header>

      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label="Unsaved changes">
          <span>Leave without saving the changes?</span>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            Leave
          </button>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            Keep editing
          </button>
        </div>
      )}
      {errorKey === undefined && <ErrorBanner error={error} />}
      <p className="hint" role="status">
        {status || (reprice ? 'Prices are taken from the price book again. Save to keep them.' : '')}
      </p>

      <section className="card">
        <table className="plain">
          <thead>
            <tr>
              <th>Product</th>
              <th>Quantity</th>
              {showTerm && <th>Periods</th>}
              {readable('list_price') && <th className="number">List price</th>}
              {showDiscount && <th>Discount</th>}
              {readable('unit_price') && <th className="number">Net price</th>}
              <th className="number">Total</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {drafts.length === 0 && (
              <tr>
                <td colSpan={columns} className="hint">
                  No lines yet. Add a product below.
                </td>
              </tr>
            )}
            {drafts.map((draft) => {
              const line = calculated.get(draft.key);
              const old = before.get(draft.key);
              const steps: PriceStep[] | undefined = line && answer.pricing[line.id];
              const changedPrice = old !== undefined && line !== undefined && old.list_price !== line.list_price;
              const invalid = errorKey === draft.key;
              const errorId = `error-${draft.key}`;
              const input = (name: 'quantity' | 'term', label: string) => (
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label={`${label}, ${draft.entryName}`}
                  aria-invalid={invalid && error instanceof ApiError && error.field === name}
                  aria-describedby={invalid ? errorId : undefined}
                  disabled={!writable(name) || saving}
                  value={draft[name]}
                  onChange={(e) => change(draft.key, { [name]: e.target.value })}
                />
              );
              return (
                <Fragment key={draft.key}>
                  <tr className={stale ? 'stale' : undefined}>
                    <td>
                      {draft.entryName}
                      {invalid && (
                        <div className="field-error" id={errorId} role="alert">
                          {error?.message}
                        </div>
                      )}
                    </td>
                    <td>{input('quantity', 'Quantity')}</td>
                    {showTerm && (
                      <td>
                        {line?.selling_model === 'Term' && (
                          <span className="with-unit">
                            {input('term', 'Periods')} <span className="hint">× {String(line.billing_period)}</span>
                          </span>
                        )}
                      </td>
                    )}
                    {readable('list_price') && (
                      <td className="number">
                        {money(line?.list_price)}
                        {changedPrice && <div className="hint">was {money(old.list_price)}</div>}
                      </td>
                    )}
                    {showDiscount && (
                      <td>
                        <span className="with-unit">
                          <input
                            type="text"
                            inputMode="decimal"
                            aria-label={`Discount, ${draft.entryName}`}
                            aria-describedby={invalid ? errorId : undefined}
                            disabled={!writable(`discount_${draft.discountKind}`) || saving}
                            value={draft.discount}
                            onChange={(e) => change(draft.key, { discount: e.target.value })}
                          />
                          <select
                            aria-label={`Discount type, ${draft.entryName}`}
                            disabled={!writable('discount_percent') || !writable('discount_amount') || saving}
                            value={draft.discountKind}
                            onChange={(e) => change(draft.key, { discountKind: e.target.value as DiscountKind })}
                          >
                            <option value="percent">%</option>
                            <option value="amount">per unit</option>
                          </select>
                        </span>
                      </td>
                    )}
                    {readable('unit_price') && (
                      <td className="number">
                        {steps && steps.length > 1 ? (
                          <button
                            type="button"
                            className="link"
                            aria-expanded={explained === draft.key}
                            aria-label={`${money(line?.unit_price)}, how it was calculated`}
                            onClick={() => setExplained(explained === draft.key ? null : draft.key)}
                          >
                            {money(line?.unit_price)}
                          </button>
                        ) : (
                          money(line?.unit_price)
                        )}
                      </td>
                    )}
                    <td className="number">{money(line?.total_price)}</td>
                    <td className="row-actions">
                      {canEdit && (
                        <button type="button" disabled={saving} aria-label={`Remove ${draft.entryName}`} onClick={() => remove(draft.key)}>
                          Remove
                        </button>
                      )}
                    </td>
                  </tr>
                  {explained === draft.key && steps && (
                    <tr className="explanation">
                      <td colSpan={columns}>
                        <ol>
                          {steps.map((step, index) => (
                            <li key={index}>
                              {step.label}: {step.before !== null && `${money(step.before)} → `}
                              {money(step.after)}
                            </li>
                          ))}
                        </ol>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
          <tfoot>
            <tr className={stale ? 'stale' : undefined}>
              <th colSpan={columns - 2}>Total</th>
              <td className="number total">{money(answer.quote?.total ?? 0, currency)}</td>
              <td />
            </tr>
          </tfoot>
        </table>
        {canEdit && (
          <div className="field add-line">
            <label htmlFor="add-line">Add a product</label>
            <LookupInput
              id="add-line"
              object="pricebook_entry"
              value=""
              displayName={undefined}
              invalid={false}
              filter={entryFilter(String(quote.pricebook_id))}
              onChange={add}
            />
          </div>
        )}
      </section>
    </div>
  );
}

/** Действующие цены прайс-листа квоты: чужую сервер отклонил бы. */
const entryFilter = (pricebook: string) => ({
  conditions: [
    { field: 'pricebook_id', op: 'eq' as const, value: pricebook },
    { field: 'is_active', op: 'eq' as const, value: true },
  ],
});
