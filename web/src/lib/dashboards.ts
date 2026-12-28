// Дашборды (MC-44, docs/dashboards.md): черновик страницы и очередь расчётов. Без React.

import { ApiError, type Dashboard, type DashboardInput, type DashboardItem, type DashboardWidth, type Report, type ReportResult } from '../api';
import { currencyDigits } from './currencies';
import { t } from './i18n';

export const NEW_DASHBOARD = 'new';
export const DASHBOARDS_PATH = '/dashboards';
export const MAX_ITEMS = 20;
/** Сервер считает три отчёта сразу на всех: одна страница не занимает всех мест. */
export const AT_ONCE = 2;
/** Сколько раз плитка встаёт в очередь сервера; каждый раз он ждёт места до 20 секунд. */
const ATTEMPTS = 3;

export const WIDTHS: { value: DashboardWidth; label: string }[] = [
  { value: 1, label: t('One third') },
  { value: 2, label: t('Two thirds') },
  { value: 3, label: t('Full width') },
];

/** Плитка на экране: `id` не меняется, когда плитки переставляют. */
export interface Tile extends DashboardItem {
  id: number;
}

export interface DashboardDraft {
  label: string;
  shared: boolean;
  tiles: Tile[];
}

let lastTile = 0;
export const newTile = (item: DashboardItem): Tile => ({ ...item, id: ++lastTile });

export const tileOf = (report: Report): Tile =>
  newTile({ report_id: report.id, report, width: report.definition?.chart === 'number' ? 1 : 2, goal: null });

/** Черновик сохранённого. Плитки прежних отчётов остаются собой: заново их не считают. */
export function draftOf(saved: Dashboard | null, before: Tile[] = []): DashboardDraft {
  const free = [...before];
  return {
    label: saved?.label ?? '',
    shared: saved?.shared ?? false,
    tiles: (saved?.items ?? []).map((item) => {
      const same = free.findIndex((tile) => tile.report_id === item.report_id);
      const [tile] = same < 0 ? [] : free.splice(same, 1);
      return tile ? { ...item, id: tile.id } : newTile(item);
    }),
  };
}

/**
 * Цель, как её ждёт сервер; `undefined` — набрано не то. `50,000` — тоже: это и пятьдесят, и пятьдесят тысяч.
 * Больше 28 цифр сервер не хранит.
 */
export function parseGoal(text: string): string | null | undefined {
  const typed = text.replace(/[\s\u00a0\u202f]/g, '');
  if (typed === '') return null;
  if (/^[1-9]\d{0,2},\d{3}$/.test(typed)) return undefined;
  const plain = typed.replace(',', '.');
  return /^\d+(\.\d+)?$/.test(plain) && Number(plain) > 0 && plain.replace('.', '').length <= 28 ? plain : undefined;
}

/** Цель в валюте отчёта: задана она в валюте компании; `null` — курса на сегодня нет. */
export function goalIn(goal: string, { company_rate: rate, currency }: Pick<ReportResult, 'company_rate' | 'currency'>): string | null {
  if (rate === null) return null;
  if (rate === undefined || Number(rate) === 1) return goal;
  const converted = Number(goal) * Number(rate);
  return converted < 0.01 ? String(converted) : converted.toFixed(Math.max(2, currency ? currencyDigits(currency) : 0));
}

/** Показывает ли плитка цель. */
export const hasGoal = (tile: DashboardItem) => tile.report?.definition?.chart === 'number';

export function toInput({ label, shared, tiles }: DashboardDraft): DashboardInput {
  return {
    label: label.trim(),
    shared,
    items: tiles.map(({ report_id, width, goal }) => ({ report_id, width, goal: goal === null ? null : (parseGoal(goal) ?? goal) })),
  };
}

export const isChanged = (draft: DashboardDraft, saved: Dashboard | null) =>
  JSON.stringify(toInput(draft)) !== JSON.stringify(toInput(draftOf(saved)));

export function movedTile(tiles: Tile[], index: number, delta: number): Tile[] {
  const next = [...tiles];
  const [tile] = next.splice(index, 1);
  if (tile) next.splice(index + delta, 0, tile);
  return next;
}

/** Повторяет расчёт, которому на сервере не нашлось места. */
export async function patiently<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await task();
    } catch (e) {
      if (attempt === ATTEMPTS || signal.aborted || !(e instanceof ApiError) || e.code !== 'reports_busy') throw e;
    }
  }
}

/** Очередь: не больше `size` задач сразу. Отменённая до своей очереди не начинается. */
export function queue(size: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> => {
    if (running >= size) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      signal.throwIfAborted();
      return await task();
    } finally {
      // Место переходит следующему, не освобождаясь.
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}
