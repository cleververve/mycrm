// Отчёты (MC-43, docs/reports.md): какие поля куда годятся, готов ли отчёт к расчёту, данные графика из ответа сервера и
// отбор списка для записей за столбиком. Без React и без сети.

import type {
  FieldMeta,
  FilterCondition,
  ListFilter,
  ReportChart,
  ReportDefinition,
  ReportFunction,
  ReportGroup,
  ReportGrouping,
  ReportInput,
  ReportMeasure,
  ReportOrder,
  ReportPeriod,
  ReportResult,
  ReportSeries,
} from '../api';
import { currencyDigits } from './currencies';
import { isReference, picklistLabel } from './fields';
import { conditionsKey } from './filters';
import { locale as shownLocale, t } from './i18n';
import { localDay } from './periods';

export const NEW_REPORT = 'new';
export const REPORTS_PATH = '/reports';
/** Групп в отчёте не больше; долей круга — столько, сколько у графиков различимых цветов. */
export const MAX_GROUPS = 400;
export const MAX_SLICES = 8;
/** Пустые отрезки времени добавляет страница; больше стольких столбиков не различить и без них. */
const MAX_PERIODS = 1000;

export const CHARTS: { value: ReportChart; label: string }[] = [
  { value: 'bar', label: t('Bars') },
  { value: 'horizontal_bar', label: t('Horizontal bars') },
  { value: 'line', label: t('Line') },
  { value: 'pie', label: t('Donut') },
  { value: 'funnel', label: t('Funnel') },
  { value: 'number', label: t('Single number') },
];

export const FUNCTIONS: { value: ReportFunction; label: string }[] = [
  { value: 'count', label: t('Number of records') },
  { value: 'sum', label: t('Sum') },
  { value: 'avg', label: t('Average') },
  { value: 'min', label: t('Smallest') },
  { value: 'max', label: t('Largest') },
];

export const PERIODS: { value: ReportPeriod; label: string }[] = [
  { value: 'day', label: t('day', {}, 'period') },
  { value: 'week', label: t('week', {}, 'period') },
  { value: 'month', label: t('month', {}, 'period') },
  { value: 'quarter', label: t('quarter', {}, 'period') },
  { value: 'year', label: t('year', {}, 'period') },
];

export const ORDERS: { value: ReportOrder; label: string }[] = [
  { value: 'natural', label: t('As in the field') },
  { value: 'desc', label: t('Largest first') },
  { value: 'asc', label: t('Smallest first') },
];

export const isDate = (field: FieldMeta | undefined) => field?.type === 'date' || field?.type === 'datetime';
const isNumber = (field: FieldMeta) => field.type === 'integer' || field.type === 'decimal';
/** График показывает части целого: среднее по частям в целое не складывается. */
export const isWhole = (chart: ReportChart) => chart === 'pie' || chart === 'funnel';
export const canSplit = (chart: ReportChart) => chart === 'bar' || chart === 'horizontal_bar' || chart === 'line';
/** Складываются ли итоги рядов в итог группы. */
const addsUp = (definition: Pick<ReportDefinition, 'measure'>) => ['count', 'sum'].includes(definition.measure.function);

export function measureFields(fields: FieldMeta[]): FieldMeta[] {
  return fields.filter(isNumber);
}

export function groupFields(fields: FieldMeta[], chart: ReportChart): FieldMeta[] {
  return fields.filter(
    (f) => isDate(f) || (chart !== 'line' && (isReference(f) || ['text', 'autonumber', 'checkbox', 'picklist'].includes(f.type))),
  );
}

export function functionsOf(chart: ReportChart) {
  return isWhole(chart) ? FUNCTIONS.filter((f) => f.value === 'count' || f.value === 'sum') : FUNCTIONS;
}

/** Деление по полю: у даты отрезок остаётся прежним, а без него — месяц. */
export function groupingBy(name: string, fields: FieldMeta[], before: ReportGrouping | null): ReportGrouping | null {
  if (name === '') return null;
  return isDate(fields.find((f) => f.name === name)) ? { field: name, by: before?.by ?? 'month' } : { field: name };
}

/** Новый отчёт по объекту: сколько записей в каждом значении первого пиклиста, а без него — по месяцам создания. */
export function newReport(object: string, fields: FieldMeta[]): ReportDefinition {
  const field =
    fields.find((f) => f.type === 'picklist' && !f.name.includes('.')) ??
    fields.find((f) => f.name === 'created_date') ??
    groupFields(fields, 'bar')[0];
  return {
    object,
    chart: 'bar',
    measure: { function: 'count' },
    group: groupingBy(field?.name ?? '', fields, null),
    split: null,
    filter: { conditions: [] },
    order: 'natural',
  };
}

/** Другой график; чего он не показывает, из отчёта уходит. */
export function withChart(definition: ReportDefinition, chart: ReportChart, fields: FieldMeta[]): ReportDefinition {
  const { limit, ...rest } = definition;
  const next: ReportDefinition = { ...rest, chart };
  if (chart === 'number') return { ...next, group: null, split: null, order: 'natural' };
  if (isWhole(chart) && !addsUp(next)) next.measure = { function: 'count' };
  if (!canSplit(chart)) next.split = null;
  if (limit !== undefined && chart !== 'pie') next.limit = limit;
  // У круга первые — самые большие доли; у воронки, наоборот, порядок стадий.
  if (chart === 'pie' && definition.chart !== 'pie') next.order = 'desc';
  if (chart === 'funnel' || (chart === 'line' && next.order !== 'natural')) next.order = 'natural';
  if (!groupFields(fields, chart).some((f) => f.name === next.group?.field)) {
    const [first] = newReportGroups(fields, chart);
    next.group = groupingBy(first ?? '', fields, null);
  }
  if (next.split && next.split.field === next.group?.field) next.split = null;
  return next;
}

/** Поля для начала: дата создания у линии, первый пиклист у прочих. */
function newReportGroups(fields: FieldMeta[], chart: ReportChart): string[] {
  const fit = groupFields(fields, chart);
  const wanted = chart === 'line' ? fit.filter((f) => f.name === 'created_date') : fit.filter((f) => f.type === 'picklist');
  return [...wanted, ...fit].map((f) => f.name);
}

/** Чего отчёту не хватает для расчёта; `null` — готов. */
export function missingPart(definition: ReportDefinition): string | null {
  if (definition.measure.function !== 'count' && !definition.measure.field) return t('Choose the field to calculate.');
  if (definition.chart !== 'number' && !definition.group) return t('Choose what to group the records by.');
  return null;
}

/** Есть ли у графика место для второго числа. */
export const canCompare = ({ chart, split }: ReportDefinition) => chart === 'funnel' || (canSplit(chart) && !split);

/** Объект и дата, по которым задан план продаж. */
const PLANNED = { object: 'opportunity', date: 'close_date' };

/** Подходит ли отчёту план продаж; отрезки и условия — те же, что требует сервер. */
export function canPlan({ object, chart, measure, group, filter }: ReportDefinition): boolean {
  if (object !== PLANNED.object || measure.function !== 'sum') return false;
  if (chart === 'number') {
    const all = filter.expression === undefined && (filter.logic !== 'or' || filter.conditions.length < 2);
    return (
      all &&
      filter.conditions.some(
        (c) => c.field === PLANNED.date && c.op === 'eq' && typeof c.value === 'string' && /^(this|last|next)_(month|quarter|year)$/.test(c.value),
      )
    );
  }
  return (chart === 'bar' || chart === 'line') && group?.field === PLANNED.date && ['month', 'quarter', 'year'].includes(group.by ?? '');
}

const plainMeasure = ({ function: name, field }: ReportMeasure): ReportMeasure => ({
  function: name,
  ...(field && name !== 'count' ? { field } : {}),
});

/** Второе число, которое отчёт покажет. */
function comparison(definition: ReportDefinition): ReportMeasure | null {
  const { compare, chart } = definition;
  if (!compare || !canCompare(definition) || (isWhole(chart) && !['count', 'sum'].includes(compare.function))) return null;
  return plainMeasure(compare);
}

/** Определение, каким его ждёт сервер: без ключей, которых в нём нет, и без того, чему на графике нет места. */
export function normalized(definition: ReportDefinition): ReportDefinition {
  const { limit, measure, ...rest } = definition;
  const compare = comparison(definition);
  const grouping = (g: ReportGrouping | null) => g && { field: g.field, ...(g.by ? { by: g.by } : {}) };
  return {
    object: rest.object,
    chart: rest.chart,
    measure: plainMeasure(measure),
    ...(compare ? { compare } : {}),
    ...(definition.plan && canPlan(definition) ? { plan: true } : {}),
    group: grouping(rest.group),
    split: grouping(rest.split),
    filter: rest.filter,
    order: rest.order,
    ...(limit === undefined ? {} : { limit }),
  };
}

/** Строка для сравнения отчётов: порядок ключей в JSON базы свой. */
export function reportKey({ label, shared, definition }: ReportInput): string {
  const { filter, ...rest } = normalized(definition);
  return JSON.stringify([label.trim(), shared, rest, conditionsKey(filter)]);
}

const labelOf = (name: string, fields: FieldMeta[]) => fields.find((f) => f.name === name)?.label ?? name;

/** Что считается: «Sum of Amount», а деньги в посчитанном отчёте — «Sum of Amount (EUR)». */
export function measureLabel({ measure }: Pick<ReportDefinition, 'measure'>, fields: FieldMeta[], currency?: string): string {
  if (!measure.field) return FUNCTIONS.find((f) => f.value === measure.function)!.label;
  const money = currency && fields.find((f) => f.name === measure.field)?.money;
  const text = measureOf(measure.function, labelOf(measure.field, fields));
  return money ? `${text} (${currency})` : text;
}

function measureOf(name: ReportFunction, field: string): string {
  switch (name) {
    case 'count':
      return t('Number of records of {field}', { field });
    case 'sum':
      return t('Sum of {field}', { field });
    case 'avg':
      return t('Average of {field}', { field });
    case 'min':
      return t('Smallest of {field}', { field });
    case 'max':
      return t('Largest of {field}', { field });
  }
}

export function groupingLabel(grouping: ReportGrouping, fields: FieldMeta[]): string {
  const label = labelOf(grouping.field, fields);
  return grouping.by ? `${label} (${PERIODS.find((p) => p.value === grouping.by)?.label ?? grouping.by})` : label;
}

/** Почему рядом с числом нет плана. */
export const noPlanText = (withoutRate: boolean): string =>
  withoutRate ? t('The sales plan is not shown: there is no exchange rate for it.') : t('No sales plan is set for this period.');

/** Валюта плана, если её не назвать нельзя: первое число — не деньги, и подпись у него без валюты. */
export function planCurrency({ measure }: Pick<ReportDefinition, 'measure'>, fields: FieldMeta[], result: ReportResult): string | undefined {
  return fields.find((f) => f.name === measure.field)?.money ? undefined : result.plan_currency;
}

/** Отчёт словами: «Sum of Amount (EUR) by Stage and Owner»; `currency` — у отчёта о деньгах, `planIn` — `planCurrency`. */
export function describeReport(definition: ReportDefinition, fields: FieldMeta[], currency?: string, planIn?: string): string {
  const parts = [definition.group, definition.split].filter((g) => g !== null).map((g) => groupingLabel(g, fields));
  const measures = [definition.measure, ...(definition.compare ? [definition.compare] : [])].map((measure) => measureLabel({ measure }, fields, currency));
  if (definition.plan) measures.push(planIn ? t('the plan ({currency})', { currency: planIn }) : t('the plan'));
  const what = together(measures);
  return parts.length > 0 ? t('{what} by {groups}', { what, groups: together(parts) }) : what;
}

/** «a», «a and b», «a, b and c»: чисел и делений у отчёта не больше трёх. */
function together([first = '', second, third]: string[]): string {
  if (second === undefined) return first;
  return third === undefined ? t('{first} and {second}', { first, second }) : t('{first}, {second} and {third}', { first, second, third });
}

// --- Числа ---------------------------------------------------------------------

/** Знаков после запятой: столько либо от `least` до `most`; `null` — сколько пришло. */
export type Digits = number | { least: number; most: number } | null;

/** Итог для показа: строка базы форматируется без перехода к числу, и длинные суммы не теряют последних цифр. */
export function formatTotal(value: string | null, digits: Digits = null, locale = shownLocale()): string {
  if (value === null) return '–';
  const scale = /\.(\d+)$/.exec(value)?.[1]?.length ?? 0;
  const { least, most } = typeof digits === 'number' ? { least: digits, most: digits } : (digits ?? { least: Math.min(scale, 2), most: Math.max(scale, 2) });
  return new Intl.NumberFormat(locale, { minimumFractionDigits: least, maximumFractionDigits: most }).format(value as unknown as number);
}

/** Знаков у суммы в этой валюте: сколько принято у неё, а значащие — до `most`: дальше у пересчитанного по курсу идёт хвост. */
export function moneyDigits(currency: string, most = 2): Digits {
  const least = currencyDigits(currency);
  return { least, most: Math.max(least, most) };
}

/** Знаков у итогов отчёта: у денег — по валюте, у прочих чисел — как у поля, у среднего — не меньше двух; `null` — сколько пришло. */
export function totalDigits({ measure }: Pick<ReportDefinition, 'measure'>, fields: FieldMeta[], currency?: string): Digits {
  if (measure.function === 'count') return 0;
  const field = fields.find((f) => f.name === measure.field);
  const own = field?.type === 'integer' ? 0 : (field?.scale ?? null);
  const digits = measure.function === 'avg' ? Math.max(own ?? 2, 2) : own;
  return field?.money && currency ? moneyDigits(currency, digits ?? 20) : digits;
}

/** Знаков у плана рядом с итогом: план — всегда деньги, даже если первое число — нет. */
export function planDigits({ plan_currency: planned, currency }: ReportResult): Digits {
  const shown = planned ?? currency;
  return shown ? moneyDigits(shown) : null;
}

/** Показывать нечего: ни записей, ни плана. */
export const isEmptyResult = ({ total, plan }: ReportResult): boolean =>
  total.count === 0 && (typeof plan === 'object' && plan !== null ? Object.keys(plan).length === 0 : typeof plan !== 'string');

/** Сколько процентов плана или цели; `null` — сравнить не с чем. */
export function shareOf(value: string | null, target: string | null): number | null {
  return value === null || target === null || Number(target) === 0 ? null : Math.round((Number(value) / Number(target)) * 100);
}

// --- Отрезки времени -----------------------------------------------------------

export const localDate = (day: string) => {
  const [y = 1970, m = 1, d = 1] = day.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  // Конструктор считает годы 0–99 двадцатым веком.
  date.setFullYear(y);
  return date;
};

/** Первый день следующего отрезка. */
export function nextPeriod(day: string, by: ReportPeriod): string {
  const date = localDate(day);
  if (by === 'day') date.setDate(date.getDate() + 1);
  else if (by === 'week') date.setDate(date.getDate() + 7);
  else if (by === 'year') date.setFullYear(date.getFullYear() + 1);
  else date.setMonth(date.getMonth() + (by === 'quarter' ? 3 : 1));
  // Год в базе — всегда четыре цифры: опечатка «0026» тоже дата.
  return localDay(date).padStart(10, '0');
}

export function periodLabel(day: string, by: ReportPeriod, locale = shownLocale()): string {
  const date = localDate(day);
  switch (by) {
    case 'year':
      return String(date.getFullYear());
    case 'quarter':
      return t('Q{quarter} {year}', { quarter: Math.floor(date.getMonth() / 3) + 1, year: date.getFullYear() });
    case 'month':
      return date.toLocaleDateString(locale, { month: 'short', year: 'numeric' });
    default:
      return date.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' });
  }
}

/** Группы вместе с отрезками, за которые записей нет; `null` — их слишком много, чтобы показать все. */
function withEmptyPeriods(definition: ReportDefinition, groups: ReportGroup[], planned: string[]): ReportGroup[] | null {
  const by = definition.group?.by;
  const dated = groups.filter((g) => g.key !== null);
  // По величине расставить можно только то, что есть; одни планы без единой сделки идут по датам.
  if (!by || (definition.order !== 'natural' && groups.length > 0) || dated.length + planned.length === 0) return groups;
  // План бывает и там, где сделок ещё нет. Даты одной длины: порядок строк — порядок дат.
  const days = [...dated.map((g) => g.key!), ...planned].sort();
  const last = days[days.length - 1]!;
  const byKey = new Map(dated.map((g) => [g.key, g]));
  const filled: ReportGroup[] = [];
  const value = addsUp(definition) ? '0' : null;
  const compared = definition.compare && addsUp({ measure: definition.compare }) ? '0' : null;
  for (let day = days[0]!; day <= last; day = nextPeriod(day, by)) {
    if (filled.length === MAX_PERIODS) return null;
    filled.push(byKey.get(day) ?? { key: day, label: null, value, compare: compared, count: 0, cells: {} });
  }
  return [...filled, ...groups.filter((g) => g.key === null)];
}

// --- График и таблица ----------------------------------------------------------

/** Подпись значения деления. */
export function keyLabel(
  { key, label }: Pick<ReportGroup, 'key' | 'label'>,
  grouping: ReportGrouping,
  fields: FieldMeta[],
  locale?: string,
): string {
  if (key === null) return t('(empty)');
  if (grouping.by) return periodLabel(key, grouping.by, locale);
  const field = fields.find((f) => f.name === grouping.field);
  if (field?.type === 'checkbox') return key === 'true' ? t('Yes') : t('No');
  if (label !== null) return field?.type === 'picklist' ? picklistLabel(field, label) : label;
  // Запись в корзине или закрыта для пользователя: названия сервер не дал.
  return field && isReference(field) ? t('Unavailable record') : key;
}

export interface ReportRow {
  /** Подпись группы. */
  name: string;
  /** Группа; у строки «остальные» её нет. */
  group: ReportGroup | null;
  value: string | null;
  /** Второе число отчёта. */
  compare: string | null;
  /** План продаж за отрезок. */
  plan: string | null;
  count: number;
  /** По рядам, в порядке `ReportView.series`. */
  cells: (string | null)[];
}

export interface ReportView {
  rows: ReportRow[];
  series: { id: string; name: string; series: ReportSeries }[];
  /** Группы, которым не хватило места, — одной строкой. */
  rest: ReportRow | null;
  /** Отрезков без записей слишком много: на графике их нет. */
  gaps: boolean;
}

export function reportView(definition: ReportDefinition, result: ReportResult, fields: FieldMeta[], locale?: string): ReportView {
  const { group, split } = definition;
  const zero = addsUp(definition) ? '0' : null;
  const series = !split
    ? []
    : result.series.map((s) => ({ id: s.id, name: s.other ? t('Other') : keyLabel(s, split, fields, locale), series: s }));
  const plans = typeof result.plan === 'object' && result.plan !== null ? result.plan : {};
  // Самые старые отрезки могли не влезть: их продажи — в «остальных», и ноль рядом с их планом был бы неправдой.
  const oldest = result.groups.reduce<string | null>((min, { key }) => (key !== null && (min === null || key < min) ? key : min), null);
  const planned = Object.keys(plans).filter((day) => !result.rest || (oldest !== null && day >= oldest));
  const filled = withEmptyPeriods(definition, result.groups, planned);
  const rows = (filled ?? result.groups).map((g) => ({
    name: group ? keyLabel(g, group, fields, locale) : '',
    group: g,
    value: g.value,
    compare: g.compare ?? null,
    plan: (g.key !== null && plans[g.key]) || null,
    count: g.count,
    cells: series.map(({ id }) => (id in g.cells ? g.cells[id]!.value : zero)),
  }));
  const hidden = result.group_count - result.groups.length;
  const rest = result.rest && {
    name: t('Other ({count, plural, one {# group} other {# groups}})', { count: hidden }),
    group: null,
    plan: null,
    ...result.rest,
    compare: result.rest.compare ?? null,
    cells: series.map(() => null),
  };
  return { rows, series, rest, gaps: filled === null };
}

// --- Записи за столбиком -------------------------------------------------------

function groupConditions(grouping: ReportGrouping, key: string | null, fields: FieldMeta[]): FilterCondition[] | null {
  const { field: name, by } = grouping;
  const field = fields.find((f) => f.name === name);
  // Списку это поле не предложить: отбор по нему не показать.
  if (!field) return null;
  // «Пусто» у флажка список не ищет: он всегда «да» или «нет», пустой бывает только запись, которой нет.
  if (key === null) return field.type === 'checkbox' ? null : [{ field: name, op: 'empty' }];
  if (by) {
    return [
      { field: name, op: 'gte', value: key },
      { field: name, op: 'lt', value: nextPeriod(key, by) },
    ];
  }
  return [{ field: name, op: 'eq', value: field.type === 'checkbox' ? key === 'true' : key }];
}

/**
 * Отбор списка с теми же записями, что в группе (и в ряду); `null` — списком их не показать: условия отчёта соединены
 * через «или» либо выражением, а у списка связка одна.
 */
export function recordsFilter(
  definition: ReportDefinition,
  group: ReportGroup,
  series: ReportSeries | null,
  fields: FieldMeta[],
): ListFilter | null {
  const { filter, split } = definition;
  if (!definition.group || filter.expression !== undefined || (filter.logic === 'or' && filter.conditions.length > 1)) return null;
  if (series?.other) return null;
  const own = groupConditions(definition.group, group.key, fields);
  const further = series && split ? groupConditions(split, series.key, fields) : [];
  return own && further && { conditions: [...filter.conditions, ...own, ...further] };
}

export function recordsPath(object: string, filter: ListFilter): string {
  const params = new URLSearchParams({ view: 'all', filters: 'panel', filter: JSON.stringify(filter) });
  return `/o/${object}?${params}`;
}
