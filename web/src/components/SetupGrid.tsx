import { useMemo, useState } from 'react';

import {
  DataGrid,
  GridFilterInputValue,
  type GridColDef,
  type GridFilterItem,
  type GridFilterModel,
  type GridFilterOperator,
  type GridValidRowModel,
} from '@cleververve/datagrid';

import { distinctValues, searchWords, textMatcher } from '../lib/setup';
import { EnumFilterInput } from './EnumFilterInput';

/**
 * Колонка таблицы настройки и её ячейка в строке фильтров (docs/filter-row.md): `text` —
 * подстрока (по умолчанию у текстовых колонок), `values` — перечисление значений строк;
 * у чисел и дат — операции грида; `filterable: false` — без фильтра.
 */
export type SetupColumn<R extends GridValidRowModel> = GridColDef<R> & {
  filter?: 'text' | { values: (row: R) => string[] };
};

interface SetupGridProps<R extends GridValidRowModel> {
  /** Подпись таблицы и поля поиска над ней, например «Fields». */
  label: string;
  rows: R[];
  columns: SetupColumn<R>[];
  getRowId: (row: R) => string;
  noRowsLabel: string;
}

const NO_ITEMS: GridFilterItem[] = [];

function textOperator(title: string): GridFilterOperator {
  return {
    value: 'contains',
    label: 'contains',
    hideHeaderFilterMenu: true,
    InputComponent: GridFilterInputValue,
    InputComponentProps: { placeholder: title, 'aria-label': `Filter ${title}` },
    getApplyFilterFn: (item) => textMatcher(item.value),
  };
}

function valuesOperator<R extends GridValidRowModel>(values: (row: R) => string[]): GridFilterOperator {
  return {
    value: 'in',
    label: 'is any of',
    hideHeaderFilterMenu: true,
    InputComponent: EnumFilterInput,
    getApplyFilterFn: (item) => {
      const chosen = Array.isArray(item.value) ? item.value.map(String) : [];
      if (chosen.length === 0) return null;
      return (_value, row) => values(row as R).some((v) => chosen.includes(v));
    },
  };
}

/** Колонки грида: ячейка строки фильтров по виду колонки, значения перечислений — из строк. */
function gridColumn<R extends GridValidRowModel>(column: SetupColumn<R>, rows: readonly R[]): GridColDef<R> {
  const { filter, ...colDef } = column;
  if (colDef.filterable === false) return colDef;
  if (typeof filter === 'object') {
    return { ...colDef, valueOptions: distinctValues(rows, filter.values), filterOperators: [valuesOperator(filter.values)] };
  }
  if (filter === 'text' || colDef.type === undefined || colDef.type === 'string') {
    return { ...colDef, filterOperators: [textOperator(colDef.headerName ?? colDef.field)] };
  }
  return colDef;
}

/**
 * Таблица настройки: все строки загружены сразу, поэтому сортирует и ищет сама таблица в браузере.
 * Высота — по строкам, без страниц; поиск — по словам в текстовых и числовых колонках (не в датах),
 * строка фильтров под заголовками — всегда (по И с поиском).
 */
export function SetupGrid<R extends GridValidRowModel>({
  label,
  rows,
  columns,
  getRowId,
  noRowsLabel,
}: SetupGridProps<R>) {
  const [search, setSearch] = useState('');
  const [items, setItems] = useState(NO_ITEMS);
  const filterModel = useMemo<GridFilterModel>(
    () => ({ items, quickFilterValues: searchWords(search) }),
    [items, search],
  );
  const localeText = useMemo(
    () => ({ noRowsLabel, noResultsOverlayLabel: `No ${label.toLowerCase()} match the search and the filters.` }),
    [noRowsLabel, label],
  );

  const gridColumns = useMemo(() => columns.map((column) => gridColumn(column, rows)), [columns, rows]);

  return (
    <div className="setup-grid">
      <input
        type="search"
        className="search"
        placeholder="Search…"
        aria-label={`Search ${label.toLowerCase()}`}
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <DataGrid<R>
        aria-label={label}
        rows={rows}
        columns={gridColumns}
        getRowId={getRowId}
        colorScheme="auto"
        density="compact"
        autoHeight
        hideFooter
        localeText={localeText}
        disableColumnFilter
        disableRowSelectionOnClick
        headerFilters
        filterModel={filterModel}
        onFilterModelChange={(next) => setItems(next.items)}
      />
    </div>
  );
}
