import { useEffect, useMemo, useRef, useState } from 'react';

import {
  DataGrid,
  GridFilterInputDate,
  GridFilterInputValue,
  type GridColDef,
  type GridFilterModel,
  type GridFilterOperator,
  type GridPaginationModel,
  type GridRowSelectionModel,
} from '@cleververve/datagrid';

import { api, type BinRecord } from '../api';
import { useObjects } from '../App';
import { EnumFilterInput } from '../components/EnumFilterInput';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import { gridLocaleText } from '../lib/gridLocale';
import {
  BIN_DATE_OPERATORS,
  binFilter,
  binFilterKey,
  binObjectOptions,
  deletedByOptions,
  doneText,
  goneText,
  listAfterRun,
  purgeQuestion,
  runOnAll,
  type BinAction,
  type BinResult,
  type BinView,
} from '../lib/recycleBin';

const PAGE_SIZES = [25, 50, 100];
const DEFAULT_SORT = '-deleted_date';
const NO_ROWS: BinRecord[] = [];
const NO_FILTER: GridFilterModel = { items: [] };
/** Текст в ячейке Name уходит на сервер с той же задержкой, что прежний поиск над таблицей. */
const TEXT_DELAY_MS = 250;

// Ячейки строки фильтров (docs/recycle-bin-filters.md); отбирает сервер, страница грид не фильтрует.
const NAME_OPERATORS: GridFilterOperator[] = [
  {
    value: 'contains',
    label: t('contains'),
    hideHeaderFilterMenu: true,
    InputComponent: GridFilterInputValue,
    InputComponentProps: { placeholder: t('Name'), 'aria-label': t('Filter {field}', { field: t('Name') }) },
    getApplyFilterFn: () => null,
  },
];
const LIST_OPERATORS: GridFilterOperator[] = [
  {
    value: 'in',
    label: t('is any of'),
    hideHeaderFilterMenu: true,
    InputComponent: EnumFilterInput,
    getApplyFilterFn: () => null,
  },
];
const DELETED_OPERATORS: GridFilterOperator[] = BIN_DATE_OPERATORS.map(({ op, label }) => ({
  value: op,
  label,
  InputComponent: GridFilterInputDate,
  InputComponentProps: { 'aria-label': t('Filter {field}', { field: t('Deleted') }) },
  getApplyFilterFn: () => null,
}));

/** Корзина: удалённые записи всех объектов, которые пользователь вправе вернуть. */
export function RecycleBin() {
  const { objects, me } = useObjects();
  const objectOptions = useMemo(() => binObjectOptions(objects), [objects]);
  const [filterModel, setFilterModel] = useState<GridFilterModel>(NO_FILTER);
  const filter = useMemo(() => binFilter(filterModel.items), [filterModel]);
  const filterKey = binFilterKey(filter);
  const [sort, setSort] = useState(DEFAULT_SORT);
  const [pagination, setPagination] = useState<GridPaginationModel>({ page: 0, pageSize: 50 });
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState<BinAction | null>(null);
  const [result, setResult] = useState<(BinResult & { action: BinAction }) | null>(null);

  const page = useAsync(
    (signal) =>
      api.listRecycleBin(
        { limit: pagination.pageSize, offset: pagination.page * pagination.pageSize, sort, ...filter },
        signal,
      ),
    [pagination.page, pagination.pageSize, sort, filterKey],
  );
  const rows = page.data?.records ?? NO_ROWS;
  const total = page.data?.total ?? 0;
  // Выбрано может быть только то, что видно: с другой страницей выбор начинается заново.
  const chosen = rows.filter((r) => selected.has(r.id));

  // Кто удалял — с сервера; после Restore и Delete permanently список перечитывается.
  const deleters = useAsync((signal) => api.recycleBinDeletedBy(signal), []);
  const seenNames = useRef(new Map<string, string>());
  const deleterUsers = deleters.data?.users;
  useEffect(() => {
    for (const user of deleterUsers ?? []) seenNames.current.set(user.id, user.name);
  }, [deleterUsers]);
  // Выбранные, которых в ответе уже нет: только они зависят от выбора, поэтому колонки
  // не пересобираются на каждый флажок.
  const missingDeleters = (filter.deleted_by ?? '')
    .split(',')
    .filter((id) => id !== '' && id !== me?.id && !deleterUsers?.some((u) => u.id === id))
    .join(',');
  const deleterOptions = useMemo(
    () =>
      deletedByOptions(
        deleterUsers ?? [],
        me?.id ?? null,
        missingDeleters === '' ? [] : missingDeleters.split(','),
        seenNames.current,
      ),
    [deleterUsers, me, missingDeleters],
  );

  const select = (ids: ReadonlySet<string>) => {
    setSelected(ids);
    setConfirming(false);
  };
  /** Другой отбор или порядок: первая страница и ничего не выбрано. */
  const restart = () => {
    setPagination((p) => ({ ...p, page: 0 }));
    select(new Set());
    setResult(null);
  };

  const columns = useMemo<GridColDef<BinRecord>[]>(
    () => [
      { field: 'name', headerName: t('Name'), flex: 1, minWidth: 200, filterOperators: NAME_OPERATORS },
      {
        field: 'object',
        headerName: t('Object'),
        width: 150,
        valueFormatter: (value: unknown) => objects.find((o) => o.name === value)?.label ?? String(value),
        valueOptions: objectOptions,
        filterOperators: LIST_OPERATORS,
      },
      {
        field: 'details',
        headerName: t('Detail records'),
        width: 130,
        type: 'number',
        sortable: false,
        filterable: false,
        valueFormatter: (value: unknown) => (value === 0 ? '' : String(value)),
      },
      {
        field: 'deleted_by',
        headerName: t('Deleted by'),
        width: 160,
        valueGetter: (_, row) => row.deleted_by.name,
        valueOptions: deleterOptions,
        filterOperators: LIST_OPERATORS,
      },
      {
        field: 'deleted_date',
        headerName: t('Deleted'),
        width: 190,
        valueFormatter: (value: unknown) => formatDateTime(value),
        filterOperators: DELETED_OPERATORS,
      },
    ],
    [objects, objectOptions, deleterOptions],
  );
  const selectionModel = useMemo<GridRowSelectionModel>(
    () => ({ type: 'include', ids: new Set(rows.filter((r) => selected.has(r.id)).map((r) => r.id)) }),
    [rows, selected],
  );
  const sortModel = useMemo(
    () => [{ field: sort.replace(/^-/, ''), sort: sort.startsWith('-') ? ('desc' as const) : ('asc' as const) }],
    [sort],
  );
  const filtered = Object.keys(filter).length > 0;
  const localeText = useMemo(
    () => gridLocaleText({ noRowsLabel: filtered ? t('No deleted records match.') : t('The recycle bin is empty.') }),
    [filtered],
  );

  // Что показано сейчас: операция идёт долго, а отбор и страницу за это время могут сменить.
  const view: BinView = { filterKey, sort, page: pagination.page, pageSize: pagination.pageSize };
  const viewRef = useRef(view);
  viewRef.current = view;

  const run = async (action: BinAction) => {
    const started = viewRef.current;
    setRunning(action);
    setConfirming(false);
    setResult(null);
    const outcome = await runOnAll(chosen, action, (r) =>
      action === 'restore' ? api.undeleteRecord(r.object, r.id) : api.purgeRecord(r.object, r.id),
    );
    setResult({ action, ...outcome });
    // Те, с которыми не вышло, остаются выбранными.
    setSelected(new Set(outcome.failed.map((f) => f.record.id)));
    setRunning(null);
    deleters.reload();
    // С последней страницы ушли все записи — показать предыдущую. Сменился вид — новый запрос уже идёт.
    const next = listAfterRun(started, viewRef.current, outcome.done.length + outcome.gone.length, rows.length);
    if (next === 'back') setPagination((p) => (p.page > 0 ? { ...p, page: p.page - 1 } : p));
    else if (next === 'reload') page.reload();
  };

  const busy = running !== null || page.loading;

  return (
    <div className="page list-page">
      <header className="page-header">
        <h1>{t('Recycle Bin')}</h1>
        <button
          type="button"
          className="primary"
          disabled={busy || confirming || chosen.length === 0}
          onClick={() => run('restore')}
        >
          {running === 'restore' ? t('Restoring…') : chosen.length > 0 ? t('Restore ({count})', { count: chosen.length }) : t('Restore')}
        </button>
        <button
          type="button"
          disabled={busy || confirming || chosen.length === 0}
          onClick={() => setConfirming(true)}
        >
          {running === 'purge' ? t('Deleting…') : t('Delete permanently')}
        </button>
      </header>
      <div className="view-bar">
        <span className="hint">{t('Detail records are restored and deleted together with their master record.')}</span>
      </div>
      {confirming && (
        <div className="form-actions" role="alertdialog" aria-label={t('Delete permanently')}>
          <span>{purgeQuestion(chosen)}</span>
          <button type="button" className="danger" disabled={busy} onClick={() => run('purge')}>
            {t('Delete')}
          </button>
          <button type="button" autoFocus onClick={() => setConfirming(false)}>
            {t('Cancel')}
          </button>
        </div>
      )}
      {result && result.done.length > 0 && (
        <p className="notice" role="status">
          {doneText(result.action, result.done)}
        </p>
      )}
      {result && result.gone.length > 0 && (
        <p className="notice" role="status">
          {goneText(result.gone)}
        </p>
      )}
      {result && result.failed.length > 0 && (
        <div className="error-banner" role="alert">
          {result.action === 'restore' ? t('Could not restore:') : t('Could not delete:')}
          <ul>
            {result.failed.map(({ record, message }) => (
              <li key={record.id}>
                {record.name}: {message}
              </li>
            ))}
          </ul>
        </div>
      )}
      <ErrorBanner error={page.error ?? deleters.error} />
      <div className="grid-box">
        <DataGrid<BinRecord>
          rows={rows}
          columns={columns}
          loading={busy}
          colorScheme="auto"
          density="compact"
          localeText={localeText}
          checkboxSelection
          disableRowSelectionOnClick
          rowSelectionModel={selectionModel}
          onRowSelectionModelChange={(model) => {
            if (busy) return;
            const listed = rows.map((r) => r.id);
            select(new Set(listed.filter((id) => model.ids.has(id) === (model.type === 'include'))));
          }}
          disableColumnFilter
          headerFilters
          filterMode="server"
          filterModel={filterModel}
          onFilterModelChange={(next) => {
            const changed = binFilterKey(binFilter(next.items)) !== filterKey;
            setFilterModel(next);
            if (changed) restart();
          }}
          filterDebounceMs={TEXT_DELAY_MS}
          sortingMode="server"
          sortModel={sortModel}
          onSortModelChange={([next]) => {
            setSort(next ? `${next.sort === 'desc' ? '-' : ''}${next.field}` : DEFAULT_SORT);
            restart();
          }}
          disableMultipleColumnsSorting
          pagination
          paginationMode="server"
          paginationModel={pagination}
          onPaginationModelChange={(next) => {
            setPagination(next);
            select(new Set());
          }}
          pageSizeOptions={PAGE_SIZES}
          rowCount={total}
        />
      </div>
    </div>
  );
}
