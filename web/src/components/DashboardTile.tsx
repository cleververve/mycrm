import { Gauge } from '@cleververve/charts';
import { useMemo, useState, type CSSProperties } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { api, type DashboardItem, type FieldMeta, type Report, type ReportDefinition, type ReportResult } from '../api';
import { useObjects } from '../App';
import { useAsync } from '../hooks';
import { AT_ONCE, parseGoal, patiently, queue } from '../lib/dashboards';
import { loadReportFields } from '../lib/reportFields';
import { REPORTS_PATH, describeReport, formatTotal, normalized, recordsFilter, recordsPath, reportView, totalDigits } from '../lib/reports';
import { ErrorBanner } from './ErrorBanner';
import { ReportChart } from './ReportChart';

export interface TileSource {
  /** Поля объекта; одни на все плитки страницы. */
  fields: (object: string) => Promise<FieldMeta[]>;
  /** Ставит расчёт в очередь страницы. */
  run: <T>(task: () => Promise<T>, signal: AbortSignal) => Promise<T>;
}

/** Источник плиток страницы; `version` растёт, когда просят пересчитать: тогда перечитываются и поля. */
export function useTileSource(version: number): TileSource {
  const { objects } = useObjects();
  const [calculations] = useState(() => queue(AT_ONCE));
  return useMemo<TileSource>(() => {
    const fields = new Map<string, Promise<FieldMeta[]>>();
    return {
      run: calculations,
      fields: (object) => {
        const known = fields.get(object) ?? loadReportFields(object, objects);
        fields.set(object, known);
        // Неудача — не ответ на все следующие пересчёты.
        known.catch(() => fields.delete(object));
        return known;
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [objects, calculations, version]);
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
      <section className="card" style={style} aria-label={report?.label ?? 'Unavailable report'}>
        {report && <h2>{report.label}</h2>}
        <p className="empty">This report uses data you do not have access to.</p>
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
  const { data, error, loading } = useAsync(
    async (signal) => {
      const [fields, result] = await Promise.all([
        source.fields(definition.object),
        source.run(() => patiently(() => api.runReport(normalized(definition), signal), signal), signal),
      ]);
      return { fields, result };
    },
    // По содержанию: после сохранения то же определение приходит новым объектом.
    [JSON.stringify(definition), version],
  );
  return (
    <section className="card" style={style} aria-label={report.label} aria-busy={loading}>
      <h2>
        <Link to={`${REPORTS_PATH}/${report.id}`}>{report.label}</Link>
      </h2>
      {data && <p className="hint">{describeReport(definition, data.fields)}</p>}
      <ErrorBanner error={error} />
      {!data && !error && <p className="empty">Loading…</p>}
      {data && <TileResult definition={definition} goal={goal} {...data} />}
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
  const target = goal === null ? null : (parseGoal(goal) ?? null);
  if (definition.chart === 'number' && target !== null) {
    const { value } = result.total;
    const text = formatTotal(value, totalDigits(definition, fields));
    const share = value === null ? null : Math.round((Number(value) / Number(target)) * 100);
    return (
      <div className="dashboard-goal">
        <Gauge
          className="report-chart"
          colorScheme="auto"
          height={170}
          startAngle={-110}
          endAngle={110}
          innerRadius="78%"
          cornerRadius="50%"
          value={value}
          valueMax={Number(target)}
          text={text}
          title={`${text} of ${formatTotal(target)}`}
        />
        <p className="hint">
          {share === null ? '' : `${share}% `}of the goal {formatTotal(target)}
        </p>
      </div>
    );
  }
  if (result.total.count === 0 && definition.chart !== 'number') return <p className="empty">No records match this report.</p>;
  const hidden = result.group_count - result.groups.length;
  return (
    <>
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
      {view.gaps && <p className="hint">Periods without records are left out: there are too many of them.</p>}
      {hidden > 0 && definition.chart !== 'pie' && (
        <p className="hint">
          Shown: {result.groups.length} of {result.group_count} groups.
        </p>
      )}
    </>
  );
}
