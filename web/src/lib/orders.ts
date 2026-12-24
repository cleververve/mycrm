// Заказы на клиенте (MC-48, docs/orders.md).

import type { RecordData } from '../api';

export const ORDER_OBJECT = 'sales_order';
export const ORDER_LINE_OBJECT = 'order_line';

const DONE = 'Completed';
const FRESH = 'Not started';
const STARTED = 'In progress';
const CANCELLED = 'Cancelled';

/** Правка строки: только то, что меняли. */
export interface LineDraft {
  status?: string;
  fulfilled_quantity?: string;
}

const need = (line: RecordData) => Number(line.quantity ?? 0);
const done = (line: RecordData) => Number(line.fulfilled_quantity ?? 0);

/** Состояние задаёт количество: исполнено всё или ничего. */
const decides = (status: string | undefined) => status === DONE || status === FRESH;

/** Меняют состояние или количество; прежняя правка, которая новой противоречит, уходит. `null` — всё как было. */
export function editedLine(line: RecordData, draft: LineDraft, change: LineDraft): LineDraft | null {
  const next: LineDraft = { ...draft, ...change };
  if (change.status !== undefined && decides(change.status)) delete next.fulfilled_quantity;
  if (change.fulfilled_quantity !== undefined) {
    const amount = Number(change.fulfilled_quantity);
    if (decides(next.status) || (amount >= need(line) && next.status !== CANCELLED)) delete next.status;
    if (change.fulfilled_quantity !== '' && amount === done(line)) delete next.fulfilled_quantity;
  }
  if (next.status === line.status) delete next.status;
  return next.status === undefined && next.fulfilled_quantity === undefined ? null : next;
}

/** Что покажет строка после сохранения: так же решает база (`crm.tg_order_line`). */
export function shownLine(line: RecordData, draft: LineDraft | undefined): { status: string; fulfilled: string } {
  const before = String(line.status ?? '');
  const status = draft?.status ?? before;
  const fulfilled = draft?.fulfilled_quantity ?? String(done(line));
  if (!draft) return { status, fulfilled };
  if (draft.fulfilled_quantity === undefined) {
    if (status === DONE) return { status, fulfilled: String(need(line)) };
    return { status, fulfilled: status === FRESH || (status !== CANCELLED && done(line) === need(line)) ? '0' : fulfilled };
  }
  if (draft.status !== undefined) return { status, fulfilled };
  const amount = Number(fulfilled);
  if (amount === need(line)) return { status: DONE, fulfilled };
  if (amount > 0) return { status: decides(before) || before === CANCELLED ? STARTED : before, fulfilled };
  return { status: before === DONE ? FRESH : before, fulfilled };
}

/** Строка ещё ждёт работы. */
export const isOpen = (line: RecordData): boolean => need(line) > 0 && line.status !== DONE && line.status !== CANCELLED;

/** Строки деревом: часть бандла — под ним. Часть, чьей строки нет среди показанных, стоит сама. */
export function orderTree(lines: RecordData[]): { line: RecordData; depth: number }[] {
  const shown = new Set(lines.map((l) => l.id));
  const under = new Map<string | null, RecordData[]>();
  for (const line of lines) {
    const parent = typeof line.parent_line_id === 'string' && shown.has(line.parent_line_id) ? line.parent_line_id : null;
    under.set(parent, [...(under.get(parent) ?? []), line]);
  }
  const walk = (parent: string | null, depth: number): { line: RecordData; depth: number }[] =>
    (under.get(parent) ?? []).flatMap((line) => [{ line, depth }, ...walk(line.id, depth + 1)]);
  return walk(null, 0);
}
