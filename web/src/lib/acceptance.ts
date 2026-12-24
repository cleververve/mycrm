import type { ObjectDescribe } from '../api';
import { QUOTE_OBJECT } from './quoteLines';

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
  count === 1
    ? 'Accept this quote? Its lines become subscriptions and an order, and the quote closes for changes. This cannot be undone.'
    : `Accept ${count} quotes? Their lines become subscriptions and orders, and the quotes close for changes. This cannot be undone.`;

/** Почему ничего не создано и что сделать. */
export const notAcceptedText = (record: Values): string =>
  record.is_primary === false
    ? 'This quote is not accepted yet: it is not the primary quote of its opportunity, so no subscriptions or order were created. If it has lines, making it primary accepts it.'
    : 'This quote is not accepted yet: no subscriptions or order were created. Check that it has lines, then save another status and set this one again.';

export const leftUnaccepted = (count: number): string =>
  count === 1
    ? '1 quote is not accepted: it is not primary or has no lines'
    : `${count} quotes are not accepted: they are not primary or have no lines`;
