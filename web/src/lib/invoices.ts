// Счета на клиенте (MC-50, docs/billing.md).

import type { RecordData, ReminderStep } from '../api';
import { formatDate } from './fields';
import { t } from './i18n';

export const INVOICE_OBJECT = 'invoice';
export const INVOICE_LINE_OBJECT = 'invoice_line';
export const PAYMENT_OBJECT = 'payment';

/** Что выставлено и ещё не отправлено (docs/invoice-email.md). */
export const UNSENT_PATH = '/unsent';
/** Карточка счёта с открытой формой письма. */
export const EMAIL_HASH = '#email';
export const letterPath = (invoice: string): string => `/o/${INVOICE_OBJECT}/${invoice}${EMAIL_HASH}`;

/** Кто просрочил оплату; дальше — id клиента, которому напомнить (docs/reminders.md). */
export const OVERDUE_PATH = '/overdue';
export const reminderPath = (account: string): string => `${OVERDUE_PATH}/${account}`;

/** Столько счетов сервер берёт в одно напоминание. */
export const REMINDER_INVOICES = 20;

/** Названия ступеней напоминания: первая — вежливая, последняя — самая твёрдая. */
export const reminderSteps = (): [string, string, string] => [t('First reminder'), t('Second reminder'), t('Final reminder')];

/** Какое напоминание следующее и когда ему срок. */
export function reminderDue(step: ReminderStep | null, day: string | null, isDue: boolean): string {
  if (step === null || day === null) return t('Final reminder sent');
  const params = { step: reminderSteps()[step - 1]!, date: formatDate(day) };
  return isDue ? t('{step}: due since {date}', params) : t('{step}: due on {date}', params);
}

/** Адрес клиента теперь другой, чем показан в строке: `prepare` обеих очередей писем. */
export const isMoved = (draft: string | null, shown: string | null): boolean => (draft ?? '').trim() !== (shown ?? '').trim();

export const isDraft = (invoice: RecordData): boolean => invoice.status === 'Draft';
export const isCreditNote = (invoice: RecordData): boolean => invoice.kind === 'Credit note';

/** Сколько по счёту ещё должны; у кредит-ноты — сколько ещё должны клиенту (меньше нуля). */
export const openBalance = (invoice: RecordData): number => (isDraft(invoice) ? 0 : Number(invoice.balance ?? 0));

/** Сегодня по часам пользователя, как его ждёт поле даты. */
export function localToday(now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}
