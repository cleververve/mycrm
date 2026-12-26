// Activity Timeline (docs/activities.md, MC-42): блок страницы, фильтр, строки ленты и краткая форма
// активности. Без React и без сети.
//
// Какие бывают активности, лента знает только из видов (`GET /api/objects/{object}/timeline`): вид
// называет объект, поле даты, чем активность завершается и что подставить в новую. Своих имён
// объектов и полей здесь нет, кроме общих для всякой записи (`name`, `owner_id`, `visibility`).

import type {
  ActivityKind,
  FieldMeta,
  ObjectDescribe,
  RecordData,
  TimelineBlock,
  TimelineChild,
  TimelineFilter,
  TimelineInfo,
  TimelinePage,
  TimelineRange,
  TimelineRow,
} from '../api';
import { detailFields, formFields, formatDateTime, formatValue, isReference, systemInfoFields, toFormValue, toLocalInput, type FormValues } from './fields';
import { inSentence, known, locale as shownLocale, msg, t } from './i18n';
import { localDay } from './periods';

/** Заголовок блока без своей подписи. */
export const TIMELINE_TITLE = msg('Activity');

/** Сколько активностей раздела показано сразу и догружается по «Show more»: на карточке и на своей странице. */
export const TIMELINE_ROWS = 20;
export const TIMELINE_PAGE_ROWS = 50;
/** Больше за один запрос сервер не отдаёт. */
export const MAX_TIMELINE_ROWS = 100;

/** Объекты, у которых лента стоит на стандартной странице. */
const STANDARD_OBJECTS = ['lead', 'contact', 'account', 'opportunity', 'sales_order', 'order_line'];

// --- Блок страницы ------------------------------------------------------------------

export const newTimelineBlock = (): TimelineBlock => ({ type: 'timeline', label: null, rollup: null, visibility: null });

export const timelineTitle = (block: Pick<TimelineBlock, 'label'>) => block.label?.trim() || known(TIMELINE_TITLE);

/** Блок в том виде, в каком его хранит сервер: пустой заголовок и пустые условия — `null`. */
export function storedTimeline(block: TimelineBlock): TimelineBlock {
  return {
    type: 'timeline',
    label: block.label?.trim() || null,
    rollup: block.rollup && block.rollup.map(({ object, field }) => ({ object, field })),
    visibility: block.visibility && block.visibility.conditions.length > 0 ? block.visibility : null,
  };
}

/** Есть ли пользователю что показать в ленте объекта. */
export const hasActivities = (describe: Pick<ObjectDescribe, 'activities'>) => (describe.activities ?? []).length > 0;

/** Стоит ли лента на стандартной странице объекта. */
export const onStandardPage = (describe: Pick<ObjectDescribe, 'name' | 'activities'>) =>
  STANDARD_OBJECTS.includes(describe.name) && hasActivities(describe);

export const childKey = (child: TimelineChild) => `${child.object}.${child.field}`;

/** Чьи ещё активности показывает блок: выбранное в нём либо стандартный набор объекта. */
export const chosenChildren = (block: Pick<TimelineBlock, 'rollup'>, info: TimelineInfo): TimelineChild[] =>
  block.rollup ?? info.default_rollup;

/** Набор после того, как связь включили или выключили; порядок — как у сервера. */
export function toggleChild(block: Pick<TimelineBlock, 'rollup'>, info: TimelineInfo, child: TimelineChild, on: boolean): TimelineChild[] {
  const chosen = new Set(chosenChildren(block, info).map(childKey));
  if (on) chosen.add(childKey(child));
  else chosen.delete(childKey(child));
  return info.rollup.filter((c) => chosen.has(childKey(c)));
}

/**
 * Связи для запроса ленты; `null` — стандартный набор. Связь, которой у объекта больше нет, пропускается:
 * из-за неё сервер отказал бы всей ленте.
 */
export function requestedChildren(block: Pick<TimelineBlock, 'rollup'>, info: TimelineInfo): TimelineChild[] | null {
  if (block.rollup === null) return null;
  const known = new Set(info.rollup.map(childKey));
  return block.rollup.filter((c) => known.has(childKey(c)));
}

// --- Фильтр -------------------------------------------------------------------------

export const DEFAULT_FILTER: TimelineFilter = { range: 'all', mine: false, kinds: null, sort: 'newest' };

export const RANGES: { value: TimelineRange; label: string }[] = [
  { value: 'all', label: t('All time') },
  { value: 'last_7', label: t('Last 7 days') },
  { value: 'next_7', label: t('Next 7 days') },
  { value: 'last_30', label: t('Last 30 days') },
];

export const isDefaultFilter = (filter: TimelineFilter) =>
  filter.range === 'all' && !filter.mine && filter.kinds === null && filter.sort === 'newest';

/** Прячет ли фильтр активности; порядок ничего не прячет. */
export const hidesActivities = (filter: TimelineFilter) => filter.range !== 'all' || filter.mine || filter.kinds !== null;

/** Виды после флажка. Отмечены все — `null`: тогда лента покажет и вид, который появится потом. */
export function toggleKind(filter: TimelineFilter, kinds: readonly ActivityKind[], key: string, on: boolean): string[] | null {
  const chosen = new Set(filter.kinds ?? kinds.map((k) => k.key));
  if (on) chosen.add(key);
  else chosen.delete(key);
  const next = kinds.map((k) => k.key).filter((k) => chosen.has(k));
  return next.length === kinds.length ? null : next;
}

/** «All time • My activities • Call, Task». */
export function filterText(filter: TimelineFilter, kinds: readonly ActivityKind[]): string {
  const range = RANGES.find((r) => r.value === filter.range)?.label ?? filter.range;
  const chosen = filter.kinds;
  const types = chosen === null ? t('All types') : kinds.filter((k) => chosen.includes(k.key)).map((k) => k.label).join(', ');
  return [range, filter.mine ? t('My activities') : t('All activities'), types].join(' • ');
}

// --- Строки ленты -------------------------------------------------------------------

export type TimelineSection = 'upcoming' | 'past';

/** Просрочена ли предстоящая: такое бывает только у того, что выполняют. */
export function isOverdue(row: TimelineRow, kind: ActivityKind, describe: ObjectDescribe, now: Date = new Date()): boolean {
  if (kind.done_field === null) return false;
  const value = row.record[kind.date_field];
  if (typeof value !== 'string' || value === '') return false;
  const type = describe.fields.find((f) => f.name === kind.date_field)?.type;
  return type === 'date' ? value.slice(0, 10) < localDay(now) : new Date(value) < now;
}

/** Дата строки: срок или начало у предстоящей, у прошедшей — когда состоялась. */
export function rowDate(row: TimelineRow, kind: ActivityKind, section: TimelineSection, describe: ObjectDescribe): string {
  const filled = (name: string | null) => name !== null && typeof row.record[name] === 'string' && row.record[name] !== '';
  const name = section === 'past' && filled(kind.done_date_field) ? kind.done_date_field : kind.date_field;
  const field = describe.fields.find((f) => f.name === name);
  if (field && name && filled(name)) return formatValue(field, row.record[name]);
  // Выполненная без единой даты стоит в истории по дню создания.
  return section === 'past' && row.at ? formatDateTime(row.at) : t('No due date');
}

const article = (word: string) => (/^[aeiou]/i.test(word) ? 'an' : 'a');

/** «You have an upcoming task», «Ann had a call»; `owner` — `null`, если имя владельца скрыто. */
export function rowPhrase(kind: ActivityKind, section: TimelineSection, overdue: boolean, owner: { name: string; me: boolean } | null): string {
  const activity = inSentence(kind.label);
  if (section === 'past') {
    // Артикль — по слову, которое показано.
    const an = article(activity) === 'an';
    if (owner === null) return an ? t('Someone had an {activity}', { activity }) : t('Someone had a {activity}', { activity });
    if (owner.me) return an ? t('You had an {activity}', { activity }) : t('You had a {activity}', { activity });
    return an ? t('{name} had an {activity}', { name: owner.name, activity }) : t('{name} had a {activity}', { name: owner.name, activity });
  }
  if (owner === null) return overdue ? t('Someone has an overdue {activity}', { activity }) : t('Someone has an upcoming {activity}', { activity });
  if (owner.me) return overdue ? t('You have an overdue {activity}', { activity }) : t('You have an upcoming {activity}', { activity });
  return overdue ? t('{name} has an overdue {activity}', { name: owner.name, activity }) : t('{name} has an upcoming {activity}', { name: owner.name, activity });
}

/** Другие записи, к которым относится активность: без самой записи страницы и без людей. */
export function otherRecords(row: TimelineRow, describe: ObjectDescribe, pageRecord: string): string[] {
  const ids = describe.fields
    .filter((f) => isReference(f) && f.references !== 'app_user')
    .map((f) => row.record[f.name])
    .filter((id): id is string => typeof id === 'string' && id !== '' && id !== pageRecord);
  return [...new Set(ids)];
}

/** Заполненные поля раскрытой строки; название и пустое не повторяются. */
export function rowFields(row: TimelineRow, describe: ObjectDescribe): FieldMeta[] {
  const system = new Set(systemInfoFields(describe).map((f) => f.name));
  return detailFields(describe).filter((f) => {
    const value = row.record[f.name];
    if (f.name === 'name' || system.has(f.name) || f.type === 'checkbox') return false;
    return value !== null && value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0);
  });
}

export interface TimelineMonth {
  key: string;
  label: string;
  rows: TimelineRow[];
}

/** История по месяцам в поясе пользователя; порядок строк — серверный. */
export function byMonth(rows: readonly TimelineRow[], locale: string | undefined = shownLocale()): TimelineMonth[] {
  const months: TimelineMonth[] = [];
  for (const row of rows) {
    const date = row.at === null ? null : new Date(row.at);
    const key = date === null ? '' : localDay(date).slice(0, 7);
    const last = months.at(-1);
    if (last?.key === key) last.rows.push(row);
    else months.push({ key, label: date?.toLocaleDateString(locale, { month: 'long', year: 'numeric' }) ?? '', rows: [row] });
  }
  return months;
}

/** Раздел после «Show more». Активность, которую за это время сдвинули, второй раз не показывается. */
export function withMoreRows(shown: TimelinePage, page: TimelinePage): TimelinePage {
  const known = new Set(shown.rows.map((r) => r.record.id));
  return { rows: [...shown.rows, ...page.rows.filter((r) => !known.has(r.record.id))], next: page.next };
}

// --- Краткая форма --------------------------------------------------------------------

/** Записывает ли вид уже состоявшееся: новая активность сразу завершена (звонок). */
export function isLogged(kind: ActivityKind): boolean {
  const completion = Object.entries(kind.completion ?? {});
  return completion.length > 0 && completion.every(([field, value]) => kind.defaults[field] === value);
}

/** «New Event», «Log a Call». */
export const createLabel = (kind: ActivityKind): string => {
  const activity = kind.label;
  if (!isLogged(kind)) return t('New {activity}', { activity });
  return article(activity) === 'an' ? t('Log an {activity}', { activity }) : t('Log a {activity}', { activity });
};

/** Ближайший целый час и час спустя — для `<input type="datetime-local">`. */
function nextHour(now: Date, plus: number): string {
  const at = new Date(now);
  at.setMinutes(0, 0, 0);
  at.setHours(at.getHours() + 1 + plus);
  return toLocalInput(at.toISOString());
}

/**
 * Значения новой активности: ссылка на запись страницы и то, что задаёт вид. Встрече (есть и начало,
 * и конец со временем) предлагается ближайший час.
 */
export function newActivityValues(kind: ActivityKind, describe: ObjectDescribe, recordId: string, now: Date = new Date()): FormValues {
  const byName = new Map(describe.fields.map((f) => [f.name, f]));
  const values: FormValues = {};
  if (byName.get(kind.date_field)?.type === 'datetime' && byName.get(kind.end_field ?? '')?.type === 'datetime') {
    values[kind.date_field] = nextHour(now, 0);
    values[kind.end_field as string] = nextHour(now, 1);
  }
  for (const [name, value] of Object.entries(kind.defaults)) {
    const field = byName.get(name);
    if (field) values[name] = toFormValue(field, value);
  }
  if (kind.link_field !== null) values[kind.link_field] = recordId;
  return values;
}

/**
 * Поля формы активности: `main` — видны сразу, `more` — по «More fields». Сразу видны название, даты,
 * ответственный, обязательные, примечание и видимость; у записанного звонка вместо срока — когда он был,
 * у существующей — ещё и то, чем она завершается (статус).
 */
export function activityFields(kind: ActivityKind, describe: ObjectDescribe, record: RecordData | null): { main: FieldMeta[]; more: FieldMeta[] } {
  const fields = formFields(describe, record === null);
  const done = record === null ? isLogged(kind) : kind.done_field !== null && record[kind.done_field] === true;
  const dates = done && kind.done_date_field !== null ? [kind.done_date_field] : [kind.date_field, kind.end_field];
  const preset = new Set(record === null ? [...Object.keys(kind.defaults), kind.link_field] : []);
  const first = ['name', ...dates, 'owner_id', ...(record === null ? [] : Object.keys(kind.completion ?? {}))];
  const last = fields.filter((f) => f.type === 'textarea' || f.name === 'visibility').map((f) => f.name);
  const required = fields.filter((f) => f.required && !preset.has(f.name) && !last.includes(f.name)).map((f) => f.name);
  const names = [...new Set([...first, ...required, ...last])];
  const main = names.flatMap((name) => fields.filter((f) => f.name === name));
  return { main, more: fields.filter((f) => !main.includes(f)) };
}
