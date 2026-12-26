// Скидка квоты и группы её строк в редакторе: чистая логика (docs/quote-discounts.md, docs/quote-groups.md).

import type { QuoteCalculation, RecordData } from '../api';
import { DECIMAL, equal, inTreeOrder, number, text, withoutLine, type LineDraft } from './quoteLines';
import { t } from './i18n';

export const QUOTE_GROUP_OBJECT = 'quote_group';

export const CUT_KINDS = [
  { value: 'discount_percent', label: '%' },
  { value: 'discount_amount', label: t('amount') },
  { value: 'target_total', label: t('total to reach') },
] as const;
export type CutKind = (typeof CUT_KINDS)[number]['value'];
export type CutSplit = 'Proportionally' | 'Equally';

/** Скидка на все строки квоты или группы: задана одним из трёх полей. */
export interface CutDraft {
  kind: CutKind;
  value: string;
  split: CutSplit;
}

export interface GroupDraft {
  /** Постоянный ключ на экране: у сохранённой — её Id. */
  key: string;
  id: string | null;
  name: string;
  start: string;
  end: string;
  cut: CutDraft;
}

type Values = Record<string, unknown>;

export function cutDraft(record: RecordData | null): CutDraft {
  const kind = CUT_KINDS.find((k) => text(record?.[k.value]) !== '')?.value ?? 'discount_percent';
  return { kind, value: text(record?.[kind]), split: record?.discount_split === 'Equally' ? 'Equally' : 'Proportionally' };
}

export function groupDrafts(answer: QuoteCalculation): GroupDraft[] {
  return (answer.groups ?? []).map((group) => ({
    key: group.id, id: group.id, name: text(group.name), start: text(group.start_date), end: text(group.end_date), cut: cutDraft(group),
  }));
}

/** Что не так со скидкой: такую серверу не посылают. */
export function cutError(cut: CutDraft): string | null {
  const value = number(cut.value);
  if (value !== null && !DECIMAL.test(value)) return t('The discount must be a number, zero or greater, with at most two decimals');
  if (value !== null && cut.kind === 'discount_percent' && Number(value) > 100) return t('The discount cannot be more than 100%');
  return null;
}

export function groupError(group: GroupDraft): string | null {
  if (group.name.trim() === '') return t('Enter the name of the group');
  if (group.start === '' && group.end !== '') return t('Enter the first day of the group');
  if (group.start !== '' && group.end !== '' && group.end < group.start) return t('The last day is before the first');
  return cutError(group.cut);
}

function cutValues(cut: CutDraft): Values {
  const value = number(cut.value);
  return {
    ...Object.fromEntries(CUT_KINDS.map((k) => [k.value, k.value === cut.kind ? value : null])),
    // Способ деления без скидки ничего не значит.
    discount_split: value !== null && cut.split === 'Equally' ? 'Equally' : null,
  };
}

const groupValues = (group: GroupDraft): Values => ({
  name: group.name.trim(), start_date: group.start || null, end_date: group.end || null, ...cutValues(group.cut),
});

const differs = (now: Values, before: Values): Values => Object.fromEntries(Object.entries(now).filter(([name, value]) => value !== before[name]));

/** Поля скидки, которые изменил пользователь. */
export const cutChanges = (cut: CutDraft, loaded: CutDraft): Values => differs(cutValues(cut), cutValues(loaded));

export function groupChanges(group: GroupDraft, loaded: GroupDraft | undefined): Values {
  const now = groupValues(group);
  return loaded ? differs(now, groupValues(loaded)) : Object.fromEntries(Object.entries(now).filter(([, value]) => value !== null));
}

export const isGroupEdited = (group: GroupDraft, loaded: readonly GroupDraft[]): boolean =>
  group.id === null || Object.keys(groupChanges(group, loaded.find((g) => g.key === group.key))).length > 0;

/** Имя уходит в данные: знаки направления письма, которыми `t` обрамляет подставленное, в нём не нужны. */
const stored = (name: string): string => name.replace(/[\u2068\u2069]/g, '');

/** Свободное имя вида «Group 2». */
export function newGroup(key: string, groups: readonly GroupDraft[]): GroupDraft {
  let n = groups.length + 1;
  const named = () => stored(t('Group {n}', { n }));
  while (groups.some((group) => group.name.trim() === named())) n += 1;
  return { key, id: null, name: named(), start: '', end: '', cut: cutDraft(null) };
}

const DAY = 86_400_000;
const parse = (day: string): Date => new Date(`${day}T00:00:00Z`);
const print = (day: Date): string => day.toISOString().slice(0, 10);

/** Первый день через `months` месяцев от `day`; `null` — такого числа в том месяце нет. */
function addMonths(day: Date, months: number): Date | null {
  const next = new Date(day);
  next.setUTCMonth(next.getUTCMonth() + months);
  return next.getUTCDate() === day.getUTCDate() ? next : null;
}

/** Такой же по длине период сразу за этим: целые месяцы — столько же месяцев, иначе — столько же дней. */
export function nextPeriod(start: string, end: string): { start: string; end: string } {
  const [from, next] = [parse(start), new Date(parse(end).getTime() + DAY)];
  const months = (next.getUTCFullYear() - from.getUTCFullYear()) * 12 + next.getUTCMonth() - from.getUTCMonth();
  const whole = months > 0 && addMonths(from, months)?.getTime() === next.getTime() ? addMonths(next, months) : null;
  const after = whole ?? new Date(next.getTime() + (next.getTime() - from.getTime()));
  return { start: print(next), end: print(new Date(after.getTime() - DAY)) };
}

/** «Year 1» — «Year 2»; без номера в конце — «Pilot, next period». */
export function nextName(name: string): string {
  const numbered = /^(.*?)(\d{1,6})$/.exec(name.trim());
  return (numbered ? `${numbered[1]}${Number(numbered[2]) + 1}` : stored(t('{name}, next period', { name: name.trim() }))).slice(0, 80);
}

/**
 * Следующий период: копия группы с датами сразу за ней. Строки копии продолжают прежние, и подписки по ним встанут цепочкой.
 * Отменённое не продолжают; чего ещё не брать, говорит `skip`. `lineOf` — посчитанная строка: из неё берутся атрибуты, которых
 * пользователь не касался.
 */
export function continued(
  group: GroupDraft, drafts: readonly LineDraft[], nextKey: () => string, lineOf: (key: string) => RecordData | undefined,
  skip: (draft: LineDraft) => boolean,
): { group: GroupDraft; lines: LineDraft[] } {
  const copy: GroupDraft = { ...group, key: nextKey(), id: null, name: nextName(group.name), ...nextPeriod(group.start, group.end) };
  const keys = new Map<string, string>();
  const lines: LineDraft[] = [];
  for (const draft of inTreeOrder(drafts)) {
    if (draft.groupKey !== group.key) continue;
    const line = lineOf(draft.key);
    const parentKey = draft.parentKey === null ? null : keys.get(draft.parentKey);
    const gone = Number(number(draft.parentKey === null ? draft.quantity : draft.componentQuantity) ?? '1') === 0;
    // Без бандла нет и его состава.
    if (parentKey === undefined || gone || skip(draft)) continue;
    const key = nextKey();
    keys.set(draft.key, key);
    const attributes = Object.fromEntries(Object.entries({ ...((line?.attributes ?? {}) as Values), ...draft.attributes }).filter(([, value]) => value !== null));
    lines.push({
      ...draft, key, id: null, parentKey, groupKey: copy.key, amendment: false, start: '', term: '', end: '', termKind: 'periods',
      attributes: attributes as LineDraft['attributes'], usage: draft.usage, listed: true, continues: line?.selling_model === 'Evergreen' ? null : draft.key,
    });
  }
  return { group: copy, lines };
}

/** Квота без группы и её строк. */
export function withoutGroup(drafts: readonly LineDraft[], key: string): LineDraft[] {
  return drafts.filter((line) => line.groupKey === key && line.parentKey === null).reduce((rest, line) => withoutLine(rest, line.key), [...drafts]);
}

const sameCut = (a: CutDraft, b: CutDraft): boolean => {
  const [x, y] = [number(a.value), number(b.value)];
  return x === null || y === null ? x === y : a.kind === b.kind && a.split === b.split && equal(a.value, b.value);
};

/** Своя правка скидки поверх чужой. */
export const rebaseCut = (mine: CutDraft, old: CutDraft, fresh: CutDraft): CutDraft => (sameCut(mine, old) ? fresh : mine);

export interface RebasedGroups {
  groups: GroupDraft[];
  /** Новые группы, которые прошлый Save всё-таки сохранил: ключ на экране — Id. */
  saved: Map<string, string>;
  /** Имена групп, правки которых положить некуда. */
  lost: string[];
}

/** Правки групп поверх того, что стало на сервере; как `rebase` у строк. */
export function rebaseGroups(mine: readonly GroupDraft[], loaded: readonly GroupDraft[], fresh: readonly GroupDraft[], uncertain: boolean): RebasedGroups {
  const before = new Map(loaded.map((group) => [group.key, group]));
  const now = new Map(mine.map((group) => [group.key, group]));
  const groups = fresh.flatMap((group) => {
    const old = before.get(group.key);
    if (!old) return [group];
    const draft = now.get(group.key);
    if (!draft) return [];
    const pick = (name: 'name' | 'start' | 'end') => (draft[name] === old[name] ? group[name] : draft[name]);
    return [{ ...group, name: pick('name'), start: pick('start'), end: pick('end'), cut: rebaseCut(draft.cut, old.cut, group.cut) }];
  });
  const appeared = uncertain ? fresh.filter((group) => !before.has(group.key)) : [];
  const saved = new Map<string, string>();
  for (const draft of mine) {
    if (draft.id !== null) continue;
    const at = appeared.findIndex((group) => group.name === draft.name.trim() && group.start === draft.start && group.end === draft.end && sameCut(draft.cut, group.cut));
    const [same] = at >= 0 ? appeared.splice(at, 1) : [];
    if (same) saved.set(draft.key, same.key);
    else groups.push(draft);
  }
  const alive = new Set(fresh.map((group) => group.key));
  const lost = mine.filter((group) => group.id !== null && !alive.has(group.key) && isGroupEdited(group, loaded)).map((group) => group.name);
  return { groups, saved, lost };
}
