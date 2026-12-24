// Использование: условия в квоте и расход подписок (docs/usage.md). Чистая логика.

import type { LineUsage, UsageTerms } from '../api';
import { money, type UsageField } from './quoteLines';

export const USAGE_RECORD_OBJECT = 'usage_record';

/** Количество с разделителями тысяч, без лишних нулей. */
export const amountOf = (value: unknown): string => Number(value).toLocaleString('en-US', { maximumFractionDigits: 4 });

/** Цена единицы: бывает мельче цента. */
export const unitPrice = (value: number): string => (Math.round(value * 100) / 100 === value ? money(value) : value.toLocaleString('en-US', { maximumFractionDigits: 6 }));

/** Ступени словами: «0.10, above 10,000 — 0.08». */
export function tiersText(terms: UsageTerms): string {
  const steps = (terms.tiers ?? []).map((t) => (t.above === 0 ? unitPrice(t.price) : `above ${amountOf(t.above)} — ${unitPrice(t.price)}`)).join(', ');
  return terms.tiering === 'Volume' ? `${steps} (one price for all units)` : steps;
}

interface TermField {
  field: UsageField;
  label: string;
  offered: string;
}

/** Поля условий строки и что предлагает прайс-лист или нынешняя подписка. */
export function termFields(usage: LineUsage, model: unknown): TermField[] {
  const { offered, unit } = usage;
  const plain = (value: number | undefined, none: string) => (value === undefined ? none : amountOf(value));
  if (model === 'One-time') {
    return [
      { field: 'included_usage', label: `Prepaid${unit ? `, ${unit}` : ''}`, offered: plain(offered.included, 'nothing') },
      { field: 'usage_months', label: 'Valid for months', offered: plain(offered.months, 'no limit') },
    ];
  }
  const every = (usage.terms.period ?? '').toLowerCase();
  return [
    { field: 'included_usage', label: `Included per ${every}, each`, offered: plain(offered.included, 'nothing') },
    { field: 'usage_price', label: 'Price above the included', offered: offered.tiers ? tiersText(offered) : offered.price === undefined ? 'no charge' : unitPrice(offered.price) },
    { field: 'usage_minimum', label: `Minimum per ${every}`, offered: offered.minimum === undefined ? 'none' : money(offered.minimum) },
    { field: 'usage_rollover', label: 'Unused kept for periods', offered: plain(offered.rollover, 'not kept') },
  ];
}
