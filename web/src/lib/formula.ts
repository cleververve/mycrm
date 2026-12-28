import { t } from './i18n';
import type { FieldForm } from './schema';
import type { FieldMeta, FormulaInput, FormulaResult, RevealedField } from '../api';

// Поля-формулы (docs/formula-fields.md): справочник языка и тексты редактора. Без React и без сети.

/** Функции языка — те же, что в `FUNCTIONS` сервера (`server/src/formula.rs`). */
export const FORMULA_FUNCTIONS: { group: string; items: { usage: string; hint: string }[] }[] = [
  {
    group: t('Logic'),
    items: [
      { usage: 'IF(condition, value_if_true, value_if_false)', hint: t('One of two values.') },
      { usage: 'CASE(value, when1, result1, when2, result2, else_result)', hint: t('The result of the first match.') },
      { usage: 'AND(a, b, …)', hint: t('All are true. The same as a && b.') },
      { usage: 'OR(a, b, …)', hint: t('At least one is true. The same as a || b.') },
      { usage: 'NOT(a)', hint: t('The opposite. The same as !a.') },
      { usage: 'ISBLANK(value)', hint: t('The value is empty. ISNULL is the same.') },
      { usage: 'BLANKVALUE(value, instead)', hint: t('The value, or the other one if it is empty. NULLVALUE is the same.') },
      { usage: 'ISPICKVAL(picklist, "value")', hint: t('The picklist has this value.') },
      { usage: 'INCLUDES(multi_select_picklist, "value")', hint: t('The value is among the selected ones.') },
      { usage: 'ISNUMBER(text)', hint: t('The text is a number.') },
    ],
  },
  {
    group: t('Numbers'),
    items: [
      { usage: 'ROUND(number, places)', hint: t('Rounds half away from zero.') },
      { usage: 'FLOOR(number)', hint: t('Rounds to a whole number towards zero: -2.5 gives -2.') },
      { usage: 'CEILING(number)', hint: t('Rounds to a whole number away from zero: -2.5 gives -3.') },
      { usage: 'MFLOOR(number)', hint: t('Rounds down: -2.5 gives -3.') },
      { usage: 'MCEILING(number)', hint: t('Rounds up: -2.5 gives -2.') },
      { usage: 'ABS(number)', hint: t('Without the sign.') },
      { usage: 'MOD(number, divisor)', hint: t('The remainder.') },
      { usage: 'SQRT(number)', hint: t('The square root.') },
      { usage: 'MIN(a, b, …)', hint: t('The smallest number or the earliest date; empty ones are skipped.') },
      { usage: 'MAX(a, b, …)', hint: t('The largest number or the latest date; empty ones are skipped.') },
      { usage: 'VALUE(text)', hint: t('A number from text; empty if it is not one.') },
    ],
  },
  {
    group: t('Text'),
    items: [
      { usage: 'TEXT(value)', hint: t('A number, date or date and time (UTC) as text.') },
      { usage: 'LEN(text)', hint: t('The number of characters.') },
      { usage: 'LEFT(text, count)', hint: t('The first characters.') },
      { usage: 'RIGHT(text, count)', hint: t('The last characters.') },
      { usage: 'MID(text, start, count)', hint: t('Characters from the middle; the first one is 1.') },
      { usage: 'LOWER(text)', hint: t('In lowercase.') },
      { usage: 'UPPER(text)', hint: t('In uppercase.') },
      { usage: 'TRIM(text)', hint: t('Without spaces at the ends.') },
      { usage: 'CONTAINS(text, part)', hint: t('The text has this part.') },
      { usage: 'BEGINS(text, part)', hint: t('The text starts with this part.') },
      { usage: 'FIND(part, text, start)', hint: t('Where the part starts, from 1; 0 if it is not there. The start is optional.') },
      { usage: 'SUBSTITUTE(text, old, new)', hint: t('Replaces every old part.') },
      { usage: 'LPAD(text, length, fill)', hint: t('Fills or cuts to the length, on the left.') },
      { usage: 'RPAD(text, length, fill)', hint: t('Fills or cuts to the length, on the right.') },
    ],
  },
  {
    group: t('Dates'),
    items: [
      { usage: 'TODAY()', hint: t('The current day of the user.') },
      { usage: 'NOW()', hint: t('The current moment.') },
      { usage: 'DATE(year, month, day)', hint: t('A date from numbers.') },
      { usage: 'DATEVALUE(value)', hint: t('The day of a date and time, or a date from text such as "2026-12-31".') },
      { usage: 'ADDMONTHS(date, count)', hint: t('Moves the date by months.') },
      {
        usage: 'ASOFTODAY(field)',
        hint: t('Only for quantity, unit_price and period_total of a subscription: the value in effect today, without changes that start later. Empty if the subscription is not in effect.'),
      },
      { usage: 'YEAR(date)', hint: t('The year.') },
      { usage: 'MONTH(date)', hint: t('The month, 1 to 12.') },
      { usage: 'DAY(date)', hint: t('The day of the month.') },
      { usage: 'WEEKDAY(date)', hint: t('The day of the week: 1 is Sunday.') },
    ],
  },
];

/** Просмотры у каждого пользователя свои: в формуле их нет. */
const OWN_FOR_EACH_USER = ['last_viewed_date', 'last_referenced_date'];

/** Поля для вставки в формулу; `own` — поле, чью формулу правят: на себя она не ссылается. */
export function insertableFields(fields: readonly FieldMeta[], own: string | null): FieldMeta[] {
  return fields.filter((f) => f.name !== own && f.type !== 'attributes' && !OWN_FOR_EACH_USER.includes(f.name));
}

/** Вставляет `text` вместо выделения; возвращает новый текст и место курсора за вставкой. */
export function insertAt(value: string, start: number, end: number, text: string): { value: string; cursor: number } {
  return { value: value.slice(0, start) + text + value.slice(end), cursor: start + text.length };
}

/** Поле, которое формула раскроет, и кому: «Account: Industry (hidden from Seller, Support)». */
export function revealText(revealed: RevealedField, object: string): string {
  const label = revealed.object === object ? revealed.label : `${revealed.object_label}: ${revealed.label}`;
  return t('{field} (hidden from {roles})', { field: label, roles: revealed.roles.join(', ') });
}

/** Что отправить на проверку; `null` — формулы ещё нет или знаки после запятой не введены. */
export function formulaInput(
  form: Pick<FieldForm, 'formula' | 'scale'>,
  result: FormulaResult,
  field: string | null,
): FormulaInput | null {
  if (form.formula.trim() === '') return null;
  const input: FormulaInput = { expression: form.formula, result };
  if (result === 'decimal') {
    const scale = Number(form.scale.trim() || 'x');
    if (!Number.isInteger(scale) || scale < 0 || scale > 18) return null;
    input.scale = scale;
  }
  if (field !== null) input.field = field;
  return input;
}
