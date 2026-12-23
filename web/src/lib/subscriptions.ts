// Подписки на клиенте (MC-32, docs/subscriptions.md).

import type { SubscriptionQuoteRequest } from '../api';

export const SUBSCRIPTION_OBJECT = 'subscription';
export const ACCOUNT_OBJECT = 'account';

export type SubscriptionAction = SubscriptionQuoteRequest['kind'];

export const ACTIONS: { value: SubscriptionAction; label: string; hint: string }[] = [
  { value: 'change', label: 'Change', hint: 'The quote starts with the subscriptions as they are: change the quantities and discounts in it.' },
  { value: 'renew', label: 'Renew', hint: 'The same quantity for the same term, at the prices of today.' },
  { value: 'cancel', label: 'Cancel', hint: 'What was paid for the rest of the term is given back.' },
];

/** Сегодня по часам пользователя: `YYYY-MM-DD`. */
export function today(now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

/** Где менять подписки клиента; `subscription` — сразу отмеченная. */
export function subscriptionsUrl(account: string, subscription?: string): string {
  return `/o/${ACCOUNT_OBJECT}/${account}/subscriptions${subscription ? `?subscription=${subscription}` : ''}`;
}
