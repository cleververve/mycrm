// Корзина: порядок и итоги операций над выбранными записями, без React.

import { ApiError, type BinRecord, type ObjectInfo } from '../api';

export type BinAction = 'restore' | 'purge';

export interface BinFailure {
  record: BinRecord;
  message: string;
}

export interface BinResult {
  done: BinRecord[];
  failed: BinFailure[];
}

/** Объекты, записи которых пользователь может увидеть в корзине: те, что он вправе удалять. */
export function binObjects(objects: ObjectInfo[]): ObjectInfo[] {
  return objects.filter((o) => o.permissions.delete);
}

function byDeletion(a: BinRecord, b: BinRecord): number {
  const difference = Date.parse(a.deleted_date) - Date.parse(b.deleted_date);
  // Сервер считает время точнее миллисекунд.
  return difference || (a.deleted_date < b.deleted_date ? -1 : a.deleted_date > b.deleted_date ? 1 : 0);
}

/**
 * Дочерняя запись, которая лежит в корзине отдельно, удалена раньше своей главной.
 * Поэтому возвращать надо с последних удалённых: сначала главную, потом дочернюю.
 * Удалять насовсем — наоборот: с главной ушла бы и дочерняя.
 */
export function inOrder(records: BinRecord[], action: BinAction): BinRecord[] {
  const oldestFirst = [...records].sort(byDeletion);
  return action === 'restore' ? oldestFirst.reverse() : oldestFirst;
}

/** Выполняет операцию над записями по одной: отказ по одной не мешает остальным. */
export async function runOnAll(
  records: BinRecord[],
  action: BinAction,
  run: (record: BinRecord) => Promise<unknown>,
): Promise<BinResult> {
  const result: BinResult = { done: [], failed: [] };
  for (const record of inOrder(records, action)) {
    try {
      await run(record);
      result.done.push(record);
    } catch (e) {
      if (action === 'purge' && e instanceof ApiError && e.code === 'not_found') {
        // Её уже удалил кто-то другой: нужное состояние достигнуто.
        result.done.push(record);
        continue;
      }
      result.failed.push({ record, message: e instanceof Error ? e.message : String(e) });
    }
  }
  return result;
}

function subject(records: BinRecord[]): string {
  const [only] = records;
  return only && records.length === 1 ? `“${only.name}”` : `${records.length} records`;
}

export function doneText(action: BinAction, done: BinRecord[]): string {
  const verb = done.length === 1 ? 'was' : 'were';
  return `${subject(done)} ${verb} ${action === 'restore' ? 'restored' : 'deleted permanently'}.`;
}

export function purgeQuestion(records: BinRecord[]): string {
  const details = records.reduce((sum, r) => sum + r.details, 0);
  const together = details === 0 ? '' : ` together with ${details} detail record${details === 1 ? '' : 's'}`;
  return `Delete ${subject(records)} permanently${together}? This cannot be undone.`;
}
