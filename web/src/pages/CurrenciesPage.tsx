import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';

import { api, type Currencies, type CurrencyInfo, type ExchangeRate, type ExchangeRateInput } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { LeaveGuard } from '../components/LeaveGuard';
import { useAsync } from '../hooks';
import { otherSide, parseRate, shortRate } from '../lib/currencies';
import { localDay } from '../lib/periods';

const PAGE = 50;
const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Валюта компании и курсы на дату (`docs/currencies.md`). Только для администратора. */
export function CurrenciesPage() {
  const { data, error, setData, reload } = useAsync((signal) => api.currencies(signal), [], { keep: true });
  const [chosen, setChosen] = useState<string | null>(null);
  /** Курс набран, но не сохранён: другая валюта стёрла бы его. */
  const [typing, setTyping] = useState(false);
  if (!data) return error ? <ErrorBanner error={error} /> : <p className="empty">Loading…</p>;
  const currency = data.currencies.find((c) => c.code === chosen && c.code !== data.company);
  return (
    <div className="page currencies">
      <header className="page-header">
        <h1>Currencies</h1>
      </header>
      <ErrorBanner error={error} />
      <CompanyCurrency key={data.company} data={data} onSaved={setData} />
      <section className="card">
        <h2>Exchange rates</h2>
        <p className="hint">
          A rate is in effect from its date until the next one. A sum is converted at the rate of its day; without a rate it is left out of
          totals, and CRM says so. The list of currencies is kept in{' '}
          <Link to="/setup/pricebook/fields/currency">Price Book › Currency</Link>.
        </p>
        <table className="plain" aria-label="Exchange rates today">
          <thead>
            <tr>
              <th>Currency</th>
              <th>Rate today</th>
              <th>In effect from</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.currencies
              .filter((c) => c.code !== data.company && (c.active || c.rate !== null))
              .map((c) => (
                <tr key={c.code}>
                  <th scope="row">
                    {c.code}
                    {c.label !== c.code && ` — ${c.label}`}
                    {!c.active && <span className="tag">Inactive</span>}
                  </th>
                  <td>{c.rate === null ? <span className="hint">No rate yet</span> : `1 ${c.code} = ${shortRate(c.rate)} ${data.company}`}</td>
                  <td>{c.date ?? '–'}</td>
                  <td>
                    <button type="button" aria-expanded={currency?.code === c.code} disabled={typing} onClick={() => setChosen(currency?.code === c.code ? null : c.code)}>
                      Rates of {c.code}
                    </button>
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
        {typing && <p className="hint">Save or clear the rate typed below to open another currency.</p>}
      </section>
      {currency && <CurrencyRates key={currency.code} currency={currency} company={data.company} onChanged={reload} onTyping={setTyping} />}
    </div>
  );
}

function CompanyCurrency({ data, onSaved }: { data: Currencies; onSaved: (data: Currencies) => void }) {
  const [draft, setDraft] = useState(data.company);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onSaved(await api.setCompanyCurrency(draft));
    } catch (e) {
      setError(asError(e));
      setBusy(false);
    }
  };
  return (
    <form className="card" onSubmit={save}>
      <h2>Company currency</h2>
      <ErrorBanner error={error} />
      <div className="inline-form">
        <select aria-label="Company currency" value={draft} disabled={busy} onChange={(e) => setDraft(e.target.value)}>
          {data.currencies
            .filter((c) => c.active || c.code === data.company)
            .map((c) => (
              <option key={c.code} value={c.code}>
                {c.label === c.code ? c.code : `${c.code} — ${c.label}`}
              </option>
            ))}
        </select>
        <button type="submit" className="primary" disabled={busy || draft === data.company}>
          Save
        </button>
      </div>
      <p className="hint">
        Sales plans are set in it, and rates are given to it. It can be changed while there are no exchange rates. Plans that are already set
        keep their numbers and are read in the new currency.
      </p>
    </form>
  );
}

interface RatesProps {
  currency: CurrencyInfo;
  company: string;
  onChanged: () => void;
  onTyping: (typing: boolean) => void;
}

function CurrencyRates({ currency, company, onChanged, onTyping }: RatesProps) {
  const { code } = currency;
  const today = localDay(new Date());
  const { data, error, loading, setData, reload } = useAsync((signal) => api.exchangeRates(code, null, PAGE, signal), [code], { keep: true });
  const [date, setDate] = useState(today);
  /** Курс этого дня уже есть: новый его заменит. */
  const replaced = data?.rates.find((r) => r.date === date);
  /** Набранное и с какой оно стороны: другую считает страница. */
  const [typed, setTyped] = useState({ text: '', inverse: false });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  const typing = typed.text !== '';
  /** День самой ранней сделки, на который курса нет. */
  const early = data?.early_deals?.from ?? null;
  useEffect(() => {
    onTyping(typing);
    return () => onTyping(false);
  }, [typing, onTyping]);

  const change = async (action: 'set' | 'delete', row: ExchangeRateInput, done: string) => {
    setBusy(true);
    setProblem(null);
    setStatus('');
    try {
      const [answer] = (await api.changeExchangeRates(action, [row])).results;
      if (!answer || 'error' in answer) throw new Error(answer?.error.message ?? 'The rate was not saved');
      if (action === 'set') setTyped({ text: '', inverse: typed.inverse });
      setStatus(done);
      reload();
      onChanged();
    } catch (e) {
      setProblem(asError(e));
    } finally {
      setBusy(false);
    }
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    const rate = parseRate(typed.text);
    if (rate === null) {
      setProblem(new Error(`“${typed.text}” is not a rate. Type a number above zero with a point, like 1.0875.`));
      return;
    }
    void change('set', { currency: code, date, ...(typed.inverse ? { inverse_rate: rate } : { rate }) }, `The rate from ${date} is saved.`);
  };
  const more = async () => {
    if (!data?.next) return;
    setBusy(true);
    setProblem(null);
    try {
      const page = await api.exchangeRates(code, data.next, PAGE);
      setData({ ...data, rates: [...data.rates, ...page.rates], next: page.next });
    } catch (e) {
      setProblem(asError(e));
    } finally {
      setBusy(false);
    }
  };
  const side = (inverse: boolean) => (
    <span className="rate-side">
      1 {inverse ? company : code} ={' '}
      <input
        inputMode="decimal"
        aria-label={inverse ? `${code} for 1 ${company}` : `${company} for 1 ${code}`}
        value={typed.inverse === inverse ? typed.text : otherSide(typed.text)}
        disabled={busy}
        onChange={(e) => {
          setStatus('');
          setTyped({ text: e.target.value, inverse });
        }}
      />{' '}
      {inverse ? code : company}
    </span>
  );

  return (
    <section className="card" aria-label={`Rates of ${code}`}>
      <h2>Rates of {code}</h2>
      {typing && <LeaveGuard question="The rate is not saved. Leave without saving?" />}
      <ErrorBanner error={problem ?? error} />
      <form className="inline-form" onSubmit={save}>
        <label>
          From{' '}
          <input type="date" value={date} required disabled={busy} onChange={(e) => setDate(e.target.value)} />
        </label>
        {side(false)}
        <span className="hint">or</span>
        {side(true)}
        <button type="submit" className="primary" disabled={busy || typed.text.trim() === '' || date === ''}>
          Save rate
        </button>
      </form>
      <p className="hint" role="status">
        {status || (replaced && typed.text !== '' && `Replaces 1 ${code} = ${shortRate(replaced.rate)} ${company} from the same day.`)}
      </p>
      {data && data.rates.length === 0 && <p className="hint">No rates yet.</p>}
      {data?.early_deals && early !== null && (
        <p className="hint">
          {data.early_deals.count === 1 ? '1 deal closes' : `${data.early_deals.count} deals close`} before the first rate of {code}, the earliest on {early}.
          Totals that need this rate leave them out.{' '}
          {date !== early && (
            <button type="button" className="link" disabled={busy} onClick={() => setDate(early)}>
              Enter a rate from {early}
            </button>
          )}
        </p>
      )}
      {data && data.rates.length > 0 && (
        <table className="plain">
          <thead>
            <tr>
              <th>From</th>
              <th>1 {code}</th>
              <th>1 {company}</th>
              <th>Entered by</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.rates.map((rate) => (
              <RateRow key={rate.date} rate={rate} company={company} ahead={rate.date > today} busy={busy}
                onDelete={() => void change('delete', { currency: code, date: rate.date }, `The rate from ${rate.date} is deleted.`)}
              />
            ))}
          </tbody>
        </table>
      )}
      {data?.next && (
        <button type="button" disabled={busy || loading} onClick={() => void more()}>
          Show earlier rates
        </button>
      )}
    </section>
  );
}

interface RowProps {
  rate: ExchangeRate;
  company: string;
  /** Ещё не действует. */
  ahead: boolean;
  busy: boolean;
  onDelete: () => void;
}

function RateRow({ rate, company, ahead, busy, onDelete }: RowProps) {
  const [asking, setAsking] = useState(false);
  return (
    <tr>
      <th scope="row">
        {rate.date}
        {ahead && <span className="tag">Upcoming</span>}
      </th>
      <td>
        {shortRate(rate.rate)} {company}
      </td>
      <td>
        {shortRate(rate.inverse_rate)} {rate.currency}
      </td>
      <td>{rate.last_modified_by ?? '–'}</td>
      <td>
        {asking ? (
          <>
            <span className="hint">Totals of these days will change.</span>{' '}
            <button type="button" className="danger" disabled={busy} onClick={onDelete}>
              Delete the rate from {rate.date}
            </button>{' '}
            <button type="button" autoFocus disabled={busy} onClick={() => setAsking(false)}>
              Keep it
            </button>
          </>
        ) : (
          <button type="button" aria-label={`Delete the rate from ${rate.date}…`} disabled={busy} onClick={() => setAsking(true)}>
            Delete…
          </button>
        )}
      </td>
    </tr>
  );
}
