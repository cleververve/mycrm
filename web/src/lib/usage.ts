// Использование: условия в квоте и расход подписок (docs/usage.md). Чистая логика.

import type { LineUsage, UsageTerms } from '../api';
import { inSentence, locale, t } from './i18n';
import { amount, termName, type UsageField } from './quoteLines';

export const USAGE_RECORD_OBJECT = 'usage_record';

/** Количество с разделителями тысяч, без лишних нулей. */
export const amountOf = (value: unknown): string => Number(value).toLocaleString(locale(), { maximumFractionDigits: 4 });

/** Цена единицы: бывает мельче цента. */
export const unitPrice = (value: number, currency: unknown): string =>
  Math.round(value * 100) / 100 === value ? amount(value, currency) : value.toLocaleString(locale(), { maximumFractionDigits: 6 });

/** Ступени словами: «0.10, above 10,000 — 0.08». */
export function tiersText(terms: UsageTerms, currency: unknown): string {
  const steps = (terms.tiers ?? [])
    .map((tier) => (tier.above === 0 ? unitPrice(tier.price, currency) : t('above {from} — {price}', { from: amountOf(tier.above), price: unitPrice(tier.price, currency) })))
    .join(', ');
  return terms.tiering === 'Volume' ? t('{steps} (one price for all units)', { steps }) : steps;
}

interface TermField {
  field: UsageField;
  label: string;
  offered: string;
}

/** Поля условий строки и что предлагает прайс-лист или нынешняя подписка. */
export function termFields(usage: LineUsage, model: unknown, currency: unknown): TermField[] {
  const { offered, unit } = usage;
  const plain = (value: number | undefined, none: string) => (value === undefined ? none : amountOf(value));
  if (model === 'One-time') {
    return [
      { field: 'included_usage', label: unit ? t('Prepaid, {unit}', { unit }) : t('Prepaid'), offered: plain(offered.included, t('nothing')) },
      { field: 'usage_months', label: t('Valid for months'), offered: plain(offered.months, t('no limit')) },
    ];
  }
  const every = inSentence(termName(usage.terms.period ?? ''));
  return [
    { field: 'included_usage', label: t('Included per {period}, each', { period: every }), offered: plain(offered.included, t('nothing')) },
    { field: 'usage_price', label: t('Price above the included'), offered: offered.tiers ? tiersText(offered, currency) : offered.price === undefined ? t('no charge') : unitPrice(offered.price, currency) },
    { field: 'usage_minimum', label: t('Minimum per {period}', { period: every }), offered: offered.minimum === undefined ? t('none') : amount(offered.minimum, currency) },
    { field: 'usage_rollover', label: t('Unused kept for periods'), offered: plain(offered.rollover, t('not kept')) },
  ];
}
