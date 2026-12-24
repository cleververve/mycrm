import { BarChart, FunnelChart, LineChart, PieCenterLabel, PieChart, type ChartsItemDetails } from '@cleververve/charts';
import { useMemo } from 'react';

import type { FieldMeta, ReportDefinition, ReportGroup, ReportResult, ReportSeries } from '../api';
import { describeReport, formatTotal, measureLabel, totalDigits, type ReportRow, type ReportView } from '../lib/reports';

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

/** Цвет «остальных»: не из палитры рядов, чтобы его не приняли за ещё одно значение. */
const OTHER_COLOR = 'var(--report-other)';
const HEIGHT = 380;

/** График отчёта. Точные числа — в таблице под ним: сюда они приходят округлёнными до числа JavaScript. */
export function ReportChart({ definition, result, view, fields, onOpen, height = HEIGHT }: Props) {
  const { rows, series, rest } = view;
  const dataset = useMemo(
    () => rows.map((row) => ({ name: row.name, value: row.value, ...Object.fromEntries(row.cells.map((cell, i) => [`s${i}`, cell])) })),
    [rows],
  );
  const measure = measureLabel(definition, fields);
  const digits = totalDigits(definition, fields);
  const title = describeReport(definition, fields);

  if (definition.chart === 'number') {
    return (
      <p className="report-number">
        <strong>{formatTotal(result.total.value, digits)}</strong>
      </p>
    );
  }

  const common = { className: 'report-chart', colorScheme: 'auto' as const, title, height };
  const open = (_: unknown, item: ChartsItemDetails) => {
    const group = item.dataIndex === undefined ? undefined : rows[item.dataIndex]?.group;
    if (!group) return;
    onOpen(group, series.find((s) => s.id === item.seriesId)?.series ?? null);
  };
  /** Подсказка пишет число так же, как таблица. */
  const exact = (pick: (row: ReportRow) => string | null) => (_: number | null, { dataIndex }: { dataIndex: number }) => {
    const row = rows[dataIndex];
    const value = row ? pick(row) : null;
    return value === null ? null : formatTotal(value, digits);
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
      return (
        <FunnelChart
          {...common}
          height={Math.max(160, rows.length * 44)}
          // Записи стоят в стадиях сейчас, а не прошли через них: сужаться от стадии к стадии графику не обязательно.
          series={[{ data, curve: 'step', valueFormatter }]}
          onItemClick={open}
        />
      );
    }
    return (
      <PieChart {...common} series={[{ data, innerRadius: '62%', valueFormatter }]} onItemClick={open}>
        <PieCenterLabel label="total">{formatTotal(result.total.value, digits)}</PieCenterLabel>
      </PieChart>
    );
  }

  const adds = definition.measure.function === 'count' || definition.measure.function === 'sum';
  const lines =
    series.length === 0
      ? [{ id: 'value', dataKey: 'value', label: measure, valueFormatter: exact((row) => row.value) }]
      : series.map((s, i) => ({
          id: s.id,
          dataKey: `s${i}`,
          label: s.name,
          valueFormatter: exact((row) => row.cells[i] ?? null),
          ...(s.series.other ? { color: OTHER_COLOR } : {}),
        }));
  if (definition.chart === 'line') {
    return (
      <LineChart
        {...common}
        xAxis={[{ dataKey: 'name', scaleType: 'point' }]}
        dataset={dataset}
        series={lines.map((line) => ({ ...line, curve: 'linear' as const }))}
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
  const lanes = adds ? 1 : Math.max(1, series.length);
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
