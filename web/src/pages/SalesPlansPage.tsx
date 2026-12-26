import { useId, useMemo, useState } from 'react';
import { Link, useBlocker, useSearchParams } from 'react-router-dom';

import { api, type SalesPlans } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync, useUnloadWarning } from '../hooks';
import { FORECAST_PATH, monthsOf, parsePlan, planChanges, planProblem, planRows, planText, planTexts, sumOf, yearParam, yearToMonths, type PlanRow } from '../lib/forecast';
import { locale, t } from '../lib/i18n';
import { localDay } from '../lib/periods';
import { formatTotal, localDate, periodLabel } from '../lib/reports';

const shown = (cents: bigint | null) => (cents === null ? '–' : formatTotal(planText(cents)));

/** Планы продаж: люди × месяцы года (docs/sales-forecast.md). Только для администратора. */
export function SalesPlansPage() {
  const [params, setParams] = useSearchParams();
  const year = yearParam(params.get('year'), localDay(new Date()));
  const { data, error, setData } = useAsync((signal) => api.salesPlans(year, signal), [year]);
  const plans = data?.year === year ? data : null;
  return (
    <div className="page sales-plans">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={FORECAST_PATH}>
            {t('Forecast')}
          </Link>
          <h1>{t('Sales plans')}</h1>
        </div>
        <div className="forecast-year" role="group" aria-label={t('Year')}>
          <button type="button" aria-label={t('Previous year')} onClick={() => setParams({ year: String(year - 1) })}>
            ‹
          </button>
          <strong>{year}</strong>
          <button type="button" aria-label={t('Next year')} onClick={() => setParams({ year: String(year + 1) })}>
            ›
          </button>
        </div>
      </header>
      <ErrorBanner error={error} />
      {!plans && !error && <p className="empty">{t('Loading…')}</p>}
      {plans && <PlansForm key={year} plans={plans} onSaved={setData} />}
    </div>
  );
}

function PlansForm({ plans, onSaved }: { plans: SalesPlans; onSaved: (plans: SalesPlans) => void }) {
  const [texts, setTexts] = useState(() => planTexts(plans));
  /** Набираемые суммы года, ещё не разложенные по месяцам: тоже несохранённое. */
  const [years, setYears] = useState<Record<string, string>>({});
  const inputs = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [saved, setSaved] = useState(false);
  const months = monthsOf(plans.year);
  const rows = useMemo(() => planRows(plans, texts), [plans, texts]);
  const edited = useMemo(() => planChanges(plans, texts), [plans, texts]);
  const changed = edited === null || edited.length > 0 || Object.keys(years).length > 0;
  useUnloadWarning(changed);
  const blocker = useBlocker(changed);

  const patch = (id: string, change: Record<string, string>) => {
    setSaved(false);
    setTexts((current) => ({ ...current, [id]: { ...current[id], ...change } }));
  };

  const typeYear = (id: string, text: string | null) => {
    setSaved(false);
    setYears(({ [id]: _, ...rest }) => (text === null ? rest : { ...rest, [id]: text }));
  };

  const save = async () => {
    const problem = planProblem(plans, texts, years);
    // Сумму года могли набрать и не уйти с поля: её месяцы ещё прежние.
    const whole = { ...texts };
    for (const [id, year] of Object.entries(years)) whole[id] = { ...texts[id], ...yearToMonths(year, texts[id] ?? {}, months) };
    const changes = planChanges(plans, whole);
    if (problem || changes === null) {
      const name = problem?.name ?? '';
      const text = problem?.text ?? '';
      const message =
        problem && problem.month !== null
          ? t('{name}, {month}: “{text}” is not an amount. Type it without separators, like 240000.', { name, month: periodLabel(problem.month, 'month'), text })
          : t('{name}, the year {year}: “{text}” is not an amount. Type it without separators, like 240000.', { name, year: plans.year, text });
      setError(new Error(message));
      if (problem) document.getElementById(`${inputs}-${problem.id}-${problem.month ?? 'year'}`)?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await api.changeSalesPlans(plans.year, changes);
      onSaved(next);
      setTexts(planTexts(next));
      setYears({});
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label={t('Unsaved changes')}>
          <span>{t('The plans have unsaved changes.')}</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            {t('Stay')}
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            {t('Discard them')}
          </button>
        </div>
      )}
      <ErrorBanner error={error} />
      <section className="card" aria-label={t('Plans')}>
        <p className="hint">
          {t('How much each person is to close in a month, in {currency}, the company currency. The plan of a manager covers the whole team: leave it empty, and it is the sum of the plans of the team, shown in grey. An amount typed for the year is spread evenly over the months.', { currency: plans.currency })}
        </p>
        <fieldset disabled={busy} className="report-settings">
          <div className="report-table">
            <table className="plain">
              <thead>
                <tr>
                  <th>{t('Person')}</th>
                  <th className="number">{t('Year')}</th>
                  {months.map((month) => (
                    <th key={month} className="number">
                      {localDate(month).toLocaleDateString(locale(), { month: 'short' })}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <PlanInputs
                    key={row.id}
                    idBase={`${inputs}-${row.id}`}
                    row={row}
                    months={months}
                    texts={texts[row.id] ?? {}}
                    year={years[row.id] ?? null}
                    onYear={(text) => typeYear(row.id, text)}
                    onChange={(change) => patch(row.id, change)}
                  />
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">{t('Company')}</th>
                  {[sumOf(rows.filter((r) => r.depth === 0).flatMap((r) => r.effective)), ...months.map((_, i) => sumOf(rows.filter((r) => r.depth === 0).map((r) => r.effective[i]!)))].map(
                    (value, i) => (
                      <td key={i} className="number">
                        {shown(value)}
                      </td>
                    ),
                  )}
                </tr>
              </tfoot>
            </table>
          </div>
        </fieldset>
        <div className="form-actions">
          <button type="button" className="primary" disabled={busy || !changed} onClick={save}>
            {busy ? t('Saving…') : t('Save plans')}
          </button>
          {saved && !changed && (
            <span className="hint" role="status">
              {t('Saved.')}
            </span>
          )}
        </div>
      </section>
    </>
  );
}

interface InputsProps {
  idBase: string;
  row: PlanRow;
  months: string[];
  texts: Record<string, string>;
  /** Набираемая сумма года; `null` — её не правят, показана сумма месяцев. */
  year: string | null;
  onYear: (text: string | null) => void;
  onChange: (change: Record<string, string>) => void;
}

function PlanInputs({ idBase, row, months, texts, year, onYear, onChange }: InputsProps) {
  const own = sumOf(months.map((month) => parsePlan(texts[month] ?? '') ?? null));
  const total = year === null ? null : parsePlan(year);
  const applyYear = () => {
    if (total === undefined || year === null) return;
    // Ничего не изменили — месяцы остаются какими были, а не выравниваются.
    const spreadOut = yearToMonths(year, texts, months);
    if (spreadOut) onChange(spreadOut);
    onYear(null);
  };
  const team = sumOf(row.team);
  return (
    <tr>
      <th scope="row" style={{ paddingInlineStart: `${10 + row.depth * 20}px` }}>
        {row.name}
        {!row.active && <span className="tag">{t('Inactive')}</span>}
      </th>
      <td>
        <input
          id={`${idBase}-year`}
          inputMode="decimal"
          aria-label={t('{name}: year', { name: row.name })}
          aria-invalid={total === undefined}
          value={year ?? (own === null ? '' : planText(own))}
          placeholder={team === null ? '' : planText(team)}
          onChange={(e) => onYear(e.target.value)}
          onBlur={applyYear}
          onKeyDown={(e) => {
            if (e.key === 'Enter') applyYear();
            // Передумали: прежняя сумма, месяцы не тронуты.
            if (e.key === 'Escape') onYear(null);
          }}
        />
      </td>
      {months.map((month, i) => (
        <td key={month}>
          <input
            id={`${idBase}-${month}`}
            inputMode="decimal"
            aria-label={`${row.name}: ${periodLabel(month, 'month')}`}
            aria-invalid={parsePlan(texts[month] ?? '') === undefined}
            value={texts[month] ?? ''}
            placeholder={row.team[i] === null ? '' : planText(row.team[i]!)}
            onChange={(e) => onChange({ [month]: e.target.value })}
          />
        </td>
      ))}
    </tr>
  );
}
