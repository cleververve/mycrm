import { BarPlot, ChartsAxes, ChartsAxisHighlight, ChartsContainer, ChartsGrid, LinePlot } from '@cleververve/charts';
import { useMemo } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';

import { api, type Forecast, type ForecastCell, type ForecastPerson, type ForecastSpan, type ReportDefinition, type ReportResult } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { GoalGauge } from '../components/GoalGauge';
import { PLAN_COLOR, ReportChart } from '../components/ReportChart';
import { CurrencySelect, MissingRates } from '../components/ReportCurrency';
import { useAsync } from '../hooks';
import { chartLocale } from '../lib/chartLocale';
import { CATEGORY_COLORS, CATEGORY_LABELS, SALES_PLANS_PATH, SPANS, dealsFilter, forecastRange, openPeriod, yearParam } from '../lib/forecast';
import { t } from '../lib/i18n';
import { localDay } from '../lib/periods';
import { formatTotal, moneyDigits, noPlanText, periodLabel, recordsPath, reportView, shareOf } from '../lib/reports';

type Amount = 'closed' | 'commit' | 'best_case' | 'pipeline';

/** От верного к возможному. */
const CATEGORIES: { key: Amount; label: string; color: string }[] = [
  { key: 'closed', label: CATEGORY_LABELS.Closed!, color: CATEGORY_COLORS.Closed! },
  { key: 'commit', label: CATEGORY_LABELS.Commit!, color: CATEGORY_COLORS.Commit! },
  { key: 'best_case', label: CATEGORY_LABELS['Best Case']!, color: CATEGORY_COLORS['Best Case']! },
  { key: 'pipeline', label: CATEGORY_LABELS.Pipeline!, color: CATEGORY_COLORS.Pipeline! },
];

/** Сумма прогноза в его валюте. */
const money = (value: string | null, currency: string) => formatTotal(value, moneyDigits(currency));
const isZero = (value: string) => Number(value) === 0;

/** Прогноз продаж: план и сделки команды по отрезкам времени (docs/sales-forecast.md). */
export function ForecastPage() {
  const { me } = useObjects();
  const [params, setParams] = useSearchParams();
  const today = localDay(new Date());
  const by = SPANS.find((s) => s.value === params.get('by'))?.value ?? 'quarter';
  const year = yearParam(params.get('year'), today);
  const user = params.get('user');
  /** Пусто — валюта смотрящего. */
  const currency = params.get('currency');
  const { data, error, loading, reload } = useAsync(
    async (signal) => {
      const range = forecastRange(by, year);
      return { by, user, forecast: await api.forecast({ ...range, ...(user ? { user } : {}), ...(currency ? { currency } : {}) }, signal) };
    },
    [by, year, user, currency],
  );
  const change = (values: Record<string, string | null>) =>
    setParams((current) => {
      const next = new URLSearchParams(current);
      for (const [name, value] of Object.entries(values)) {
        if (value === null) next.delete(name);
        else next.set(name, value);
      }
      return next;
    });

  return (
    <div className="page forecast-page">
      <header className="page-header">
        <div className="titles">
          {user && (
            <button type="button" className="link crumb" onClick={() => change({ user: null })}>
              {me?.is_admin ? t('Everyone') : t('All my team')}
            </button>
          )}
          <h1>{user && data?.user === user ? personTitle(data.forecast.people[0]?.name) : t('Forecast')}</h1>
        </div>
        <label>
          {t('Show')}{' '}
          <select value={by} onChange={(e) => change({ by: e.target.value, period: null })}>
            {SPANS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <div className="forecast-year" role="group" aria-label={t('Year')}>
          <button type="button" aria-label={t('Previous year')} onClick={() => change({ year: String(year - 1), period: null })}>
            ‹
          </button>
          <strong>{year}</strong>
          <button type="button" aria-label={t('Next year')} onClick={() => change({ year: String(year + 1), period: null })}>
            ›
          </button>
        </div>
        {(data || (error && currency !== null)) && (
          <CurrencySelect
            own={data ? data.forecast.own_currency : me?.currency}
            company={data ? data.forecast.company_currency : me?.company_currency}
            asked={currency}
            onChange={(next) => change({ currency: next })}
          />
        )}
        {me?.is_admin && (
          <Link className="button" to={SALES_PLANS_PATH}>
            {t('Sales plans')}
          </Link>
        )}
        <button type="button" disabled={loading} onClick={reload}>
          {t('Refresh')}
        </button>
      </header>
      <ErrorBanner error={error} />
      {!data && !error && <p className="empty">{t('Loading…')}</p>}
      {data && (
        <div aria-busy={loading} className="forecast">
          <LeftOut forecast={data.forecast} />
          <ForecastView
            {...data}
            period={openPeriod(data.forecast, params.get('period'), today)}
            onPeriod={(start) => change({ period: start })}
            onPerson={(id) => change({ user: id })}
          />
        </div>
      )}
    </div>
  );
}

const personTitle = (name: string | undefined) => (name === undefined ? t('Forecast: no deals') : t('Forecast: {name}', { name }));

const planAndDeals = (by: ForecastSpan) =>
  ({ month: t('Plan and deals by month'), quarter: t('Plan and deals by quarter'), year: t('Plan and deals by year') })[by];

/** В чём суммы и чего в них нет. */
function LeftOut({ forecast }: { forecast: Forecast }) {
  const { currency, left_out: deals, plans_without_rate: months } = forecast;
  return (
    <>
      <p className="hint">{t('All amounts are in {currency}. A deal is converted at the exchange rate of its close date.', { currency })}</p>
      <MissingRates currency={currency} leftOut={deals} months={months} deals />
    </>
  );
}

interface ViewProps {
  by: ForecastSpan;
  user: string | null;
  forecast: Forecast;
  /** Открытый отрезок. */
  period: number;
  onPeriod: (start: string) => void;
  onPerson: (id: string) => void;
}

function ForecastView({ by, user, forecast, period, onPeriod, onPerson }: ViewProps) {
  const { periods, total, people, currency } = forecast;
  const digits = moneyDigits(currency);
  const cell = total[period]!;
  const names = useMemo(() => periods.map((p) => periodLabel(p.start, by)), [periods, by]);
  const dataset = useMemo(() => total.map((c, i) => ({ name: names[i]!, plan: c.plan, ...amounts(c) })), [total, names]);
  const exact = (key: Amount | 'plan') => (_: number | null, { dataIndex }: { dataIndex: number }) => {
    const value = total[dataIndex]?.[key] ?? null;
    return value === null ? null : money(value, currency);
  };
  if (people.length === 0) {
    const hidden = forecast.left_out.length > 0 || forecast.plans_without_rate.length > 0;
    return (
      <p className="empty">
        {hidden ? t('Nothing else to forecast in these periods.') : t('Nothing to forecast in these periods: there are no deals and no sales plans.')}
      </p>
    );
  }
  return (
    <>
      <section className="card" aria-label={t('By period')}>
        <h2>{planAndDeals(by)}</h2>
        <ChartsContainer
          {...chartLocale()}
          className="report-chart"
          colorScheme="auto"
          title={planAndDeals(by)}
          height={320}
          xAxis={[{ dataKey: 'name', scaleType: 'band' }]}
          dataset={dataset}
          series={[
            ...CATEGORIES.map(({ key, label, color }) => ({ type: 'bar' as const, id: key, dataKey: key, label, color, stack: 'all', valueFormatter: exact(key) })),
            { type: 'line' as const, id: 'plan', dataKey: 'plan', label: t('Plan'), color: PLAN_COLOR, curve: 'linear' as const, showMark: true, valueFormatter: exact('plan') },
          ]}
          onAxisClick={(_, { dataIndex }) => {
            const next = periods[dataIndex];
            if (next) onPeriod(next.start);
          }}
        >
          <ChartsGrid horizontal />
          <ChartsAxisHighlight x="band" />
          <BarPlot />
          <LinePlot />
          <ChartsAxes />
        </ChartsContainer>
        <div className="forecast-periods" role="group" aria-label={t('Period')}>
          {periods.map((p, i) => (
            <button key={p.start} type="button" aria-pressed={i === period} onClick={() => onPeriod(p.start)}>
              {names[i]}
            </button>
          ))}
        </div>
      </section>

      <div className="forecast-pair">
        <section className="card" aria-label={t('Plan')}>
          <h2>{t('{period}: closed against the plan', { period: names[period]! })}</h2>
          {cell.plan !== null && Number(cell.plan) > 0 ? (
            <GoalGauge value={cell.closed} target={cell.plan} against="plan" digits={digits} targetDigits={digits} />
          ) : (
            <p className="report-number">
              <strong>{money(cell.closed, currency)}</strong>
              <span className="hint">
                {noPlanText(cell.plan_without_rate)}
              </span>
            </p>
          )}
          <dl className="forecast-facts">
            <div>
              <dt>{t('Expected')}</dt>
              <dd>{money(cell.expected, currency)}</dd>
            </div>
            <div>
              <dt>{t('Expected, % of plan')}</dt>
              <dd>{percent(cell.expected, cell.plan)}</dd>
            </div>
            <div>
              <dt>{t('Open deals')}</dt>
              <dd>{money(openAmount(cell), currency)}</dd>
            </div>
          </dl>
          <p className="hint">{t('Expected is what is closed plus the amount of every open deal multiplied by its probability.')}</p>
        </section>
        <section className="card" aria-label={t('Funnel')}>
          <h2>{t('{period}: deals by stage', { period: names[period]! })}</h2>
          <StageFunnel forecast={forecast} period={period} user={user} />
        </section>
      </div>

      <section className="card" aria-label={t('People')}>
        <h2>{t('{period}: by person', { period: names[period]! })}</h2>
        <div className="report-table">
          <table className="plain">
            <thead>
              <tr>
                <th>{t('Person')}</th>
                <th className="number">{t('Plan')}</th>
                {CATEGORIES.map(({ key, label }) => (
                  <th key={key} className="number">
                    {label}
                  </th>
                ))}
                <th className="number">{t('% of plan')}</th>
                <th className="number">{t('Expected')}</th>
                <th className="number">{t('Expected, % of plan')}</th>
                <th className="number">{t('Deals')}</th>
              </tr>
            </thead>
            <tbody>
              {people.map((person) => (
                <PersonRow key={person.id} person={person} period={period} currency={currency} onOpen={person.id === user ? null : () => onPerson(person.id)} />
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">{t('Total')}</th>
                <Cells cell={cell} currency={currency} />
              </tr>
            </tfoot>
          </table>
        </div>
        <p className="hint">{t('A manager’s row covers the whole team; the manager’s own deals are in the tooltip of the name.')}</p>
      </section>
    </>
  );
}

const amounts = (c: ForecastCell) => ({ closed: c.closed, commit: c.commit, best_case: c.best_case, pipeline: c.pipeline });
/** Только для показа: сложение чисел JavaScript оставляет хвост. */
const openAmount = (c: ForecastCell) => String(Number(c.commit) + Number(c.best_case) + Number(c.pipeline));

function percent(value: string, plan: string | null): string {
  const share = shareOf(value, plan);
  return share === null ? '–' : `${share}%`;
}

function PersonRow({ person, period, currency, onOpen }: { person: ForecastPerson; period: number; currency: string; onOpen: (() => void) | null }) {
  const own = person.own?.[period];
  const hint = own && t('Own deals: closed {closed}, open {open}', { closed: money(own.closed, currency), open: money(openAmount(own), currency) });
  return (
    <tr>
      <th scope="row" style={{ paddingInlineStart: `${10 + person.depth * 20}px` }} title={hint}>
        {onOpen ? (
          <button type="button" className="link" onClick={onOpen}>
            {person.name}
          </button>
        ) : (
          person.name
        )}
      </th>
      <Cells cell={person.cells[period]!} currency={currency} />
    </tr>
  );
}

function Cells({ cell, currency }: { cell: ForecastCell; currency: string }) {
  return (
    <>
      <td className="number">{cell.plan_without_rate ? <span className="hint">{t('no rate')}</span> : money(cell.plan, currency)}</td>
      {CATEGORIES.map(({ key }) => (
        <td key={key} className="number">
          {money(cell[key], currency)}
        </td>
      ))}
      <td className="number">{percent(cell.closed, cell.plan)}</td>
      <td className="number">{money(cell.expected, currency)}</td>
      <td className="number">{percent(cell.expected, cell.plan)}</td>
      <td className="number">{cell.count}</td>
    </>
  );
}

/** Воронка — тот же график, что у отчёта: сумма стадии и ожидаемое из неё. */
const FUNNEL: ReportDefinition = {
  object: 'opportunity',
  chart: 'funnel',
  measure: { function: 'sum', field: 'amount' },
  compare: { function: 'sum', field: 'expected_revenue' },
  group: { field: 'stage' },
  split: null,
  filter: { conditions: [] },
  order: 'natural',
};
const FUNNEL_FIELDS = [
  { name: 'amount', label: t('Amount'), type: 'decimal', scale: 2, money: true },
  { name: 'expected_revenue', label: t('Expected Revenue'), type: 'decimal', scale: 2, money: true },
  { name: 'stage', label: t('Stage'), type: 'picklist', picklist_values: null },
] as unknown as Parameters<typeof reportView>[2];

function StageFunnel({ forecast, period, user }: { forecast: Forecast; period: number; user: string | null }) {
  const { me } = useObjects();
  const navigate = useNavigate();
  const stages = forecast.stages.filter((s) => s.period === period);
  const { total, people } = forecast;
  const cell = total[period]!;
  const result: ReportResult = {
    total: { value: String(Number(cell.closed) + Number(openAmount(cell))), compare: cell.expected, count: cell.count },
    rest: null,
    group_count: stages.length,
    groups: stages.map((s) => ({ key: s.stage, label: s.label, value: s.amount, compare: s.expected, count: s.count, cells: {} })),
    series: [],
    currency: forecast.currency,
  };
  if (stages.every((s) => isZero(s.amount))) return <p className="empty">{t('No amounts in this period.')}</p>;
  // Отбор списка умеет одного владельца: команду целиком он не покажет.
  const single = user !== null && people.length === 1 && people[0]!.id === user;
  const everyone = user === null && me?.is_admin === true;
  return (
    <ReportChart
      definition={FUNNEL}
      result={result}
      view={reportView(FUNNEL, result, FUNNEL_FIELDS)}
      fields={FUNNEL_FIELDS}
      onOpen={(group) => {
        if (group.key !== null && (single || everyone)) {
          navigate(recordsPath('opportunity', dealsFilter(forecast.periods[period]!, group.key, single ? user : null)));
        }
      }}
    />
  );
}
