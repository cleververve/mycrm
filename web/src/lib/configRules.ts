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
import { t } from './i18n';
import { numberText } from './numbers';
import { countRecordIds, countsKey, isBlankRow, plainNumber, priceFields, withKeys } from './priceRules';
import { relatedFields } from './relatedFields';

export const NEW_CONFIG_RULE = 'new';

type Kind = ConfigAction['kind'];

/** Действия; о квоте целиком — только те, у которых есть `quote`. */
export const ACTIONS: { value: Kind; label: string; quote: boolean }[] = [
  { value: 'require', label: t('Require a product'), quote: true },
  { value: 'forbid', label: t('Forbid products'), quote: true },
  { value: 'set', label: t('Set a value'), quote: false },
  { value: 'limit', label: t('Limit the values of an attribute'), quote: false },
  { value: 'hide', label: t('Hide an attribute'), quote: false },
  { value: 'allow', label: t('Allow only listed combinations'), quote: false },
  { value: 'message', label: t('Show a message'), quote: true },
];

export const SOURCES: { value: ConfigSetValue['kind']; label: string }[] = [
  { value: 'value', label: t('One value') },
  { value: 'path', label: t('Another field') },
  { value: 'formula', label: t('A formula') },
  { value: 'table', label: t('A table') },
  { value: 'sum', label: t('A sum over lines') },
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

type RequiredPlace = 'quote' | 'line' | 'unit' | 'bundle';

/** Фраза о нужном продукте — целиком на каждое сочетание глагола и места. */
const REQUIRED: Record<'add' | 'must' | 'suggest', Record<RequiredPlace, (product: string) => string>> = {
  add: {
    quote: (product) => t('Adds {product}', { product }),
    line: (product) => t('Adds {product} for each line', { product }),
    unit: (product) => t('Adds {product} for each unit', { product }),
    bundle: (product) => t('Adds {product} to the bundle', { product }),
  },
  must: {
    quote: (product) => t('Requires {product}', { product }),
    line: (product) => t('Requires {product} for each line', { product }),
    unit: (product) => t('Requires {product} for each unit', { product }),
    bundle: (product) => t('Requires {product} to the bundle', { product }),
  },
  suggest: {
    quote: (product) => t('Suggests {product}', { product }),
    line: (product) => t('Suggests {product} for each line', { product }),
    unit: (product) => t('Suggests {product} for each unit', { product }),
    bundle: (product) => t('Suggests {product} to the bundle', { product }),
  },
};

/** Что делает правило, одной фразой: «Adds 2 × Dock for each unit». `line` — строка квоты: по ней видно, числовой ли атрибут, который ставит правило. */
export function describeAction(rule: Pick<ConfigRule, 'action' | 'names' | 'row_count'>, line?: ObjectDescribe | null): string {
  const { action, names } = rule;
  switch (action.kind) {
    case 'require': {
      const product = `${numberText(action.quantity)} × ${names[action.product_id] ?? action.product_id}`;
      const verb = action.add ? 'add' : action.must ? 'must' : 'suggest';
      return REQUIRED[verb][action.place === 'bundle' ? 'bundle' : action.per](product);
    }
    case 'forbid': {
      const named = [...action.products, ...action.classes].map((id) => names[id] ?? id);
      const shown =
        named.length > 3
          ? t('{names} and {count, plural, one {# more} other {# more}}', { names: named.slice(0, 3).join(', '), count: named.length - 3 })
          : named.join(', ');
      if (!shown) return action.remove ? t('Removes the line') : t('Forbids the line');
      return action.remove ? t('Removes {products}', { products: shown }) : t('Forbids {products}', { products: shown });
    }
    case 'limit': {
      const params = { attribute: action.attribute, values: action.values.join(', ') };
      return action.except ? t('{attribute}: all except {values}', params) : t('{attribute}: only {values}', params);
    }
    case 'hide':
      return t('Hides {attribute}', { attribute: action.attribute });
    case 'allow':
      return t('Allowed combinations: table of {count, plural, one {# row} other {# rows}}', { count: rule.row_count });
    case 'set': {
      const { value, field, suggest } = action;
      switch (value.kind) {
        case 'value':
        case 'path': {
          const type = [...(line?.fields ?? []), ...(line?.attributes ?? [])].find((f) => f.name === field)?.type;
          const isNumeric = field === 'quantity' || type === 'integer' || type === 'decimal';
          const params = { field, from: value.kind === 'path' ? value.path : isNumeric ? numberText(value.value) : value.value };
          return suggest ? t('Suggests {field}: {from}', params) : t('Sets {field}: {from}', params);
        }
        case 'table': {
          const params = { field, count: rule.row_count };
          return suggest
            ? t('Suggests {field}: table of {count, plural, one {# row} other {# rows}}', params)
            : t('Sets {field}: table of {count, plural, one {# row} other {# rows}}', params);
        }
        case 'formula':
          return suggest ? t('Suggests {field}: formula', { field }) : t('Sets {field}: formula', { field });
        case 'sum':
          return suggest ? t('Suggests {field}: sum', { field }) : t('Sets {field}: sum', { field });
      }
      // Все виды значения разобраны выше.
      return value satisfies never;
    }
    case 'message':
      return { info: t('Shows a message'), warning: t('Shows a warning'), error: t('Shows an error') }[action.level];
  }
}
