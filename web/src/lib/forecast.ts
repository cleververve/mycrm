// Прогноз продаж (MC-49, docs/sales-forecast.md): стадии, отрезки времени страницы, планы. Без React и без сети.

import type { FilterCondition, Forecast, ForecastSpan, ListFilter, PicklistValueInput, SalesPlanChange, SalesPlans, StageOutcome, StageType } from '../api';
import { t } from './i18n';

export const FORECAST_PATH = '/forecast';
export const SALES_PLANS_PATH = '/sales-plans';

// --- Стадии --------------------------------------------------------------------

export const STAGE_TYPES: { value: StageType; label: string }[] = [
  { value: 'open', label: t('Open', {}, 'stage') },
  { value: 'won', label: t('Closed won') },
  { value: 'lost', label: t('Closed lost') },
];

/** Категории, которые бывают у открытой сделки. */
export const OPEN_CATEGORIES = ['Pipeline', 'Best Case', 'Commit', 'Omitted'];

/** Подписи категорий; в сделке хранится сама категория. */
export const CATEGORY_LABELS: Record<string, string> = {
  Pipeline: t('Pipeline', {}, 'forecast category'),
  'Best Case': t('Best Case', {}, 'forecast category'),
  Commit: t('Commit', {}, 'forecast category'),
  Omitted: t('Omitted', {}, 'forecast category'),
  Closed: t('Closed', {}, 'forecast category'),
};

/** Цвета категорий: шаги одного тона от верного к возможному (styles.css). */
export const CATEGORY_COLORS: Record<string, string> = {
  Closed: 'var(--forecast-1)',
  Commit: 'var(--forecast-2)',
  'Best Case': 'var(--forecast-3)',
  Pipeline: 'var(--forecast-4)',
};

/** Настройки стадии, у которой только что выбрали тип. */
export function stageOfType(type: StageType): StageOutcome {
  if (type === 'won') return { type, probability: 100, category: 'Closed' };
  if (type === 'lost') return { type, probability: 0, category: 'Omitted' };
  return { type, probability: 0, category: 'Pipeline' };
}

export const unusableProbability = ({ type, probability }: StageOutcome) =>
  type === 'open' && !(Number.isInteger(probability) && probability >= 0 && probability <= 100);

export const stageInput = ({ type, probability, category }: StageOutcome): NonNullable<PicklistValueInput['stage']> =>
  type === 'open' ? { type, probability, category } : { type };

// --- Отрезки -------------------------------------------------------------------

export const SPANS: { value: ForecastSpan; label: string }[] = [
  { value: 'month', label: t('Months') },
  { value: 'quarter', label: t('Quarters') },
  { value: 'year', label: t('Years') },
];

/** Что показать для года: его месяцы или кварталы, а по годам — ещё и соседние. */
export function forecastRange(by: ForecastSpan, year: number): { by: ForecastSpan; from: string; count: number } {
  if (by === 'year') return { by, from: `${year - 1}-01-01`, count: 3 };
  return { by, from: `${year}-01-01`, count: by === 'month' ? 12 : 4 };
}

/** Год из адреса; не год — нынешний. */
export function yearParam(text: string | null, today: string): number {
  const year = Number(text);
  return Number.isInteger(year) && year >= 2001 && year <= 2099 ? year : Number(today.slice(0, 4));
}

/** Открытый отрезок: из адреса, иначе нынешний, иначе первый. */
export function openPeriod({ periods }: Forecast, wanted: string | null, today: string): number {
  const asked = periods.findIndex((p) => p.start === wanted);
  if (asked >= 0) return asked;
  return Math.max(0, periods.findIndex((p) => p.start <= today && today < p.end));
}

/** Те же сделки списком; `owner` — чьи, без него — всех. */
export function dealsFilter({ start, end }: { start: string; end: string }, stage: string, owner: string | null): ListFilter {
  const conditions: FilterCondition[] = [
    { field: 'stage', op: 'eq', value: stage },
    { field: 'close_date', op: 'gte', value: start },
    { field: 'close_date', op: 'lt', value: end },
    { field: 'forecast_category', op: 'ne', value: 'Omitted' },
  ];
  return { conditions: owner === null ? conditions : [...conditions, { field: 'owner_id', op: 'eq', value: owner }] };
}

// --- Планы ---------------------------------------------------------------------

export const monthsOf = (year: number): string[] => Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}-01`);

/** Предел колонки: шестнадцать цифр до запятой. */
const MAX_WHOLE = 16;

/** План в копейках; `null` — пусто, `undefined` — набрано не то. `50,000` — и пятьдесят, и пятьдесят тысяч: такое не годится. */
export function parsePlan(text: string): bigint | null | undefined {
  const typed = text.replace(/[\s\u00a0\u202f]/g, '');
  if (typed === '') return null;
  if (/^[1-9]\d{0,2},\d{3}$/.test(typed)) return undefined;
  const parts = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(typed);
  if (!parts || parts[1]!.replace(/^0+/, '').length > MAX_WHOLE) return undefined;
  return BigInt(parts[1]!) * 100n + BigInt((parts[2] ?? '').padEnd(2, '0'));
}

/** Как план показывают в поле: без лишних нулей. */
export function planText(cents: bigint): string {
  const rest = String(cents % 100n).padStart(2, '0');
  return `${cents / 100n}${rest === '00' ? '' : `.${rest}`}`;
}

/** Поровну на двенадцать месяцев; копейки, которые не делятся, — в последний. */
export function spread(total: bigint): bigint[] {
  const each = total / 1200n * 100n;
  return Array.from({ length: 12 }, (_, i) => (i < 11 ? each : total - each * 11n));
}

/** Месяцы, когда набрана сумма года: поровну; пусто — планов нет. Сумма та же или непонятна — `null`: месяцы не трогаются. */
export function yearToMonths(year: string, texts: Record<string, string>, months: string[]): Record<string, string> | null {
  const total = parsePlan(year);
  if (total === undefined || total === sumOf(months.map((month) => parsePlan(texts[month] ?? '') ?? null))) return null;
  const parts = total === null ? null : spread(total);
  return Object.fromEntries(months.map((month, i) => [month, parts ? planText(parts[i]!) : '']));
}

/** Набранное: пользователь → месяц → текст поля. */
export type PlanTexts = Record<string, Record<string, string>>;

export function planTexts({ people }: SalesPlans): PlanTexts {
  return Object.fromEntries(
    people.map((p) => [p.id, Object.fromEntries(Object.entries(p.months).map(([month, amount]) => [month, planText(parsePlan(amount) ?? 0n)]))]),
  );
}

/** Чем набранное отличается от сохранённого; `null` — в каком-то поле не число. */
export function planChanges(saved: SalesPlans, texts: PlanTexts): SalesPlanChange[] | null {
  const changes: SalesPlanChange[] = [];
  for (const person of saved.people) {
    for (const month of monthsOf(saved.year)) {
      const next = parsePlan(texts[person.id]?.[month] ?? '');
      if (next === undefined) return null;
      if (next !== (parsePlan(person.months[month] ?? '') ?? null)) {
        changes.push({ user_id: person.id, month, amount: next === null ? null : planText(next) });
      }
    }
  }
  return changes;
}

/** Поле, которое не разобрать: чьё и какого месяца; `month: null` — сумма года. */
export interface PlanProblem {
  id: string;
  name: string;
  month: string | null;
  text: string;
}

/** Первое поле, где набрано не число. `years` — набираемые суммы года: по месяцам они ещё не разложены. */
export function planProblem(saved: SalesPlans, texts: PlanTexts, years: Record<string, string>): PlanProblem | null {
  for (const { id, name } of saved.people) {
    const year = years[id] ?? '';
    if (parsePlan(year) === undefined) return { id, name, month: null, text: year };
    for (const month of monthsOf(saved.year)) {
      const text = texts[id]?.[month] ?? '';
      if (parsePlan(text) === undefined) return { id, name, month, text };
    }
  }
  return null;
}

export interface PlanRow {
  id: string;
  name: string;
  depth: number;
  active: boolean;
  /** Планы подчинённых по месяцам: столько выйдет, если свой не задать; `null` — и у них нет. */
  team: (bigint | null)[];
  /** Действующие планы по месяцам: свой или сумма подчинённых. */
  effective: (bigint | null)[];
}

const add = (a: bigint | null, b: bigint | null) => (a === null ? b : b === null ? a : a + b);

/** Люди деревом подчинения и их действующие планы: тем же правилом, что считает сервер. */
export function planRows({ year, people }: SalesPlans, texts: PlanTexts): PlanRow[] {
  const known = new Set(people.map((p) => p.id));
  const months = monthsOf(year);
  const branch = (manager: string | null, depth: number): PlanRow[] =>
    people
      .filter((p) => (p.manager_id !== null && known.has(p.manager_id) ? p.manager_id : null) === manager)
      .flatMap((p) => {
        const below = branch(p.id, depth + 1);
        const direct = below.filter((row) => row.depth === depth + 1);
        const team = months.map((_, i) => direct.reduce<bigint | null>((sum, row) => add(sum, row.effective[i]!), null));
        const effective = months.map((month, i) => parsePlan(texts[p.id]?.[month] ?? '') ?? team[i]!);
        return [{ id: p.id, name: p.name, depth, active: p.active, team, effective }, ...below];
      });
  return branch(null, 0);
}

export const sumOf = (months: (bigint | null)[]) => months.reduce<bigint | null>(add, null);
