// Тексты таблицы и доски (@cleververve/datagrid) на языке пользователя. Для русского взят словарь пакета, для
// остальных — его английские тексты, видимые на наших страницах, через `t()`: у английского вид тот же.
//
// Из пакета берутся только тексты таблицы: доска грузится, когда её открыли, и свой русский словарь передаёт сама.

import { GRID_RU_RU_LOCALE_TEXT, type GridLocaleText } from '@cleververve/datagrid';
import type { KanbanLocaleText } from '@cleververve/datagrid/kanban';

import { language, locale, t } from './i18n';

const russian = () => language().code === 'ru';
const number = (value: number) => value.toLocaleString(locale());

const activeFilters = (count: number) => t('{count, plural, one {# active filter} other {# active filters}}', { count });

function translated(): Partial<GridLocaleText> {
  return {
    noRowsLabel: t('No rows'),
    noColumnsOverlayLabel: t('No columns'),
    noResultsOverlayLabel: t('No results found.'),
    loadingLabel: t('Loading…'),
    footerTotalRows: t('Total Rows:'),
    footerTotalVisibleRows: (visibleCount, totalCount) => t('{shown} of {total}', { shown: number(visibleCount), total: number(totalCount) }),
    footerRowSelected: (count) => t('{count, plural, one {# row selected} other {# rows selected}}', { count }),
    booleanCellTrueLabel: t('yes'),
    booleanCellFalseLabel: t('no'),
    columnHeaderSortIconLabel: t('Sort'),
    paginationRowsPerPage: t('Rows per page:'),
    paginationDisplayedRows: ({ from, to, count, estimated }) => {
      if (count !== -1) return t('{from}–{to} of {count}', { from, to, count });
      if (estimated && estimated > to) return t('{from}–{to} of around {estimated}', { from, to, estimated });
      return t('{from}–{to} of more than {to}', { from, to });
    },
    paginationItemAriaLabel: (type) =>
      type === 'first' ? t('Go to first page') : type === 'last' ? t('Go to last page') : type === 'next' ? t('Go to next page') : t('Go to previous page'),
    headerFilterOperatorContains: t('Contains'),
    headerFilterClear: t('Clear filter'),
    headerFilterCheckboxAll: t('Filter: all rows'),
    headerFilterCheckboxChecked: t('Filter: checked only'),
    headerFilterCheckboxUnchecked: t('Filter: unchecked only'),
    filterValueAny: t('any'),
    filterValueTrue: t('true'),
    filterValueFalse: t('false'),
    columnMenuLabel: t('Menu'),
    columnMenuAriaLabel: (column) => t('{column} column menu', { column }),
    columnMenuSortAsc: t('Sort by ASC'),
    columnMenuSortDesc: t('Sort by DESC'),
    columnMenuUnsort: t('Unsort'),
    columnMenuFilter: t('Filter', {}, 'verb'),
    columnMenuHideColumn: t('Hide column'),
    columnMenuManageColumns: t('Manage columns'),
    columnHeaderFiltersLabel: t('Show filters'),
    columnHeaderFiltersTooltipActive: activeFilters,
    filterPanelAddFilter: t('Add filter'),
    filterPanelRemoveAll: t('Remove all'),
    filterPanelDeleteIconLabel: t('Delete'),
    filterPanelLogicOperator: t('Logic operator'),
    filterPanelOperator: t('Operator'),
    filterPanelOperatorAnd: t('And'),
    filterPanelOperatorOr: t('Or'),
    filterPanelColumns: t('Columns'),
    filterPanelInputLabel: t('Value'),
    filterPanelInputPlaceholder: t('Filter value'),
    columnsManagementSearchTitle: t('Search'),
    columnsManagementNoColumns: t('No columns'),
    columnsManagementShowHideAllText: t('Show/Hide All'),
    columnsManagementReset: t('Reset'),
    noColumnsOverlayManageColumns: t('Manage columns'),
    checkboxSelectionHeaderName: t('Checkbox selection'),
    checkboxSelectionSelectAllRows: t('Select all rows'),
    checkboxSelectionUnselectAllRows: t('Unselect all rows'),
    checkboxSelectionSelectRow: t('Select row'),
    checkboxSelectionUnselectRow: t('Unselect row'),
    pinToLeft: t('Pin to left'),
    pinToRight: t('Pin to right'),
    unpin: t('Unpin'),
    groupColumn: (name) => t('Group by {column}', { column: name }),
    unGroupColumn: (name) => t('Stop grouping by {column}', { column: name }),
    aggregationMenuItemHeader: t('Aggregation'),
    aggregationFunctionLabelSum: t('sum'),
    aggregationFunctionLabelAvg: t('avg'),
    aggregationFunctionLabelMin: t('min'),
    aggregationFunctionLabelMax: t('max'),
    aggregationFunctionLabelSize: t('size'),
    aggregationFunctionLabelSizeTrue: t('size(true)'),
    aggregationFunctionLabelSizeFalse: t('size(false)'),
    aggregationFunctionLabelNone: t('none'),
  };
}

/** `localeText` таблицы; `own` — свои тексты списка поверх общих. */
export function gridLocaleText(own: Partial<GridLocaleText> = {}): Partial<GridLocaleText> {
  return { ...(russian() ? GRID_RU_RU_LOCALE_TEXT : translated()), ...own };
}

const cards = (count: number) => t('{count, plural, one {# card} other {# cards}}', { count });
const place = (column: string, lane?: string) => (lane === undefined ? column : `${column}, ${lane}`);

function wip(count: number, min?: number, max?: number): string {
  if (max === undefined) return t('WIP {count}/min {min}', { count: number(count), min: number(min ?? 0) });
  if (min === undefined) return t('WIP {count}/{max}', { count: number(count), max: number(max) });
  return t('WIP {count}/{min}–{max}', { count: number(count), min: number(min), max: number(max) });
}

/** `localeText` доски; `ru` — русский словарь пакета. */
export function kanbanLocaleText(ru: KanbanLocaleText): KanbanLocaleText {
  if (russian()) return ru;
  return {
    boardLabel: t('Board'),
    cardCount: cards,
    columnCount: (loaded, total) => t('{shown} of {total}', { shown: number(loaded), total: number(total) }),
    laneCount: cards,
    wipLimit: wip,
    wipOver: t('over the WIP limit'),
    wipUnder: t('under the WIP minimum'),
    columnLabel: (label, count) => t('{count, plural, one {{label}, # card} other {{label}, # cards}}', { label, count }),
    collapseLane: (label) => t('Collapse {lane}', { lane: label }),
    expandLane: (label) => t('Expand {lane}', { lane: label }),
    noCards: t('No cards'),
    loadMore: t('Load more'),
    loading: t('Loading…'),
    retry: t('Retry'),
    unknownColumn: t('Other'),
    unknownLane: t('Other'),
    noValue: t('No value'),
    sortField: t('Sort by'),
    sortNone: t('No sorting'),
    sortAsc: t('Ascending'),
    sortDesc: t('Descending'),
    sortDirection: t('Direction'),
    cardInstructions: t(
      'Use the arrow keys to go from card to card. Press Space or Enter to pick the card up, then the arrow keys to choose the column and the lane, Space or Enter to drop it, Escape to cancel.',
    ),
    cardGrabbed: (card) => t('{card} picked up', { card }),
    cardOver: (column, lane) => t('Over {place}', { place: place(column, lane) }),
    cardOverOwnPlace: (card) => t('{card} is over its own place', { card }),
    cardNoTarget: t('No more places in this direction'),
    cardTargetGone: t('This place is no longer available'),
    cardMoved: (card, column, lane) => t('{card} moved to {place}', { card, place: place(column, lane) }),
    cardMoveCanceled: (card) => t('Move of {card} canceled', { card }),
    cardMoveFailed: (card, message) =>
      message === undefined ? t('{card} is back in its place', { card }) : t('{card} is back in its place: {message}', { card, message }),
    cardNotMovable: (card) => t('{card} cannot be moved', { card }),
    cardSaving: (card) => t('{card} is being saved', { card }),
  };
}
