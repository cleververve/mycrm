import type { ObjectDescribe } from '../api';
import { t } from './i18n';
import { QUOTE_OBJECT } from './quoteLines';
import { formatDate } from './fields';

type Values = Readonly<Record<string, unknown>>;

/** Значит ли статус, что квота принята: это отмечено у значения списка. */
const accepts = (describe: ObjectDescribe, status: unknown): boolean =>
  describe.fields.find((f) => f.name === 'status')?.picklist_values?.some((v) => v.value === status && v.accepted === true) === true;

/**
 * Примет ли квоту сохранение `changes` — по тому же правилу, что сервер (`accept` в quotes.rs): сменился статус или признак
 * «основная», и вместе они значат «принята». Есть ли у квоты строки, здесь не известно; признака, закрытого ролью, — тоже.
 */
export const wouldAccept = (describe: ObjectDescribe, record: Values, changes: Values): boolean =>
  meansAccepted(describe, record, changes) && { ...record, ...changes }.is_primary !== false;

/** Правка статуса или признака «основная», после которой статус говорит «принята», а квота ещё не принята. */
export function meansAccepted(describe: ObjectDescribe, record: Values, changes: Values): boolean {
  if (describe.name !== QUOTE_OBJECT || record.accepted_date != null) return false;
  const after = { ...record, ...changes };
  return (after.status !== record.status || after.is_primary !== record.is_primary) && accepts(describe, after.status);
}

/** Статус говорит «принята», а квота не принята. */
export const looksAccepted = (describe: ObjectDescribe, record: Values): boolean =>
  describe.name === QUOTE_OBJECT && record.accepted_date === null && accepts(describe, record.status);

export const acceptQuestion = (count: number): string =>
  t(
    '{count, plural, one {Accept this quote? Its lines become subscriptions and an order, and the quote closes for changes. This cannot be undone.} other {Accept # quotes? Their lines become subscriptions and orders, and the quotes close for changes. This cannot be undone.}}',
    { count },
  );

/** То же о действии, которое принимает квоты попутно: импорте файла, решении согласующего. */
export const alsoAccepts = (dates: readonly unknown[], today: string): string =>
  t(
    '{count, plural, one {This also accepts a quote: its lines become subscriptions and an order, and it closes for changes. This cannot be undone.} other {This also accepts # quotes: their lines become subscriptions and orders, and they close for changes. This cannot be undone.}}',
    { count: dates.length },
  ) + startsText(dates, today);

/**
 * С какого дня пойдут новые подписки квоты — к вопросу о принятии. `date` — Effective Date: `undefined` — роли закрыта, пусто — день
 * принятия; `today` — сегодня у пользователя.
 */
export function startText(date: unknown, today: string): string {
  if (date === undefined) return '';
  if (typeof date !== 'string' || date === '' || date === today) return ` ${t('Any new subscription without a date of its own starts today.')}`;
  return ` ${t(
    date < today
      ? 'Any new subscription without a date of its own starts on {date}, which is in the past: it is invoiced from that day.'
      : 'Any new subscription without a date of its own starts on {date}.',
    { date: formatDate(date) },
  )}`;
}

/** То же о нескольких квотах списка: говорит только о тех, у кого день уже прошёл. */
export function startsText(dates: readonly unknown[], today: string): string {
  if (dates.length === 1) return startText(dates[0], today);
  const past = dates.filter((date) => typeof date === 'string' && date !== '' && date < today).length;
  return past === 0
    ? ''
    : ` ${t(
        '{count, plural, one {The Effective Date of # of them is in the past: any new subscription without a date of its own is invoiced from that day.} other {The Effective Date of # of them is in the past: any new subscription without a date of its own is invoiced from that day.}}',
        { count: past },
      )}`;
}

/** Почему ничего не создано и что сделать. */
export const notAcceptedText = (record: Values): string =>
  t(record.is_primary === false
    ? 'This quote is not accepted yet: it is not the primary quote of its opportunity, so no subscriptions or order were created. If it has lines, making it primary accepts it.'
    : 'This quote is not accepted yet: no subscriptions or order were created. Check that it has lines, then save another status and set this one again.');

export const leftUnaccepted = (count: number): string =>
  t('{count, plural, one {# quote is not accepted: it is not primary or has no lines} other {# quotes are not accepted: they are not primary or have no lines}}', { count });
