// Представления списков: чистая логика, без React и без сети.
//
// Адрес списка — `/o/:object?view=…` плюс параметры `filter`, `sort` и
// `columns`, но только те, что отличаются от сохранённых в представлении.

import {
  ApiError,
  type Board,
  type FieldMeta,
  type FilterMode,
  type ListFilter,
  type ListQuery,
  type ListView,
  type ListViewInput,
} from '../api';
import { boardKey } from './board';
import { ALL_VIEW_ID, NO_FILTER, filterKey } from './filters';
import { t } from './i18n';
import type { ListFields } from './relatedFields';

/** Встроенное представление: есть у каждого объекта, изменить его нельзя. */
export const ALL_VIEW: ListView = {
  id: ALL_VIEW_ID,
  label: t('All records'),
  shared: true,
  default: false,
  editable: false,
  filter: NO_FILTER,
  sort: 'name',
  columns: null,
  filter_mode: 'row',
  board: null,
};

/**
 * Представление по параметру `view` адреса. Без параметра — представление
 * объекта по умолчанию. `missing` — указанного нет: оно удалено или чужое.
 */
export function chooseView(views: ListView[], param: string | null): { view: ListView; missing: boolean } {
  if (param === ALL_VIEW_ID) return { view: ALL_VIEW, missing: false };
  const asked = views.find((v) => v.id === param);
  if (asked) return { view: asked, missing: false };
  return { view: views.find((v) => v.default) ?? ALL_VIEW, missing: param !== null };
}

/**
 * Параметр `view` запросов списка: id выбранного сохранённого представления, общего или личного, —
 * с правками на экране и без. Сервер добавит к фильтру его условия по полям, скрытым от пользователя
 * (docs/field-permissions.md). У встроенного «All records» сохранённых условий нет — параметра нет.
 */
export function viewParam(view: Pick<ListView, 'id'>): string | undefined {
  return view.id === ALL_VIEW_ID ? undefined : view.id;
}

/**
 * Запрос списка отвергнут, потому что названного в нём представления больше нет: его удалили или
 * перестали показывать, пока список был открыт. Перечень представлений пора перечитать.
 */
export function viewIsGone(error: unknown, view: string | undefined): boolean {
  return view !== undefined && error instanceof ApiError && error.status === 404;
}

/** Что отбирает и в каком порядке показывает страница списка. */
export interface ListSelection {
  view: Pick<ListView, 'id'>;
  sort: string;
  /** Строка поиска. */
  q: string;
  filter: ListFilter;
  /** Поля связанных записей, показанные колонками. */
  include: string[];
}

/**
 * Запрос страницы списка — и страницы на экране, и экспорта CSV (тогда без `page`): выбранное
 * сохранённое представление называется в каждом (`viewParam`).
 */
export function listQuery(
  selection: ListSelection,
  page?: Pick<ListQuery, 'limit' | 'offset' | 'access'>,
): ListQuery {
  const { view, ...rest } = selection;
  const id = viewParam(view);
  return { ...page, ...rest, ...(id === undefined ? {} : { view: id }) };
}

/** Скольких людей затронет предупреждение: роль может быть у того, кому объект открывает другая роль. */
const affected = (users: number) =>
  users === 0
    ? t('No active users are affected: their other roles read it, or nobody has these roles.')
    : t('{count, plural, one {# active user is affected, all their roles considered.} other {# active users are affected, all their roles considered.}}', { count: users });

/**
 * Предупреждение администратору у общего представления: по строке на объект за ссылкой, который
 * его роли не читают (`warnings`, их присылает сервер только администратору). Есть пути из условий —
 * представление у этих ролей не открывается (о колонках и сортировке тогда не говорится); только из
 * колонок и сортировки — открывается без них (`usableSort`, `viewColumns`). Пути подписаны, как
 * колонки списка (`fields` — поля, известные списку); неизвестный путь — как есть. Личное
 * представление и представление без предупреждений — пустой список.
 */
export function viewWarnings(view: ListView, fields: FieldMeta[]): string[] {
  if (!view.shared) return [];
  const labels = (paths: string[]) => paths.map((path) => fields.find((f) => f.name === path)?.label ?? path).join(', ');
  return (view.warnings ?? []).map((w) => {
    const texts = { object: w.label, roles: w.roles.map((r) => r.name).join(', '), affected: affected(w.users) };
    if (w.conditions.length > 0) {
      return t('Roles that do not read {object} cannot open this list view (it filters by {fields}): {roles}. {affected}', {
        ...texts,
        fields: labels(w.conditions),
      });
    }
    return t(
      'Roles that do not read {object} see this list view without its {object} fields ({fields}); such columns are hidden, and sorting by {object} is replaced by Name: {roles}. {affected}',
      { ...texts, fields: labels(w.display) },
    );
  });
}

/**
 * Колонки списка: доступные пользователю поля в заданном порядке; `null` —
 * стандартный набор. Колонок, которых ему не видно, в списке просто нет.
 */
export function viewColumns(columns: string[] | null, fields: ListFields): string[] {
  if (columns === null) return fields.standard;
  const known = new Set(fields.available.map((f) => f.name));
  const chosen = [...new Set(columns)].filter((name) => known.has(name));
  // Name ведёт на карточку записи, поэтому есть в списке всегда.
  return chosen.includes('name') ? chosen : ['name', ...chosen];
}

function sameColumns(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((name, i) => name === b[i]);
}

/** Колонки для сохранения: стандартный набор хранится как `null` и пополняется новыми полями сам. */
export function columnsToSave(columns: string[], fields: ListFields): string[] | null {
  return sameColumns(columns, viewColumns(null, fields)) ? null : columns;
}

export function columnsFromParam(param: string | null, view: ListView, fields: ListFields): string[] {
  return viewColumns(param === null ? view.columns : param.split(','), fields);
}

/** Значение параметра `columns`; `null` — колонки те же, что у представления. */
export function columnsParam(columns: string[], view: ListView, fields: ListFields): string | null {
  return sameColumns(columns, viewColumns(view.columns, fields)) ? null : columns.join(',');
}

/** Что сейчас показывает список. */
export interface ListState {
  filter: ListFilter;
  sort: string;
  columns: string[];
  filterMode: FilterMode;
  /** Доска на экране; `null` — таблица. */
  board: Board | null;
}

/** Отличается ли список от сохранённого представления. */
export function isModified(state: ListState, view: ListView, fields: ListFields): boolean {
  return (
    filterKey(state.filter) !== filterKey(view.filter) ||
    state.sort !== view.sort ||
    state.filterMode !== view.filter_mode ||
    boardKey(state.board) !== boardKey(view.board) ||
    columnsParam(state.columns, view, fields) !== null
  );
}

/** Определение представления из того, что сейчас на экране. */
export function viewInput(
  state: ListState,
  fields: ListFields,
  props: Pick<ListViewInput, 'label' | 'shared' | 'default'>,
): ListViewInput {
  return {
    label: props.label.trim(),
    shared: props.shared,
    default: props.shared && props.default,
    filter: state.filter,
    sort: state.sort,
    columns: columnsToSave(state.columns, fields),
    filter_mode: state.filterMode,
    board: state.board,
  };
}
