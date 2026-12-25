import { useCallback } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import type { LeftOut } from '../api';
import { useObjects } from '../App';
import { CURRENCIES_PATH } from '../lib/currencies';
import { periodLabel } from '../lib/reports';

const CURRENCY_PARAM = 'currency';

/** Валюта итогов из адреса страницы: `null` — своя валюта смотрящего. */
export function useAskedCurrency(): [string | null, (currency: string | null) => void] {
  const [params, setParams] = useSearchParams();
  const change = useCallback(
    (currency: string | null) =>
      setParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (currency === null) next.delete(CURRENCY_PARAM);
          else next.set(CURRENCY_PARAM, currency);
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );
  return [params.get(CURRENCY_PARAM), change];
}

/** Адрес, по которому итоги откроются в той же валюте. */
export const inCurrency = (path: string, currency: string | null) =>
  currency === null ? path : `${path}?${new URLSearchParams({ [CURRENCY_PARAM]: currency })}`;

interface SelectProps {
  own: string | null | undefined;
  company: string | undefined;
  asked: string | null;
  onChange: (currency: string | null) => void;
}

/** Своя валюта или валюта компании; когда это одно и то же, выбирать нечего. */
export function CurrencySelect({ own, company, asked, onChange }: SelectProps) {
  const mine = own ?? company;
  if (!mine || !company || (mine === company && (asked === null || asked === company))) return null;
  return (
    <label>
      In{' '}
      <select value={asked ?? mine} onChange={(e) => onChange(e.target.value === mine ? null : e.target.value)}>
        {mine !== company && <option value={mine}>{mine}, my currency</option>}
        <option value={company}>{company}, company currency</option>
        {/* Адрес прислали с другой валютой. */}
        {asked !== null && asked !== mine && asked !== company && <option value={asked}>{asked}</option>}
      </select>
    </label>
  );
}

interface MissingProps {
  /** В чём показаны суммы. */
  currency: string;
  leftOut: LeftOut[];
  /** Первые дни месяцев, чьи планы не пересчитать. */
  months: string[];
  /** Что считали: одно и несколько. */
  things?: [string, string];
  /** На какой день нужен курс; без него — на день каждой записи. */
  day?: string;
}

/** Чего нет в суммах из-за курса, которого не ввели. */
export function MissingRates({ currency, leftOut, months, things = ['record', 'records'], day }: MissingProps) {
  const { me } = useObjects();
  if (leftOut.length === 0 && months.length === 0) return null;
  return (
    <div className="error-banner" role="status">
      {leftOut.map((d) => (
        <p key={d.currency}>
          {d.count === 1 ? `1 ${things[0]} is` : `${d.count} ${things[1]} are`} not included: there is no exchange rate of {d.currency} on{' '}
          {day ?? (d.count === 1 ? 'its date' : 'their dates')}
          {d.first_rate === null ? '' : `, the first one is from ${d.first_rate}`}.
        </p>
      ))}
      {months.length > 0 && (
        <p>
          The plan is not shown where it covers {months.map((m) => periodLabel(m, 'month')).join(', ')}: there is no exchange rate of {currency} yet
          on the last day of the month.
        </p>
      )}
      {me?.is_admin && <Link to={CURRENCIES_PATH}>Enter exchange rates</Link>}
    </div>
  );
}
