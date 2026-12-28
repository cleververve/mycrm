// Подписки на клиенте (MC-32, docs/subscriptions.md).

import type { RecordData, SubscriptionQuoteRequest } from '../api';
import { formatDate } from './fields';
import { t } from './i18n';
import { amount, quantityText } from './quoteLines';

export const SUBSCRIPTION_OBJECT = 'subscription';
export const ACCOUNT_OBJECT = 'account';

export type SubscriptionAction = SubscriptionQuoteRequest['kind'];

export const ACTIONS: { value: SubscriptionAction; label: string; hint: string; start: string }[] = [
  {
    value: 'change',
    label: t('Change', {}, 'verb'),
    hint: t('The quote starts with the subscriptions as they are: change the quantities and discounts in it.'),
    start: t('Empty: today, or the day the last change takes effect if it is later.'),
  },
  {
    value: 'renew',
    label: t('Renew'),
    hint: t('The same quantity for the same term, at the prices of today.'),
    start: t('Empty: the day after each subscription ends.'),
  },
  {
    value: 'cancel',
    label: t('Cancel', {}, 'subscription'),
    hint: t('What was paid for the rest of the term is given back.'),
    start: t('Empty: today, or the day the last change takes effect if it is later.'),
  },
];

/** Сегодня по часам пользователя: `YYYY-MM-DD`. */
export function today(now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

export const hasEnded = (row: RecordData, day: string): boolean => typeof row.end_date === 'string' && row.end_date < day;

/**
 * Принятое изменение ещё не вступило: чем подписка станет и с какого дня. `null` — сегодня она уже такая. Поля, закрытые
 * пользователю, в записи не приходят: о них ничего не сказано.
 */
export function laterText(row: RecordData, day: string): string | null {
  if (typeof row.changed_on !== 'string' || row.changed_on <= day) return null;
  const differ = (field: string) => row[field] != null && row[`${field}_today`] != null && Number(row[field]) !== Number(row[`${field}_today`]);
  const date = formatDate(row.changed_on);
  const said: string[] = [];
  if (differ('quantity'))
    said.push(t('Quantity: {today} today, {later} from {date}.', { today: quantityText(row.quantity_today), later: quantityText(row.quantity), date }));
  // Цена отменённой никому не нужна.
  if (differ('unit_price') && row.status !== 'Cancelled')
    said.push(t('Net price: {today} today, {later} from {date}.', { today: amount(row.unit_price_today, row.currency), later: amount(row.unit_price, row.currency), date }));
  return said.length > 0 ? said.join(' ') : null;
}

/** Почему подписку не выбрать для этого действия; `null` — можно. Сервер отказал бы всей квоте. */
export function unavailable(row: RecordData, action: SubscriptionAction, renewed: ReadonlySet<string>, day: string): string | null {
  if (action !== 'renew') return hasEnded(row, day) ? t('Ended: renew it instead') : null;
  if (row.selling_model === 'Evergreen') return t('Has no end and needs no renewal');
  return renewed.has(row.id) ? t('Already renewed') : null;
}

/** Где менять подписки клиента; `subscription` — сразу отмеченная. */
export function subscriptionsUrl(account: string, subscription?: string): string {
  return `/o/${ACCOUNT_OBJECT}/${account}/subscriptions${subscription ? `?subscription=${subscription}` : ''}`;
}
