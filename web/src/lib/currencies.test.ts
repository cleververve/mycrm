import { describe, expect, it } from 'vitest';

import type { FieldMeta, ObjectDescribe, RecordData } from '../api';
import { columnCurrency, currencyColumns, currencyDigits, currencyHolder, currencyLink, currencyPath, farCurrency, otherSide, ownCurrency, parseRate, shortRate } from './currencies';
import { formatValue } from './fields';

describe('exchange rates', () => {
  it('are shown with eight digits that matter', () => {
    expect(['0.02150537634409', '46.5', '1234567890', '0.0000612'].map(shortRate)).toEqual(['0.021505376', '46.5', '1234567900', '0.0000612']);
  });

  it('are read only as plain numbers above zero', () => {
    expect([' 1.0875 ', '46', '1,087', '0', '0.00', '-1', '1e3', ''].map(parseRate)).toEqual(['1.0875', '46', null, null, null, null, null, null]);
  });

  it('have the other side', () => {
    expect(['46.5', '0.5', 'x'].map(otherSide)).toEqual(['0.021505376', '2', '']);
  });
});

const field = (name: string, extra: Partial<FieldMeta> = {}) => ({ name, label: name, type: 'decimal', scale: 2, money: true, references: null, ...extra }) as FieldMeta;

describe('the decimals of a currency', () => {
  it('are known for those that do not have two', () => {
    expect(['JPY', 'KWD', 'CLF', 'EUR', 'HUF', 'Points', ''].map(currencyDigits)).toEqual([0, 3, 4, 2, 2, 2, 2]);
  });

  it('replace those of a money field and hide no digit', () => {
    const shown = (value: unknown, currency?: unknown, extra: Partial<FieldMeta> = {}) => formatValue(field('total', extra), value, 'en-US', currency);
    expect([shown(1200, 'JPY'), shown(1200.5, 'JPY'), shown(1200, 'EUR'), shown(1.5, 'KWD')]).toEqual(['1,200', '1,200.5', '1,200.00', '1.500']);
    expect([shown(0.0045, 'JPY', { scale: 6 }), shown(7, 'EUR', { scale: 6 }), shown(7, 'KWD', { type: 'integer', scale: null })]).toEqual(['0.0045', '7.00', '7.000']);
    // Валюта неизвестна или закрыта, число — не деньги: как задано полем.
    expect([shown(7), shown(7, null), shown(7, ''), shown(7, 'JPY', { money: false })]).toEqual(['7.00', '7.00', '7.00', '7.00']);
    // Несохранённая правка — текстом: вид у неё тот же, а набранное видно всё.
    expect([shown(null, 'JPY'), shown('1200.50', 'JPY'), shown('1200.567', 'EUR'), shown('1200'), shown('abc', 'JPY')]).toEqual(['', '1,200.5', '1,200.567', '1,200.00', 'abc']);
  });
});

describe('the currency of a record', () => {
  const record = (more: object) => ({ id: 'R1', name: 'R1', ...more }) as RecordData;

  it('is its own or that of the document it belongs to', async () => {
    const documents: Record<string, RecordData> = {
      'quote Q1': record({ currency: 'JPY' }),
      'pricebook_entry E1': record({ pricebook_id: 'B1' }),
      'pricebook B1': record({ currency: 'KWD' }),
    };
    const of = async (object: string, more: object) => {
      const holder = await currencyHolder(object, record(more), async (parent, id) => documents[`${parent} ${id}`]!);
      return holder && ownCurrency(holder.object, holder.record);
    };
    expect(await Promise.all([
      of('opportunity', { currency: 'EUR' }), of('quote_line', { quote_id: 'Q1' }), of('usage_tier', { pricebook_entry_id: 'E1' }), of('quote_line', {}),
      of('product', { cost_currency: null }), of('product', {}), of('account', { currency: 'EUR' }),
    ])).toEqual(['EUR', 'JPY', 'KWD', null, 'USD', undefined, undefined]);
    expect([currencyPath('quote'), currencyPath('quote_line'), currencyPath('usage_tier'), currencyPath('account')]).toEqual(['currency', 'quote_id.currency', 'pricebook_entry_id.pricebook_id.currency', null]);
    expect([currencyLink('quote'), currencyLink('usage_tier')]).toEqual([null, 'pricebook_entry_id']);
  });

  it('is asked for together with the columns, unless it is hidden', () => {
    const quote = { name: 'quote', fields: [field('opportunity_id', { references: 'opportunity' }), field('account_id', { references: 'account' })] } as unknown as ObjectDescribe;
    const line = { name: 'quote_line', fields: [] } as unknown as ObjectDescribe;
    const [own, deal, account, plain] = [field('total'), field('opportunity_id.amount'), field('account_id.annual_revenue'), field('opportunity_id.probability', { money: false })];
    const available = [field('currency'), field('opportunity_id.currency'), field('quote_id.currency')];
    expect(currencyColumns(quote, [own, deal, account, plain], available)).toEqual(['opportunity_id.currency', 'opportunity_id.id']);
    expect(currencyColumns(quote, [plain], available)).toEqual([]);
    expect(currencyColumns(line, [own], available)).toEqual(['quote_id.currency', 'quote_id.id']);
    expect(currencyColumns(line, [own], [])).toEqual([]);
    const tier = { name: 'usage_tier', fields: [] } as unknown as ObjectDescribe;
    const far = farCurrency('usage_tier')!;
    expect([far.path, far.link, far.object, farCurrency('quote_line'), farCurrency('quote')]).toEqual(['pricebook_entry_id.pricebook_id.currency', 'pricebook_entry_id.pricebook_id', 'pricebook', null, null]);
    expect([currencyColumns(tier, [own], available), currencyColumns(tier, [own], available, far.path), currencyColumns(quote, [own], available, far.path)]).toEqual([[], [far.path], []]);
    const row = record({ currency: 'EUR', 'opportunity_id.currency': 'JPY', 'quote_id.currency': 'KWD' });
    expect([own, deal, account].map((f) => columnCurrency(quote, f, row))).toEqual(['EUR', 'JPY', undefined]);
    expect(columnCurrency(line, own, row)).toBe('KWD');
    // Валюта пуста или своей нет — валюта компании; закрыта (в записи её нет) и у не-денег — её не подставляют.
    expect([own, deal, account, plain].map((f) => columnCurrency(quote, f, record({ currency: null }), 'JPY'))).toEqual(['JPY', undefined, 'JPY', undefined]);
    const behind = (id: unknown) => columnCurrency(quote, deal, record({ 'opportunity_id.currency': null, 'opportunity_id.id': id }), 'JPY');
    // Записи за ссылкой не видно — все её поля пусты, и о валюте это ничего не говорит.
    expect([behind('O1'), behind(null), behind(undefined)]).toEqual(['JPY', undefined, undefined]);
    expect(columnCurrency({ ...line, name: 'usage_tier' }, own, record({ [far.path]: null }), 'JPY')).toBeUndefined();
    // Валюта компании неизвестна — не подставляют ничего.
    expect(columnCurrency(quote, own, record({ currency: null }))).toBeUndefined();
    expect(ownCurrency('product', record({ cost_currency: null }), 'JPY')).toBe('USD');
    expect([columnCurrency({ ...line, name: 'account' }, own, row, 'JPY'), columnCurrency({ ...line, name: 'account' }, field('score', { money: false }), row, 'JPY'), columnCurrency(line, field('attr.ram'), row, 'JPY')]).toEqual(['JPY', undefined, undefined]);
    expect([ownCurrency('account', row, 'JPY'), ownCurrency('quote', record({}), 'JPY'), ownCurrency('quote_line', row, 'JPY')]).toEqual(['JPY', undefined, undefined]);
  });
});
