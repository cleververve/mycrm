// Связанные списки карточки: чистая логика, без React и без сети.
//
// Связанный список — записи другого объекта, которые ссылаются на эту. Список
// стоит на странице записи блоком (`lib/page.ts`) и называет связь (дочерний
// объект и его поле), колонки, порядок, число строк и условия видимости. На
// стандартной странице — все связи объекта со стандартными колонками.

import type { ChildRelationship, FieldMeta, ObjectDescribe, ObjectInfo, RelatedListItem } from '../api';
import { ROLE_OBJECT, USER_OBJECT } from './access';
import { availableListFields, isReference, relatedListFields } from './fields';
import { INVOICE_LINE_OBJECT, INVOICE_OBJECT } from './invoices';
import { ORDER_LINE_OBJECT, ORDER_OBJECT } from './orders';
import { canSort } from './relatedFields';

/** Столько записей и в таком порядке показывает список, которому не задали иного. */
export const DEFAULT_ROWS = 10;
export const DEFAULT_SORT = 'created_date';
export const ROW_CHOICES = [5, 10, 25, 50];
/** Больше колонок сервер не примет. */
export const MAX_LIST_COLUMNS = 15;

type Relationship = Pick<ChildRelationship, 'object' | 'field'>;

/** Связь одной строкой: по ней списки различаются. */
export const listKey = (item: Relationship) => `${item.object}.${item.field}`;

/** Список связи, каким он был бы без настройки. */
export function standardList(relationship: Relationship): RelatedListItem {
  return {
    object: relationship.object,
    field: relationship.field,
    label: null,
    columns: null,
    sort: DEFAULT_SORT,
    rows: DEFAULT_ROWS,
    visibility: null,
  };
}

/**
 * Стандартный набор: все связи объекта. У пользователя списков нет: на него
 * ссылается владелец почти каждой записи. `usersPanel` — под страницей роли стоит панель
 * «Users» (её видит администратор): список пользователей по основной роли повторял бы её.
 */
export function standardLists(describe: ObjectDescribe, usersPanel = false): RelatedListItem[] {
  if (describe.name === USER_OBJECT) return [];
  const repeated = (r: ObjectDescribe['child_relationships'][number]) =>
    // Строки заказа и счёта карточка показывает сама.
    (describe.name === INVOICE_OBJECT && r.object === INVOICE_LINE_OBJECT && r.field === 'invoice_id') ||
    (describe.name === ORDER_OBJECT && r.object === ORDER_LINE_OBJECT && r.field === 'sales_order_id') ||
    (usersPanel && describe.name === ROLE_OBJECT && r.object === USER_OBJECT && r.field === 'role_id');
  return describe.child_relationships.filter((r) => !repeated(r)).map(standardList);
}

/**
 * Заголовок списка: заданный, иначе подпись дочернего объекта. Две связи
 * одного объекта различает название поля.
 */
export function listTitle(
  item: Pick<RelatedListItem, 'object' | 'field' | 'label'>,
  describe: ObjectDescribe,
  child: ObjectDescribe,
): string {
  const label = item.label?.trim();
  if (label) return label;
  const several = describe.child_relationships.filter((r) => r.object === item.object).length > 1;
  const field = child.fields.find((f) => f.name === item.field);
  return several ? `${child.label} — ${field?.label ?? item.field}` : child.label;
}

// --- Колонки и порядок ---------------------------------------------------------

/** Поля, которые можно сделать колонкой: все, кроме самой ссылки на главную запись. */
export function columnChoices(child: ObjectDescribe, field: string): FieldMeta[] {
  return availableListFields(child).filter((f) => f.name !== field);
}

/**
 * Колонки списка: заданные — те из них, что ещё есть у объекта, — либо
 * стандартные. Name ведёт на карточку записи, поэтому есть всегда.
 */
export function listColumns(item: Pick<RelatedListItem, 'field' | 'columns'>, child: ObjectDescribe): FieldMeta[] {
  if (item.columns === null) return relatedListFields(child, item.field);
  const byName = new Map(child.fields.map((f) => [f.name, f]));
  const chosen = [...new Set(item.columns)].flatMap((name) => byName.get(name) ?? []);
  const name = byName.get('name');
  return name && !chosen.includes(name) ? [name, ...chosen] : chosen;
}

/** Колонки для хранения: стандартный набор хранится как `null`. */
function columnsToKeep(names: string[], item: Pick<RelatedListItem, 'field'>, child: ObjectDescribe): string[] | null {
  const standard = relatedListFields(child, item.field).map((f) => f.name);
  return names.length === standard.length && names.every((name, i) => name === standard[i]) ? null : names;
}

const columnNames = (item: Pick<RelatedListItem, 'field' | 'columns'>, child: ObjectDescribe) =>
  listColumns(item, child).map((f) => f.name);

/** Поля, которые ещё можно добавить колонкой; пусто, когда колонок уже предельное число. */
export function addableColumns(item: Pick<RelatedListItem, 'field' | 'columns'>, child: ObjectDescribe): FieldMeta[] {
  const shown = new Set(columnNames(item, child));
  if (shown.size >= MAX_LIST_COLUMNS) return [];
  return columnChoices(child, item.field).filter((f) => !shown.has(f.name));
}

/** Добавляет колонку в конец. */
export function addColumn(item: RelatedListItem, child: ObjectDescribe, name: string): string[] | null {
  const names = columnNames(item, child);
  if (names.includes(name) || names.length >= MAX_LIST_COLUMNS) return item.columns;
  return columnsToKeep([...names, name], item, child);
}

/** Убирает колонку; Name убрать нельзя. */
export function removeColumn(item: RelatedListItem, child: ObjectDescribe, name: string): string[] | null {
  if (name === 'name') return item.columns;
  return columnsToKeep(
    columnNames(item, child).filter((n) => n !== name),
    item,
    child,
  );
}

/** Сдвигает колонку на `delta` мест; за край не уходит. */
export function moveColumn(item: RelatedListItem, child: ObjectDescribe, name: string, delta: number): string[] | null {
  const names = columnNames(item, child);
  const index = names.indexOf(name);
  const target = index + delta;
  const other = names[target];
  if (index < 0 || other === undefined) return item.columns;
  names[target] = name;
  names[index] = other;
  return columnsToKeep(names, item, child);
}

/** Поле порядка без знака направления. */
export const sortField = (sort: string) => sort.replace(/^-/, '');
export const isDescending = (sort: string) => sort.startsWith('-');
export const sortBy = (field: string, descending: boolean) => (descending ? `-${field}` : field);

/** Поля, по которым список можно упорядочить. */
export function sortChoices(child: ObjectDescribe, objects: ObjectInfo[]): FieldMeta[] {
  return availableListFields(child).filter((f) => f.type !== 'textarea' && canSort(f, objects));
}

/**
 * Порядок, с которым список можно запросить. Ссылка сортируется по названию
 * записи за ней, а оно доступно, только если пользователь читает её объект;
 * иначе, как и для поля, которого уже нет, — порядок стандартный: от него
 * состав списка не зависит, и отказывать из-за него незачем.
 */
export function usableSort(sort: string, child: ObjectDescribe, objects: ObjectInfo[]): string {
  const field = child.fields.find((f) => f.name === sortField(sort));
  if (!field) return DEFAULT_SORT;
  return isReference(field) && !canSort(field, objects) ? DEFAULT_SORT : sort;
}

// --- Правка -------------------------------------------------------------------

/** Связи, списков которых на форме нет: их можно добавить. */
export function unusedRelationships(describe: ObjectDescribe, lists: Relationship[]): ChildRelationship[] {
  const used = new Set(lists.map(listKey));
  return describe.child_relationships.filter((r) => !used.has(listKey(r)));
}

/** Список в том виде, в каком его хранит сервер: пустой заголовок и пустые условия — `null`. */
export function storedList(item: RelatedListItem): RelatedListItem {
  return {
    object: item.object,
    field: item.field,
    label: item.label?.trim() || null,
    columns: item.columns,
    sort: item.sort,
    rows: item.rows,
    visibility: item.visibility && item.visibility.conditions.length > 0 ? item.visibility : null,
  };
}
