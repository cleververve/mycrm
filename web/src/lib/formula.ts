import type { FieldForm } from './schema';
import type { FieldMeta, FormulaInput, FormulaResult, RevealedField } from '../api';

// Поля-формулы (docs/formula-fields.md): справочник языка и тексты редактора. Без React и без сети.

/** Функции языка — те же, что в `FUNCTIONS` сервера (`server/src/formula.rs`). */
export const FORMULA_FUNCTIONS: { group: string; items: { usage: string; hint: string }[] }[] = [
  {
    group: 'Logic',
    items: [
      { usage: 'IF(condition, value_if_true, value_if_false)', hint: 'One of two values.' },
      { usage: 'CASE(value, when1, result1, when2, result2, else_result)', hint: 'The result of the first match.' },
      { usage: 'AND(a, b, …)', hint: 'All are true. The same as a && b.' },
      { usage: 'OR(a, b, …)', hint: 'At least one is true. The same as a || b.' },
      { usage: 'NOT(a)', hint: 'The opposite. The same as !a.' },
      { usage: 'ISBLANK(value)', hint: 'The value is empty. ISNULL is the same.' },
      { usage: 'BLANKVALUE(value, instead)', hint: 'The value, or the other one if it is empty. NULLVALUE is the same.' },
      { usage: 'ISPICKVAL(picklist, "value")', hint: 'The picklist has this value.' },
      { usage: 'INCLUDES(multi_select_picklist, "value")', hint: 'The value is among the selected ones.' },
      { usage: 'ISNUMBER(text)', hint: 'The text is a number.' },
    ],
  },
  {
    group: 'Numbers',
    items: [
      { usage: 'ROUND(number, places)', hint: 'Rounds half away from zero.' },
      { usage: 'FLOOR(number)', hint: 'Rounds to a whole number towards zero: -2.5 gives -2.' },
      { usage: 'CEILING(number)', hint: 'Rounds to a whole number away from zero: -2.5 gives -3.' },
      { usage: 'MFLOOR(number)', hint: 'Rounds down: -2.5 gives -3.' },
      { usage: 'MCEILING(number)', hint: 'Rounds up: -2.5 gives -2.' },
      { usage: 'ABS(number)', hint: 'Without the sign.' },
      { usage: 'MOD(number, divisor)', hint: 'The remainder.' },
      { usage: 'SQRT(number)', hint: 'The square root.' },
      { usage: 'MIN(a, b, …)', hint: 'The smallest number or the earliest date; empty ones are skipped.' },
      { usage: 'MAX(a, b, …)', hint: 'The largest number or the latest date; empty ones are skipped.' },
      { usage: 'VALUE(text)', hint: 'A number from text; empty if it is not one.' },
    ],
  },
  {
    group: 'Text',
    items: [
      { usage: 'TEXT(value)', hint: 'A number, date or date and time (UTC) as text.' },
      { usage: 'LEN(text)', hint: 'The number of characters.' },
      { usage: 'LEFT(text, count)', hint: 'The first characters.' },
      { usage: 'RIGHT(text, count)', hint: 'The last characters.' },
      { usage: 'MID(text, start, count)', hint: 'Characters from the middle; the first one is 1.' },
      { usage: 'LOWER(text)', hint: 'In lowercase.' },
      { usage: 'UPPER(text)', hint: 'In uppercase.' },
      { usage: 'TRIM(text)', hint: 'Without spaces at the ends.' },
      { usage: 'CONTAINS(text, part)', hint: 'The text has this part.' },
      { usage: 'BEGINS(text, part)', hint: 'The text starts with this part.' },
      { usage: 'FIND(part, text, start)', hint: 'Where the part starts, from 1; 0 if it is not there. The start is optional.' },
      { usage: 'SUBSTITUTE(text, old, new)', hint: 'Replaces every old part.' },
      { usage: 'LPAD(text, length, fill)', hint: 'Fills or cuts to the length, on the left.' },
      { usage: 'RPAD(text, length, fill)', hint: 'Fills or cuts to the length, on the right.' },
    ],
  },
  {
    group: 'Dates',
    items: [
      { usage: 'TODAY()', hint: 'The current day of the user.' },
      { usage: 'NOW()', hint: 'The current moment.' },
      { usage: 'DATE(year, month, day)', hint: 'A date from numbers.' },
      { usage: 'DATEVALUE(value)', hint: 'The day of a date and time, or a date from text such as "2026-12-31".' },
      { usage: 'ADDMONTHS(date, count)', hint: 'Moves the date by months.' },
      { usage: 'YEAR(date)', hint: 'The year.' },
      { usage: 'MONTH(date)', hint: 'The month, 1 to 12.' },
      { usage: 'DAY(date)', hint: 'The day of the month.' },
      { usage: 'WEEKDAY(date)', hint: 'The day of the week: 1 is Sunday.' },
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
  return `${label} (hidden from ${revealed.roles.join(', ')})`;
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
