// Подписки на клиенте (MC-32, docs/subscriptions.md).

import type { RecordData, SubscriptionChange, SubscriptionQuoteRequest } from '../api';
import { formatDate } from './fields';
import { t } from './i18n';
import { amount, quantityText } from './quoteLines';
import { shiftDay } from './recycleBin';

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

/** Отменена, пусть и вперёд: ни менять, ни продлевать, ни отменять её больше нельзя. */
export const isCancelled = (row: RecordData): boolean => row.status === 'Cancelled';

/** Больше смен строка не перечисляет, а только считает. */
const LISTED = 3;

/** С какого дня какое значение. Подписка не действует — количество 0, а цены нет (`null`). */
interface Step {
  from: string;
  value: number | null;
  /** Срок просто кончился: это видно и по дате конца. */
  ends?: boolean;
}

/**
 * Чем поле станет после `day` — по истории подписки (`docs/subscriptions.md`). `null` — неизвестно: поле закрыто либо история
 * не сходится с тем, что CRM показывает на сегодня.
 */
function ahead(row: RecordData, changes: readonly SubscriptionChange[], field: 'quantity' | 'unit_price', day: string): { now: number | null; later: Step[] } | null {
  const shown = row[`${field}_today`];
  if (shown === undefined || changes.some((change) => change[field] === null)) return null;
  const none = field === 'quantity' ? 0 : null;
  // Из версий одного дня верна последняя.
  const days = new Map([...changes].sort((a, b) => a.version - b.version).map((change) => [change.changed_on, change]));
  const steps: Step[] = [...days.values()].map((change) => ({
    from: change.changed_on,
    value: change.changed_on === row.cancelled_on ? none : Number(change[field]),
  }));
  if (typeof row.end_date === 'string') steps.push({ from: shiftDay(row.end_date, 1), value: none, ends: true });
  steps.sort((a, b) => a.from.localeCompare(b.from));
  const now = steps.filter((step) => step.from <= day).at(-1)?.value ?? none;
  if ((shown === null ? null : Number(shown)) !== now) return null;
  let last = now;
  const later = steps.filter((step) => {
    if (step.from <= day || step.value === last) return false;
    last = step.value;
    return true;
  });
  return { now, later };
}

/**
 * Что изменится у подписки позже: «Quantity: 9 today, 7 from 3/1/2027.» — количество от начала до конца или отмены, а цена —
 * пока подписка действует. `null` — сказать нечего: впереди не больше чем конец срока.
 */
export function laterText(row: RecordData, changes: readonly SubscriptionChange[], day: string): string | null {
  const listed = (now: string | null, later: Step[], show: (value: number | null) => string) => {
    const parts = later.slice(0, LISTED).map((step) => t('{value} from {date}', { value: show(step.value), date: formatDate(step.from) }));
    const text = [...(now === null ? [] : [t('{value} today', { value: now })]), ...parts].join(', ');
    const more = later.length - LISTED;
    return more > 0 ? `${text} ${t('… and {count, plural, one {# more change} other {# more changes}}', { count: more })}` : text;
  };
  const said: string[] = [];
  const quantity = ahead(row, changes, 'quantity', day);
  if (quantity?.later.some((step) => !step.ends)) {
    said.push(t('Quantity: {list}.', { list: listed(quantityText(quantity.now), quantity.later, quantityText) }));
  }
  const price = ahead(row, changes, 'unit_price', day);
  if (price) {
    const show = (value: number | null) => amount(value, row.currency);
    const later = price.later.filter((step) => step.value !== null);
    // Ещё не началась: одна цена — это та же, что в поле.
    if (later.length > (price.now === null ? 1 : 0)) said.push(t('Net price: {list}.', { list: listed(price.now === null ? null : show(price.now), later, show) }));
  }
  return said.length > 0 ? said.join(' ') : null;
}

/** Сегодняшнее значение, когда оно не такое, как последнее принятое; `null` — такое же или поле закрыто. */
export function todayText(row: RecordData, field: 'quantity' | 'unit_price', show: (value: unknown) => string): string | null {
  const [last, now] = [row[field], row[`${field}_today`]];
  if (last == null || now == null || Number(last) === Number(now)) return null;
  return t('{value} today', { value: show(now) });
}

/** Почему подписку не выбрать для этого действия; `null` — можно. Сервер отказал бы всей квоте. */
export function unavailable(row: RecordData, action: SubscriptionAction, renewed: ReadonlySet<string>, day: string): string | null {
  if (isCancelled(row)) return t('Cancelled from {date}', { date: formatDate(row.cancelled_on) });
  if (action !== 'renew') return hasEnded(row, day) ? t('Ended: renew it instead') : null;
  if (row.selling_model === 'Evergreen') return t('Has no end and needs no renewal');
  return renewed.has(row.id) ? t('Already renewed') : null;
}

/** Где менять подписки клиента; `subscription` — сразу отмеченная. */
export function subscriptionsUrl(account: string, subscription?: string): string {
  return `/o/${ACCOUNT_OBJECT}/${account}/subscriptions${subscription ? `?subscription=${subscription}` : ''}`;
}
