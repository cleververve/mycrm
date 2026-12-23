import { useLayoutEffect, useRef, useState } from 'react';

import { api, type PriceRuleInput, type TriedPrice, type TriedQuote } from '../api';
import { MAX_TRIED, QUOTE_OBJECT } from '../lib/priceRules';
import { money } from '../lib/quoteLines';
import { ErrorBanner } from './ErrorBanner';
import { LookupInput } from './LookupInput';

interface Props {
  /** Сохранённое правило, которое правят; `null` — новое. */
  id: string | null;
  /** Черновик целиком, со строками таблицы. */
  rule: () => PriceRuleInput;
  /** Меняется с каждой правкой черновика: показанный итог уже не о нём. */
  version: unknown;
}

const unit = (price: TriedPrice) => (price && 'unit_price' in price ? price.unit_price : null);

/** Примерка правила: чем станут цены выбранных квот, если его включить. Ничего не сохраняет. */
export function PriceTrial({ id, rule, version }: Props) {
  const [quotes, setQuotes] = useState<{ id: string; name: string }[]>([]);
  const [result, setResult] = useState<TriedQuote[] | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const shown = useRef(0);
  useLayoutEffect(() => {
    shown.current += 1;
    setResult(null);
  }, [version, quotes]);

  const run = async () => {
    const asked = shown.current;
    setBusy(true);
    setError(null);
    try {
      const answer = await api.tryPriceRule(id, rule(), quotes.map((q) => q.id));
      // Пока считали, правило изменили — ответ уже не о нём.
      if (shown.current === asked) setResult(answer);
    } catch (e) {
      setResult(null);
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card price-trial">
      <h2>Try it on quotes</h2>
      <p className="hint">
        Shows the prices with this rule turned on, whatever its dates, next to the prices by the rules in force today.
        Nothing is saved, neither the rule nor the quotes.
      </p>
      <ul className="tried-quotes">
        {quotes.map((quote) => (
          <li key={quote.id}>
            {quote.name}{' '}
            <button
              type="button"
              aria-label={`Do not try ${quote.name}`}
              onClick={() => setQuotes(quotes.filter((q) => q.id !== quote.id))}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      {quotes.length < MAX_TRIED && (
        <div className="field">
          <label htmlFor="try-quote">Add a quote</label>
          <LookupInput
            id="try-quote"
            object={QUOTE_OBJECT}
            value=""
            displayName={undefined}
            invalid={false}
            exclude={quotes.map((q) => q.id)}
            onChange={(chosen, name) => chosen !== '' && setQuotes([...quotes, { id: chosen, name }])}
          />
        </div>
      )}
      <div className="form-actions">
        <button type="button" disabled={busy || quotes.length === 0} onClick={() => void run()}>
          {busy ? 'Calculating…' : 'Try'}
        </button>
      </div>
      <ErrorBanner error={error} />
      <div role="status">{result?.map((quote) => <Tried key={quote.id} quote={quote} />)}</div>
    </section>
  );
}

function Tried({ quote }: { quote: TriedQuote }) {
  const shown = (value: unknown) => money(value, quote.currency);
  const changed = quote.lines.filter((line) => unit(line.before) !== unit(line.after) || (line.after && 'error' in line.after));
  const show = (price: TriedPrice) =>
    price === null ? '—' : 'error' in price ? <span className="field-error">{price.error}</span> : shown(price.unit_price);
  return (
    <div className="tried-quote">
      <h3>
        {quote.name}
        {quote.status && ` (${quote.status})`}: {quote.before === null ? 'no price' : shown(quote.before)} →{' '}
        {quote.after === null ? 'no price' : shown(quote.after)}
      </h3>
      {changed.length === 0 ? (
        <p className="hint">The rule changes nothing here.</p>
      ) : (
        <table className="plain">
          <thead>
            <tr>
              <th>Product</th>
              <th className="number">Quantity</th>
              <th className="number">Net price now</th>
              <th className="number">With the rule</th>
            </tr>
          </thead>
          <tbody>
            {changed.map((line) => (
              <tr key={line.id}>
                <td>{line.product ?? line.name}</td>
                <td className="number">{line.quantity === null ? '' : Number(line.quantity)}</td>
                <td className="number">{show(line.before)}</td>
                <td className="number">{show(line.after)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
