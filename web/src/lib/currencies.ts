// Курсы валют (MC-61, docs/currencies.md). Без React.

export const CURRENCIES_PATH = '/currencies';

const SHOWN = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 8, useGrouping: false });

/** Курс для показа: восемь значащих цифр. Хранится он точнее. */
export const shortRate = (rate: string | number): string => SHOWN.format(Number(rate));

/** Набранный курс: `null` — не число больше нуля. Запятая — не десятичный знак: «1,087» прочли бы по-разному. */
export function parseRate(text: string): string | null {
  const rate = text.trim();
  return /^\d+(\.\d+)?$/.test(rate) && Number(rate) > 0 ? rate : null;
}

/** Тот же курс с другой стороны; пусто — набран не курс. */
export function otherSide(text: string): string {
  const rate = parseRate(text);
  return rate === null ? '' : shortRate(1 / Number(rate));
}
