import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { testField } from '../test/describe';
import { FORMULA_FUNCTIONS, formulaInput, insertAt, insertableFields, revealText } from './formula';
import { fieldTypeLabel } from './setup';

describe('formula editor', () => {
  it('describes every function of the server and nothing else', () => {
    const source = readFileSync(new URL('../../../server/src/formula.rs', import.meta.url), 'utf8');
    const list = source.slice(source.indexOf('const FUNCTIONS'), source.indexOf('fn call('));
    const known = [...list.matchAll(/\("([A-Z]+)", \d/g)].map((m) => m[1]!);
    const usage = FORMULA_FUNCTIONS.flatMap((g) => g.items);
    // Второе имя той же функции стоит в пояснении.
    const described = usage.flatMap((f) => [f.usage.split('(')[0]!, ...(/(\w+) is the same\./.exec(f.hint)?.slice(1) ?? [])]);
    expect(known.length).toBeGreaterThan(40);
    expect(described.sort()).toEqual(known.sort());
  });

  it('inserts in place of the selection', () => {
    expect(insertAt('a +  * 2', 4, 4, 'price')).toEqual({ value: 'a + price * 2', cursor: 9 });
    expect(insertAt('abc', 0, 3, 'x')).toEqual({ value: 'x', cursor: 1 });
  });

  it('offers neither the field itself nor what differs for each user', () => {
    const fields = ['name', 'total', 'last_viewed_date'].map((n) => testField(n, 'text'));
    expect(insertableFields(fields, 'total').map((f) => f.name)).toEqual(['name']);
    expect(insertableFields(fields, null).map((f) => f.name)).toEqual(['name', 'total']);
  });

  it('names the object of a revealed field unless it is the same one', () => {
    const revealed = { object: 'account', object_label: 'Account', field: 'industry', label: 'Industry', roles: ['A', 'B'] };
    expect(revealText(revealed, 'invoice')).toBe('Account: Industry (hidden from A, B)');
    expect(revealText(revealed, 'account')).toBe('Industry (hidden from A, B)');
  });

  it('checks only what can be checked', () => {
    expect(formulaInput({ formula: ' ', scale: '2' }, 'text', null)).toBeNull();
    expect(formulaInput({ formula: '1', scale: '' }, 'decimal', null)).toBeNull();
    expect(formulaInput({ formula: '1', scale: '3' }, 'decimal', 'total')).toEqual({
      expression: '1',
      result: 'decimal',
      scale: 3,
      field: 'total',
    });
    expect(formulaInput({ formula: 'name', scale: '' }, 'text', null)).toEqual({ expression: 'name', result: 'text' });
  });

  it('shows the type of the result', () => {
    expect(fieldTypeLabel(testField('a', 'decimal', { formula: '1', scale: 2, precision: 38 }))).toBe('Formula (Decimal, 2)');
    expect(fieldTypeLabel(testField('a', 'date', { formula: 'TODAY()' }))).toBe('Formula (Date)');
  });
});
