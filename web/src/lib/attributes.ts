// Атрибуты продуктов: чистая логика, без React и без сети (docs/attributes.md).

import type { AttributeSettings, ProductAttribute } from '../api';
import { numberText } from './numbers';

/**
 * Значения атрибутов в редакторе: набранное — текстом, число с сервера остаётся числом; флажок — «true», «false» или пусто,
 * если не выбран.
 */
export type AttributeDraft = Record<string, string | number>;

/** Значение, как его правят в поле. */
export const attributeText = (value: unknown): string => (value === null || value === undefined ? '' : String(value));

/** Значение для показа: число — на языке пользователя, а текст «1.10» — не число. */
export const shownAttribute = (value: unknown): string => (typeof value === 'number' ? numberText(value) : attributeText(value));

export function attributeDraft(values: unknown): AttributeDraft {
  if (typeof values !== 'object' || values === null) return {};
  return Object.fromEntries(Object.entries(values).map(([code, value]) => [code, typeof value === 'number' ? value : attributeText(value)]));
}

/** Одно ли это значение. «2,50» и 2.5 — одно, если атрибут числовой; тексты «1.10» и «1.1» — разные. */
export function sameAttribute(a: unknown, b: unknown): boolean {
  const [x, y] = [attributeText(a).trim(), attributeText(b).trim()];
  if (x === y) return true;
  if (x === '' || y === '' || (typeof a !== 'number' && typeof b !== 'number')) return false;
  return Number(x.replace(',', '.')) === Number(y.replace(',', '.'));
}

/**
 * Что изменил пользователь; убранное значение — `null`. У новой строки (`loaded` нет) — всё, чего он касался: пустое там
 * значит «без умолчания».
 */
export function attributeChanges(draft: AttributeDraft, loaded?: AttributeDraft): Record<string, string | null> {
  return Object.fromEntries(
    Object.entries(draft)
      .filter(([code, value]) => !loaded || !sameAttribute(value, loaded[code]))
      .map(([code, value]) => [code, attributeText(value).trim() || null]),
  );
}

/** Правки `mine`, сделанные поверх `old`, — на нынешние значения. */
export function rebaseAttributes(mine: AttributeDraft, old: AttributeDraft, fresh: AttributeDraft): AttributeDraft {
  const changed = Object.entries(mine).filter(([code, value]) => !sameAttribute(value, old[code]));
  return { ...fresh, ...Object.fromEntries(changed) };
}

/** Значения атрибутов одной строкой: «ram: 32; color: Blue»; у исключений продукта — только коды. */
export function attributesText(values: unknown): string {
  if (typeof values !== 'object' || values === null) return '';
  return Object.entries(values)
    .map(([code, value]) => (typeof value === 'object' ? code : `${code}: ${shownAttribute(value)}`))
    .join('; ');
}

// --- Исключения продукта -----------------------------------------------------

export const settingsOf = (attribute: ProductAttribute): AttributeSettings => ({
  values: attribute.values,
  default: attribute.default,
  required: attribute.required,
  read_only: attribute.read_only,
  hidden: attribute.hidden,
});

/** Только то, чем продукт отличается от своего класса. */
export function attributeOverrides(
  attributes: readonly ProductAttribute[],
  settings: Record<string, AttributeSettings>,
): Record<string, Partial<AttributeSettings>> {
  const overrides: Record<string, Partial<AttributeSettings>> = {};
  for (const { code, class: own } of attributes) {
    const now = settings[code];
    if (!now) continue;
    const changed: Partial<AttributeSettings> = {};
    if (now.values && own.values && now.values.length < own.values.length) changed.values = now.values;
    if (!sameAttribute(now.default, own.default)) {
      changed.default = attributeText(now.default).trim() === '' ? null : now.default;
    }
    for (const key of ['required', 'read_only', 'hidden'] as const) {
      if (now[key] !== own[key]) changed[key] = now[key];
    }
    if (Object.keys(changed).length > 0) overrides[code] = changed;
  }
  return overrides;
}
