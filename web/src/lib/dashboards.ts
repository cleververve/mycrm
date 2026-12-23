// Дашборды (MC-44, docs/dashboards.md): черновик страницы и очередь расчётов. Без React.

import type { Dashboard, DashboardInput, DashboardItem, DashboardWidth, Report } from '../api';

export const NEW_DASHBOARD = 'new';
export const DASHBOARDS_PATH = '/dashboards';
export const MAX_ITEMS = 20;
/** Столько отчётов сервер считает сразу: остальные запросы только держали бы соединения браузера. */
export const AT_ONCE = 3;

export const WIDTHS: { value: DashboardWidth; label: string }[] = [
  { value: 1, label: 'One third' },
  { value: 2, label: 'Two thirds' },
  { value: 3, label: 'Full width' },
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

export const draftOf = (saved: Dashboard | null): DashboardDraft => ({
  label: saved?.label ?? '',
  shared: saved?.shared ?? false,
  tiles: (saved?.items ?? []).map(newTile),
});

/** Цель, как её ждёт сервер; `undefined` — набрано не число больше нуля. */
export function parseGoal(text: string): string | null | undefined {
  const plain = text.replace(/[\s\u00a0\u202f]/g, '').replace(',', '.');
  if (plain === '') return null;
  return /^\d+(\.\d+)?$/.test(plain) && Number(plain) > 0 ? plain : undefined;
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
