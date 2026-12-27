// Курсы валют (MC-61, docs/currencies.md). Без React.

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
