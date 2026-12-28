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

/** Что стоит после числа: код валюты с пробелом; пусто — числа нет или валюта неизвестна. Больше его к числу нигде не приписывают: значение поля показывает `Money`, строку собирает `withCurrency`. */
export const currencySuffix = (number: string, currency: unknown): string => (number !== '' && typeof currency === 'string' && currency !== '' ? ` ${currency}` : '');

/** Оформленное число с кодом валюты — строкой, внутрь фразы. */
export const withCurrency = (number: string, currency: unknown): string => number + currencySuffix(number, currency);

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

/** Рядом с валютой записи за ссылкой просят её Id: `quote_id.currency` — `quote_id.id`; у валюты самой записи это её Id. */
const holderId = (path: string): string => path.replace(/[^.]+$/, 'id');

/**
 * Валюта из записи. Пустая читается, как на сервере: у себестоимости — доллары, у прочих сумм — валюта компании (`company`).
 * Закрытой ролью в записи нет вовсе — `undefined`. Запись за ссылкой не видна — сервер отдаёт её поля пустыми, как и пустую валюту;
 * отличает их Id, и без него валюта неизвестна. До валюты за двумя ссылками его не спрашивают: у прайс-листа она есть всегда.
 */
function read(record: RecordData, path: string, company?: string): unknown {
  const value = record[path];
  if (value !== null) return value;
  if (typeof record[holderId(path)] !== 'string') return undefined;
  return path.endsWith('cost_currency') ? 'USD' : company;
}

/** Запись, в валюте которой суммы другой, — какой её прочли: саму валюту называет `ownCurrency`. */
export interface CurrencyHolder {
  object: string;
  record: RecordData;
}

/** Чья валюта у сумм записи: её самой, а у строки документа — документа, и его отдаёт `load`; `null` — ссылки на него нет. */
export async function currencyHolder(object: string, record: RecordData, load: (object: string, id: string) => Promise<RecordData>): Promise<CurrencyHolder | null> {
  const parent = PARENTS[object];
  if (!parent) return { object, record };
  const id = record[parent.link];
  return typeof id === 'string' ? currencyHolder(parent.object, await load(parent.object, id), load) : null;
}

/** Валюта, известная из самой записи; `company` — валюта компании: в ней суммы записей без своей и с пустой. */
export function ownCurrency(object: string, record: RecordData, company?: string): unknown {
  const field = OWN[object];
  if (field !== undefined) return read(record, field, company);
  return inCompanyCurrency(object) ? company : undefined;
}

/** Своей валюты у записей объекта нет: клиент, лид, свои объекты. */
const inCompanyCurrency = (object: string): boolean => OWN[object] === undefined && PARENTS[object] === undefined;

/** Ссылка записи на того, чья у неё валюта; `null` — валюта своя или её нет. */
export const currencyLink = (object: string): string | null => PARENTS[object]?.link ?? null;

/** Где валюта сумм объекта в записи списка: `currency`, `quote_id.currency`; `null` — её нет. Через две ссылки сервер отдаёт только её. */
export function currencyPath(object: string): string | null {
  const parent = PARENTS[object];
  if (!parent) return OWN[object] ?? null;
  const path = currencyPath(parent.object);
  return path && `${parent.link}.${path}`;
}

/** Валюта, до которой две ссылки: её путь, вторая ссылка — `pricebook_entry_id.pricebook_id` — и поле с объектом, чьё оно. */
export function farCurrency(object: string): { path: string; link: string; object: string; field: string } | null {
  const first = PARENTS[object];
  const second = first && PARENTS[first.object];
  const field = second && OWN[second.object];
  return field ? { path: `${first.link}.${second.link}.${field}`, link: `${first.link}.${second.link}`, object: second.object, field } : null;
}

/** То же для колонки списка: `opportunity_id.amount` — в валюте той сделки. */
function columnPath(describe: ObjectDescribe, field: FieldMeta): string | null {
  if (!field.money) return null;
  const [link = '', far] = field.name.split('.');
  if (far === undefined) return currencyPath(describe.name);
  const own = OWN[describe.fields.find((f) => f.name === link)?.references ?? ''];
  return own === undefined ? null : `${link}.${own}`;
}

/** Чьё это поле: самого объекта или того, на который ведёт ссылка. */
const ownerOf = (describe: ObjectDescribe, { name }: FieldMeta): string | null | undefined =>
  name.includes('.') ? describe.fields.find((f) => f.name === name.split('.')[0])?.references : describe.name;

/** Валюта значения в колонке списка; `company` — валюта компании. */
export function columnCurrency(describe: ObjectDescribe, field: FieldMeta, row: RecordData, company?: string): unknown {
  const path = columnPath(describe, field);
  if (path !== null) return read(row, path, company);
  const owner = field.money ? ownerOf(describe, field) : null;
  return owner && inCompanyCurrency(owner) ? company : undefined;
}

/** Что просят у сервера ради валюты за ссылкой: её саму и Id записи, чья она (`read`). */
export const currencyFields = (path: string): string[] => (path.split('.').length === 2 ? [path, holderId(path)] : [path]);

/** Поля связанных записей с валютой этих колонок: их запрашивают вместе с колонками. Закрытого ролью среди `available` нет; `far` — валюта за двумя ссылками, если она открыта (`ListFields`). */
export const currencyColumns = (describe: ObjectDescribe, columns: readonly FieldMeta[], available: readonly FieldMeta[], far?: string | null): string[] =>
  columns.flatMap((field) => columnPath(describe, field) ?? []).filter((path) => path.includes('.') && (path === far || available.some((f) => f.name === path))).flatMap(currencyFields);
