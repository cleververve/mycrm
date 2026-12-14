import { useMemo, useState } from 'react';

import { DataGrid, type GridColDef, type GridPaginationModel, type GridRowSelectionModel } from '@cleververve/datagrid';

import { api, type BinRecord } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync, useDebounced } from '../hooks';
import { formatDateTime } from '../lib/fields';
import { binObjects, doneText, purgeQuestion, runOnAll, type BinAction, type BinResult } from '../lib/recycleBin';

const PAGE_SIZES = [25, 50, 100];
const DEFAULT_SORT = '-deleted_date';
const NO_ROWS: BinRecord[] = [];

/** Корзина: удалённые записи всех объектов, которые пользователь вправе вернуть. */
export function RecycleBin() {
  const { objects } = useObjects();
  const available = useMemo(() => binObjects(objects), [objects]);
  const [object, setObject] = useState('');
  const [mine, setMine] = useState(false);
  const [search, setSearch] = useState('');
  const query = useDebounced(search.trim(), 250);
  const [sort, setSort] = useState(DEFAULT_SORT);
  const [pagination, setPagination] = useState<GridPaginationModel>({ page: 0, pageSize: 50 });
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState<BinAction | null>(null);
  const [result, setResult] = useState<(BinResult & { action: BinAction }) | null>(null);

  const page = useAsync(
    (signal) =>
      api.listRecycleBin(
        { limit: pagination.pageSize, offset: pagination.page * pagination.pageSize, sort, q: query, object, mine },
        signal,
      ),
    [pagination.page, pagination.pageSize, sort, query, object, mine],
  );
  const rows = page.data?.records ?? NO_ROWS;
  const total = page.data?.total ?? 0;
  // Выбрано может быть только то, что видно: с другой страницей выбор начинается заново.
  const chosen = rows.filter((r) => selected.has(r.id));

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
      { field: 'name', headerName: 'Name', width: 240 },
      {
        field: 'object',
        headerName: 'Object',
        width: 170,
        valueFormatter: (value: unknown) => objects.find((o) => o.name === value)?.label ?? String(value),
      },
      {
        field: 'details',
        headerName: 'Detail records',
        width: 130,
        type: 'number',
        sortable: false,
        valueFormatter: (value: unknown) => (value === 0 ? '' : String(value)),
      },
      { field: 'deleted_by', headerName: 'Deleted by', width: 160, valueGetter: (_, row) => row.deleted_by.name },
      {
        field: 'deleted_date',
        headerName: 'Deleted',
        width: 190,
        valueFormatter: (value: unknown) => formatDateTime(value),
      },
    ],
    [objects],
  );
  const selectionModel = useMemo<GridRowSelectionModel>(
    () => ({ type: 'include', ids: new Set(rows.filter((r) => selected.has(r.id)).map((r) => r.id)) }),
    [rows, selected],
  );
  const sortModel = useMemo(
    () => [{ field: sort.replace(/^-/, ''), sort: sort.startsWith('-') ? ('desc' as const) : ('asc' as const) }],
    [sort],
  );
  const filtered = object !== '' || mine || query !== '';
  const localeText = useMemo(
    () => ({ noRowsLabel: filtered ? 'No deleted records match.' : 'The recycle bin is empty.' }),
    [filtered],
  );

  const run = async (action: BinAction) => {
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
    // С последней страницы ушли все записи — показать предыдущую.
    if (outcome.done.length === rows.length && pagination.page > 0) {
      setPagination((p) => ({ ...p, page: p.page - 1 }));
    } else {
      page.reload();
    }
  };

  const busy = running !== null || page.loading;

  return (
    <div className="page list-page">
      <header className="page-header">
        <h1>Recycle Bin</h1>
        <input
          type="search"
          className="search"
          placeholder="Search by name…"
          aria-label="Search by name"
          value={search}
          disabled={running !== null}
          onChange={(e) => {
            setSearch(e.target.value);
            restart();
          }}
        />
        <button
          type="button"
          className="primary"
          disabled={busy || confirming || chosen.length === 0}
          onClick={() => run('restore')}
        >
          {running === 'restore' ? 'Restoring…' : `Restore${chosen.length > 0 ? ` (${chosen.length})` : ''}`}
        </button>
        <button
          type="button"
          disabled={busy || confirming || chosen.length === 0}
          onClick={() => setConfirming(true)}
        >
          {running === 'purge' ? 'Deleting…' : 'Delete permanently'}
        </button>
      </header>
      <div className="view-bar">
        <select
          aria-label="Object"
          value={object}
          disabled={running !== null}
          onChange={(e) => {
            setObject(e.target.value);
            restart();
          }}
        >
          <option value="">All objects</option>
          {available.map((o) => (
            <option key={o.name} value={o.name}>
              {o.label}
            </option>
          ))}
        </select>
        <select
          aria-label="Deleted by"
          value={mine ? 'me' : ''}
          disabled={running !== null}
          onChange={(e) => {
            setMine(e.target.value === 'me');
            restart();
          }}
        >
          <option value="">Deleted by anyone</option>
          <option value="me">Deleted by me</option>
        </select>
        <span className="hint">Detail records are restored and deleted together with their master record.</span>
      </div>
      {confirming && (
        <div className="form-actions" role="alertdialog" aria-label="Delete permanently">
          <span>{purgeQuestion(chosen)}</span>
          <button type="button" className="danger" disabled={busy} onClick={() => run('purge')}>
            Delete
          </button>
          <button type="button" autoFocus onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </div>
      )}
      {result && result.done.length > 0 && (
        <p className="notice" role="status">
          {doneText(result.action, result.done)}
        </p>
      )}
      {result && result.failed.length > 0 && (
        <div className="error-banner" role="alert">
          Could not {result.action === 'restore' ? 'restore' : 'delete'}:
          <ul>
            {result.failed.map(({ record, message }) => (
              <li key={record.id}>
                {record.name}: {message}
              </li>
            ))}
          </ul>
        </div>
      )}
      <ErrorBanner error={page.error} />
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
