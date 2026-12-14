import type { TriggerEvent, TriggerInput, TriggerTiming } from '../api';

/** На месте id в адресе страницы триггера, которого ещё нет. */
export const NEW_TRIGGER = 'new';

export const TRIGGER_EVENTS: { value: TriggerEvent; label: string }[] = [
  { value: 'insert', label: 'Insert' },
  { value: 'update', label: 'Update' },
  { value: 'delete', label: 'Delete' },
  { value: 'undelete', label: 'Undelete' },
];

/** События, доступные до и после записи: восстановленная запись бывает только «после». */
export function eventsFor(timing: TriggerTiming): TriggerEvent[] {
  return TRIGGER_EVENTS.map((e) => e.value).filter((e) => timing === 'after' || e !== 'undelete');
}

/** «Before insert, update». */
export function triggerMoment({ timing, events }: Pick<TriggerInput, 'timing' | 'events'>): string {
  const ordered = TRIGGER_EVENTS.map((e) => e.value).filter((e) => events.includes(e));
  return `${timing === 'before' ? 'Before' : 'After'} ${ordered.join(', ')}`;
}

export function newTrigger(): TriggerInput {
  return {
    label: '',
    active: true,
    timing: 'before',
    events: ['insert', 'update'],
    order: 0,
    source: `// Runs before the record is saved: change its fields or reject the save.
// if (changed('phone') && !record.phone) fail('Phone is required', 'phone');
`,
  };
}

export function isChanged(draft: TriggerInput, saved: TriggerInput | null): boolean {
  const from = saved ?? newTrigger();
  return (
    draft.label.trim() !== from.label ||
    draft.active !== from.active ||
    draft.timing !== from.timing ||
    triggerMoment(draft) !== triggerMoment(from) ||
    draft.order !== from.order ||
    draft.source !== from.source
  );
}

/** Значения для пробного запуска: JSON-объект либо ничего. */
export function parseValues(text: string): Record<string, unknown> {
  if (text.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Values must be a JSON object, for example { "phone": "555" }');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Values must be a JSON object, for example { "phone": "555" }');
  }
  return parsed as Record<string, unknown>;
}

/** Строка кода, на которую жалуется сервер при сохранении: «line 3: …». */
export function errorLine(message: string): number | null {
  const match = /^line (\d+): /.exec(message);
  return match ? Number(match[1]) : null;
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
}

const GLOBALS: Suggestion[] = [
  { label: 'record', detail: 'the record', type: 'variable' },
  { label: 'old', detail: 'its values before the update', type: 'variable' },
  { label: 'event', detail: "'insert' | 'update' | …", type: 'variable' },
  { label: 'user', detail: 'who saves the record', type: 'variable' },
  { label: 'db', detail: 'other records', type: 'variable' },
  { label: 'changed', detail: '(field): boolean', type: 'function' },
  { label: 'fail', detail: '(message, field?)', type: 'function' },
  { label: 'today', detail: '(days?): string', type: 'function' },
];

const DB: Suggestion[] = [
  { label: 'get', detail: '(object, id)', type: 'function' },
  { label: 'query', detail: '(object, options?)', type: 'function' },
  { label: 'count', detail: '(object, options?)', type: 'function' },
  { label: 'insert', detail: '(object, values)', type: 'function' },
  { label: 'update', detail: '(object, id, values)', type: 'function' },
  { label: 'delete', detail: '(object, id)', type: 'function' },
];

const USER: Suggestion[] = ['id', 'name', 'username', 'role', 'is_admin'].map((label) => ({ label, type: 'property' }));

/**
 * Подсказки для места, перед которым стоит `before` (текст строки до курсора).
 * `typed` — уже набранная часть слова; `null` — подсказывать нечего.
 */
export function suggest(
  before: string,
  { fields, objects }: Vocabulary,
): { typed: string; options: Suggestion[] } | null {
  const named = (items: { name: string; label: string }[], type: Suggestion['type']): Suggestion[] =>
    items.map((item) => ({ label: item.name, detail: item.label, type }));

  const member = /(^|[^\w$.])(record|old|db|user)(?:[!?]?\.)(\w*)$/.exec(before);
  if (member) {
    const options = member[2] === 'db' ? DB : member[2] === 'user' ? USER : named(fields, 'property');
    return { typed: member[3] ?? '', options };
  }
  const object = /\bdb\.\w+\(\s*['"`](\w*)$/.exec(before);
  if (object) return { typed: object[1] ?? '', options: named(objects, 'class') };
  const field = /\bchanged\(\s*['"`](\w*)$/.exec(before);
  if (field) return { typed: field[1] ?? '', options: named(fields, 'property') };
  const word = /(^|[^\w$.'"`])([a-z]\w*)$/.exec(before);
  // Внутри строки и комментария — нечётное число кавычек или `//` — не мешаем.
  if (word && !insideText(before)) return { typed: word[2] ?? '', options: GLOBALS };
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
