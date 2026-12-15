import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import {
  DataGrid,
  useGridApiRef,
  type GridFilterModel,
  type GridPaginationModel,
} from '@cleververve/datagrid';

import {
  api,
  type FieldMeta,
  type FilterMode,
  type ListFilter,
  type ListView,
  type ObjectDescribe,
  type RecordData,
} from '../api';
import { useObjects } from '../App';
import { ColumnsManagement } from '../components/ColumnsManagement';
import { ErrorBanner } from '../components/ErrorBanner';
import { ListSettings } from '../components/ListSettings';
import { ViewBar } from '../components/ViewBar';
import { useAsync, useDebounced } from '../hooks';
import { downloadCsv } from '../lib/csv';
import { EXPORT_LIMIT, exportFileName, exportList } from '../lib/csvExport';
import { lookupIds } from '../lib/fields';
import { rowProblem } from '../lib/filterRow';
import {
  NO_FILTER,
  describeCondition,
  filterKey,
  filterParam,
  filterRecordIds,
  parseFilterParam,
  type FilterModel,
} from '../lib/filters';
import { buildColumns } from '../lib/gridColumns';
import { filterChips, nextShown, shownFilter, shownToFilter, withoutChip, type Chip, type ShownFilter } from '../lib/shownFilter';
import {
  allListFields,
  canSort,
  fieldGroups,
  isRelated,
  relatedObjects,
  usableSort,
  type ListFields,
} from '../lib/relatedFields';
import { chooseView, columnsFromParam, columnsParam } from '../lib/views';

const PAGE_SIZES = [25, 50, 100];
const LOCALE_TEXT = { filterValueTrue: 'Yes', filterValueFalse: 'No' };
const SLOTS = { columnsManagement: ColumnsManagement };

export function RecordList() {
  const { object = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { objects } = useObjects();
  const loaded = useAsync(
    async (signal) => {
      const [describe, views] = await Promise.all([api.describe(object, signal), api.listViews(object, signal)]);
      const related = await Promise.all(relatedObjects(describe, objects).map((name) => api.describe(name, signal)));
      return { describe, views, fields: allListFields(describe, objects, related) };
    },
    [object, objects],
  );

  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  // При смене объекта прежнее описание ещё держится, пока грузится новое.
  if (loaded.data?.describe.name !== object) return <p className="empty">Loading…</p>;

  const { describe, views, fields } = loaded.data;
  const { view, missing } = chooseView(views, params.get('view'));
  const openView = (id: string | null) =>
    navigate(`/o/${object}${id === null ? '' : `?${new URLSearchParams({ view: id })}`}`);
  return (
    <RecordTable
      // Другое представление начинается с чистого листа: страница, поиск, недописанные условия.
      key={`${object}/${view.id}`}
      describe={describe}
      fields={fields}
      views={views}
      view={view}
      missing={missing}
      onOpenView={openView}
      onViewsChanged={async (id) => {
        loaded.setData({ describe, fields, views: await api.listViews(object) });
        if (id !== view.id) openView(id);
        // То же представление остаётся открытым вместе с несохранёнными изменениями,
        // даже если список открывался с него по умолчанию, а теперь открывается с другого.
        else if (params.get('view') !== id) {
          setParams((current) => new URLSearchParams([...current, ['view', id]]), { replace: true });
        }
      }}
    />
  );
}

/**
 * То, чем список отличается от своего представления, живёт в адресе страницы:
 * его можно переслать, а «назад» из карточки возвращает тот же список.
 */
function useListParams(fields: ListFields, view: ListView) {
  const [params, setParams] = useSearchParams();

  const set = (changes: Record<string, string | null>) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        for (const [name, value] of Object.entries(changes)) {
          if (value === null) next.delete(name);
          else next.set(name, value);
        }
        return next;
      },
      { replace: true },
    );

  const columnsText = params.get('columns');
  const modeText = params.get('filters');
  const filterMode: FilterMode = modeText === 'row' || modeText === 'panel' ? modeText : view.filter_mode;
  const modeParam = (mode: FilterMode) => (mode === view.filter_mode ? null : mode);
  return {
    filterText: params.get('filter'),
    setFilter: (filter: ListFilter) => set({ filter: filterParam(filter, view.filter) }),
    filterMode,
    setFilterMode: (mode: FilterMode) => set({ filters: modeParam(mode) }),
    /** Другой способ фильтрации с пустым фильтром: прежний он показать не может. */
    setFilterModeCleared: (mode: FilterMode) =>
      set({ filters: modeParam(mode), filter: filterParam(NO_FILTER, view.filter) }),
    sort: params.get('sort') || view.sort,
    setSort: (sort: string) => set({ sort: sort === view.sort ? null : sort }),
    columns: useMemo(() => columnsFromParam(columnsText, view, fields), [columnsText, view, fields]),
    setColumns: (columns: string[]) => set({ columns: columnsParam(columns, view, fields) }),
    reset: () => set({ filter: null, sort: null, columns: null, filters: null }),
  };
}

/**
 * Модель фильтра: готовые условия приходят из адреса, недописанные хранятся только здесь.
 * При способе «строка» условия раскладываются по ячейкам (docs/filter-row.md).
 */
function useFilterModel(
  fromUrl: ListFilter,
  fields: FieldMeta[],
  mode: FilterMode,
  save: (filter: ListFilter) => void,
) {
  const [shown, setShown] = useState<ShownFilter>(() => shownFilter(fromUrl, fields, mode));
  const filter = useMemo(() => shownToFilter(shown, fields), [shown, fields]);

  // Фильтр или способ сменился не отсюда: кнопка «назад», ссылка, сброс к представлению, шестерёнка.
  const urlKey = `${mode} ${filterKey(fromUrl)}`;
  const [seenKey, setSeenKey] = useState(urlKey);
  if (urlKey !== seenKey) {
    setSeenKey(urlKey);
    if (mode !== shown.mode || filterKey(fromUrl) !== filterKey(filter)) setShown(shownFilter(fromUrl, fields, mode));
  }

  const apply = (edited: ShownFilter) => {
    const next = nextShown(edited, fields);
    setShown(next);
    const nextFilter = shownToFilter(next, fields);
    if (filterKey(nextFilter) !== filterKey(filter)) save(nextFilter);
  };
  return {
    shown,
    filter,
    change: (model: FilterModel) => apply({ ...shown, model }),
    removeChip: (chip: Chip) => apply(withoutChip(shown, chip)),
  };
}

const ROW_HIDDEN_KEY = 'mycrm.filterRow.hidden';

/** Спрятана ли строка фильтров — выбор этого браузера для всех списков. */
function useRowHidden(): [boolean, (hidden: boolean) => void] {
  const [hidden, setHidden] = useState(() => {
    try {
      return localStorage.getItem(ROW_HIDDEN_KEY) === '1';
    } catch {
      return false;
    }
  });
  const change = (next: boolean) => {
    setHidden(next);
    try {
      if (next) localStorage.setItem(ROW_HIDDEN_KEY, '1');
      else localStorage.removeItem(ROW_HIDDEN_KEY);
    } catch {
      // Без хранилища выбор живёт до перезагрузки.
    }
  };
  return [hidden, change];
}

interface TableProps {
  describe: ObjectDescribe;
  fields: ListFields;
  views: ListView[];
  view: ListView;
  missing: boolean;
  onOpenView: (id: string | null) => void;
  onViewsChanged: (id: string | null) => Promise<void>;
}

function RecordTable({ describe, fields, views, view: saved, missing, onOpenView, onViewsChanged }: TableProps) {
  const object = describe.name;
  /** С чем сюда привели: что стало с записью, карточка которой была открыта. */
  const arrival = useLocation().state as { notice?: string; binned?: boolean } | null;
  const apiRef = useGridApiRef();
  const { objects } = useObjects();
  const { available } = fields;
  const view = useMemo(
    () => ({ ...saved, sort: usableSort(saved.sort, available, objects) }),
    [saved, available, objects],
  );
  const url = useListParams(fields, view);
  const mode = url.filterMode;
  const { shown, filter, change, removeChip } = useFilterModel(
    parseFilterParam(url.filterText, view.filter),
    available,
    mode,
    url.setFilter,
  );
  const { model } = shown;
  const [rowHidden, setRowHidden] = useRowHidden();
  // Фильтр со связкой ИЛИ строка показать не может: его условия — плашками.
  const rowShown = mode === 'row' && !rowHidden && !shown.or;
  /**
   * Вопрос «сбросить и перейти на строку»: почему фильтр в строку не ложится. Вопрос — про
   * фильтр и способ, при которых его задали: сменились они иначе (кнопка «назад») — его нет.
   */
  const [switchAsk, setSwitchAsk] = useState<{ at: string; problem: string } | null>(null);
  const askKey = `${mode} ${filterKey(filter)}`;
  if (switchAsk && switchAsk.at !== askKey) setSwitchAsk(null);
  const switchProblem = switchAsk?.at === askKey ? switchAsk.problem : null;
  const orHintId = useId();
  const settingsRef = useRef<HTMLButtonElement | null>(null);
  const switchTextId = useId();
  const closeSwitch = () => {
    setSwitchAsk(null);
    settingsRef.current?.focus();
  };
  const chooseMode = (next: FilterMode) => {
    if (next === mode) return;
    const problem = next === 'row' ? rowProblem(filter, available) : null;
    if (problem) setSwitchAsk({ at: askKey, problem });
    else url.setFilterMode(next);
  };
  const sort = usableSort(url.sort, available, objects);
  const { columns: visible } = url;
  // Поля связанных записей запрашиваются, только когда показаны; от порядка колонок запрос не зависит.
  const include = useMemo(() => visible.filter(isRelated).sort(), [visible]);
  const [pagination, setPagination] = useState<GridPaginationModel>({ page: 0, pageSize: 50 });
  const [search, setSearch] = useState('');
  const query = useDebounced(search.trim(), 250);

  // Новый отбор или порядок открывается с первой страницы, откуда бы он ни пришёл.
  const listKey = `${sort} ${filterKey(filter)}`;
  const [pagedKey, setPagedKey] = useState(listKey);
  if (listKey !== pagedKey) {
    setPagedKey(listKey);
    setPagination((p) => ({ ...p, page: 0 }));
  }

  const page = useAsync(
    async (signal) => {
      const list = await api.listRecords(
        object,
        { limit: pagination.pageSize, offset: pagination.page * pagination.pageSize, sort, q: query, filter, include },
        signal,
      );
      // Названия связанных записей нужны и скрытым колонкам: их могут включить.
      const ids = new Set([...lookupIds(available, list.records), ...filterRecordIds(filter, available)]);
      const names = await api.names([...ids], signal);
      return { list, names };
    },
    [object, pagination.page, pagination.pageSize, listKey, query, available, include.join()],
  );

  const names = page.data?.names;
  // Сначала показанные колонки в своём порядке, за ними скрытые: включённая встаёт в конец.
  const ordered = useMemo(() => {
    const byName = new Map(available.map((f) => [f.name, f]));
    const shown = visible.flatMap((name) => byName.get(name) ?? []);
    return [...shown, ...available.filter((f) => !visible.includes(f.name))];
  }, [available, visible]);
  const visibilityModel = useMemo(
    () => Object.fromEntries(available.filter((f) => !visible.includes(f.name)).map((f) => [f.name, false])),
    [available, visible],
  );
  const columns = useMemo(
    () => buildColumns(object, ordered, names ?? {}, model, (field) => canSort(field, objects), mode, available),
    [object, ordered, names, model, objects, mode, available],
  );
  const slotProps = useMemo(
    () => ({ columnsManagement: { groups: fieldGroups(describe, available) } }),
    [describe, available],
  );
  const sortModel = useMemo(
    () => [
      sort.startsWith('-') ? { field: sort.slice(1), sort: 'desc' as const } : { field: sort, sort: 'asc' as const },
    ],
    [sort],
  );
  const rows = page.data?.list.records ?? [];

  /** Выгрузка идёт: сколько записей получено из скольких; итог — сообщение или ошибка. */
  const [exporting, setExporting] = useState<{ done: number; total: number } | null>(null);
  const [exported, setExported] = useState<{ notice: string | null; error: Error | null } | null>(null);
  // Ушли со списка — выгрузка прерывается, файл не скачивается.
  const exportAbort = useRef<AbortController | null>(null);
  useEffect(() => () => exportAbort.current?.abort(), []);
  const exportCsv = async () => {
    const controller = new AbortController();
    exportAbort.current = controller;
    setExporting({ done: 0, total: page.data?.list.total ?? 0 });
    setExported(null);
    const shownFields = visible.flatMap((name) => available.find((f) => f.name === name) ?? []);
    try {
      const result = await exportList(
        object,
        { sort, q: query, filter, include },
        shownFields,
        (done, total) => setExporting({ done, total }),
        controller.signal,
      );
      downloadCsv(exportFileName(object), result.csv);
      setExported({
        notice:
          result.total > result.exported
            ? `The list has ${result.total.toLocaleString()} records; the file has the first ${EXPORT_LIMIT.toLocaleString()}.`
            : null,
        error: null,
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      setExported({ notice: null, error: error instanceof Error ? error : new Error(String(error)) });
    } finally {
      if (!controller.signal.aborted) setExporting(null);
    }
  };
  const chips = filterChips(shown, available, rowShown ? visible : []);

  return (
    <div className="page list-page">
      <header className="page-header">
        <h1>{describe.label}</h1>
        <input
          type="search"
          className="search"
          placeholder="Search by name…"
          aria-label="Search by name"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPagination((p) => ({ ...p, page: 0 }));
          }}
        />
        <button type="button" aria-haspopup="dialog" onClick={() => apiRef.current?.showPreferences('columns')}>
          Columns
        </button>
        {mode === 'row' ? (
          <button
            type="button"
            aria-pressed={rowShown}
            aria-disabled={shown.or || undefined}
            aria-describedby={shown.or ? orHintId : undefined}
            onClick={() => {
              if (!shown.or) setRowHidden(!rowHidden);
            }}
          >
            Filters{filter.conditions.length > 0 && ` (${filter.conditions.length})`}
          </button>
        ) : (
          <button type="button" aria-haspopup="dialog" onClick={() => apiRef.current?.showFilterPanel()}>
            Filters{filter.conditions.length > 0 && ` (${filter.conditions.length})`}
          </button>
        )}
        <button type="button" disabled={exporting !== null} onClick={() => void exportCsv()}>
          {exporting
            ? `Exporting${exporting.total > 0 ? ` ${Math.round((exporting.done / Math.min(exporting.total, EXPORT_LIMIT)) * 100)}%` : ''}…`
            : 'Export'}
        </button>
        {(describe.permissions.create || describe.permissions.edit) && (
          <Link className="button" to={`/o/${object}/import`}>
            Import
          </Link>
        )}
        {describe.permissions.create && (
          <Link className="button primary" to={`/o/${object}/new`}>
            New
          </Link>
        )}
        <ListSettings mode={mode} onMode={chooseMode} buttonRef={settingsRef} />
      </header>
      {switchProblem && (
        <div
          className="form-actions"
          role="alertdialog"
          aria-label="Switch to the filter row"
          aria-describedby={switchTextId}
          onKeyDown={(event) => {
            if (event.key === 'Escape') closeSwitch();
          }}
        >
          <span id={switchTextId}>
            This filter cannot be shown in the filter row: {switchProblem}. Clear it and switch?
          </span>
          <button
            type="button"
            className="danger"
            onClick={() => {
              closeSwitch();
              url.setFilterModeCleared('row');
            }}
          >
            Clear and switch
          </button>
          <button type="button" autoFocus onClick={closeSwitch}>
            Cancel
          </button>
        </div>
      )}
      {arrival?.notice && (
        <p className="notice" role="status">
          {arrival.notice}
          {arrival.binned && (
            <>
              {' '}
              <Link to="/recycle-bin">Open the recycle bin</Link>
            </>
          )}
        </p>
      )}
      {missing && (
        <p className="notice" role="status">
          This list view was deleted or belongs to another user. Showing “{view.label}” instead.
        </p>
      )}
      <ViewBar
        describe={describe}
        fields={fields}
        views={views}
        view={view}
        state={{ filter, sort, columns: visible, filterMode: mode }}
        onSelect={onOpenView}
        onReset={url.reset}
        onChanged={onViewsChanged}
      />
      {shown.or && (
        <p className="hint" id={orHintId}>
          Conditions joined with OR are shown as chips. The filter row returns when one condition is left.
        </p>
      )}
      {chips.length > 0 && (
        <ul className="filter-chips" aria-label="Active filters">
          {chips.map((chip, index) => {
            const text = describeCondition(chip.condition, available, names ?? {});
            return (
              <li key={chip.key}>
                {index > 0 && <span className="filter-logic">{filter.logic ?? 'and'}</span>}
                <span className="filter-chip">
                  {text}
                  <button type="button" aria-label={`Remove filter: ${text}`} onClick={() => removeChip(chip)}>
                    ×
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {exported?.notice && (
        <p className="notice" role="status">
          {exported.notice}
        </p>
      )}
      <ErrorBanner error={page.error ?? exported?.error ?? null} />
      <div className="grid-box">
        <DataGrid<RecordData>
          apiRef={apiRef}
          rows={rows}
          columns={columns}
          columnVisibilityModel={visibilityModel}
          onColumnVisibilityModelChange={(next) =>
            url.setColumns(ordered.map((f) => f.name).filter((name) => next[name] !== false))
          }
          onColumnOrderChange={() => {
            const order = apiRef.current?.getAllColumns().map((c) => c.field) ?? [];
            url.setColumns(order.filter((name) => visible.includes(name)));
          }}
          loading={page.loading}
          colorScheme="auto"
          density="compact"
          localeText={LOCALE_TEXT}
          slots={SLOTS}
          slotProps={slotProps}
          sortingMode="server"
          sortModel={sortModel}
          onSortModelChange={([next]) =>
            url.setSort(next ? `${next.sort === 'desc' ? '-' : ''}${next.field}` : view.sort)
          }
          disableMultipleColumnsSorting
          filterMode="server"
          filterModel={model as GridFilterModel}
          onFilterModelChange={change}
          headerFilters={rowShown}
          disableColumnFilter={mode === 'row'}
          pagination
          paginationMode="server"
          paginationModel={pagination}
          onPaginationModelChange={setPagination}
          pageSizeOptions={PAGE_SIZES}
          rowCount={page.data?.list.total ?? 0}
          disableRowSelectionOnClick
        />
      </div>
    </div>
  );
}
