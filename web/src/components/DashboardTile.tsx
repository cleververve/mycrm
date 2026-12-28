import { useCallback, useMemo, useState, type CSSProperties } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { api, type DashboardItem, type FieldMeta, type Report, type ReportDefinition, type ReportResult } from '../api';
import { useObjects } from '../App';
import { useAsync } from '../hooks';
import { AT_ONCE, goalIn, parseGoal, patiently, queue } from '../lib/dashboards';
import { t } from '../lib/i18n';
import { loadReportFields } from '../lib/reportFields';
import { REPORTS_PATH, describeReport, isEmptyResult, moneyDigits, normalized, planCurrency, planDigits, recordsFilter, recordsPath, reportView, totalDigits } from '../lib/reports';
import { ErrorBanner } from './ErrorBanner';
import { GoalGauge } from './GoalGauge';
import { ReportChart } from './ReportChart';
import { MissingRates, inCurrency } from './ReportCurrency';

export interface TileSource {
  /** Поля объекта; одни на все плитки страницы. */
  fields: (object: string) => Promise<FieldMeta[]>;
  /** Ставит расчёт в очередь страницы. */
  run: <T>(task: () => Promise<T>, signal: AbortSignal) => Promise<T>;
  /** В чём показать суммы; `null` — в валюте смотрящего. */
  currency: string | null;
  /** Своя валюта смотрящего и валюта компании — по последнему расчёту: вошедший мог получить их давно. */
  own: string | null | undefined;
  company: string | undefined;
  told: (result: ReportResult) => void;
}

/** Источник плиток страницы; `version` растёт, когда просят пересчитать: тогда перечитываются и поля. */
export function useTileSource(version: number, currency: string | null = null): TileSource {
  const { objects, me } = useObjects();
  const [known, setKnown] = useState<{ own: string | null; company: string } | null>(null);
  const told = useCallback((result: ReportResult) => {
    const { own_currency: own = null, company_currency: company } = result;
    if (company) setKnown((now) => (now?.own === own && now.company === company ? now : { own, company }));
  }, []);
  const [calculations] = useState(() => queue(AT_ONCE));
  const shared = useMemo(() => {
    const fields = new Map<string, Promise<FieldMeta[]>>();
    return {
      run: calculations,
      fields: (object: string) => {
        const known = fields.get(object) ?? loadReportFields(object, objects);
        fields.set(object, known);
        // Неудача — не ответ на все следующие пересчёты.
        known.catch(() => fields.delete(object));
        return known;
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- version: Refresh перечитывает и поля
  }, [objects, calculations, version]);
  const own = known ? known.own : me?.currency;
  const company = known ? known.company : me?.company_currency;
  return useMemo(() => ({ ...shared, currency, own, company, told }), [shared, currency, own, company, told]);
}

interface Props {
  tile: DashboardItem;
  source: TileSource;
  /** Растёт, когда просят пересчитать. */
  version: number;
}

/** Плитка дашборда: отчёт, посчитанный от имени смотрящего. */
export function DashboardTile({ tile, source, version }: Props) {
  const { report } = tile;
  const style = { '--width': tile.width } as CSSProperties;
  if (!report?.definition) {
    return (
      <section className="card" style={style} aria-label={report?.label ?? t('Unavailable report')}>
        {report && <h2>{report.label}</h2>}
        <p className="empty">{t('This report uses data you do not have access to.')}</p>
      </section>
    );
  }
  return <ReportTile report={report} definition={report.definition} goal={tile.goal} style={style} source={source} version={version} />;
}

interface ReportTileProps {
  report: Report;
  definition: ReportDefinition;
  goal: string | null;
  style: CSSProperties;
  source: TileSource;
  version: number;
}

function ReportTile({ report, definition, goal, style, source, version }: ReportTileProps) {
  const { currency } = source;
  const { data, error, loading } = useAsync(
    async (signal) => {
      const [fields, result] = await Promise.all([
        source.fields(definition.object),
        source.run(() => patiently(() => api.runReport(normalized(definition), signal, currency), signal), signal),
      ]);
      source.told(result);
      return { fields, result };
    },
    // По содержанию: после сохранения то же определение приходит новым объектом.
    [JSON.stringify(definition), version, currency],
  );
  return (
    <section className="card" style={style} aria-label={report.label} aria-busy={loading}>
      <h2>
        <Link to={inCurrency(`${REPORTS_PATH}/${report.id}`, currency)}>{report.label}</Link>
      </h2>
      {data && <p className="hint">{describeReport(definition, data.fields, data.result.currency)}</p>}
      <ErrorBanner error={error} />
      {!data && !error && <p className="empty">{t('Loading…')}</p>}
      {data && <TileResult definition={definition} goal={goal} {...data} />}
      {data?.result.currency && (
        <MissingRates currency={data.result.currency} leftOut={data.result.left_out ?? []} months={data.result.plans_without_rate ?? []} />
      )}
    </section>
  );
}

function TileResult({ definition, goal, fields, result }: {
  definition: ReportDefinition;
  goal: string | null;
  fields: FieldMeta[];
  result: ReportResult;
}) {
  const navigate = useNavigate();
  const view = useMemo(() => reportView(definition, result, fields), [definition, result, fields]);
  const wanted = goal === null ? null : (parseGoal(goal) ?? null);
  const target = wanted && goalIn(wanted, result);
  if (definition.chart === 'number') {
    const digits = totalDigits(definition, fields, result.currency);
    const isMoney = fields.find((f) => f.name === definition.measure.field)?.money;
    // Цель плитки важнее плана: её задали именно здесь.
    if (target !== null) return <GoalGauge value={result.total.value} target={target} against="goal" digits={digits} targetDigits={isMoney && result.currency ? moneyDigits(result.currency, 20) : null} />;
    if (typeof result.plan === 'string' && Number(result.plan) > 0) {
      return <GoalGauge value={result.total.value} target={result.plan} against="plan" digits={digits} targetDigits={planDigits(result)} currency={planCurrency(definition, fields, result)} />;
    }
  }
  if (isEmptyResult(result) && definition.chart !== 'number') return <p className="empty">{t('No records match this report.')}</p>;
  const hidden = result.group_count - result.groups.length;
  return (
    <>
      {wanted !== null && target === null && definition.chart === 'number' && (
        <p className="hint">{t('The goal is not shown: there is no exchange rate of {currency} for today.', { currency: result.currency ?? '' })}</p>
      )}
      <ReportChart
        definition={definition}
        result={result}
        view={view}
        fields={fields}
        height={300}
        onOpen={(group, series) => {
          const filter = recordsFilter(definition, group, series, fields);
          if (filter) navigate(recordsPath(definition.object, filter));
        }}
      />
      {view.gaps && <p className="hint">{t('Periods without records are left out: there are too many of them.')}</p>}
      {hidden > 0 && definition.chart !== 'pie' && (
        <p className="hint">
          {t('Shown: {shown} of {total, plural, one {# group} other {# groups}}.', { shown: result.groups.length, total: result.group_count })}
        </p>
      )}
    </>
  );
}
