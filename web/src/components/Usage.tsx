import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';

import { api, ApiError, type LineUsage, type UsagePeriod } from '../api';
import { useAsync } from '../hooks';
import { rich, t } from '../lib/i18n';
import { localDay } from '../lib/periods';
import { equal, money, type UsageDraft, type UsageField } from '../lib/quoteLines';
import { SUBSCRIPTION_OBJECT } from '../lib/subscriptions';
import { staysUncertain, uncertainError } from '../lib/uncertain';
import { amountOf, termFields, USAGE_RECORD_OBJECT } from '../lib/usage';
import { ErrorBanner } from './ErrorBanner';
import { useUnsaved } from './LeaveGuard';
import { LoadError } from './LoadError';
import { formatDate } from '../lib/fields';

interface TermsProps {
  id: string;
  name: string;
  usage: LineUsage;
  model: unknown;
  currency: unknown;
  draft: UsageDraft;
  /** Что записано или посчитано сервером. */
  saved: Record<string, unknown>;
  shown: (field: UsageField) => boolean;
  disabled: (field: UsageField) => boolean;
  invalid: string | null;
  describedBy: string;
  onChange: (draft: UsageDraft) => void;
}

/** Условия использования в строке квоты: пустое поле — как в прайс-листе. */
export function UsageTermsEditor({ id, name, usage, model, currency, draft, saved, shown, disabled, invalid, describedBy, onChange }: TermsProps) {
  return (
    <fieldset className="usage-terms">
      <legend>{usage.name}</legend>
      <div className="attributes">
        {termFields(usage, model, currency)
          .filter(({ field }) => shown(field))
          .map(({ field, label, offered }) => {
            const now = draft[field] ?? (saved[field] == null ? '' : String(saved[field]));
            const usual = usage.offered[OFFERED[field]];
            // Ступени в пустое поле не помещаются.
            const tiers = field === 'usage_price' && usage.offered.tiers;
            const changed = now.trim() !== '' && !equal(now, usual === undefined ? '' : String(usual));
            return (
              <div key={field} className="field">
                <label htmlFor={`${id}-${field}`}>{label}</label>
                <input
                  id={`${id}-${field}`}
                  type="text"
                  inputMode="decimal"
                  aria-label={`${label}, ${name}`}
                  aria-invalid={invalid === field}
                  aria-describedby={invalid === field ? describedBy : undefined}
                  disabled={disabled(field)}
                  value={now}
                  placeholder={tiers ? t('by tiers') : offered}
                  onChange={(e) => onChange({ ...draft, [field]: e.target.value })}
                />
                {changed ? <div className="hint">{t('usually {value}', { value: offered })}</div> : tiers && <div className="hint">{offered}</div>}
              </div>
            );
          })}
      </div>
    </fieldset>
  );
}

const OFFERED = { included_usage: 'included', usage_price: 'price', usage_minimum: 'minimum', usage_rollover: 'rollover', usage_months: 'months' } as const;

/** Нет права на записи об использовании — блока нет. */
const unlessClosed = (e: unknown) => {
  if (e instanceof ApiError && e.status === 403) return null;
  throw e;
};

const FREE = ['included', 'carried', 'from_packs'] as const;
/** Израсходовано и сколько из этого можно без доплаты. */
const free = (p: UsagePeriod) => FREE.reduce((sum, name) => sum + Number(p[name]), 0);

const EMPTY = { used_on: '', quantity: '' };

/** Подписка: расход по периодам и форма, которой его заносят вручную. */
export function SubscriptionUsage({ id, account, currency, version }: { id: string; account: unknown; currency: unknown; version: unknown }) {
  const { data, error, loading, reload } = useAsync((signal) => api.subscriptionUsage(id, signal).catch(unlessClosed), [id, version], { keep: true });
  const rights = useAsync((signal) => (data ? api.describe(USAGE_RECORD_OBJECT, signal) : Promise.resolve(null)), [data !== null]);
  const [adding, setAdding] = useState(EMPTY);
  useUnsaved(t('the usage'), adding.quantity !== '');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  /** Ответа на прошлую запись не было: она могла и пройти — пока запись не удастся. */
  const [uncertain, setUncertain] = useState(false);
  const [said, setSaid] = useState('');
  const stale = <LoadError error={error} loading={loading} onRetry={reload} stale={data !== null} />;
  if (!data) return stale;
  const { periods, name, unit } = data;
  const carries = periods.some((p) => Number(p.carried) > 0);
  const packs = periods.some((p) => Number(p.from_packs) > 0);
  const volumes = periods.some((p) => p.included !== null);
  const costs = periods.some((p) => p.amount !== null);
  const add = async () => {
    setSaving(true);
    setFailed(null);
    setSaid('');
    try {
      await api.createRecord(USAGE_RECORD_OBJECT, { account_id: account, subscription_id: id, used_on: adding.used_on || null, quantity: Number(adding.quantity) });
      setAdding(EMPTY);
      setUncertain(false);
      setSaid(t('The usage is recorded.'));
      reload();
    } catch (e) {
      const reason = e instanceof Error ? e : new Error(String(e));
      const lost = staysUncertain(uncertain, reason);
      if (lost) setUncertain(true);
      // Таблица сейчас перечитается: с чем сравнивать, должно остаться на экране.
      const day = adding.used_on || localDay(new Date());
      const before = periods.find((p) => p.period_start <= day && day <= p.period_end);
      const look = before?.used == null
        ? t('Check the table before you try again.')
        : t('Check the table before you try again: the period from {date} had {amount} used.', { date: formatDate(before.period_start), amount: amountOf(before.used) });
      setFailed(lost ? uncertainError(t('the usage'), look, reason) : reason);
      if (lost) reload();
    } finally {
      setSaving(false);
    }
  };
  return (
    <section className="card usage" aria-label={t('Usage')}>
      <h2>{t('Usage: {name}', { name })}</h2>
      {stale}
      {periods.length === 0 ? (
        <p className="hint">{t('The first period has not started yet.')}</p>
      ) : (
        <div className="table-scroll">
          <table className="plain">
            <thead>
              <tr>
                <th>{t('From')}</th>
                <th>{t('To')}</th>
                <th className="number">{t('Used')}</th>
                {volumes && <th className="number">{t('Included')}</th>}
                {carries && <th className="number">{t('Kept from before')}</th>}
                {packs && <th className="number">{t('From prepaid')}</th>}
                {volumes && <th className="number">{t('Above')}</th>}
                {costs && <th className="number">{t('Charge')}</th>}
              </tr>
            </thead>
            <tbody>
              {periods.map((p) => (
                <tr key={p.period_start}>
                  <td>{formatDate(p.period_start)}</td>
                  <td>
                    {formatDate(p.period_end)}
                    {!p.is_closed && <span className="hint"> {t('so far')}</span>}
                  </td>
                  <td className="number">{amountOf(p.used)}</td>
                  {volumes && <td className="number">{amountOf(p.included)}</td>}
                  {carries && <td className="number">{amountOf(p.carried)}</td>}
                  {packs && <td className="number">{amountOf(p.from_packs)}</td>}
                  {volumes && <td className="number">{amountOf(p.billed)}</td>}
                  {costs && (
                    <td className="number">
                      {p.amount !== null && money(p.amount, currency)}
                      {p.by_minimum && <span className="hint"> {t('minimum')}</span>}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="hint">{t('A finished period goes to the next invoice.')}</p>
      <ErrorBanner error={failed} />
      <div role="status">{said}</div>
      {rights.data?.permissions.create && periods.length > 0 && (
        <form
          className="inline-form"
          aria-label={t('Record usage')}
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <label>
            {t('Date')}
            <input type="date" value={adding.used_on} onChange={(e) => setAdding({ ...adding, used_on: e.target.value })} />
          </label>
          <label>
            {unit ? t('Quantity, {unit}', { unit }) : t('Quantity')}
            <input type="number" required step="any" value={adding.quantity} onChange={(e) => setAdding({ ...adding, quantity: e.target.value })} />
          </label>
          <button type="submit" disabled={saving}>
            {uncertain ? t('Record usage again') : t('Record usage')}
          </button>
          {adding.quantity !== '' && (
            <button type="button" disabled={saving} onClick={() => {
                setAdding(EMPTY);
                setUncertain(false);
                setFailed(null);
              }}
            >
              {t('Cancel')}
            </button>
          )}
          <p className="hint">{t('No date means today.')}</p>
        </form>
      )}
    </section>
  );
}

/** Клиент: расход за нынешние периоды и что осталось от предоплаченного. */
export function AccountUsage({ id, version }: { id: string; version: unknown }) {
  const { data, error } = useAsync((signal) => api.accountUsage(id, signal).catch(unlessClosed), [id, version]);
  if (error) return <ErrorBanner error={error} />;
  if (!data || data.subscriptions.length + data.packs.length === 0) return null;
  return (
    <section className="card usage" aria-label={t('Usage')}>
      <h2>{t('Usage')}</h2>
      <ul>
        {data.subscriptions.map((s) => {
          const limit = free(s);
          const spent = {
            name: s.subscription,
            link: (inside: ReactNode) => <Link to={`/o/${SUBSCRIPTION_OBJECT}/${s.subscription_id}`}>{inside}</Link>,
            used: amountOf(s.used),
            unit: String(s.unit ?? s.name),
            date: formatDate(s.period_end),
          };
          return (
            <li key={s.subscription_id}>
              {limit > 0
                ? rich('<link>{name}</link>: {used} of {limit} {unit} by {date}', { ...spent, limit: amountOf(limit) })
                : rich('<link>{name}</link>: {used} {unit} by {date}', spent)}
              {s.amount !== null && Number(s.amount) > 0 &&
                rich(s.by_minimum ? ', <b>{amount}</b> to pay so far (minimum)' : ', <b>{amount}</b> to pay so far', {
                  amount: money(s.amount, s.currency),
                  b: (inside) => <strong>{inside}</strong>,
                })}
            </li>
          );
        })}
        {data.packs.map((p) => (
          <li key={p.order_line_id}>
            {t('Prepaid {name}: {left} of {quantity} {unit} left', { name: p.name, left: amountOf(p.left), quantity: amountOf(p.quantity), unit: p.unit ?? '' })}
            {p.starts_on && t(', from {date}', { date: formatDate(p.starts_on) })}
            {p.valid_until && t(', until {date}', { date: formatDate(p.valid_until) })}
          </li>
        ))}
      </ul>
    </section>
  );
}
