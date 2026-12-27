// Счета на клиенте (MC-50, docs/billing.md).

import type { RecordData } from '../api';
import { t } from './i18n';

export const INVOICE_OBJECT = 'invoice';
export const INVOICE_LINE_OBJECT = 'invoice_line';
export const PAYMENT_OBJECT = 'payment';

/** Кто просрочил оплату; дальше — id клиента, которому напомнить (docs/reminders.md). */
export const OVERDUE_PATH = '/overdue';
export const reminderPath = (account: string): string => `${OVERDUE_PATH}/${account}`;

/** Названия ступеней напоминания: первая — вежливая, последняя — самая твёрдая. */
export const reminderSteps = (): [string, string, string] => [t('First reminder'), t('Second reminder'), t('Final reminder')];

export const isDraft = (invoice: RecordData): boolean => invoice.status === 'Draft';
export const isCreditNote = (invoice: RecordData): boolean => invoice.kind === 'Credit note';

/** Сколько по счёту ещё должны; у кредит-ноты — сколько ещё должны клиенту (меньше нуля). */
export const openBalance = (invoice: RecordData): number => (isDraft(invoice) ? 0 : Number(invoice.balance ?? 0));

/** Сегодня по часам пользователя, как его ждёт поле даты. */
export function localToday(now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}
