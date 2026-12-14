// Фильтр списка на экране (docs/filter-row.md): модель грида — строки или панели — и
// условия плашек. Чистая логика для `RecordList`.

import type { FieldMeta, FilterCondition, FilterMode, ListFilter } from '../api';
import { cellCondition, joinRow, splitForRow, type RowFilter } from './filterRow';
import { toCondition, toFilter, toModel, type FilterItem } from './filters';

export interface ShownFilter extends RowFilter {
  mode: FilterMode;
}

/** Фильтр, разложенный для способа: по ячейкам строки или по строкам панели. */
export function shownFilter(filter: ListFilter, fields: FieldMeta[], mode: FilterMode): ShownFilter {
  return mode === 'row'
    ? { mode, ...splitForRow(filter, fields) }
    : { mode, model: toModel(filter), rest: [], or: false };
}

/** Фильтр для сервера и адреса. */
export function shownToFilter(shown: ShownFilter, fields: FieldMeta[]): ListFilter {
  return shown.mode === 'row' ? joinRow(shown, fields) : toFilter(shown.model, fields);
}

/**
 * Состояние после правки. Когда у фильтра по ИЛИ сняли плашки и связки не осталось
 * (одно условие или ни одного), он раскладывается заново: строка возвращается.
 */
export function nextShown(next: ShownFilter, fields: FieldMeta[]): ShownFilter {
  if (next.mode !== 'row' || !next.or) return next;
  const filter = joinRow(next, fields);
  return filter.logic === 'or' ? next : shownFilter(filter, fields, 'row');
}

/** Плашка условия; снимает её удаление строки модели (`item`) или условия плашек (`rest`). */
export interface Chip {
  key: string;
  condition: FilterCondition;
  item?: FilterItem;
  rest?: FilterCondition;
}

/**
 * Плашки над таблицей: при панели и спрятанной строке — все условия, при показанной
 * строке — только те, которых не видно в ячейках (колонка скрыта или условие ячейке не
 * подходит). `rowColumns` — колонки с видимыми ячейками; пустой — строка не показана.
 */
export function filterChips(shown: ShownFilter, fields: FieldMeta[], rowColumns: readonly string[]): Chip[] {
  if (shown.mode === 'panel') {
    // Порядок готовых условий тот же, что у строк панели.
    const conditions = shownToFilter(shown, fields).conditions;
    const done = shown.model.items.filter((item) => toCondition(item) !== null);
    return done.flatMap((item, index) => {
      const condition = conditions[index];
      return condition ? [{ key: String(item.id), condition, item }] : [];
    });
  }
  const cells = shown.model.items.flatMap((item) => {
    const condition = cellCondition(item, fields);
    return condition && !rowColumns.includes(item.field) ? [{ key: `cell ${item.field}`, condition, item }] : [];
  });
  const rest = shown.rest.map((condition, index) => ({ key: `rest ${index}`, condition, rest: condition }));
  return [...cells, ...rest];
}

/** Состояние без плашки. */
export function withoutChip(shown: ShownFilter, chip: Chip): ShownFilter {
  return {
    ...shown,
    model: { ...shown.model, items: shown.model.items.filter((i) => i !== chip.item) },
    rest: shown.rest.filter((c) => c !== chip.rest),
  };
}
