// Правила состава (MC-36, docs/config-rules.md): черновик правила и его описание словами.

import type {
  ConfigAction,
  ConfigRow,
  ConfigRule,
  ConfigRuleInput,
  ConfigSetValue,
  FieldMeta,
  NameMap,
  ObjectDescribe,
  ObjectInfo,
  PriceRow,
} from '../api';
import { availableListFields } from './fields';
import { conditionsKey, filterRecordIds } from './filters';
import { countRecordIds, countsKey, isBlankRow, plainNumber, priceFields, withKeys } from './priceRules';
import { relatedFields } from './relatedFields';

export const NEW_CONFIG_RULE = 'new';

type Kind = ConfigAction['kind'];

/** Действия; о квоте целиком — только те, у которых есть `quote`. */
export const ACTIONS: { value: Kind; label: string; quote: boolean }[] = [
  { value: 'require', label: 'Require a product', quote: true },
  { value: 'forbid', label: 'Forbid products', quote: true },
  { value: 'set', label: 'Set a value', quote: false },
  { value: 'limit', label: 'Limit the values of an attribute', quote: false },
  { value: 'hide', label: 'Hide an attribute', quote: false },
  { value: 'allow', label: 'Allow only listed combinations', quote: false },
  { value: 'message', label: 'Show a message', quote: true },
];

export const SOURCES: { value: ConfigSetValue['kind']; label: string }[] = [
  { value: 'value', label: 'One value' },
  { value: 'path', label: 'Another field' },
  { value: 'formula', label: 'A formula' },
  { value: 'table', label: 'A table' },
  { value: 'sum', label: 'A sum over lines' },
];

export function newAction(kind: Kind): ConfigAction {
  switch (kind) {
    case 'require':
      return { kind, product_id: '', quantity: '1', per: 'quote', place: 'quote', add: true, must: false };
    case 'forbid':
      return { kind, products: [], classes: [], remove: false };
    case 'limit':
      return { kind, attribute: '', values: [], except: false };
    case 'hide':
      return { kind, attribute: '' };
    case 'allow':
      return { kind, keys: [] };
    case 'set':
      return { kind, field: 'quantity', value: { kind: 'value', value: '' }, suggest: false };
    case 'message':
      return { kind, level: 'warning' };
  }
}

export function newSource(kind: ConfigSetValue['kind']): ConfigSetValue {
  switch (kind) {
    case 'value':
      return { kind, value: '' };
    case 'path':
      return { kind, path: '' };
    case 'formula':
      return { kind, expression: '' };
    case 'table':
      return { kind, keys: [] };
    case 'sum':
      return { kind, within: 'parts', condition: { conditions: [] }, field: 'quantity' };
  }
}

export function newConfigRule(): ConfigRuleInput {
  return {
    label: '',
    active: false,
    valid_from: null,
    valid_to: null,
    scope: 'line',
    condition: { conditions: [] },
    counts: [],
    action: newAction('require'),
    message: null,
  };
}

export function toConfigDraft(rule: ConfigRule): ConfigRuleInput {
  const { label, active, valid_from, valid_to, scope, condition, counts, action, message } = rule;
  return { label, active, valid_from, valid_to, scope, condition, counts, action, message };
}

/** Колонки таблицы действия; `null` — таблицы у него нет. */
export function tableKeys(action: ConfigAction): string[] | null {
  if (action.kind === 'allow') return action.keys;
  return action.kind === 'set' && action.value.kind === 'table' ? action.value.keys : null;
}

export function withTableKeys(action: ConfigAction, keys: string[]): ConfigAction {
  if (action.kind === 'allow') return { ...action, keys };
  return action.kind === 'set' && action.value.kind === 'table' ? { ...action, value: { kind: 'table', keys } } : action;
}

/** Таблица, пока правило правят: чьи в ней колонки и значения какого поля. */
interface RuleTable {
  keys: string[];
  field: string | null;
  rows: PriceRow[];
}
export type RuleTables = Partial<Record<'allow' | 'set', RuleTable>>;

/** У какого действия таблица своя. */
export const tableOf = (action: ConfigAction): keyof RuleTables | null =>
  action.kind === 'allow' ? 'allow' : action.kind === 'set' && action.value.kind === 'table' ? 'set' : null;

/**
 * Таблица действия под его нынешние колонки; `rows` — новые строки. Действию без таблицы чужая не мешает: она ждёт, пока к ней
 * вернутся.
 */
export function withActionTable(tables: RuleTables, action: ConfigAction, rows?: PriceRow[]): RuleTables {
  const kind = tableOf(action);
  const keys = tableKeys(action);
  if (kind === null || keys === null) return tables;
  const field = action.kind === 'set' ? action.field : null;
  if (rows) return { ...tables, [kind]: { keys, field, rows } };
  const now = tables[kind] ?? { keys, field, rows: [] };
  let next = now.rows;
  if (JSON.stringify(now.keys) !== JSON.stringify(keys)) next = withKeys(next, now.keys, keys);
  // Значения были о другом поле.
  if (now.field !== field) next = next.map((row) => ({ ...row, value: '' }));
  return { ...tables, [kind]: { keys, field, rows: next } };
}

/** Действие к отправке: дробную часть числа вводят и через запятую. */
export function sentAction(action: ConfigAction, fields: FieldMeta[]): ConfigAction {
  if (action.kind === 'require') return { ...action, quantity: plainNumber(action.quantity) };
  if (action.kind !== 'set' || action.value.kind !== 'value') return action;
  const type = fields.find((f) => f.name === action.field)?.type;
  return type === 'decimal' || type === 'integer' ? { ...action, value: { kind: 'value', value: plainNumber(action.value.value) } } : action;
}

/** Правило о строке становится правилом о квоте и обратно: условия были о полях другого объекта. */
export function withScope(rule: ConfigRuleInput, scope: ConfigRuleInput['scope']): ConfigRuleInput {
  if (scope === rule.scope) return rule;
  const { action } = rule;
  const kept = ACTIONS.find((a) => a.value === action.kind)?.quote === true ? action : newAction('require');
  return {
    ...rule,
    scope,
    condition: { conditions: [] },
    counts: rule.counts.map((count) => ({
      ...count,
      within: scope === 'quote' ? 'quote' : count.within,
      value: typeof count.value === 'object' ? '1' : count.value,
    })),
    action: scope === 'quote' && kept.kind === 'require' ? { ...kept, per: 'quote', place: 'quote' } : kept,
  };
}

const actionKey = (action: ConfigAction): string =>
  action.kind === 'set' && action.value.kind === 'sum'
    ? JSON.stringify([action.field, action.suggest, action.value.within, action.value.field || null, conditionsKey(action.value.condition)])
    : JSON.stringify(Object.entries(action).sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => (typeof value === 'string' ? value.trim() : value)));

export function isConfigRuleChanged(draft: ConfigRuleInput, saved: ConfigRuleInput): boolean {
  const text = (value: string | null) => value?.trim() ?? '';
  return (
    text(draft.label) !== text(saved.label) ||
    draft.active !== saved.active ||
    text(draft.valid_from) !== text(saved.valid_from) ||
    text(draft.valid_to) !== text(saved.valid_to) ||
    draft.scope !== saved.scope ||
    text(draft.message) !== text(saved.message) ||
    actionKey(draft.action) !== actionKey(saved.action) ||
    conditionsKey(draft.condition) !== conditionsKey(saved.condition) ||
    countsKey(draft.counts) !== countsKey(saved.counts)
  );
}

/** Поля, которые ставят сами правила: читать их правило не может. */
const OUTCOME = /(^|\.)(rule_error|problem_count|configuration_problems)$/;

/** Поля строк для условий, колонок и значений правила состава. */
export const lineFields = (line: ObjectDescribe, objects: ObjectInfo[], describes: ObjectDescribe[]): FieldMeta[] =>
  priceFields(line, objects, describes).filter((f) => !OUTCOME.test(f.name));

/** Поля квоты для правила о ней целиком. */
export const quoteFields = (quote: ObjectDescribe, objects: ObjectInfo[], describes: ObjectDescribe[]): FieldMeta[] =>
  [...availableListFields(quote), ...relatedFields(quote, objects, describes)].filter(
    (f) => !OUTCOME.test(f.name) && f.name !== 'total' && f.name !== 'opportunity_id.amount',
  );

/** Записи, выбранные в условиях правила. */
export function ruleRecordIds(rule: ConfigRule, own: FieldMeta[], lines: FieldMeta[]): string[] {
  const { action } = rule;
  return [
    ...filterRecordIds(rule.condition, own),
    ...countRecordIds(rule.counts, lines),
    ...(action.kind === 'set' && action.value.kind === 'sum' ? filterRecordIds(action.value.condition, lines) : []),
  ];
}

/** Имена из ответа о правиле — в виде, в каком их ждут поля выбора. */
export const ruleNames = (rule: ConfigRule): NameMap =>
  Object.fromEntries(Object.entries(rule.names).map(([id, name]) => [id, { object: 'product', name }]));

/** Строки таблицы в редакторе и обратно: порога «от» у правил состава нет. */
export const toTableRows = (rows: readonly ConfigRow[]): PriceRow[] => rows.map((row) => ({ keys: row.keys, from: '', value: row.value ?? '' }));

export const toConfigRows = (rows: readonly PriceRow[], valued: boolean): ConfigRow[] =>
  rows.filter((row) => !isBlankRow(row)).map((row) => ({ keys: row.keys, value: valued ? row.value : null }));

/** Что делает правило, одной фразой: «Adds 2 × Dock for each unit». */
export function describeAction(rule: Pick<ConfigRule, 'action' | 'names' | 'row_count'>): string {
  const { action, names } = rule;
  const table = `table of ${rule.row_count} ${rule.row_count === 1 ? 'row' : 'rows'}`;
  switch (action.kind) {
    case 'require': {
      const product = `${action.quantity} × ${names[action.product_id] ?? action.product_id}`;
      const each = action.place === 'bundle' ? ' to the bundle' : action.per === 'quote' ? '' : ` for each ${action.per}`;
      return `${action.add ? 'Adds' : action.must ? 'Requires' : 'Suggests'} ${product}${each}`;
    }
    case 'forbid': {
      const named = [...action.products, ...action.classes].map((id) => names[id] ?? id);
      const shown = named.length > 3 ? `${named.slice(0, 3).join(', ')} and ${named.length - 3} more` : named.join(', ');
      return `${action.remove ? 'Removes' : 'Forbids'} ${shown || 'the line'}`;
    }
    case 'limit':
      return `${action.attribute}: ${action.except ? 'all except' : 'only'} ${action.values.join(', ')}`;
    case 'hide':
      return `Hides ${action.attribute}`;
    case 'allow':
      return `Allowed combinations: ${table}`;
    case 'set': {
      const from = action.value.kind === 'value' ? action.value.value : action.value.kind === 'path' ? action.value.path : action.value.kind === 'table' ? table : action.value.kind;
      return `${action.suggest ? 'Suggests' : 'Sets'} ${action.field}: ${from}`;
    }
    case 'message':
      return { info: 'Shows a message', warning: 'Shows a warning', error: 'Shows an error' }[action.level];
  }
}
