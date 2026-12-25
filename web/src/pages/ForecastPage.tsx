import { BarPlot, ChartsAxes, ChartsAxisHighlight, ChartsContainer, ChartsGrid, LinePlot } from '@cleververve/charts';
import { useMemo } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';

import { api, type Forecast, type ForecastCell, type ForecastPerson, type ForecastSpan, type ReportDefinition, type ReportResult } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { GoalGauge } from '../components/GoalGauge';
import { PLAN_COLOR, ReportChart } from '../components/ReportChart';
import { useAsync } from '../hooks';
import { CURRENCIES_PATH } from '../lib/currencies';
import { CATEGORY_COLORS, SALES_PLANS_PATH, SPANS, dealsFilter, forecastRange, openPeriod, yearParam } from '../lib/forecast';
import { localDay } from '../lib/periods';
import { formatTotal, periodLabel, recordsPath, reportView, shareOf } from '../lib/reports';

type Amount = 'closed' | 'commit' | 'best_case' | 'pipeline';

/** От верного к возможному. */
const CATEGORIES: { key: Amount; label: string; color: string }[] = [
  { key: 'closed', label: 'Closed' },
  { key: 'commit', label: 'Commit' },
  { key: 'best_case', label: 'Best Case' },
  { key: 'pipeline', label: 'Pipeline' },
].map((c) => ({ ...c, key: c.key as Amount, color: CATEGORY_COLORS[c.label]! }));

/** Копейки в прогнозе не читают. */
const money = (value: string | null) => formatTotal(value, 0);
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
  const company = data?.forecast.company_currency;
  const own = data?.forecast.own_currency ?? company;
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
              {me?.is_admin ? 'Everyone' : 'All my team'}
            </button>
          )}
          <h1>{user && data?.user === user ? `Forecast: ${data.forecast.people[0]?.name ?? 'no deals'}` : 'Forecast'}</h1>
        </div>
        <label>
          Show{' '}
          <select value={by} onChange={(e) => change({ by: e.target.value, period: null })}>
            {SPANS.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <div className="forecast-year" role="group" aria-label="Year">
          <button type="button" aria-label="Previous year" onClick={() => change({ year: String(year - 1), period: null })}>
            ‹
          </button>
          <strong>{year}</strong>
          <button type="button" aria-label="Next year" onClick={() => change({ year: String(year + 1), period: null })}>
            ›
          </button>
        </div>
        {data && own !== company && (
          <label>
            In{' '}
            <select value={currency ?? own} onChange={(e) => change({ currency: e.target.value === own ? null : e.target.value })}>
              <option value={own}>{own}, my currency</option>
              <option value={company}>{company}, company currency</option>
            </select>
          </label>
        )}
        {me?.is_admin && (
          <Link className="button" to={SALES_PLANS_PATH}>
            Sales plans
          </Link>
        )}
        <button type="button" disabled={loading} onClick={reload}>
          Refresh
        </button>
      </header>
      <ErrorBanner error={error} />
      {!data && !error && <p className="empty">Loading…</p>}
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

/** В чём суммы и чего в них нет. */
function LeftOut({ forecast }: { forecast: Forecast }) {
  const { me } = useObjects();
  const { currency, left_out: deals, plans_without_rate: months } = forecast;
  return (
    <>
      <p className="hint">All amounts are in {currency}. A deal is converted at the exchange rate of its close date.</p>
      {(deals.length > 0 || months.length > 0) && (
        <div className="error-banner" role="status">
          {deals.map((d) => (
            <p key={d.currency}>
              {d.count === 1 ? '1 deal is' : `${d.count} deals are`} not included: there is no exchange rate of {d.currency} on the close date.
            </p>
          ))}
          {months.length > 0 && (
            <p>
              The plans of {months.map((m) => periodLabel(m, 'month')).join(', ')} are not included: there is no exchange rate of {currency} yet
              on the last day of the month.
            </p>
          )}
          {me?.is_admin && <Link to={CURRENCIES_PATH}>Enter exchange rates</Link>}
        </div>
      )}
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
  const { periods, total, people } = forecast;
  const cell = total[period]!;
  const names = useMemo(() => periods.map((p) => periodLabel(p.start, by)), [periods, by]);
  const dataset = useMemo(() => total.map((c, i) => ({ name: names[i]!, plan: c.plan, ...amounts(c) })), [total, names]);
  const exact = (key: Amount | 'plan') => (_: number | null, { dataIndex }: { dataIndex: number }) => {
    const value = total[dataIndex]?.[key] ?? null;
    return value === null ? null : money(value);
  };
  if (people.length === 0) {
    const hidden = forecast.left_out.length > 0 || forecast.plans_without_rate.length > 0;
    return (
      <p className="empty">
        {hidden ? 'Nothing else to forecast in these periods.' : 'Nothing to forecast in these periods: there are no deals and no sales plans.'}
      </p>
    );
  }
  return (
    <>
      <section className="card" aria-label="By period">
        <h2>Plan and deals by {by}</h2>
        <ChartsContainer
          className="report-chart"
          colorScheme="auto"
          title={`Plan and deals by ${by}`}
          height={320}
          xAxis={[{ dataKey: 'name', scaleType: 'band' }]}
          dataset={dataset}
          series={[
            ...CATEGORIES.map(({ key, label, color }) => ({ type: 'bar' as const, id: key, dataKey: key, label, color, stack: 'all', valueFormatter: exact(key) })),
            { type: 'line' as const, id: 'plan', dataKey: 'plan', label: 'Plan', color: PLAN_COLOR, curve: 'linear' as const, showMark: true, valueFormatter: exact('plan') },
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
        <div className="forecast-periods" role="group" aria-label="Period">
          {periods.map((p, i) => (
            <button key={p.start} type="button" aria-pressed={i === period} onClick={() => onPeriod(p.start)}>
              {names[i]}
            </button>
          ))}
        </div>
      </section>

      <div className="forecast-pair">
        <section className="card" aria-label="Plan">
          <h2>{names[period]}: closed against the plan</h2>
          {cell.plan !== null && Number(cell.plan) > 0 ? (
            <GoalGauge value={cell.closed} target={cell.plan} name="the plan" digits={0} targetDigits={0} />
          ) : (
            <p className="report-number">
              <strong>{money(cell.closed)}</strong>
              <span className="hint">No sales plan is set for this period.</span>
            </p>
          )}
          <dl className="forecast-facts">
            <div>
              <dt>Expected</dt>
              <dd>{money(cell.expected)}</dd>
            </div>
            <div>
              <dt>Expected, % of plan</dt>
              <dd>{percent(cell.expected, cell.plan)}</dd>
            </div>
            <div>
              <dt>Open deals</dt>
              <dd>{money(openAmount(cell))}</dd>
            </div>
          </dl>
          <p className="hint">Expected is what is closed plus the amount of every open deal multiplied by its probability.</p>
        </section>
        <section className="card" aria-label="Funnel">
          <h2>{names[period]}: deals by stage</h2>
          <StageFunnel forecast={forecast} period={period} user={user} />
        </section>
      </div>

      <section className="card" aria-label="People">
        <h2>{names[period]}: by person</h2>
        <div className="report-table">
          <table className="plain">
            <thead>
              <tr>
                <th>Person</th>
                <th className="number">Plan</th>
                {CATEGORIES.map(({ key, label }) => (
                  <th key={key} className="number">
                    {label}
                  </th>
                ))}
                <th className="number">% of plan</th>
                <th className="number">Expected</th>
                <th className="number">Expected, % of plan</th>
                <th className="number">Deals</th>
              </tr>
            </thead>
            <tbody>
              {people.map((person) => (
                <PersonRow key={person.id} person={person} period={period} onOpen={person.id === user ? null : () => onPerson(person.id)} />
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">Total</th>
                <Cells cell={cell} />
              </tr>
            </tfoot>
          </table>
        </div>
        <p className="hint">A manager’s row covers the whole team; the manager’s own deals are in the tooltip of the name.</p>
      </section>
    </>
  );
}

const amounts = (c: ForecastCell) => ({ closed: c.closed, commit: c.commit, best_case: c.best_case, pipeline: c.pipeline });
/** Только для показа без копеек. */
const openAmount = (c: ForecastCell) => String(Number(c.commit) + Number(c.best_case) + Number(c.pipeline));

function percent(value: string, plan: string | null): string {
  const share = shareOf(value, plan);
  return share === null ? '–' : `${share}%`;
}

function PersonRow({ person, period, onOpen }: { person: ForecastPerson; period: number; onOpen: (() => void) | null }) {
  const own = person.own?.[period];
  const hint = own && `Own deals: closed ${money(own.closed)}, open ${money(openAmount(own))}`;
  return (
    <tr>
      <th scope="row" style={{ paddingLeft: `${10 + person.depth * 20}px` }} title={hint}>
        {onOpen ? (
          <button type="button" className="link" onClick={onOpen}>
            {person.name}
          </button>
        ) : (
          person.name
        )}
      </th>
      <Cells cell={person.cells[period]!} />
    </tr>
  );
}

function Cells({ cell }: { cell: ForecastCell }) {
  return (
    <>
      <td className="number">{money(cell.plan)}</td>
      {CATEGORIES.map(({ key }) => (
        <td key={key} className="number">
          {money(cell[key])}
        </td>
      ))}
      <td className="number">{percent(cell.closed, cell.plan)}</td>
      <td className="number">{money(cell.expected)}</td>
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
  { name: 'amount', label: 'Amount', type: 'decimal', scale: 0 },
  { name: 'expected_revenue', label: 'Expected Revenue', type: 'decimal', scale: 0 },
  { name: 'stage', label: 'Stage', type: 'picklist', picklist_values: null },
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
  };
  if (stages.every((s) => isZero(s.amount))) return <p className="empty">No amounts in this period.</p>;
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
