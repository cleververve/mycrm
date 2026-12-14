import { useMemo, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import {
  DataGrid,
  useGridApiRef,
  type GridFilterModel,
  type GridPaginationModel,
} from '@cleververve/datagrid';

import { api, type FieldMeta, type ListFilter, type ListView, type ObjectDescribe, type RecordData } from '../api';
import { useObjects } from '../App';
import { ColumnsManagement } from '../components/ColumnsManagement';
import { ErrorBanner } from '../components/ErrorBanner';
import { ViewBar } from '../components/ViewBar';
import { useAsync, useDebounced } from '../hooks';
import { lookupIds } from '../lib/fields';
import {
  describeCondition,
  filterKey,
  filterParam,
  filterRecordIds,
  parseFilterParam,
  toCondition,
  toFilter,
  toModel,
  type FilterModel,
} from '../lib/filters';
import { buildColumns } from '../lib/gridColumns';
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
  return {
    filterText: params.get('filter'),
    setFilter: (filter: ListFilter) => set({ filter: filterParam(filter, view.filter) }),
    sort: params.get('sort') || view.sort,
    setSort: (sort: string) => set({ sort: sort === view.sort ? null : sort }),
    columns: useMemo(() => columnsFromParam(columnsText, view, fields), [columnsText, view, fields]),
    setColumns: (columns: string[]) => set({ columns: columnsParam(columns, view, fields) }),
    reset: () => set({ filter: null, sort: null, columns: null }),
  };
}

/** Модель панели фильтров: готовые условия приходят из адреса, недописанные хранятся только здесь. */
function useFilterModel(fromUrl: ListFilter, fields: FieldMeta[], save: (filter: ListFilter) => void) {
  const [model, setModel] = useState<FilterModel>(() => toModel(fromUrl));
  const filter = useMemo(() => toFilter(model, fields), [model, fields]);

  // Фильтр сменился не отсюда: кнопка «назад», ссылка, сброс к представлению.
  const urlKey = filterKey(fromUrl);
  const [seenKey, setSeenKey] = useState(urlKey);
  if (urlKey !== seenKey) {
    setSeenKey(urlKey);
    if (urlKey !== filterKey(filter)) setModel(toModel(fromUrl));
  }

  const change = (next: FilterModel) => {
    setModel(next);
    const nextFilter = toFilter(next, fields);
    if (filterKey(nextFilter) !== filterKey(filter)) save(nextFilter);
  };
  return { model, filter, change };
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
  const { model, filter, change } = useFilterModel(
    parseFilterParam(url.filterText, view.filter),
    available,
    url.setFilter,
  );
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
    () => buildColumns(object, ordered, names ?? {}, model, (field) => canSort(field, objects)),
    [object, ordered, names, model, objects],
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
  const activeItems = model.items.filter((item) => toCondition(item) !== null);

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
        <button type="button" aria-haspopup="dialog" onClick={() => apiRef.current?.showFilterPanel()}>
          Filters{activeItems.length > 0 && ` (${activeItems.length})`}
        </button>
        {describe.permissions.create && (
          <Link className="button primary" to={`/o/${object}/new`}>
            New
          </Link>
        )}
      </header>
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
        state={{ filter, sort, columns: visible }}
        onSelect={onOpenView}
        onReset={url.reset}
        onChanged={onViewsChanged}
      />
      {activeItems.length > 0 && (
        <ul className="filter-chips" aria-label="Active filters">
          {activeItems.map((item, index) => {
            const condition = filter.conditions[index];
            if (!condition) return null;
            const text = describeCondition(condition, available, names ?? {});
            return (
              <li key={item.id}>
                {index > 0 && <span className="filter-logic">{filter.logic ?? 'and'}</span>}
                <span className="filter-chip">
                  {text}
                  <button
                    type="button"
                    aria-label={`Remove filter: ${text}`}
                    onClick={() => change({ ...model, items: model.items.filter((i) => i !== item) })}
                  >
                    ×
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <ErrorBanner error={page.error} />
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
