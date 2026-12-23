// Подписки на клиенте (MC-32, docs/subscriptions.md).

import type { RecordData, SubscriptionQuoteRequest } from '../api';

export const SUBSCRIPTION_OBJECT = 'subscription';
export const ACCOUNT_OBJECT = 'account';

export type SubscriptionAction = SubscriptionQuoteRequest['kind'];

export const ACTIONS: { value: SubscriptionAction; label: string; hint: string; start: string }[] = [
  {
    value: 'change',
    label: 'Change',
    hint: 'The quote starts with the subscriptions as they are: change the quantities and discounts in it.',
    start: 'Empty: today, or the day the last change takes effect if it is later.',
  },
  {
    value: 'renew',
    label: 'Renew',
    hint: 'The same quantity for the same term, at the prices of today.',
    start: 'Empty: the day after each subscription ends.',
  },
  {
    value: 'cancel',
    label: 'Cancel',
    hint: 'What was paid for the rest of the term is given back.',
    start: 'Empty: today, or the day the last change takes effect if it is later.',
  },
];

/** Сегодня по часам пользователя: `YYYY-MM-DD`. */
export function today(now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

export const hasEnded = (row: RecordData, day: string): boolean => typeof row.end_date === 'string' && row.end_date < day;

/** Почему подписку не выбрать для этого действия; `null` — можно. Сервер отказал бы всей квоте. */
export function unavailable(row: RecordData, action: SubscriptionAction, renewed: ReadonlySet<string>, day: string): string | null {
  if (action !== 'renew') return hasEnded(row, day) ? 'Ended: renew it instead' : null;
  if (row.selling_model === 'Evergreen') return 'Has no end and needs no renewal';
  return renewed.has(row.id) ? 'Already renewed' : null;
}

/** Где менять подписки клиента; `subscription` — сразу отмеченная. */
export function subscriptionsUrl(account: string, subscription?: string): string {
  return `/o/${ACCOUNT_OBJECT}/${account}/subscriptions${subscription ? `?subscription=${subscription}` : ''}`;
}
