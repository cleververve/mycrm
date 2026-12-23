import { describe, expect, it } from 'vitest';

import type { FieldMeta, FieldType, ObjectDescribe, ObjectInfo, PriceRow } from '../api';
import {
  describeDates,
  describePrice,
  isPriceRuleChanged,
  keyFields,
  moved,
  newPriceRule,
  newTable,
  priceFields,
  priceOperators,
  pricedObjects,
  rowsFromCsv,
  rowsToCsv,
  sentRows,
  withKeys,
  withTable,
} from './priceRules';

const field = (name: string, type: FieldType, references: string | null = null) =>
  ({ name, label: name.replace(/_id$/, '').replace(/^./, (c) => c.toUpperCase()), type, references, system: false }) as FieldMeta;
const object = (name: string, ...fields: FieldMeta[]) => ({ name, label: name, fields }) as ObjectDescribe;

const line = object(
  'quote_line',
  field('quote_id', 'masterdetail', 'quote'),
  field('product_id', 'lookup', 'product'),
  field('quantity', 'decimal'),
  field('unit_price', 'decimal'),
  field('note', 'textarea'),
);
const quote = object('quote', field('account_id', 'lookup', 'account'), field('total', 'decimal'), field('status', 'picklist'));
const product = object('product', field('family', 'picklist'));
const account = object('account', field('industry', 'picklist'));
const objects = [line, quote, product, account].map((o) => ({ name: o.name, label: o.label }) as ObjectInfo);
const fields = priceFields(line, objects, [quote, product, account]);

describe('price rule fields', () => {
  it('reach the records behind the quote, but not the prices that rules set', () => {
    expect(pricedObjects(line, quote, objects)).toEqual(['quote', 'product', 'account']);
    const names = fields.map((f) => f.name);
    expect(names).toContain('quote_id.account_id.industry');
    expect(names).toContain('product_id.family');
    expect(names).not.toContain('unit_price');
    expect(names).not.toContain('quote_id.total');
    expect(fields.find((f) => f.name === 'quote_id.account_id.industry')?.label).toBe('Quote › Account › Industry');
    expect(keyFields(fields).map((f) => f.name)).not.toContain('note');
  });
});

describe('price rule draft', () => {
  it('has no conditions about the current user', () => {
    const owner = { ...field('owner_id', 'lookup', 'app_user') };
    expect(priceOperators(owner).map((o) => o.op)).not.toContain('me');
    expect(priceOperators(owner).length).toBeGreaterThan(0);
  });

  it('keeps only settings that go together', () => {
    const steps = withTable(newTable(), { tiers: 'steps', scope: 'product' });
    expect(withTable(steps, { measure: 'amount' })).toMatchObject({ scope: 'product', tiers: 'whole' });
    expect(withTable(steps, { measure: 'months' })).toMatchObject({ scope: 'line', tiers: 'whole' });
  });

  it('is changed by what is saved, not by spaces or an empty date', () => {
    const rule = newPriceRule();
    expect(isPriceRuleChanged({ ...rule, label: ' ', valid_from: '', best_of: '' }, rule)).toBe(false);
    expect(isPriceRuleChanged({ ...rule, last: true }, rule)).toBe(true);
    expect(isPriceRuleChanged({ ...rule, value: { kind: 'number', value: '5' } }, rule)).toBe(true);
    expect(isPriceRuleChanged({ ...rule, condition: { conditions: [{ field: 'quantity', op: 'gt', value: 1 }] } }, rule)).toBe(true);
  });

  it('is described in words', () => {
    expect(describePrice({ effect: 'discount_percent', value: { kind: 'number', value: '10' }, row_count: 0 })).toBe('10% off');
    expect(describePrice({ effect: 'price', value: { kind: 'number', value: '99' }, row_count: 0 })).toBe('99 per unit');
    expect(describePrice({ effect: 'markup_percent', value: newTable(), row_count: 1 })).toBe('Table of 1 row: % on top');
    expect(describePrice({ effect: 'price', value: null, row_count: 0 })).toBe('per unit');
    expect(describeDates({ valid_from: '2027-01-01', valid_to: null })).toBe('from 2027-01-01');
  });

  it('moves within the list', () => {
    expect(moved(['a', 'b', 'c'], 2, -1)).toEqual(['a', 'c', 'b']);
  });
});

describe('price table', () => {
  const keys = ['product_id', 'quote_id.account_id.industry'];
  const rows: PriceRow[] = [
    { keys: ['P1', 'Energy'], from: '1', value: '10' },
    { keys: ['P2', ''], from: '', value: '5.5' },
    { keys: ['P3', ''], from: '0', value: '7' },
  ];

  it('keeps the values of the columns that stay', () => {
    expect(withKeys(rows, keys, ['product_id.family', 'product_id'])[0]).toEqual({ keys: ['', 'P1'], from: '1', value: '10' });
    expect(sentRows([...rows, { keys: ['', ' '], from: '', value: '' }])).toEqual(rows);
  });

  it('is written with names and read back', () => {
    const names = { P1: 'Seat, annual', P2: 'Seat', P3: 'seat' };
    const text = rowsToCsv(keys, rows, names, ['P2', 'P3']);
    // Имя «Seat» носят двое — сервер велел писать их Id.
    expect(text.replace('\uFEFF', '').split('\r\n').slice(0, 4)).toEqual([
      'product_id,quote_id.account_id.industry,from,value',
      '"Seat, annual",Energy,1,10',
      'P2,,,5.5',
      'P3,,0,7',
    ]);
    expect(rowsFromCsv(text.slice(1), keys, fields)[0]).toEqual({ keys: ['Seat, annual', 'Energy'], from: '1', value: '10' });
  });

  it('reads columns by label in any order, with decimal commas', () => {
    expect(rowsFromCsv('Value;Product;Quote › Account › Industry\r\n7,5;Seat;\r\n;;\r\n', keys, fields)).toEqual([
      { keys: ['Seat', ''], from: '', value: '7.5' },
    ]);
  });

  it('refuses a file of another table', () => {
    expect(() => rowsFromCsv('product_id,value\nSeat,1', keys, fields)).toThrow('no column "quote_id.account_id.industry"');
    expect(() => rowsFromCsv('product_id,region,value\nSeat,EU,1', ['product_id'], fields)).toThrow('The table has no column "region"');
  });
});
