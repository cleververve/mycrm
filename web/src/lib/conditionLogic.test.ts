import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { addToLogic, describeLogic, evaluateLogic, formatLogic, keepInLogic, parseLogic, swapInLogic } from './conditionLogic';

interface Case {
  text: string;
  count: number;
  canonical: string;
}
// Те же примеры проверяет сервер (`server/src/condition_logic.rs`).
const CASES = JSON.parse(readFileSync('../tests/condition_logic.json', 'utf8')) as { valid: Case[]; invalid: Case[] };

const tree = (text: string, count: number) => {
  const parsed = parseLogic(text, count);
  if (!parsed.tree) throw new Error(parsed.error);
  return parsed.tree;
};

describe('condition logic', () => {
  it('understands the examples shared with the server', () => {
    expect(CASES.valid.length).toBeGreaterThan(5);
    for (const c of CASES.valid) expect(formatLogic(tree(c.text, c.count)), c.text).toBe(c.canonical);
    for (const c of CASES.invalid) expect(parseLogic(c.text, c.count).tree, c.text).toBeNull();
  });

  it('evaluates and, or, not', () => {
    const run = (text: string, ...values: (boolean | null)[]) =>
      evaluateLogic(tree(text, values.length), (n) => values[n - 1]!);
    expect(run('1 AND (2 OR 3)', true, false, true)).toBe(true);
    expect(run('1 AND (2 OR 3)', true, false, false)).toBe(false);
    expect(run('1 AND (2 OR 3)', false, true, true)).toBe(false);
    expect(run('NOT (1 AND 2)', true, false)).toBe(true);
    expect(run('NOT 1 AND 2', false, false)).toBe(false);
    // Неизвестное условие: исход известен, только когда от него не зависит.
    expect(run('NOT 1', null)).toBeNull();
    expect(run('1 OR 2', null, true)).toBe(true);
    expect(run('1 OR 2', null, false)).toBeNull();
    expect(run('1 AND 2', null, false)).toBe(false);
    expect(run('1 AND 2', null, true)).toBeNull();
  });

  it('follows the conditions when they move, go and come', () => {
    expect(swapInLogic('1 AND (2 OR 3)', 1, 2)).toBe('2 AND (1 OR 3)');
    expect(swapInLogic('1 or 10 or', 10, 1)).toBe('10 or 1 or');
    const without = (text: string, count: number, gone: number) =>
      keepInLogic(text, count, new Set(Array.from({ length: count }, (_, i) => i + 1).filter((n) => n !== gone)));
    expect(without('1 AND (2 OR 3)', 3, 1)).toBe('1 OR 2');
    expect(without('1 AND (2 OR 3)', 3, 2)).toBe('1 AND 2');
    expect(without('NOT (1 OR 2) AND 3', 3, 2)).toBe('NOT 1 AND 2');
    expect(without('NOT 1 OR 2', 2, 1)).toBe('1');
    // Непонятное выражение понятным не становится.
    expect(without('1 OR 3', 3, 1)).toBe('0 OR 2');
    expect(addToLogic('1 OR 2', 3)).toBe('(1 OR 2) AND 3');
    expect(addToLogic('1 AND 2', 3)).toBe('1 AND 2 AND 3');
    expect(addToLogic('1 AND', 3)).toBe('1 AND');
  });

  it('reads aloud', () => {
    expect(describeLogic(tree('1 AND (NOT 2 OR NOT (1 AND 3))', 3), (n) => 'abc'[n - 1]!)).toBe(
      'a and (not (b) or not (a and c))',
    );
  });
});
