// Строки квоты в редакторе: чистая логика, без React и без сети (docs/quotes.md).

import { ApiError } from '../api';
import type { CalculateRequest, ListFilter, NameMap, OfferedComponent, OfferedEntry, OfferedProduct, QuoteCalculation, RecordData, RuleMessage } from '../api';
import { attributeChanges, attributeDraft, rebaseAttributes, sameAttribute, type AttributeDraft } from './attributes';
import { currencyDigits } from './currencies';
import { known, locale, msg, t } from './i18n';
import { numberText } from './numbers';

export const QUOTE_OBJECT = 'quote';
export const QUOTE_LINE_OBJECT = 'quote_line';

/** Условия использования в строке: их менеджер может изменить (docs/usage.md). */
export const USAGE_FIELDS = ['included_usage', 'usage_price', 'usage_minimum', 'usage_rollover', 'usage_months'] as const;
export type UsageField = (typeof USAGE_FIELDS)[number];
export type UsageDraft = Partial<Record<UsageField, string>>;

export type DiscountKind = 'percent' | 'amount';
/** Чем задан срок строки: числом периодов или последним днём. */
export type TermKind = 'periods' | 'end';

/** Строка в редакторе. Числа — текстом, как набраны. */
export interface LineDraft {
  /** Постоянный ключ строки на экране: у сохранённой — её Id. */
  key: string;
  /** `null` — строки ещё нет в базе. */
  id: string | null;
  entryId: string;
  entryName: string;
  /** Меняет купленную подписку: конец у неё свой, а количество 0 — отмена. */
  amendment: boolean;
  quantity: string;
  start: string;
  term: string;
  end: string;
  termKind: TermKind;
  discount: string;
  discountKind: DiscountKind;
  /** Значения атрибутов по коду; у новой строки — только те, которых коснулся пользователь. */
  attributes: AttributeDraft;
  /** Условия использования; у новой строки — только те, которых коснулся пользователь. */
  usage: UsageDraft;
  /** Ключ строки-бандла, если эта строка — её компонент. */
  parentKey: string | null;
  /** Позиция состава, которую занимает компонент. */
  componentId: string | null;
  productId: string;
  /** Количество компонента по его правилу; `quantity` такой строки считает сервер. */
  componentQuantity: string;
  /** Компоненты новой строки уже перечислены на экране: своих сервер не добавит. */
  listed: boolean;
  /** Группа строки; компонент — всегда в группе своего бандла. */
  groupKey: string | null;
  /** Ключ строки прошлого периода, которую продолжает эта, новая. */
  continues: string | null;
}

/** Виды строки, которая меняет купленную подписку; продление — уже новая. */
const AMENDMENTS = new Set<unknown>(['No change', 'Increase', 'Decrease', 'New terms', 'Cancellation']);

export const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));

// Значения списков, которые строка хранит кодом, а показывает словом.
[msg('Month'), msg('Quarter'), msg('Year'), msg('One-time'), msg('Term'), msg('Evergreen')];
[msg('No change'), msg('Increase'), msg('Decrease'), msg('New terms'), msg('Cancellation'), msg('Renewal'), msg('Changed renewal')];

/** Период, модель продажи или вид изменения словом на языке пользователя. */
export const termName = (value: unknown): string => known(String(value));

export function lineDraft(line: RecordData, names: NameMap): LineDraft {
  const amount = text(line.discount_amount);
  const entryId = text(line.pricebook_entry_id);
  const end = text(line.end_date);
  return {
    key: line.id,
    id: line.id,
    entryId,
    entryName: names[entryId]?.name ?? entryId,
    // Одно из полей может быть скрыто от пользователя.
    amendment: AMENDMENTS.has(line.change_type) || (text(line.subscription_id) !== '' && line.is_renewal === false),
    quantity: text(line.quantity),
    start: text(line.start_date),
    term: text(line.term),
    end,
    termKind: end === '' ? 'periods' : 'end',
    discount: amount === '' ? text(line.discount_percent) : amount,
    discountKind: amount === '' ? 'percent' : 'amount',
    attributes: attributeDraft(line.attributes),
    usage: Object.fromEntries(USAGE_FIELDS.filter((f) => text(line[f]) !== '').map((f) => [f, text(line[f])])),
    parentKey: text(line.parent_line_id) || null,
    componentId: text(line.bundle_component_id) || null,
    productId: text(line.product_id),
    componentQuantity: text(line.component_quantity),
    listed: false,
    groupKey: text(line.quote_group_id) || null,
    continues: null,
  };
}

/** Строки ответа в редакторе. Компонент назван продуктом, как в выборе состава: цену ему могут и сменить. */
export function lineDrafts(answer: QuoteCalculation, names: NameMap): LineDraft[] {
  const products = productNames(answer);
  return answer.lines.map((line) => {
    const draft = lineDraft(line, names);
    return draft.parentKey === null ? draft : { ...draft, entryName: products.get(draft.productId) ?? draft.entryName };
  });
}

/** Имена продуктов, которые можно выбрать в бандлах квоты. */
export function productNames(answer: QuoteCalculation): Map<string, string> {
  const names = new Map<string, string>();
  for (const offer of Object.values(answer.bundles ?? {})) {
    for (const component of offer.components) for (const product of component.products) names.set(product.id, product.name);
  }
  return names;
}

export function newLine(key: string, entryId: string, entryName: string): LineDraft {
  return {
    key,
    id: null,
    entryId,
    entryName,
    amendment: false,
    quantity: '1',
    start: '',
    term: '',
    end: '',
    termKind: 'periods',
    discount: '',
    discountKind: 'percent',
    attributes: {},
    usage: {},
    parentKey: null,
    componentId: null,
    productId: '',
    componentQuantity: '',
    listed: false,
    groupKey: null,
    continues: null,
  };
}

/** Число, как его поймёт сервер: дробную часть вводят и через запятую. Пусто — значения нет. */
export const number = (value: string): string | null => value.trim().replace(',', '.') || null;

/** Больше двух знаков база округлила бы молча. */
export const DECIMAL = /^(\d+(\.\d{0,2})?|\.\d{1,2})$/;

/**
 * Что не так с набранным: такую строку серверу не посылают. `null` — всё в порядке. `startShown` — открыт ли
 * пользователю первый день, `partShown` — количество компонента: чего он не видит, того с него и не спрашивают. `dated` — даты
 * строке даёт её группа.
 */
export function draftError(draft: LineDraft, startShown = true, partShown = true, dated = false): string | null {
  const quantity = number(draft.parentKey === null ? draft.quantity : draft.componentQuantity);
  // Новому компоненту количество поставит состав бандла.
  const optional = draft.parentKey !== null && (draft.id === null || !partShown);
  if (quantity === null && !optional) return t('Enter the quantity');
  if (quantity !== null && (!DECIMAL.test(quantity) || (Number(quantity) === 0 && !draft.amendment) || Number(quantity) >= 1e10)) {
    return t(draft.amendment
      ? 'The quantity must be a number, zero to cancel, with at most two decimals'
      : 'The quantity must be a number greater than zero with at most two decimals');
  }
  if (!draft.amendment && !dated && draft.termKind === 'end') {
    if (draft.end === '' || (startShown && draft.start === '')) return t('Enter the first and the last day');
    if (draft.end < draft.start) return t('The last day is before the first');
  }
  const term = !dated && draft.termKind === 'periods' ? number(draft.term) : null;
  if (term !== null && !isTerm(term)) {
    return t('The number of periods must be a whole number from 1 to 1200');
  }
  const discount = number(draft.discount);
  if (discount !== null && !DECIMAL.test(discount)) return t('The discount must be a number, zero or greater, with at most two decimals');
  if (discount !== null && draft.discountKind === 'percent' && Number(discount) > 100) return t('The discount cannot be more than 100%');
  for (const field of USAGE_FIELDS) {
    const value = number(draft.usage[field] ?? '');
    if (value === null) continue;
    if (field === 'usage_rollover' || field === 'usage_months') {
      if (!/^\d{1,4}$/.test(value)) return t('Enter a whole number of usage periods or months');
    } else if (!/^(\d+(\.\d*)?|\.\d+)$/.test(value)) return t('Usage terms must be numbers, zero or greater');
  }
  return null;
}

const isTerm = (term: string): boolean => /^\d+$/.test(term) && Number(term) >= 1 && Number(term) <= 1200;

/** Строка, которой даты даёт группа: негодный срок, набранный до того, на экране не виден — на сервер он не уходит. */
export function withoutBadTerm(draft: LineDraft, loaded: LineDraft | undefined): LineDraft {
  const term = number(draft.term);
  return draft.termKind === 'end' || term === null || isTerm(term) ? draft : { ...draft, term: loaded?.term ?? '' };
}

type Values = Record<string, unknown>;

function values(draft: LineDraft): Values {
  const discount = number(draft.discount);
  const byEnd = draft.termKind === 'end';
  return {
    pricebook_entry_id: draft.entryId,
    ...(draft.parentKey === null ? { quantity: number(draft.quantity) } : { component_quantity: number(draft.componentQuantity) }),
    start_date: draft.start || null,
    // Конец изменения подписки — всегда её конец.
    term: draft.amendment || byEnd ? null : number(draft.term),
    end_date: draft.amendment || !byEnd ? null : draft.end || null,
    discount_percent: draft.discountKind === 'percent' ? discount : null,
    discount_amount: draft.discountKind === 'amount' ? discount : null,
    ...(draft.parentKey === null ? { group: draft.groupKey } : {}),
  };
}

/** Только то, что изменил пользователь: остального в запросе нет, и цену оно не пересчитает. */
function changes(draft: LineDraft, loaded: LineDraft | undefined): Values {
  // Нетронутая строка — тот же объект, а в длинной квоте почти все такие.
  if (draft === loaded) return {};
  const now = values(draft);
  const chosen = attributeChanges(draft.attributes, loaded?.attributes);
  const terms = USAGE_FIELDS.filter((f) => !equal(draft.usage[f] ?? '', loaded?.usage[f] ?? ''));
  const attributes = {
    ...(Object.keys(chosen).length > 0 ? { attributes: chosen } : {}),
    // Пусто — вернуть условие прайс-листа.
    ...Object.fromEntries(terms.map((f) => [f, number(draft.usage[f] ?? '')])),
  };
  if (!loaded) {
    return { ...Object.fromEntries(Object.entries(now).filter(([, value]) => value !== null)), ...attributes };
  }
  const before = values(loaded);
  return { ...Object.fromEntries(Object.entries(now).filter(([name, value]) => value !== before[name])), ...attributes };
}

/** Правили ли строку, загруженную как `loaded`. Нетронутую не посылают, поэтому и не проверяют. */
export function isEdited(draft: LineDraft, loaded: LineDraft | undefined): boolean {
  return draft.id === null || Object.keys(changes(draft, loaded)).length > 0;
}

/** Отказ не о данных: связь, сервер, столкновение с другим запросом. Тот же запрос можно повторить. */
export function isTemporary(error: Error): boolean {
  return !(error instanceof ApiError) || error.status >= 500 || [401, 408, 409, 429].includes(error.status);
}

/** Какие строки и группы видел пользователь: по ним сервер узнаёт, что они с тех пор изменились. */
export function seenLines(answer: QuoteCalculation): Record<string, string> {
  return Object.fromEntries([...answer.lines, ...(answer.groups ?? [])].map((line) => [line.id, String(line.last_modified_date)]));
}

export const equal = (a: string, b: string): boolean => {
  const [x, y] = [number(a), number(b)];
  return x === null || y === null ? x === y : Number(x) === Number(y);
};

const sameDiscount = (a: LineDraft, b: LineDraft): boolean =>
  equal(a.discount, b.discount) && (a.discountKind === b.discountKind || number(a.discount) === null);

const sameTerm = (a: LineDraft, b: LineDraft): boolean =>
  a.termKind === b.termKind && (a.termKind === 'end' ? a.end === b.end : equal(a.term, b.term));

/**
 * Та ли это строка, которую добавляли: пустое число периодов сервер заменяет единицей, а даты компонента — датами бандла.
 */
const sameLine = (added: LineDraft, saved: LineDraft, starts: ReadonlyMap<string, string>): boolean =>
  added.entryId === saved.entryId &&
  added.groupKey === saved.groupKey &&
  (added.parentKey === null
    ? saved.parentKey === null && equal(added.quantity, saved.quantity) && sameDates(added, saved, starts)
    : added.componentId === saved.componentId && equal(added.componentQuantity, saved.componentQuantity)) &&
  sameDiscount(added, saved) &&
  USAGE_FIELDS.every((f) => number(added.usage[f] ?? '') === null || equal(added.usage[f] ?? '', saved.usage[f] ?? '')) &&
  Object.entries(added.attributes).every(([code, value]) => sameAttribute(value, saved.attributes[code]));

/** Строка с тем, что посчитал сервер, вместо набранного: количество, атрибуты и даты, которые дала группа. */
const corrected = (draft: LineDraft, line: RecordData | undefined): LineDraft => {
  if (!line) return draft;
  const { quantity, componentQuantity, attributes, usage, start, term, end, termKind } = lineDraft(line, {});
  return { ...draft, quantity, componentQuantity, attributes, usage, ...(draft.groupKey === null ? {} : { start, term, end, termKind }) };
};

const sameDates = (added: LineDraft, saved: LineDraft, starts: ReadonlyMap<string, string>): boolean =>
  // Дат не вводили: их дала группа.
  (added.groupKey !== null && added.start === '' && saved.start !== '' && starts.get(added.groupKey) === saved.start) ||
  sameTyped(added, saved);

const sameTyped = (added: LineDraft, saved: LineDraft): boolean =>
  added.start === saved.start &&
  (sameTerm(added, saved) || (added.termKind === 'periods' && number(added.term) === null && equal(saved.term, '1')));

export interface Rebased {
  drafts: LineDraft[];
  /** Названия строк, правки которых положить некуда: их удалили на сервере. */
  lost: string[];
}

/**
 * Правки пользователя поверх строк, которые за это время изменились на сервере: чужие изменения видны, своё не
 * потеряно. `uncertain` — прошлый Save мог дойти: такая же новая строка тогда своя, и второй раз её не добавляют.
 * Иначе это чужая строка, и нужны обе. `calculated` — строки последнего предпросмотра: сохранить могли не набранное, а то, что
 * поставило правило. `starts` — первые дни сохранённых групп.
 */
export function rebase(
  drafts: readonly LineDraft[], loaded: readonly LineDraft[], fresh: readonly LineDraft[], uncertain: boolean,
  calculated: ReadonlyMap<string, RecordData> = new Map(), starts: ReadonlyMap<string, string> = new Map(),
): Rebased {
  const before = new Map(loaded.map((line) => [line.key, line]));
  const mine = new Map(drafts.map((line) => [line.key, line]));
  const alive = new Set(fresh.map((line) => line.key));
  const lost = drafts.filter((draft) => {
    const old = before.get(draft.key);
    return old !== undefined && !alive.has(draft.key) && Object.keys(changes(draft, old)).length > 0;
  });
  const kept = fresh.flatMap((line) => {
    const old = before.get(line.key);
    if (!old) return [line];
    const draft = mine.get(line.key);
    if (!draft) return [];
    const mineOr = (name: 'quantity' | 'componentQuantity') =>
      equal(draft[name], old[name]) || equal(draft[name], line[name]) ? line[name] : draft[name];
    const { entryId, entryName } = draft.entryId === old.entryId ? line : draft;
    const { term, end, termKind } = sameTerm(draft, old) || sameTerm(draft, line) ? line : draft;
    const discount = sameDiscount(draft, old) || sameDiscount(draft, line) ? line : draft;
    const start = draft.start === old.start ? line.start : draft.start;
    const attributes = rebaseAttributes(draft.attributes, old.attributes, line.attributes);
    const usage = Object.fromEntries(
      USAGE_FIELDS.flatMap((f) => {
        const mineTerm = !equal(draft.usage[f] ?? '', old.usage[f] ?? '') ? draft.usage[f] : line.usage[f];
        return mineTerm === undefined ? [] : [[f, mineTerm]];
      }),
    );
    return [
      {
        ...line, entryId, entryName, groupKey: draft.groupKey === old.groupKey ? line.groupKey : draft.groupKey, quantity: mineOr('quantity'), componentQuantity: mineOr('componentQuantity'), start, term, end, termKind,
        discount: discount.discount, discountKind: discount.discountKind, attributes, usage,
      },
    ];
  });
  const appeared = uncertain ? fresh.filter((line) => !before.has(line.key)) : [];
  // Своя строка, нашедшаяся среди сохранённых: её компоненты теперь под сохранённой.
  const found = new Map<string, string>();
  const added = drafts.flatMap((draft) => {
    if (draft.id !== null) return [];
    const parentKey = draft.parentKey === null ? null : (found.get(draft.parentKey) ?? draft.parentKey);
    const at = appeared.findIndex((line) => line.parentKey === parentKey && (sameLine(draft, line, starts) || sameLine(corrected(draft, calculated.get(draft.key)), line, starts)));
    const [same] = at >= 0 ? appeared.splice(at, 1) : [];
    if (same) found.set(draft.key, same.key);
    const continues = draft.continues === null ? null : (found.get(draft.continues) ?? draft.continues);
    return same ? [] : [{ ...draft, parentKey, continues }];
  });
  const next = inTreeOrder([...kept, ...added]);
  const placed = new Set(next.map((line) => line.key));
  const homeless = added.filter((line) => !placed.has(line.key));
  return { drafts: next, lost: [...lost, ...homeless].map((line) => line.entryName) };
}

// --- Бандлы (docs/bundles.md) ------------------------------------------------

/** За бандлом — его компоненты, в прежнем порядке и в его группе; компонент без бандла пропадает вместе с ним. */
export function inTreeOrder(drafts: readonly LineDraft[]): LineDraft[] {
  const children = new Map<string | null, LineDraft[]>();
  for (const draft of drafts) children.set(draft.parentKey, [...(children.get(draft.parentKey) ?? []), draft]);
  const under = (key: string, groupKey: string | null): LineDraft[] =>
    (children.get(key) ?? []).flatMap((draft) => [draft.groupKey === groupKey ? draft : { ...draft, groupKey }, ...under(draft.key, groupKey)]);
  return (children.get(null) ?? []).flatMap((draft) => [draft, ...under(draft.key, draft.groupKey)]);
}

/** Без строки и всего, что под ней. */
export const withoutLine = (drafts: readonly LineDraft[], key: string): LineDraft[] => inTreeOrder(drafts.filter((line) => line.key !== key));

/** Что роль даёт задать новому компоненту: место в бандле и количество. Незаданное количество поставит сервер. */
export interface PartRights {
  place: boolean;
  quantity: boolean;
}

/** Новый компонент под бандлом `parentKey`. */
export function newComponent(
  key: string, parentKey: string, component: OfferedComponent, product: OfferedProduct, entry: OfferedEntry, rights: PartRights,
): LineDraft {
  return {
    ...newLine(key, entry.id, product.name),
    parentKey,
    componentId: component.id,
    productId: product.id,
    componentQuantity: rights.quantity ? text(component.quantity) : '',
  };
}

const MONTHS: Record<string, number> = { Month: 1, Quarter: 3, Year: 12 };

/** Цена, которую для компонента выбрал бы сервер: как у бандла, той же модели, разовая, самый короткий период. */
export function preferredEntry(entries: readonly OfferedEntry[], bundle: RecordData | undefined): OfferedEntry | undefined {
  const rank = (entry: OfferedEntry): number => {
    const same = entry.selling_model === bundle?.selling_model;
    const kind = same && entry.billing_period === (bundle?.billing_period ?? null) ? 0 : same ? 1 : entry.selling_model === 'One-time' ? 2 : 3;
    return kind * 100 + (MONTHS[entry.billing_period ?? ''] ?? 0);
  };
  return [...entries].sort((a, b) => rank(a) - rank(b))[0];
}

export interface Adopted {
  drafts: LineDraft[];
  answer: QuoteCalculation;
  keys: string[];
}

/**
 * Компоненты, которые сервер сам добавил к новым бандлам, становятся строками на экране: их можно менять до сохранения.
 * `null` — добавлять нечего.
 *
 * Берётся только то, что положено по составу: строку от триггера он добавит снова, и предпросмотры не кончились бы. Если хоть
 * один положенный компонент пользователь не вправе назвать сам, бандл остаётся на сервере целиком.
 */
export function adoptComponents(
  drafts: readonly LineDraft[], answer: QuoteCalculation, keys: readonly string[], rights: PartRights, nextKey: () => string,
): Adopted | null {
  if (!rights.place) return null;
  const known = new Map((answer.line_ids ?? []).map((id, index) => [id, keys[index]]));
  const mine = new Map(drafts.map((draft) => [draft.key, draft]));
  const parts = new Map<string, RecordData[]>();
  for (const line of answer.lines) {
    const parent = text(line.parent_line_id);
    // Строку правила поставит оно само.
    if (answer.rules?.added[line.id] !== undefined) continue;
    if (parent !== '' && !known.has(line.id)) parts.set(parent, [...(parts.get(parent) ?? []), line]);
  }
  const added: LineDraft[] = [];
  const ids: string[] = [];
  const filled = new Set<string>();
  for (const bundle of answer.lines) {
    const parentKey = known.get(bundle.id);
    const lines = parts.get(bundle.id);
    // Под сохранённой строкой незнакомое добавил кто-то другой.
    if (parentKey === undefined || !lines || mine.get(parentKey)?.id !== null) continue;
    const components = answer.bundles?.[text(bundle.product_id)]?.components ?? [];
    const taken = new Set(drafts.filter((draft) => draft.parentKey === parentKey).map((draft) => draft.componentId));
    const own: { line: RecordData; draft: LineDraft }[] = [];
    let named = true;
    for (const line of lines) {
      const draft = lineDraft(line, {});
      const component = components.find((c) => c.id === draft.componentId);
      const product = component?.products.find((p) => p.id === draft.productId && p.entries.some((e) => e.id === draft.entryId));
      if (!component || component.is_required === null || component.is_default === null) named = false;
      else if ((component.is_required || component.is_default) && !taken.has(component.id)) {
        taken.add(component.id);
        if (product) {
          const part = { ...newLine(nextKey(), draft.entryId, product.name), parentKey, componentId: component.id, productId: product.id };
          own.push({ line, draft: { ...part, componentQuantity: rights.quantity ? draft.componentQuantity : '' } });
        } else named = false;
      }
    }
    if (!named || own.length === 0) continue;
    for (const { line, draft } of own) {
      known.set(line.id, draft.key);
      mine.set(draft.key, draft);
      added.push(draft);
      ids.push(line.id);
    }
    filled.add(parentKey);
  }
  if (added.length === 0) return null;
  return {
    drafts: inTreeOrder([...drafts, ...added].map((draft) => (filled.has(draft.key) ? { ...draft, listed: true } : draft))),
    answer: { ...answer, line_ids: [...(answer.line_ids ?? []), ...ids] },
    keys: [...keys, ...added.map((draft) => draft.key)],
  };
}

export interface LinesRequest {
  body: CalculateRequest;
  /** Ключи строк в порядке `body.lines`: по ним ответ и ошибка находят свою строку. */
  keys: string[];
  /** То же у групп. */
  groupKeys: string[];
}

/** Что ещё, кроме строк, посылают в том же запросе. */
export interface Wider {
  quote: Record<string, unknown>;
  /** Изменённые и новые группы. */
  groups: { key: string; id: string | null; values: Record<string, unknown> }[];
  removedGroups: string[];
}

const NOTHING: Wider = { quote: {}, groups: [], removedGroups: [] };

/** Запрос расчёта по правкам; `null` — менять нечего. */
export function linesRequest(drafts: readonly LineDraft[], loaded: readonly LineDraft[], reprice: boolean, wider: Wider = NOTHING): LinesRequest | null {
  const lines: Values[] = [];
  const keys: string[] = [];
  const before = new Map(loaded.map((line) => [line.key, line]));
  const parents = new Set(drafts.map((draft) => draft.parentKey));
  const shown = new Set(drafts.map((draft) => draft.key));
  const named = new Set([...parents, ...drafts.map((draft) => draft.continues)]);
  const place = (draft: LineDraft): Values => ({
    ...(named.has(draft.key) ? { key: draft.key } : {}),
    ...(draft.continues !== null && shown.has(draft.continues) ? { continues: draft.continues } : {}),
    // Обычный состав, который на экран не попал, сервер добавит к выбранному здесь.
    ...(draft.listed ? { defaults: false } : parents.has(draft.key) ? { defaults: true } : {}),
    ...(draft.parentKey === null ? {} : { parent: draft.parentKey, bundle_component_id: draft.componentId }),
  });
  for (const draft of drafts) {
    const changed = changes(draft, before.get(draft.key));
    if (Object.keys(changed).length === 0) continue;
    lines.push(draft.id === null ? { ...place(draft), ...changed } : { id: draft.id, ...changed });
    keys.push(draft.key);
  }
  const removed = loaded.filter((l) => !shown.has(l.key)).map((l) => l.key);
  const { quote, groups, removedGroups } = wider;
  const header = Object.keys(quote).length > 0;
  if (lines.length === 0 && removed.length === 0 && !reprice && !header && groups.length === 0 && removedGroups.length === 0) return null;
  const body: CalculateRequest = { lines, delete: removed, reprice };
  if (header) body.quote = quote;
  if (groups.length > 0) body.groups = groups.map(({ key, id, values }) => ({ ...(id === null ? { key } : { id }), ...values }));
  if (removedGroups.length > 0) body.delete_groups = removedGroups;
  return { body, keys, groupKeys: groups.map((group) => group.key) };
}

/** Сколько компонентов новых бандлов посчитано, но строками на экране не стало: по Id строки бандла. */
export function unlistedParts(answer: QuoteCalculation, keys: readonly string[], drafts: readonly LineDraft[]): Map<string, number> {
  const known = new Map((answer.line_ids ?? []).map((id, index) => [id, keys[index]]));
  const fresh = new Set(drafts.filter((draft) => draft.id === null).map((draft) => draft.key));
  const counts = new Map<string, number>();
  for (const line of answer.lines) {
    const parent = text(line.parent_line_id);
    if (!known.has(line.id) && answer.rules?.added[line.id] === undefined && fresh.has(known.get(parent) ?? '')) counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  return counts;
}

// --- Правила состава (docs/config-rules.md) -----------------------------------

/**
 * Строки, которые правило добавит при сохранении: на экране их ещё нет. Ключ — строка, за которой такая встанет: последняя в
 * своём бандле; у самостоятельных — `null`, то есть в конце. `saved` — что уже лежит в базе: такой строки на экране нет, потому
 * что её удалили.
 */
export function ruleLines(
  answer: QuoteCalculation, keys: readonly string[], drafts: readonly LineDraft[], saved: ReadonlySet<string>,
): Map<string | null, RecordData[]> {
  const known = new Map((answer.line_ids ?? []).map((id, index) => [id, keys[index]]));
  const mine = new Map(drafts.map((draft) => [draft.key, draft]));
  /** Последняя строка каждого бандла. */
  const last = new Map<string, string>();
  for (const draft of drafts) {
    for (let up: LineDraft | undefined = draft; up; up = up.parentKey === null ? undefined : mine.get(up.parentKey)) last.set(up.key, draft.key);
  }
  const found = new Map<string | null, RecordData[]>();
  /** Правило ставит и бандл со своим составом: компоненты идут за ним. */
  const places = new Map<string, string | null>();
  for (const line of answer.lines) {
    const parent = text(line.parent_line_id);
    const inside = places.has(parent);
    if (mine.has(line.id) || known.has(line.id) || saved.has(line.id) || (answer.rules?.added[line.id] === undefined && !inside)) continue;
    const under = known.get(parent) ?? parent;
    const place = inside ? (places.get(parent) ?? null) : (last.get(under) ?? null);
    places.set(line.id, place);
    found.set(place, [...(found.get(place) ?? []), line]);
  }
  return found;
}

/** Ключ группы на экране по её Id в ответе: новую называет место в запросе. */
export function groupKeyOf(answer: QuoteCalculation, groupKeys: readonly string[], id: unknown): string | null {
  const at = (answer.group_ids ?? []).indexOf(text(id));
  return groupKeys[at] ?? (text(id) || null);
}

/** Строка, которую просит правило; `null` — её место в бандле с экрана пропало или роль ставить туда не вправе. */
export function askedLine(
  add: NonNullable<RuleMessage['add']>, name: string, key: string, parentKey: string | undefined, rights: PartRights,
): LineDraft | null {
  const line = { ...newLine(key, add.pricebook_entry_id, name), productId: add.product_id };
  if (add.parent === null) {
    const end = text(add.end_date);
    return { ...line, quantity: add.quantity, start: text(add.start_date), term: text(add.term), end, termKind: end === '' ? 'periods' : 'end' };
  }
  if (parentKey === undefined || !rights.place) return null;
  return { ...line, parentKey, componentId: add.bundle_component_id, componentQuantity: rights.quantity ? add.quantity : '' };
}

/** Условий в адресе запроса не больше: остальное отклонит расчёт. */
const MAX_BANNED = 50;

/** Действующие цены прайс-листа квоты, кроме того, что в ней продавать нельзя: чужую сервер отклонил бы. */
export function entryFilter(pricebook: string, unavailable: { products: string[]; classes: string[] } | undefined): ListFilter {
  const banned = [
    ...(unavailable?.classes ?? []).map((value) => ({ field: 'product_id.product_class_id', op: 'ne' as const, value })),
    ...(unavailable?.products ?? []).map((value) => ({ field: 'product_id', op: 'ne' as const, value })),
  ];
  return {
    conditions: [
      { field: 'pricebook_id', op: 'eq', value: pricebook },
      { field: 'on_sale', op: 'eq', value: true },
      ...banned.slice(0, MAX_BANNED),
    ],
  };
}

/** Значение, которое строка получит вместо набранного: его поставило правило или триггер. Пусто — всё как набрано. */
export function correction(typed: string, calculated: unknown): string {
  return calculated === null || calculated === undefined || typed.trim() === '' || equal(typed, text(calculated)) ? '' : quantityText(calculated);
}

/** Чем строка меняет подписку: «Increase, was 9 × 900.00»; у новой продажи — пусто. */
export function describeChange(line: RecordData | undefined, currency?: unknown): string {
  const kind = text(line?.change_type);
  if (!line || kind === '' || kind === 'New') return '';
  const was = [quantityText(line.prior_quantity), amount(line.prior_price, currency)].filter(Boolean);
  return was.length > 0 ? t('{kind}, was {was}', { kind: termName(kind), was: was.join(' × ') }) : termName(kind);
}

/** «20% of 4,500.00» — прайсовая цена производной строки; у остальных пусто. */
export function derivedHint(line: RecordData | undefined, currency?: unknown): string {
  if (line?.derived_percent == null || line.derived_base == null) return '';
  return t('{percent}% of {base}', { percent: numberText(line.derived_percent), base: amount(line.derived_base, currency) });
}

/** Купили больше, а сумма с минусом, или вернули часть, а нужна доплата: новая цена — у всего количества сразу. */
export function surprising(line: RecordData | undefined): boolean {
  const total = Number(line?.total_price ?? 0);
  return (line?.change_type === 'Increase' && total < 0) || (line?.change_type === 'Decrease' && total > 0);
}

/** Посчитанные строки по ключам редактора: новую строку называет её место в запросе. */
export function calculatedLines(answer: QuoteCalculation, keys: readonly string[]): Map<string, RecordData> {
  const byId = new Map(answer.lines.map((line) => [line.id, line]));
  const found = new Map(byId);
  (answer.line_ids ?? []).forEach((id, index) => {
    const key = keys[index];
    const line = byId.get(id);
    if (key !== undefined && line) found.set(key, line);
  });
  return found;
}

/**
 * `next`, где равное прежнему — сами прежние объекты: строку, в которой ответ ничего не изменил, не нужно рисовать заново.
 */
export function withKept<T>(old: T, next: T): T {
  if (typeof old !== 'object' || typeof next !== 'object' || old === null || next === null || Array.isArray(old) !== Array.isArray(next)) return next;
  const [was, now] = [old, next] as [Record<string, unknown>, Record<string, unknown>];
  const names = Object.keys(now);
  const kept = names.map((name) => [name, withKept(was[name], now[name])] as const);
  if (names.length === Object.keys(was).length && kept.every(([name, value]) => value === was[name])) return old;
  return (Array.isArray(next) ? kept.map(([, value]) => value) : Object.fromEntries(kept)) as T;
}

const formats = new Map<string, Intl.NumberFormat>();

/** Число на языке пользователя. Текст идёт в формат текстом: переход к числу стёр бы последние цифры длинного. */
function shownNumber(value: unknown, least: number, most: number): string {
  if (value === null || value === undefined || value === '') return '';
  const language = locale();
  const key = `${language} ${least} ${most}`;
  let format = formats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(language, { minimumFractionDigits: least, maximumFractionDigits: most });
    formats.set(key, format);
  }
  return format.format(value as number);
}

/** Количество — без лишних нулей. Знаков у него в базе не больше четырёх, остальное — погрешность сложения. */
export const quantityText = (value: unknown): string => shownNumber(value, 0, 6);

/** Сумма или цена в `currency` без её кода — для таблиц, где валюта одна; вид чисел — как в карточках и списках. */
export function amount(value: unknown, currency?: unknown): string {
  // Не меньше знаков, чем принято у валюты (у евро два, у иены ни одного), а у цены за единицу — сколько есть.
  return shownNumber(value, currencyDigits(text(currency)), 6);
}

/** То же с кодом валюты. */
export function money(value: unknown, currency?: unknown): string {
  return [amount(value, currency), value === null || value === undefined || value === '' ? '' : text(currency)].filter(Boolean).join(' ');
}
