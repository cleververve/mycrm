// Логика условий выражением по номерам: `1 AND (2 OR 3)`, как filter logic в crmsf.
//
// Номер — место условия в списке, с единицы. `NOT` относится к тому, что стоит сразу за
// ним; `AND` и `OR` рядом без скобок — ошибка; каждое условие упомянуто хотя бы раз.
// Тот же разбор у сервера — `server/src/condition_logic.rs`; общие примеры —
// `tests/condition_logic.json`.
import { t } from './i18n';


const MAX_LENGTH = 2000;
const MAX_DEPTH = 20;

export type LogicTree =
  | { type: 'condition'; number: number }
  | { type: 'not'; part: LogicTree }
  | { type: 'and' | 'or'; parts: LogicTree[] };

/** Разобранное выражение либо причина, по которой его не понять. */
export type ParsedLogic = { tree: LogicTree; error: null } | { tree: null; error: string };

class LogicError extends Error {}

function tokens(text: string): string[] {
  return (text.match(/[()]|[^\s()]+/g) ?? []).map((word) => {
    const token = word.toUpperCase();
    if (/^([()]|AND|OR|NOT|0|[1-9][0-9]*)$/.test(token)) return token;
    throw new LogicError(t('“{word}” is not a condition number, AND, OR, NOT or a parenthesis', { word }));
  });
}

function read(text: string, count: number, optional: (number: number) => boolean): LogicTree {
  if (text.trim() === '') throw new LogicError(t('enter the logic, like 1 AND (2 OR 3)'));
  if (text.length > MAX_LENGTH) throw new LogicError(t('the logic is longer than {max} characters', { max: MAX_LENGTH }));
  const list = tokens(text);
  let at = 0;

  const operand = (depth: number): LogicTree => {
    if (depth > MAX_DEPTH) throw new LogicError(t('more than {max} levels of parentheses and NOT', { max: MAX_DEPTH }));
    const token = list[at];
    at += 1;
    if (token === 'NOT') return { type: 'not', part: operand(depth + 1) };
    if (token === '(') {
      const inner = group(depth + 1);
      if (list[at] !== ')') throw new LogicError(t('a closing parenthesis is missing'));
      at += 1;
      return inner;
    }
    if (token === undefined || !/^\d/.test(token)) {
      throw new LogicError(t('a condition number is missing next to AND, OR, NOT or a parenthesis'));
    }
    return { type: 'condition', number: Number(token) };
  };

  const group = (depth: number): LogicTree => {
    const parts = [operand(depth)];
    const glue = list[at];
    while (list[at] === 'AND' || list[at] === 'OR') {
      if (list[at] !== glue) {
        throw new LogicError(t('put parentheses around AND or OR where both are used, like 1 AND (2 OR 3)'));
      }
      at += 1;
      parts.push(operand(depth));
    }
    return parts.length === 1 ? parts[0]! : { type: glue === 'AND' ? 'and' : 'or', parts };
  };

  const tree = group(0);
  if (list[at] === ')') throw new LogicError(t('a closing parenthesis has no opening one'));
  if (at < list.length) throw new LogicError(t('AND or OR is missing between conditions'));
  const used = logicNumbers(tree);
  const unknown = [...used].find((n) => n < 1 || n > count);
  if (unknown !== undefined) throw new LogicError(t('there is no condition {number}', { number: unknown }));
  for (let n = 1; n <= count; n += 1) if (!used.has(n) && !optional(n)) throw new LogicError(t('condition {number} is not used', { number: n }));
  return tree;
}

/**
 * Разбирает выражение над `count` условиями; `optional` — условия, которые можно не
 * упоминать: недописанные строки редактора.
 */
export function parseLogic(
  text: string,
  count: number,
  optional: (number: number) => boolean = () => false,
): ParsedLogic {
  try {
    return { tree: read(text, count, optional), error: null };
  } catch (e) {
    if (e instanceof LogicError) return { tree: null, error: e.message };
    throw e;
  }
}

/** Номера упомянутых условий. */
export function logicNumbers(tree: LogicTree): Set<number> {
  if (tree.type === 'condition') return new Set([tree.number]);
  if (tree.type === 'not') return logicNumbers(tree.part);
  return new Set(tree.parts.flatMap((p) => [...logicNumbers(p)]));
}

/** Выражение текстом; составная часть внутри другой — в скобках. */
export function formatLogic(tree: LogicTree): string {
  const nested = (part: LogicTree) =>
    part.type === 'and' || part.type === 'or' ? `(${formatLogic(part)})` : formatLogic(part);
  if (tree.type === 'condition') return String(tree.number);
  if (tree.type === 'not') return `NOT ${nested(tree.part)}`;
  return tree.parts.map(nested).join(tree.type === 'and' ? ' AND ' : ' OR ');
}

/** Выражение словами: вместо номеров — сами условия. */
export function describeLogic(tree: LogicTree, condition: (number: number) => string): string {
  const nested = (part: LogicTree) =>
    part.type === 'and' || part.type === 'or' ? `(${describeLogic(part, condition)})` : describeLogic(part, condition);
  if (tree.type === 'condition') return condition(tree.number);
  if (tree.type === 'not') return t('not ({condition})', { condition: describeLogic(tree.part, condition) });
  return tree.parts.map(nested).join(` ${tree.type === 'and' ? t('and') : t('or')} `);
}

/**
 * Выполнено ли выражение. `null` у условия — исход неизвестен (поля у объекта нет);
 * тогда и у выражения исход бывает неизвестен: `NOT` неизвестного — тоже неизвестно.
 */
export function evaluateLogic(tree: LogicTree, condition: (number: number) => boolean | null): boolean | null {
  if (tree.type === 'condition') return condition(tree.number);
  if (tree.type === 'not') {
    const inner = evaluateLogic(tree.part, condition);
    return inner === null ? null : !inner;
  }
  const results = tree.parts.map((p) => evaluateLogic(p, condition));
  const decisive = tree.type === 'or';
  if (results.includes(decisive)) return decisive;
  return results.includes(null) ? null : !decisive;
}

/** Выражение без условий `gone`, номера прежние; `null` — не осталось ни одного. */
function without(tree: LogicTree, gone: (number: number) => boolean): LogicTree | null {
  if (tree.type === 'condition') return gone(tree.number) ? null : tree;
  if (tree.type === 'not') {
    const part = without(tree.part, gone);
    return part && { type: 'not', part };
  }
  const parts = tree.parts.flatMap((p) => without(p, gone) ?? []);
  return parts.length > 1 ? { type: tree.type, parts } : (parts[0] ?? null);
}

/** Номера в тексте заменены; остальной текст, даже недописанный, остаётся как есть. */
const replaceNumbers = (text: string, next: (number: number) => string) =>
  text.replace(/\d+/g, (digits) => next(Number(digits)));

/** Условия `a` и `b` поменялись местами: смысл выражения прежний. */
export function swapInLogic(text: string, a: number, b: number): string {
  return replaceNumbers(text, (n) => String(n === a ? b : n === b ? a : n));
}

/**
 * Оставляет из `count` условий те, что в `kept`, и нумерует их подряд. Выражение, которое
 * не понять, понятным от этого не становится: номер убранного условия в нём — `0`.
 * `optional` — как у `parseLogic`; пустая строка — упомянутых условий не осталось.
 */
export function keepInLogic(
  text: string,
  count: number,
  kept: ReadonlySet<number>,
  optional: (number: number) => boolean = () => false,
): string {
  const order = [...kept].sort((a, b) => a - b);
  const next = (n: number) => String(order.indexOf(n) + 1);
  if (kept.size === count) return text;
  const { tree } = parseLogic(text, count, (n) => !kept.has(n) || optional(n));
  if (!tree) return replaceNumbers(text, next);
  const left = without(tree, (n) => !kept.has(n));
  return left ? replaceNumbers(formatLogic(left), next) : '';
}

/** Новое условие `number` — ещё одно обязательное, как в crmsf. */
export function addToLogic(
  text: string,
  number: number,
  optional: (number: number) => boolean = () => false,
): string {
  if (number === 1) return '1';
  const { tree } = parseLogic(text, number - 1, optional);
  if (!tree) return text;
  return `${tree.type === 'or' ? `(${text.trim()})` : text.trim()} AND ${number}`;
}
