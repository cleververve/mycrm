import type { TriggerEvent, TriggerInput, TriggerScope, TriggerTiming } from '../api';

import { t } from './i18n';

/** На месте id в адресе страницы триггера, которого ещё нет. */
export const NEW_TRIGGER = 'new';

export const TRIGGER_EVENTS: { value: TriggerEvent; label: string }[] = [
  { value: 'insert', label: t('Insert', {}, 'event') },
  { value: 'update', label: t('Update', {}, 'event') },
  { value: 'delete', label: t('Delete', {}, 'event') },
  { value: 'undelete', label: t('Undelete', {}, 'event') },
];

/** События, доступные до и после записи: восстановленная запись бывает только «после». */
export function eventsFor(timing: TriggerTiming): TriggerEvent[] {
  return TRIGGER_EVENTS.map((e) => e.value).filter((e) => timing === 'after' || e !== 'undelete');
}

/** Выбранные события в порядке `TRIGGER_EVENTS`. */
const orderedEvents = (events: TriggerEvent[]) => TRIGGER_EVENTS.map((e) => e.value).filter((e) => events.includes(e));

/** Событие посреди фразы. */
const EVENT_IN_MOMENT: Record<TriggerEvent, string> = {
  insert: t('insert'),
  update: t('update'),
  delete: t('delete'),
  undelete: t('undelete'),
};

/** «Before insert, update». */
export function triggerMoment({ timing, events }: Pick<TriggerInput, 'timing' | 'events'>): string {
  const names = orderedEvents(events).map((e) => EVENT_IN_MOMENT[e]).join(', ');
  return timing === 'before' ? t('Before {events}', { events: names }) : t('After {events}', { events: names });
}

/** Как часто вызывается триггер (docs/bulk-save.md). */
export const TRIGGER_SCOPES: { value: TriggerScope; label: string }[] = [
  { value: 'record', label: t('Once per record') },
  { value: 'batch', label: t('Once for the whole batch') },
];

/** Заготовка кода нового триггера. */
export function templateFor(scope: TriggerScope): string {
  return scope === 'batch'
    ? `// Runs once for all records saved together: change their fields or reject some of them.
// records.forEach((r) => {
//   if (changed(r, 'phone') && !r.phone) fail(r, 'Phone is required', 'phone');
// });
`
    : `// Runs before the record is saved: change its fields or reject the save.
// if (changed('phone') && !record.phone) fail('Phone is required', 'phone');
`;
}

export function newTrigger(): TriggerInput {
  return {
    label: '',
    active: true,
    timing: 'before',
    events: ['insert', 'update'],
    scope: 'record',
    order: 0,
    source: templateFor('record'),
  };
}

/**
 * Черновик с другим видом. Нетронутая заготовка меняется на заготовку нового вида:
 * у пакетного — пример с `records.forEach`.
 */
export function withScope(draft: TriggerInput, scope: TriggerScope): TriggerInput {
  const source = draft.source === templateFor(draft.scope) ? templateFor(scope) : draft.source;
  return { ...draft, scope, source };
}

export function isChanged(draft: TriggerInput, saved: TriggerInput | null): boolean {
  const from = saved ?? newTrigger();
  return (
    draft.label.trim() !== from.label ||
    draft.active !== from.active ||
    draft.timing !== from.timing ||
    orderedEvents(draft.events).join() !== orderedEvents(from.events).join() ||
    draft.scope !== from.scope ||
    draft.order !== from.order ||
    draft.source !== from.source
  );
}

const notAnObject = () =>
  t('Values must be a JSON object, for example {example}', {
    example: '{ "phone": "555" }', // not-translated: код
  });

/** Значения для пробного запуска: JSON-объект либо ничего. */
export function parseValues(text: string): Record<string, unknown> {
  if (text.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(notAnObject());
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(notAnObject());
  }
  return parsed as Record<string, unknown>;
}

/** Значение поля в итогах пробного запуска. */
export function shownValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export interface Suggestion {
  label: string;
  detail?: string;
  /** Вид значка в списке. */
  type: 'property' | 'function' | 'variable' | 'class';
}

/** Что предлагать при наборе: поля записи, объекты и функции, доступные триггеру. */
export interface Vocabulary {
  fields: { name: string; label: string }[];
  objects: { name: string; label: string }[];
  /** Вид триггера: у пакетного — `records`, `changed(record, field)`, `fail(record, …)`. */
  scope?: TriggerScope;
}

const COMMON: Suggestion[] = [
  { label: 'event', detail: "'insert' | 'update' | …", type: 'variable' },
  { label: 'user', detail: t('who saves the record'), type: 'variable' },
  { label: 'db', detail: t('other records'), type: 'variable' },
  { label: 'today', detail: '(days?): string', type: 'function' },
];

const GLOBALS: Record<TriggerScope, Suggestion[]> = {
  record: [
    { label: 'record', detail: t('the record'), type: 'variable' },
    { label: 'old', detail: t('its values before the update'), type: 'variable' },
    ...COMMON,
    { label: 'changed', detail: '(field): boolean', type: 'function' },
    { label: 'fail', detail: '(message, field?)', type: 'function' },
  ],
  batch: [
    { label: 'records', detail: t('the records saved together'), type: 'variable' },
    { label: 'old', detail: t('values before the update, by Id'), type: 'variable' },
    ...COMMON,
    { label: 'changed', detail: '(record, field): boolean', type: 'function' },
    { label: 'fail', detail: '(record, message, field?)', type: 'function' },
  ],
};

const DB: Suggestion[] = [
  { label: 'get', detail: '(object, id)', type: 'function' },
  { label: 'query', detail: '(object, options?)', type: 'function' },
  { label: 'count', detail: '(object, options?)', type: 'function' },
  { label: 'insert', detail: '(object, values | values[])', type: 'function' },
  { label: 'update', detail: '(object, id, values) | (object, [{ id, …values }])', type: 'function' },
  { label: 'delete', detail: '(object, id)', type: 'function' },
];

const USER: Suggestion[] = ['id', 'name', 'username', 'role', 'roles', 'is_admin'].map((label) => ({ label, type: 'property' }));

/**
 * Имена, связанные с элементом `records` в `records.forEach((r) => …)` (и `map`, `filter`,
 * …) и в `for (const r of records)`. Ищутся в тексте до курсора; о границах блоков
 * подсказка не знает, поэтому имя действует до конца текста.
 */
export function recordNames(text: string): string[] {
  const names = new Set<string>();
  const callback = /\brecords\s*\.\s*\w+\(\s*(?:async\s+)?(?:function\s*[\w$]*\s*)?\(?\s*([A-Za-z_$][\w$]*)/g;
  const loop = /\bfor\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+records\s*\)/g;
  for (const pattern of [callback, loop]) {
    for (const found of text.matchAll(pattern)) names.add(found[1]!);
  }
  return [...names];
}

const escapeRegExp = (text: string) => text.replace(/[$^\\.*+?()[\]{}|]/g, '\\$&');

/**
 * Подсказки для места, перед которым стоит `before` (текст строки до курсора).
 * `earlier` — текст до этой строки: из него берутся имена элементов `records`.
 * `typed` — уже набранная часть слова; `null` — подсказывать нечего.
 */
export function suggest(
  before: string,
  { fields, objects, scope = 'record' }: Vocabulary,
  earlier = '',
): { typed: string; options: Suggestion[] } | null {
  const named = (items: { name: string; label: string }[], type: Suggestion['type']): Suggestion[] =>
    items.map((item) => ({ label: item.name, detail: item.label, type }));

  // У пакетного поля есть у элементов `records`, у `old[id]` и у имён, связанных с записью пачки.
  const bound = scope === 'batch' ? recordNames(earlier + before).map(escapeRegExp) : [];
  const owners = ['records\\[[^\\]]*\\]', 'old\\[[^\\]]*\\]', 'db', 'user', ...bound].join('|');
  const member =
    scope === 'batch'
      ? new RegExp(`(^|[^\\w$.])(${owners})(?:[!?]?\\.)(\\w*)$`).exec(before)
      : /(^|[^\w$.])(record|old|db|user)(?:[!?]?\.)(\w*)$/.exec(before);
  if (member) {
    const options = member[2] === 'db' ? DB : member[2] === 'user' ? USER : named(fields, 'property');
    return { typed: member[3] ?? '', options };
  }
  const object = /\bdb\.\w+\(\s*['"`](\w*)$/.exec(before);
  if (object) return { typed: object[1] ?? '', options: named(objects, 'class') };
  const field =
    scope === 'batch' ? /\bchanged\([^,()]+,\s*['"`](\w*)$/.exec(before) : /\bchanged\(\s*['"`](\w*)$/.exec(before);
  if (field) return { typed: field[1] ?? '', options: named(fields, 'property') };
  const word = /(^|[^\w$.'"`])([a-z]\w*)$/.exec(before);
  // Внутри строки и комментария — нечётное число кавычек или `//` — не мешаем.
  if (word && !insideText(before)) return { typed: word[2] ?? '', options: GLOBALS[scope] };
  return null;
}

function insideText(before: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < before.length; i++) {
    const char = before[i]!;
    if (quote) {
      if (char === '\\') i++;
      else if (char === quote) quote = null;
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if (char === '/' && before[i + 1] === '/') {
      return true;
    }
  }
  return quote !== null;
}
