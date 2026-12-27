// Правила цены (MC-31, docs/price-rules.md): поля для условий и колонок таблицы, черновик правила,
// таблица в CSV и описание правила словами.

import type {
  CountCondition,
  FieldMeta,
  FieldType,
  ObjectDescribe,
  ObjectInfo,
  PriceEffect,
  PriceRow,
  PriceRule,
  PriceRuleInput,
  PriceTable,
  PriceValue,
} from '../api';
import { detectDelimiter, escapeFormula, parseCsv, toCsv } from './csv';
import { availableListFields } from './fields';
import { conditionsKey, filterOperators, filterRecordIds, type OperatorsOf } from './filters';
import { t } from './i18n';
import { numberText } from './numbers';
import { relatedFields, relatedObjects } from './relatedFields';

export const LINE_OBJECT = 'quote_line';
export const QUOTE_OBJECT = 'quote';
/** Колонок в таблице не больше. */
export const MAX_KEYS = 4;
/** Квот в одной примерке. */
export const MAX_TRIED = 20;
export const NEW_PRICE_RULE = 'new';

export const EFFECTS: { value: PriceEffect; label: string; unit: string; of: (value: string) => string }[] = [
  { value: 'discount_percent', label: t('Discount, %'), unit: t('% off'), of: (value) => t('{value}% off', { value }) },
  { value: 'discount_amount', label: t('Discount per unit'), unit: t('off per unit'), of: (value) => t('{value} off per unit', { value }) },
  { value: 'markup_percent', label: t('Markup, %'), unit: t('% on top'), of: (value) => t('{value}% on top', { value }) },
  { value: 'markup_amount', label: t('Markup per unit'), unit: t('on top per unit'), of: (value) => t('{value} on top per unit', { value }) },
  { value: 'price', label: t('Set the price'), unit: t('per unit'), of: (value) => t('{value} per unit', { value }) },
];

export const MEASURES: { value: PriceTable['measure']; label: string; from: string }[] = [
  { value: 'quantity', label: t('Quantity'), from: t('Quantity from') },
  { value: 'amount', label: t('Amount at list price'), from: t('Amount at list price from') },
  { value: 'months', label: t('Term in months'), from: t('Term in months from') },
];

export const SCOPES: { value: PriceTable['scope']; label: string }[] = [
  { value: 'line', label: t('of the line') },
  { value: 'product', label: t('of the product in the whole quote') },
  { value: 'matching', label: t('of all lines that meet the conditions') },
];

/** Цена, которую ставит сам расчёт: читать её правило не может. */
const OUTCOME = new Set([
  'unit_price',
  'total_price',
  'net_discount',
  'list_amount',
  'net_amount',
  'total_cost',
  'margin',
  'margin_percent',
  'cost_missing',
  'price_error',
  'problem_count',
  'quote_id.total',
  'quote_id.discount_given',
  'quote_id.discount_error',
  'quote_group_id.total',
  'quote_group_id.discount_given',
  'quote_group_id.discount_error',
  'quote_id.average_discount',
  'quote_id.margin',
  'quote_id.margin_percent',
  'quote_id.opportunity_id.amount',
]);

/** Объекты, чьи поля доступны правилу: за ссылками строки и за ссылками её квоты. */
export function pricedObjects(line: ObjectDescribe, quote: ObjectDescribe | null, objects: ObjectInfo[]): string[] {
  return [...new Set([...relatedObjects(line, objects), ...(quote ? relatedObjects(quote, objects) : [])])];
}

/** Поля для условий: строка, записи за её ссылками и за ссылками квоты — «Quote › Account › Industry». */
export function priceFields(line: ObjectDescribe, objects: ObjectInfo[], describes: ObjectDescribe[]): FieldMeta[] {
  const quote = describes.find((d) => d.name === QUOTE_OBJECT);
  const link = line.fields.find((f) => f.references === QUOTE_OBJECT);
  const far =
    quote && link
      ? relatedFields(quote, objects, describes).map((f) => ({
          ...f,
          name: `${link.name}.${f.name}`,
          label: `${link.label} › ${f.label}`,
        }))
      : [];
  return [...availableListFields(line), ...relatedFields(line, objects, describes), ...far].filter(
    (f) => !OUTCOME.has(f.name),
  );
}

/** Операции условий — как в фильтре списка, кроме «это я»: цена не зависит от того, кто её считает. */
export const priceOperators: OperatorsOf = (field) => filterOperators(field).filter((o) => o.op !== 'me');

const KEY_TYPES = new Set<FieldType>([
  'text',
  'picklist',
  'checkbox',
  'integer',
  'decimal',
  'date',
  'autonumber',
  'lookup',
  'masterdetail',
]);

/** Поля, которые могут быть колонкой таблицы. */
export function keyFields(fields: FieldMeta[]): FieldMeta[] {
  return fields.filter((f) => KEY_TYPES.has(f.type));
}

export function newPriceRule(): PriceRuleInput {
  return {
    label: '',
    active: false,
    valid_from: null,
    valid_to: null,
    condition: { conditions: [] },
    counts: [],
    effect: 'discount_percent',
    base: 'current',
    value: { kind: 'number', value: '' },
    best_of: null,
    last: false,
    set: null,
  };
}

/** Черновик по сохранённому правилу; закрытое (`locked`) не правят. */
export function toDraft(rule: PriceRule): PriceRuleInput {
  return {
    label: rule.label,
    active: rule.active,
    valid_from: rule.valid_from,
    valid_to: rule.valid_to,
    condition: rule.condition ?? { conditions: [] },
    counts: rule.counts ?? [],
    effect: rule.effect,
    base: rule.base,
    value: rule.value ?? { kind: 'number', value: '' },
    best_of: rule.best_of,
    last: rule.last,
    set: rule.set,
  };
}

export function newTable(): PriceTable {
  return { kind: 'table', keys: [], measure: 'quantity', scope: 'line', tiers: 'whole' };
}

/** Настройки таблицы, которые сервер примет вместе: срок — у каждой строки свой, делится только количество. */
export function withTable(table: PriceTable, change: Partial<PriceTable>): PriceTable {
  const next = { ...table, ...change };
  return {
    ...next,
    scope: next.measure === 'months' ? 'line' : next.scope,
    tiers: next.measure === 'quantity' ? next.tiers : 'whole',
  };
}

/** Процент считают от цены, а суммы и готовая цена от неё не зависят. */
export function usesBase(effect: PriceEffect): boolean {
  return effect === 'discount_percent' || effect === 'markup_percent';
}

export function valueKey(value: PriceValue): string {
  switch (value.kind) {
    case 'number':
      return JSON.stringify(['number', String(value.value).trim()]);
    case 'formula':
      return JSON.stringify(['formula', value.expression]);
    case 'table':
      return JSON.stringify(['table', value.keys, value.measure, value.scope, value.tiers]);
  }
}

export function isPriceRuleChanged(draft: PriceRuleInput, saved: PriceRuleInput): boolean {
  const text = (value: string | null) => value?.trim() ?? '';
  return (
    text(draft.label) !== text(saved.label) ||
    draft.active !== saved.active ||
    text(draft.valid_from) !== text(saved.valid_from) ||
    text(draft.valid_to) !== text(saved.valid_to) ||
    draft.effect !== saved.effect ||
    draft.base !== saved.base ||
    text(draft.best_of) !== text(saved.best_of) ||
    text(draft.set) !== text(saved.set) ||
    draft.last !== saved.last ||
    valueKey(draft.value) !== valueKey(saved.value) ||
    conditionsKey(draft.condition) !== conditionsKey(saved.condition) ||
    countsKey(draft.counts ?? []) !== countsKey(saved.counts ?? [])
  );
}

/** Условия о составе одной строкой: по ней видно, что их поменяли. */
export function countsKey(counts: readonly CountCondition[]): string {
  return JSON.stringify(
    counts.map((c) => [c.within, conditionsKey(c.condition), c.sum || null, c.op, typeof c.value === 'object' ? [c.value.field] : String(c.value).trim()]),
  );
}

/** Число, как его поймёт сервер. */
export const plainNumber = (value: string): string => value.trim().replace(',', '.');

export const sentCounts = (counts: readonly CountCondition[]): CountCondition[] =>
  counts.map((c) => (typeof c.value === 'string' ? { ...c, value: plainNumber(c.value) } : c));

/** Записи, выбранные в условиях о составе: их имена покажет редактор. */
export function countRecordIds(counts: readonly CountCondition[], fields: FieldMeta[]): string[] {
  return counts.flatMap((count) => filterRecordIds(count.condition, fields));
}

/** Что делает правило, одной фразой: «10% off», «table: % off». */
export function describePrice(rule: Pick<PriceRule, 'effect' | 'value' | 'row_count'>): string {
  const effect = EFFECTS.find((e) => e.value === rule.effect);
  const unit = effect?.unit ?? rule.effect;
  const { value } = rule;
  if (value === null) return unit;
  if (value.kind === 'number') return effect ? effect.of(numberText(value.value)) : `${numberText(value.value)} ${unit}`;
  if (value.kind === 'formula') return t('Formula: {unit}', { unit });
  return t('Table of {count, plural, one {# row} other {# rows}}: {unit}', { count: rule.row_count, unit });
}

/** Когда правило действует: «from 2027-01-01 to 2027-03-31»; без сроков — пусто. */
export function describeDates(rule: Pick<PriceRule, 'valid_from' | 'valid_to'>): string {
  const { valid_from: from, valid_to: to } = rule;
  if (from && to) return t('from {from} to {to}', { from, to });
  if (from) return t('from {from}', { from });
  return to ? t('to {to}', { to }) : '';
}

/** Список, в котором элемент `index` сдвинут на `delta`. */
export function moved<T>(list: readonly T[], index: number, delta: number): T[] {
  const next = [...list];
  const [item] = next.splice(index, 1);
  if (item !== undefined) next.splice(index + delta, 0, item);
  return next;
}

/** Строки таблицы под другой набор колонок: знакомая колонка сохраняет значения, новая — «любое». */
export function withKeys(rows: PriceRow[], from: string[], to: string[]): PriceRow[] {
  return rows.map((row) => ({ ...row, keys: to.map((key) => row.keys[from.indexOf(key)] ?? '') }));
}

export function isBlankRow(row: PriceRow): boolean {
  return [...row.keys, row.from, row.value].every((cell) => cell.trim() === '');
}

/** Строки к отправке: незаполненные не считаются. */
export function sentRows(rows: PriceRow[]): PriceRow[] {
  return rows.filter((row) => !isBlankRow(row));
}

/** Ключ, как его видит человек: имя записи вместо Id. */
export function keyText(key: string, names: Record<string, string>): string {
  return names[key] ?? key;
}

/** Колонки таблицы после ключей; у таблицы совместимости их нет. */
export type RowColumn = 'from' | 'value';
const PRICE_COLUMNS: readonly RowColumn[] = ['from', 'value'];

/** Таблица файлом. У записей `byId` вместо имени стоит Id: по имени обратно нашлась бы другая. */
export function rowsToCsv(
  keys: string[], rows: PriceRow[], names: Record<string, string>, byId: string[], columns: readonly RowColumn[] = PRICE_COLUMNS,
): string {
  const ambiguous = new Set(byId);
  const cell = (key: string) => escapeFormula(ambiguous.has(key) ? key : keyText(key, names));
  return toCsv([
    [...keys, ...columns],
    ...rows.map((row) => [...row.keys.map(cell), ...columns.map((column) => escapeFormula(row[column]))]),
  ]);
}

/**
 * Таблица из файла: колонки — по имени поля или его подписи, `from` и `value`; порядок любой, `from` можно не
 * давать. `numeric` — значения числовые: дробную часть таблицы пишут и через запятую. Ошибка — исключением с текстом для пользователя.
 */
export function rowsFromCsv(
  text: string, keys: string[], fields: FieldMeta[], extras: readonly RowColumn[] = PRICE_COLUMNS, numeric = true,
): PriceRow[] {
  const delimiter = detectDelimiter(text);
  const [header = [], ...records] = parseCsv(text, delimiter);
  const plain = (cell: string) => cell.trim().toLowerCase();
  const find = (...names: string[]) => header.findIndex((cell) => names.some((name) => plain(cell) === plain(name)));
  const labelOf = (key: string) => fields.find((f) => f.name === key)?.label ?? key;
  const columns = keys.map((key) => find(key, labelOf(key)));
  const from = extras.includes('from') ? find('from') : -1;
  const value = extras.includes('value') ? find('value') : -1;
  const missing = [...keys.filter((_, i) => columns[i] === -1), ...(extras.includes('value') && value === -1 ? ['value'] : [])];
  if (missing.length > 0) throw new Error(t('The file has no column {columns}.', { columns: missing.map((name) => `"${name}"`).join(', ') }));
  const known = new Set([...columns, from, value]);
  const extra = header.filter((cell, i) => !known.has(i) && cell.trim() !== '');
  // Лишняя колонка — скорее всего ключ, которого у правила нет: без него строки значили бы другое.
  if (extra.length > 0) throw new Error(t('The table has no column {columns}.', { columns: extra.map((name) => `"${name.trim()}"`).join(', ') }));
  const number = (cell: string) => (delimiter === ',' ? cell : cell.replace(/^(\d+),(\d+)$/, '$1.$2'));
  const read = (record: string[], index: number) => (index === -1 ? '' : (record[index] ?? '').trim().replace(/^'(?=[=+\-@])/, ''));
  return records
    .map((record) => ({
      keys: columns.map((index) => read(record, index)),
      from: number(read(record, from)),
      value: numeric ? number(read(record, value)) : read(record, value),
    }))
    .filter((row) => !isBlankRow(row));
}
