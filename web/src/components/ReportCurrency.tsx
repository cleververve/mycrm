import { useCallback } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import type { LeftOut } from '../api';
import { useObjects } from '../App';
import { CURRENCIES_PATH } from '../lib/currencies';
import { t } from '../lib/i18n';
import { formatDate } from '../lib/fields';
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
      {t('In', {}, 'currency')}{' '}
      <select value={asked ?? mine} onChange={(e) => onChange(e.target.value === mine ? null : e.target.value)}>
        {mine !== company && <option value={mine}>{t('{currency}, my currency', { currency: mine })}</option>}
        <option value={company}>{t('{currency}, company currency', { currency: company })}</option>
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
  /** Считали сделки: курс нужен на дату закрытия, а не на день каждой записи. */
  deals?: boolean;
}

function notIncluded({ count, currency, first_rate: first }: LeftOut, deals: boolean): string {
  if (deals) {
    return first === null
      ? t('{count, plural, one {# deal is not included: there is no exchange rate of {currency} on the close date.} other {# deals are not included: there is no exchange rate of {currency} on the close date.}}', { count, currency })
      : t('{count, plural, one {# deal is not included: there is no exchange rate of {currency} on the close date, the first one is from {first}.} other {# deals are not included: there is no exchange rate of {currency} on the close date, the first one is from {first}.}}', { count, currency, first: formatDate(first) });
  }
  return first === null
    ? t('{count, plural, one {# record is not included: there is no exchange rate of {currency} on its date.} other {# records are not included: there is no exchange rate of {currency} on their dates.}}', { count, currency })
    : t('{count, plural, one {# record is not included: there is no exchange rate of {currency} on its date, the first one is from {first}.} other {# records are not included: there is no exchange rate of {currency} on their dates, the first one is from {first}.}}', { count, currency, first: formatDate(first) });
}

/** Чего нет в суммах из-за курса, которого не ввели. */
export function MissingRates({ currency, leftOut, months, deals = false }: MissingProps) {
  const { me } = useObjects();
  if (leftOut.length === 0 && months.length === 0) return null;
  return (
    <div className="error-banner" role="status">
      {leftOut.map((d) => (
        <p key={d.currency}>{notIncluded(d, deals)}</p>
      ))}
      {months.length > 0 && (
        <p>
          {t('The plan is not shown where it covers {months}: there is no exchange rate of {currency} yet on the last day of the month.', {
            months: months.map((m) => periodLabel(m, 'month')).join(', '),
            currency,
          })}
        </p>
      )}
      {me?.is_admin && <Link to={CURRENCIES_PATH}>{t('Enter exchange rates')}</Link>}
    </div>
  );
}
