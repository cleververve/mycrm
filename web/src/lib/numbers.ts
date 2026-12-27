import { locale } from './i18n';

/**
 * Число на языке пользователя, со всеми своими знаками; текст, который не число, — как есть. Скопированное из такой строки вставляется тем же
 * числом (docs/currencies.md, «Вставка чисел»), а написанное через `String` — нет: «1.125» по-датски — тысяча с лишним.
 */
export function numberText(value: unknown, language: string | undefined = locale(), least = 0, most = 20): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return value.toLocaleString(language, { minimumFractionDigits: least, maximumFractionDigits: most });
  // Число текстом — длинное или ещё не сохранённая правка ячейки: без перехода к `number`, и набранные знаки видны все.
  if (!/^-?\d+(\.\d+)?$/.test(String(value))) return String(value);
  return new Intl.NumberFormat(language, { minimumFractionDigits: least, maximumFractionDigits: 20 }).format(value as number);
}
