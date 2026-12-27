// Валюты и курсы (MC-61, docs/currencies.md). Без React.

import digits from '../../../locale/currency_digits.json';
import type { FieldMeta, ObjectDescribe, RecordData } from '../api';
import { locale } from './i18n';

export const CURRENCIES_PATH = '/currencies';

const rounded = (rate: number, language: string | undefined): string => new Intl.NumberFormat(language, { maximumSignificantDigits: 8, useGrouping: false }).format(rate);

/** Курс для показа: восемь значащих цифр. Хранится он точнее. */
export const shortRate = (rate: string | number): string => rounded(Number(rate), locale());

/** Набранный курс: `null` — не число больше нуля. Запятая — не десятичный знак: «1,087» прочли бы по-разному. */
export function parseRate(text: string): string | null {
  const rate = text.trim();
  return /^\d+(\.\d+)?$/.test(rate) && Number(rate) > 0 ? rate : null;
}

/** Тот же курс с другой стороны; пусто — набран не курс. */
export function otherSide(text: string): string {
  const rate = parseRate(text);
  // Встаёт в поле ввода, а оно принимает только точку.
  return rate === null ? '' : rounded(1 / Number(rate), 'en-US');
}

/** Сколько знаков после запятой принято у валюты. Перечень — общий с сервером: браузеры и сами расходятся (Chrome пишет форинты без филлеров). */
export const currencyDigits = (currency: string): number => (digits as Record<string, number>)[currency] ?? 2;

/** Поле с валютой у самой записи. Вместе с `PARENTS` — то же, что `currencies::moneys` на сервере; сверяет его тест. */
const OWN: Record<string, string> = {
  opportunity: 'currency',
  quote: 'currency',
  sales_order: 'currency',
  invoice: 'currency',
  subscription: 'currency',
  pricebook: 'currency',
  contracted_price: 'currency',
  product: 'cost_currency',
};
/** Валюта — у документа или прайс-листа, частью которого запись стала. */
const PARENTS: Record<string, { link: string; object: string }> = {
  opportunity_product: { link: 'opportunity_id', object: 'opportunity' },
  quote_line: { link: 'quote_id', object: 'quote' },
  quote_group: { link: 'quote_id', object: 'quote' },
  order_line: { link: 'sales_order_id', object: 'sales_order' },
  invoice_line: { link: 'invoice_id', object: 'invoice' },
  payment: { link: 'invoice_id', object: 'invoice' },
  pricebook_entry: { link: 'pricebook_id', object: 'pricebook' },
  usage_tier: { link: 'pricebook_entry_id', object: 'pricebook_entry' },
};

/** Валюта из записи; у себестоимости без валюты это доллары, как и в базе. Нет, закрыта ролью — `null` или `undefined`. */
function read(record: RecordData, path: string): unknown {
  const value = record[path];
  return value === null && path.endsWith('cost_currency') ? 'USD' : value;
}

/** Валюта сумм записи; у строки документа её читает `load` из самого документа. */
export async function currencyOf(object: string, record: RecordData, load: (object: string, id: string) => Promise<RecordData>): Promise<unknown> {
  const parent = PARENTS[object];
  if (!parent) return ownCurrency(object, record);
  const id = record[parent.link];
  return typeof id === 'string' ? currencyOf(parent.object, await load(parent.object, id), load) : undefined;
}

export function ownCurrency(object: string, record: RecordData): unknown {
  const field = OWN[object];
  return field === undefined ? undefined : read(record, field);
}

/** Ссылка записи на того, чья у неё валюта; `null` — валюта своя или её нет. */
export const currencyLink = (object: string): string | null => PARENTS[object]?.link ?? null;

/** Где валюта сумм объекта в записи списка: `currency`, `quote_id.currency`; `null` — её нет или она дальше одной ссылки. */
export function currencyPath(object: string): string | null {
  const parent = PARENTS[object];
  const own = OWN[parent?.object ?? object];
  if (own === undefined) return null;
  return parent ? `${parent.link}.${own}` : own;
}

/** То же для колонки списка: `opportunity_id.amount` — в валюте той сделки. */
function columnPath(describe: ObjectDescribe, field: FieldMeta): string | null {
  if (!field.money) return null;
  const [link = '', far] = field.name.split('.');
  if (far === undefined) return currencyPath(describe.name);
  const own = OWN[describe.fields.find((f) => f.name === link)?.references ?? ''];
  return own === undefined ? null : `${link}.${own}`;
}

/** Валюта значения в колонке списка. */
export function columnCurrency(describe: ObjectDescribe, field: FieldMeta, row: RecordData): unknown {
  const path = columnPath(describe, field);
  return path === null ? undefined : read(row, path);
}

/** Поля связанных записей с валютой этих колонок: их запрашивают вместе с колонками. Закрытого ролью среди `available` нет. */
export const currencyColumns = (describe: ObjectDescribe, columns: readonly FieldMeta[], available: readonly FieldMeta[]): string[] =>
  columns.flatMap((field) => columnPath(describe, field) ?? []).filter((path) => path.includes('.') && available.some((f) => f.name === path));
