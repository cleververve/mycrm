import {
  BarChart,
  BarPlot,
  ChartsAxes,
  ChartsAxisHighlight,
  ChartsContainer,
  ChartsGrid,
  FunnelChart,
  LineChart,
  LinePlot,
  PieCenterLabel,
  PieChart,
  defaultChartsColors,
  useDrawingArea,
  type ChartsItemDetails,
} from '@cleververve/charts';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { FieldMeta, ReportDefinition, ReportGroup, ReportResult, ReportSeries } from '../api';
import { chartLocale } from '../lib/chartLocale';
import { withCurrency } from '../lib/currencies';
import { CATEGORY_COLORS } from '../lib/forecast';
import { t } from '../lib/i18n';
import { describeReport, formatTotal, measureLabel, noPlanText, planCurrency, planDigits, shareOf, totalDigits, type ReportRow, type ReportView } from '../lib/reports';

interface Props {
  definition: ReportDefinition;
  result: ReportResult;
  view: ReportView;
  fields: FieldMeta[];
  /** Записи за элементом графика; `series` — если отчёт разбит на ряды. */
  onOpen: (group: ReportGroup, series: ReportSeries | null) => void;
  /** Высота графика; у горизонтальных столбиков и воронки она от числа групп. */
  height?: number;
}

/** Внутри каждой стадии воронки — полоса второго числа, в том же масштабе, что и ширина стадии. */
function InnerFunnel({ rows }: { rows: { value: number; inner: number }[] }) {
  const area = useDrawingArea();
  // Где стоит стадия, знает только сама воронка: её подписи занимают место слева. Центр и ширина читаются из неё.
  const group = useRef<SVGGElement>(null);
  const [axis, setAxis] = useState<{ center: number; width: number } | null>(null);
  const largest = Math.max(0, ...rows.map((row) => row.value));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- место узнают после каждой отрисовки воронки; то же место состояния не меняет
  useLayoutEffect(() => {
    const widest = rows.findIndex((row) => row.value === largest);
    const section = group.current?.ownerSVGElement?.querySelector<SVGPathElement>(`.ch-funnelPlot [data-index="${widest}"] .ch-section`);
    // У jsdom размеров нет.
    const box = section?.getBBox?.();
    const next = box && box.width > 0 ? { center: box.x + box.width / 2, width: box.width } : null;
    setAxis((now) => (now?.center === next?.center && now?.width === next?.width ? now : next));
  });
  const step = area.height / Math.max(1, rows.length);
  return (
    <g ref={group} className="funnel-inner" pointerEvents="none">
      {axis &&
        largest > 0 &&
        rows.map((row, index) => {
          const width = (Math.min(Math.max(0, row.inner), largest) / largest) * axis.width;
          return <rect key={index} x={axis.center - width / 2} y={area.top + step * (index + 1) - 9} width={width} height={5} rx={2} />;
        })}
    </g>
  );
}

/** Цвет «остальных»: не из палитры рядов, чтобы его не приняли за ещё одно значение. */
const OTHER_COLOR = 'var(--report-other)';
const HEIGHT = 380;
/** План — цель, а не ещё один ряд: свой цвет на всех графиках. */
export const PLAN_COLOR = 'var(--sales-plan)';

const ofPlan = (share: number | null, plan: string) =>
  share === null ? t('of the plan {plan}', { plan }) : t('{share} of the plan {plan}', { share: `${share}%`, plan });

/** График отчёта. Точные числа — в таблице под ним: сюда они приходят округлёнными до числа JavaScript. */
export function ReportChart({ definition, result, view, fields, onOpen, height = HEIGHT }: Props) {
  const { rows, series, rest } = view;
  const dataset = useMemo(
    () => rows.map((row) => ({ name: row.name, value: row.value, compare: row.compare, plan: row.plan, ...Object.fromEntries(row.cells.map((cell, i) => [`s${i}`, cell])) })),
    [rows],
  );
  const measure = measureLabel(definition, fields, result.currency);
  const digits = totalDigits(definition, fields, result.currency);
  const planIn = planCurrency(definition, fields, result);
  const title = describeReport(definition, fields, result.currency, planIn);

  const { compare } = definition;
  const second = compare && { label: measureLabel({ measure: compare }, fields, result.currency), digits: totalDigits({ measure: compare }, fields, result.currency) };

  if (definition.chart === 'number') {
    const plan = typeof result.plan === 'string' ? result.plan : null;
    const share = shareOf(result.total.value, plan);
    return (
      <p className="report-number">
        <strong>{formatTotal(result.total.value, digits)}</strong>
        {definition.plan && (
          <span className="hint">
            {plan === null
              ? noPlanText((result.plans_without_rate ?? []).length > 0)
              : ofPlan(share, withCurrency(formatTotal(plan, planDigits(result)), planIn))}
          </span>
        )}
      </p>
    );
  }

  const common = {
    ...chartLocale(),
    className: 'report-chart',
    colorScheme: 'auto' as const,
    title,
    height,
    // Второй цвет палитры — оранжевый, как у плана: рядом с ним ряды обходятся без него.
    ...(definition.plan ? { colors: defaultChartsColors.filter((_, i) => i !== 1) } : {}),
  };
  const open = (_: unknown, item: ChartsItemDetails) => {
    const group = item.dataIndex === undefined ? undefined : rows[item.dataIndex]?.group;
    if (!group) return;
    onOpen(group, series.find((s) => s.id === item.seriesId)?.series ?? null);
  };
  /** Подсказка пишет число так же, как таблица. */
  const exact = (pick: (row: ReportRow) => string | null, scale = digits) => (_: number | null, { dataIndex }: { dataIndex: number }) => {
    const row = rows[dataIndex];
    const value = row ? pick(row) : null;
    return value === null ? null : formatTotal(value, scale);
  };

  if (definition.chart === 'pie' || definition.chart === 'funnel') {
    const all = definition.chart === 'pie' && rest ? [...rows, rest] : rows;
    const data = all.map((row, index) => ({
      id: index,
      label: row.name,
      value: row.value === null ? null : Number(row.value),
      ...(row.group === null ? { color: OTHER_COLOR } : {}),
    }));
    const valueFormatter = (value: number, { dataIndex }: { dataIndex: number }) => formatTotal(all[dataIndex]?.value ?? String(value), digits);
    if (definition.chart === 'funnel') {
      // Второе число стадии — в подсказке; на самой стадии его показывает полоса.
      const both = (value: number, at: { dataIndex: number }) => {
        const text = valueFormatter(value, at);
        return second ? `${text} · ${second.label}: ${formatTotal(rows[at.dataIndex]?.compare ?? null, second.digits)}` : text;
      };
      return (
        <>
          <FunnelChart
            {...common}
            height={Math.max(160, rows.length * 44)}
            // Записи стоят в стадиях сейчас, а не прошли через них: сужаться от стадии к стадии графику не обязательно.
            series={[{ data, curve: 'step', valueFormatter: both, sectionLabel: ({ value, dataIndex }) => valueFormatter(value, { dataIndex }) }]}
            onItemClick={open}
          >
            {second && <InnerFunnel rows={rows.map((row) => ({ value: Number(row.value), inner: Number(row.compare) }))} />}
          </FunnelChart>
          {second && (
            <p className="hint funnel-key">
              <span aria-hidden="true" /> {second.label}: {formatTotal(result.total.compare ?? null, second.digits)}
            </p>
          )}
        </>
      );
    }
    return (
      <PieChart {...common} series={[{ data, innerRadius: '62%', valueFormatter }]} onItemClick={open}>
        <PieCenterLabel label={t('total')}>{formatTotal(result.total.value, digits)}</PieCenterLabel>
      </PieChart>
    );
  }

  const adds = definition.measure.function === 'count' || definition.measure.function === 'sum';
  const byCategory = definition.object === 'opportunity' && definition.split?.field === 'forecast_category';
  const color = ({ other, key }: ReportSeries): string | undefined => (other ? OTHER_COLOR : byCategory ? CATEGORY_COLORS[key ?? ''] : undefined);
  const lines =
    series.length === 0
      ? [
          { id: 'value', dataKey: 'value', label: measure, valueFormatter: exact((row) => row.value) },
          ...(second ? [{ id: 'compare', dataKey: 'compare', label: second.label, valueFormatter: exact((row) => row.compare, second.digits) }] : []),
        ]
      : series.map((s, i) => ({
          id: s.id,
          dataKey: `s${i}`,
          label: s.name,
          valueFormatter: exact((row) => row.cells[i] ?? null),
          ...(color(s.series) ? { color: color(s.series) } : {}),
        }));
  const plan = definition.plan
    ? [{ id: 'plan', dataKey: 'plan', label: planIn ? t('Plan ({currency})', { currency: planIn }) : t('Plan'), valueFormatter: exact((row) => row.plan, planDigits(result)), color: PLAN_COLOR, curve: 'linear' as const, showMark: true }]
    : [];
  if (byCategory) {
    // Столбик складывается от верного к возможному, как на странице прогноза.
    const order = Object.keys(CATEGORY_COLORS);
    const place = (id: string) => (order.indexOf(series.find((s) => s.id === id)?.series.key ?? '') + order.length + 1) % (order.length + 1);
    lines.sort((a, b) => place(a.id) - place(b.id));
  }
  if (definition.chart === 'line') {
    return (
      <LineChart
        {...common}
        xAxis={[{ dataKey: 'name', scaleType: 'point' }]}
        dataset={dataset}
        series={[...lines.map((line) => ({ ...line, curve: 'linear' as const })), ...plan]}
        grid={{ horizontal: true }}
        // В точку линии не попасть: открывается весь отрезок времени под указателем.
        onAxisClick={(_, { dataIndex }) => {
          const group = rows[dataIndex]?.group;
          if (group) onOpen(group, null);
        }}
      />
    );
  }
  const horizontal = definition.chart === 'horizontal_bar';
  const band = [{ dataKey: 'name', scaleType: 'band' as const }];
  // Без сложения ряды стоят рядом, и каждому нужно своё место.
  const lanes = second ? 2 : adds ? 1 : Math.max(1, series.length);
  if (plan.length > 0) {
    return (
      <ChartsContainer
        {...common}
        xAxis={band}
        dataset={dataset}
        series={[
          ...lines.map((line) => ({ ...line, type: 'bar' as const, ...(adds && series.length > 0 ? { stack: 'all' } : {}) })),
          ...plan.map((line) => ({ ...line, type: 'line' as const })),
        ]}
        onItemClick={open}
      >
        <ChartsGrid horizontal />
        <ChartsAxisHighlight x="band" />
        <BarPlot />
        <LinePlot />
        <ChartsAxes />
      </ChartsContainer>
    );
  }
  return (
    <BarChart
      {...common}
      layout={horizontal ? 'horizontal' : 'vertical'}
      height={horizontal ? Math.max(200, 90 + rows.length * (16 + 14 * lanes)) : height}
      {...(horizontal ? { yAxis: band } : { xAxis: band })}
      dataset={dataset}
      series={lines.map((line) => ({ ...line, ...(adds && series.length > 0 ? { stack: 'all' } : {}) }))}
      grid={horizontal ? { vertical: true } : { horizontal: true }}
      onItemClick={open}
    />
  );
}
