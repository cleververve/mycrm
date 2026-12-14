import { useCallback, useMemo, useState, type ReactNode } from 'react';

import {
  DataGrid,
  GRID_DETAIL_PANEL_TOGGLE_FIELD,
  type GridColDef,
  type GridFilterModel,
  type GridRowId,
  type GridValidRowModel,
} from '@cleververve/datagrid';

import { nextPanel, searchWords } from '../lib/setup';

/** Панель под строкой: какая строка раскрыта и что в ней показать. */
export interface SetupDetailPanel<R> {
  rowId: string | null;
  content: (row: R) => ReactNode;
  onChange: (rowId: string | null) => void;
}

interface SetupGridProps<R extends GridValidRowModel> {
  /** Подпись таблицы и поля поиска над ней, например «Fields». */
  label: string;
  rows: R[];
  columns: GridColDef<R>[];
  getRowId: (row: R) => string;
  noRowsLabel: string;
  detailPanel?: SetupDetailPanel<R>;
}

const NO_PANELS = new Set<GridRowId>();
// Колонку с переключателем панели не показываем и вернуть не даём: панель раскрывает кнопка в строке.
const INITIAL_STATE = { columns: { columnVisibilityModel: { [GRID_DETAIL_PANEL_TOGGLE_FIELD]: false } } };
const TOGGLE_COLUMN = { field: GRID_DETAIL_PANEL_TOGGLE_FIELD, hideable: false };
const panelHeight = () => 'auto' as const;

/**
 * Таблица настройки: все строки загружены сразу, поэтому сортирует и ищет сама таблица в браузере.
 * Высота — по строкам, без страниц; поиск — по словам в текстовых и числовых колонках (не в датах).
 * Смена поиска сворачивает панель: строка с ней может из него выпасть, и черновик в панели пропал бы.
 */
export function SetupGrid<R extends GridValidRowModel>({
  label,
  rows,
  columns,
  getRowId,
  noRowsLabel,
  detailPanel,
}: SetupGridProps<R>) {
  const [search, setSearch] = useState('');
  const filterModel = useMemo<GridFilterModel>(() => ({ items: [], quickFilterValues: searchWords(search) }), [search]);
  const localeText = useMemo(
    () => ({ noRowsLabel, noResultsOverlayLabel: `No ${label.toLowerCase()} match the search.` }),
    [noRowsLabel, label],
  );

  const panelRowId = detailPanel?.rowId ?? null;
  const expanded = useMemo(() => (panelRowId === null ? NO_PANELS : new Set<GridRowId>([panelRowId])), [panelRowId]);
  const content = detailPanel?.content;
  const hasPanel = detailPanel !== undefined;
  const gridColumns = useMemo(() => (hasPanel ? [TOGGLE_COLUMN, ...columns] : columns), [hasPanel, columns]);
  // Ссылка на функцию — ключ кеша панелей в гриде: новая ссылка заново строит раскрытые панели.
  const getDetailPanelContent = useCallback(
    ({ row }: { row: R }) => (content ? content(row) : null),
    [content],
  );
  const onPanelsChange = detailPanel?.onChange;
  const onDetailPanelExpandedRowIdsChange = useCallback(
    (ids: Set<GridRowId>) => {
      // Раскрыта не больше одной панели: из присланных берём ту, что раскрыли только что.
      const next = nextPanel(ids, panelRowId);
      if (next !== panelRowId) onPanelsChange?.(next);
    },
    [onPanelsChange, panelRowId],
  );

  return (
    <div className="setup-grid">
      <input
        type="search"
        className="search"
        placeholder="Search…"
        aria-label={`Search ${label.toLowerCase()}`}
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          if (panelRowId !== null) onPanelsChange?.(null);
        }}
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
        filterModel={filterModel}
        {...(detailPanel && {
          initialState: INITIAL_STATE,
          getDetailPanelContent,
          getDetailPanelHeight: panelHeight,
          detailPanelExpandedRowIds: expanded,
          onDetailPanelExpandedRowIdsChange,
        })}
      />
    </div>
  );
}
