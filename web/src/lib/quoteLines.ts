// Строки квоты в редакторе: чистая логика, без React и без сети (docs/quotes.md).

import { ApiError } from '../api';
import type { CalculateRequest, NameMap, QuoteCalculation, RecordData } from '../api';
import { attributeChanges, attributeDraft, rebaseAttributes, sameAttribute, type AttributeDraft } from './attributes';

export const QUOTE_OBJECT = 'quote';
export const QUOTE_LINE_OBJECT = 'quote_line';

export type DiscountKind = 'percent' | 'amount';
/** Чем задан срок строки: числом периодов или последним днём. */
export type TermKind = 'periods' | 'end';

/** Строка в редакторе. Числа — текстом, как набраны. */
export interface LineDraft {
  /** Постоянный ключ строки на экране: у сохранённой — её Id. */
  key: string;
  /** `null` — строки ещё нет в базе. */
  id: string | null;
  entryId: string;
  entryName: string;
  /** Меняет купленную подписку: конец у неё свой, а количество 0 — отмена. */
  amendment: boolean;
  quantity: string;
  start: string;
  term: string;
  end: string;
  termKind: TermKind;
  discount: string;
  discountKind: DiscountKind;
  /** Значения атрибутов по коду; у новой строки — только те, которых коснулся пользователь. */
  attributes: AttributeDraft;
}

/** Виды строки, которая меняет купленную подписку; продление — уже новая. */
const AMENDMENTS = new Set<unknown>(['No change', 'Increase', 'Decrease', 'New terms', 'Cancellation']);

const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));

export function lineDraft(line: RecordData, names: NameMap): LineDraft {
  const amount = text(line.discount_amount);
  const entryId = text(line.pricebook_entry_id);
  const end = text(line.end_date);
  return {
    key: line.id,
    id: line.id,
    entryId,
    entryName: names[entryId]?.name ?? entryId,
    // Одно из полей может быть скрыто от пользователя.
    amendment: AMENDMENTS.has(line.change_type) || (text(line.subscription_id) !== '' && line.is_renewal === false),
    quantity: text(line.quantity),
    start: text(line.start_date),
    term: text(line.term),
    end,
    termKind: end === '' ? 'periods' : 'end',
    discount: amount === '' ? text(line.discount_percent) : amount,
    discountKind: amount === '' ? 'percent' : 'amount',
    attributes: attributeDraft(line.attributes),
  };
}

export function newLine(key: string, entryId: string, entryName: string): LineDraft {
  return {
    key,
    id: null,
    entryId,
    entryName,
    amendment: false,
    quantity: '1',
    start: '',
    term: '',
    end: '',
    termKind: 'periods',
    discount: '',
    discountKind: 'percent',
    attributes: {},
  };
}

/** Число, как его поймёт сервер: дробную часть вводят и через запятую. Пусто — значения нет. */
const number = (value: string): string | null => value.trim().replace(',', '.') || null;

/** Больше двух знаков база округлила бы молча. */
const DECIMAL = /^(\d+(\.\d{0,2})?|\.\d{1,2})$/;

/**
 * Что не так с набранным: такую строку серверу не посылают. `null` — всё в порядке. `startShown` — открыт ли
 * пользователю первый день: чего он не видит, того с него и не спрашивают.
 */
export function draftError(draft: LineDraft, startShown = true): string | null {
  const quantity = number(draft.quantity);
  if (quantity === null) return 'Enter the quantity';
  if (!DECIMAL.test(quantity) || (Number(quantity) === 0 && !draft.amendment) || Number(quantity) >= 1e10) {
    return draft.amendment
      ? 'The quantity must be a number, zero to cancel, with at most two decimals'
      : 'The quantity must be a number greater than zero with at most two decimals';
  }
  if (!draft.amendment && draft.termKind === 'end') {
    if (draft.end === '' || (startShown && draft.start === '')) return 'Enter the first and the last day';
    if (draft.end < draft.start) return 'The last day is before the first';
  }
  const term = draft.termKind === 'periods' ? number(draft.term) : null;
  if (term !== null && !(/^\d+$/.test(term) && Number(term) >= 1 && Number(term) <= 1200)) {
    return 'The number of periods must be a whole number from 1 to 1200';
  }
  const discount = number(draft.discount);
  if (discount !== null && !DECIMAL.test(discount)) return 'The discount must be a number, zero or greater, with at most two decimals';
  if (discount !== null && draft.discountKind === 'percent' && Number(discount) > 100) return 'The discount cannot be more than 100%';
  return null;
}

type Values = Record<string, unknown>;

function values(draft: LineDraft): Values {
  const discount = number(draft.discount);
  const byEnd = draft.termKind === 'end';
  return {
    pricebook_entry_id: draft.entryId,
    quantity: number(draft.quantity),
    start_date: draft.start || null,
    // Конец изменения подписки — всегда её конец.
    term: draft.amendment || byEnd ? null : number(draft.term),
    end_date: draft.amendment || !byEnd ? null : draft.end || null,
    discount_percent: draft.discountKind === 'percent' ? discount : null,
    discount_amount: draft.discountKind === 'amount' ? discount : null,
  };
}

/** Только то, что изменил пользователь: остального в запросе нет, и цену оно не пересчитает. */
function changes(draft: LineDraft, loaded: LineDraft | undefined): Values {
  const now = values(draft);
  const chosen = attributeChanges(draft.attributes, loaded?.attributes);
  const attributes = Object.keys(chosen).length > 0 ? { attributes: chosen } : {};
  if (!loaded) {
    return { ...Object.fromEntries(Object.entries(now).filter(([, value]) => value !== null)), ...attributes };
  }
  const before = values(loaded);
  return { ...Object.fromEntries(Object.entries(now).filter(([name, value]) => value !== before[name])), ...attributes };
}

/** Правили ли строку. Нетронутую не посылают, поэтому и не проверяют. */
export function isEdited(draft: LineDraft, loaded: readonly LineDraft[]): boolean {
  return draft.id === null || Object.keys(changes(draft, loaded.find((l) => l.key === draft.key))).length > 0;
}

/** Отказ не о данных: связь, сервер, столкновение с другим запросом. Тот же запрос можно повторить. */
export function isTemporary(error: Error): boolean {
  return !(error instanceof ApiError) || error.status >= 500 || [401, 408, 409, 429].includes(error.status);
}

/** Неизвестно, выполнил ли сервер запрос: ответ не дошёл. */
export function isUncertain(error: Error): boolean {
  return !(error instanceof ApiError) || error.status >= 500;
}

/** Какие строки видел пользователь: по ним сервер узнаёт, что они с тех пор изменились. */
export function seenLines(answer: QuoteCalculation): Record<string, string> {
  return Object.fromEntries(answer.lines.map((line) => [line.id, String(line.last_modified_date)]));
}

const equal = (a: string, b: string): boolean => {
  const [x, y] = [number(a), number(b)];
  return x === null || y === null ? x === y : Number(x) === Number(y);
};

const sameDiscount = (a: LineDraft, b: LineDraft): boolean =>
  equal(a.discount, b.discount) && (a.discountKind === b.discountKind || number(a.discount) === null);

const sameTerm = (a: LineDraft, b: LineDraft): boolean =>
  a.termKind === b.termKind && (a.termKind === 'end' ? a.end === b.end : equal(a.term, b.term));

/** Та ли это строка, которую добавляли: пустое число периодов сервер заменяет единицей. */
const sameLine = (added: LineDraft, saved: LineDraft): boolean =>
  added.entryId === saved.entryId &&
  equal(added.quantity, saved.quantity) &&
  added.start === saved.start &&
  (sameTerm(added, saved) || (added.termKind === 'periods' && number(added.term) === null && equal(saved.term, '1'))) &&
  sameDiscount(added, saved) &&
  Object.entries(added.attributes).every(([code, value]) => sameAttribute(value, saved.attributes[code]));

export interface Rebased {
  drafts: LineDraft[];
  /** Названия строк, правки которых положить некуда: их удалили на сервере. */
  lost: string[];
}

/**
 * Правки пользователя поверх строк, которые за это время изменились на сервере: чужие изменения видны, своё не
 * потеряно. `uncertain` — прошлый Save мог дойти: такая же новая строка тогда своя, и второй раз её не добавляют.
 * Иначе это чужая строка, и нужны обе.
 */
export function rebase(drafts: readonly LineDraft[], loaded: readonly LineDraft[], fresh: readonly LineDraft[], uncertain: boolean): Rebased {
  const before = new Map(loaded.map((line) => [line.key, line]));
  const mine = new Map(drafts.map((line) => [line.key, line]));
  const alive = new Set(fresh.map((line) => line.key));
  const lost = drafts.filter((draft) => {
    const old = before.get(draft.key);
    return old !== undefined && !alive.has(draft.key) && Object.keys(changes(draft, old)).length > 0;
  });
  const kept = fresh.flatMap((line) => {
    const old = before.get(line.key);
    if (!old) return [line];
    const draft = mine.get(line.key);
    if (!draft) return [];
    const quantity = equal(draft.quantity, old.quantity) || equal(draft.quantity, line.quantity) ? line.quantity : draft.quantity;
    const { term, end, termKind } = sameTerm(draft, old) || sameTerm(draft, line) ? line : draft;
    const discount = sameDiscount(draft, old) || sameDiscount(draft, line) ? line : draft;
    const start = draft.start === old.start ? line.start : draft.start;
    const attributes = rebaseAttributes(draft.attributes, old.attributes, line.attributes);
    return [{ ...line, quantity, start, term, end, termKind, discount: discount.discount, discountKind: discount.discountKind, attributes }];
  });
  const appeared = uncertain ? fresh.filter((line) => !before.has(line.key)) : [];
  const added = drafts.filter((draft) => {
    if (draft.id !== null) return false;
    const at = appeared.findIndex((line) => sameLine(draft, line));
    if (at >= 0) appeared.splice(at, 1);
    return at < 0;
  });
  return { drafts: [...kept, ...added], lost: lost.map((line) => line.entryName) };
}

export interface LinesRequest {
  body: CalculateRequest;
  /** Ключи строк в порядке `body.lines`: по ним ответ и ошибка находят свою строку. */
  keys: string[];
}

/** Запрос расчёта по правкам; `null` — менять нечего. */
export function linesRequest(drafts: readonly LineDraft[], loaded: readonly LineDraft[], reprice: boolean): LinesRequest | null {
  const lines: Values[] = [];
  const keys: string[] = [];
  for (const draft of drafts) {
    const changed = changes(draft, loaded.find((l) => l.key === draft.key));
    if (Object.keys(changed).length === 0) continue;
    lines.push(draft.id === null ? changed : { id: draft.id, ...changed });
    keys.push(draft.key);
  }
  const removed = loaded.filter((l) => !drafts.some((d) => d.key === l.key)).map((l) => l.key);
  if (lines.length === 0 && removed.length === 0 && !reprice) return null;
  return { body: { lines, delete: removed, reprice }, keys };
}

/** Чем строка меняет подписку: «Increase, was 9 × 900.00»; у новой продажи — пусто. */
export function describeChange(line: RecordData | undefined): string {
  const kind = text(line?.change_type);
  if (!line || kind === '' || kind === 'New') return '';
  const was = [text(line.prior_quantity) && String(Number(line.prior_quantity)), money(line.prior_price)].filter(Boolean);
  return was.length > 0 ? `${kind}, was ${was.join(' × ')}` : kind;
}

/** Купили больше, а сумма с минусом, или вернули часть, а нужна доплата: новая цена — у всего количества сразу. */
export function surprising(line: RecordData | undefined): boolean {
  const total = Number(line?.total_price ?? 0);
  return (line?.change_type === 'Increase' && total < 0) || (line?.change_type === 'Decrease' && total > 0);
}

/** Посчитанные строки по ключам редактора: новую строку называет её место в запросе. */
export function calculatedLines(answer: QuoteCalculation, keys: readonly string[]): Map<string, RecordData> {
  const byId = new Map(answer.lines.map((line) => [line.id, line]));
  const found = new Map(byId);
  (answer.line_ids ?? []).forEach((id, index) => {
    const key = keys[index];
    const line = byId.get(id);
    if (key !== undefined && line) found.set(key, line);
  });
  return found;
}

/** Деньги и цены: не меньше двух знаков после запятой, а у цены за единицу — сколько есть. */
export function money(value: unknown, currency?: unknown): string {
  if (value === null || value === undefined || value === '') return '';
  const shown = Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 });
  return typeof currency === 'string' && currency !== '' ? `${shown} ${currency}` : shown;
}
