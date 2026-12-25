import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  Link,
  useBlocker,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
  type BlockerFunction,
} from 'react-router-dom';

import {
  DataGrid,
  useGridApiRef,
  type GridColDef,
  type GridFilterModel,
  type GridPaginationModel,
  type GridRowId,
  type GridRowSelectionModel,
} from '@cleververve/datagrid';

import {
  api,
  type FieldMeta,
  type FilterMode,
  type ListFilter,
  type ListView,
  type NameMap,
  type ObjectDescribe,
  type RecordData,
} from '../api';
import { useObjects } from '../App';
import { ColumnsManagement } from '../components/ColumnsManagement';
import { ErrorBanner } from '../components/ErrorBanner';
import { CellEditor, CellView, InlineEditContext, RowMarker, type InlineEditValue, type OpenEditor } from '../components/InlineCells';
import { ListSettings } from '../components/ListSettings';
import { ViewBar } from '../components/ViewBar';
import { useAsync, useDebounced } from '../hooks';
import { acceptQuestion, leftUnaccepted, looksAccepted, meansAccepted, wouldAccept } from '../lib/acceptance';
import { downloadCsv } from '../lib/csv';
import { EXPORT_LIMIT, exportFileName, exportList } from '../lib/csvExport';
import { clashingFields, describeFor, lookupIds } from '../lib/fields';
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
import { buildColumns, type ColumnEditing } from '../lib/gridColumns';
import {
  applyBatchResults,
  applyOffer,
  applySummaryText,
  applyTargets,
  cellFields,
  changedText,
  commitCell,
  discardText,
  displayRow,
  errorIds,
  errorsText,
  firstError,
  isCellEditable,
  isGridClamp,
  isLeaving,
  pinnedRows,
  rebaseEdits,
  rowFormValues,
  saveBatches,
  savedText,
  selectedIds,
  type Edits,
  type SaveErrors,
} from '../lib/inlineEdit';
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
import { chooseView, columnsFromParam, columnsParam, listQuery, viewIsGone, viewParam, viewWarnings } from '../lib/views';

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

  const objectRef = useRef(object);
  objectRef.current = object;
  /** Перечитывает перечень представлений; ответ, пришедший после ухода на другой объект, не нужен. */
  const reloadViews = async (current: Pick<NonNullable<typeof loaded.data>, 'describe' | 'fields'>) => {
    const views = await api.listViews(object);
    if (objectRef.current !== object) return false;
    loaded.setData({ ...current, views });
    return true;
  };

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
      onViewsGone={async () => void (await reloadViews({ describe, fields }))}
      onViewsChanged={async (id) => {
        if (!(await reloadViews({ describe, fields }))) return;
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
  /** Открытого представления на сервере больше нет: перечень представлений нужно перечитать. */
  onViewsGone: () => Promise<void>;
  onViewsChanged: (id: string | null) => Promise<void>;
}

/** Колонка отметок строк с правками: перед ячейками, её не прячут и не двигают. */
const MARKER_FIELD = '__changes';
const MARKER_COLUMN: GridColDef<RecordData> = {
  field: MARKER_FIELD,
  headerName: 'Changes',
  width: 36,
  minWidth: 36,
  align: 'center',
  sortable: false,
  filterable: false,
  hideable: false,
  resizable: false,
  disableReorder: true,
  disableColumnMenu: true,
  renderHeader: () => null,
  renderCell: (params) => <RowMarker row={params.row} />,
};
function errorText(count: number): string {
  return count === 1 ? '1 record with errors is' : `${count} records with errors are`;
}
const WAIT_SAVING = 'Saving… wait until it finishes';
const NO_SELECTION: GridRowSelectionModel = { type: 'include', ids: new Set() };

/** Клавиша, которая начинает правку набором текста. */
function isPrintable(event: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }): boolean {
  return event.key.length === 1 && event.key !== ' ' && !event.ctrlKey && !event.metaKey && !event.altKey;
}

/** Ставит фокус грида туда, где он был, — когда кнопка с фокусом пропадает вместе с панелью. */
function focusGrid(box: HTMLElement | null) {
  const cell = box?.querySelector<HTMLElement>('[role="gridcell"][tabindex="0"], [role="columnheader"][tabindex="0"]');
  (cell ?? box)?.focus();
}

function RecordTable({ describe, fields, views, view: saved, missing, onOpenView, onViewsGone, onViewsChanged }: TableProps) {
  const object = describe.name;
  /** С чем сюда привели: что стало с записью, карточка которой была открыта. */
  const arrival = useLocation().state as { notice?: string; binned?: boolean } | null;
  const apiRef = useGridApiRef();
  const { objects, me } = useObjects();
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

  // --- Правка в ячейках (docs/inline-edit.md) ---
  // Ячейки правят существующие записи: поле, которое роли дают только в новых, — только для чтения.
  const ctx = useMemo(() => ({ describe: describeFor(describe, 'edit'), me }), [describe, me]);
  const editableNames = useMemo(() => new Set(cellFields(ctx.describe).map((f) => f.name)), [ctx.describe]);
  const canEdit = describe.permissions.edit && editableNames.size > 0;
  const [edits, setEdits] = useState<Edits>(() => new Map());
  const [errors, setErrors] = useState<SaveErrors>(() => new Map());
  // Грид завершает правку и Save читает правки между рендерами: последние — здесь.
  const editsRef = useRef(edits);
  editsRef.current = edits;
  const errorsRef = useRef(errors);
  errorsRef.current = errors;
  const dirty = edits.size > 0;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const editorRef = useRef<OpenEditor | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [saveError, setSaveError] = useState<Error | null>(null);
  /** Правки, о которых спросили «принять квоты?»: поправили ещё что-нибудь — вопрос снят. */
  const [asked, setAsked] = useState<Edits | null>(null);
  const acceptedBy = (all: Edits) => [...all.values()].filter(({ base, values }) => wouldAccept(describe, base, values)).length;
  const accepting = asked === edits ? acceptedBy(edits) : 0;
  /** Живая область под списком: итог сохранения или «Apply to N». */
  const [status, setStatus] = useState('');
  /** Названия записей, выбранных в ячейках-ссылках: их ещё нет среди названий страницы. */
  const [pickedNames, setPickedNames] = useState<NameMap>({});
  const gridBoxRef = useRef<HTMLDivElement | null>(null);

  // Выбор строк живёт в пределах страницы.
  const [selection, setSelection] = useState<GridRowSelectionModel>(NO_SELECTION);
  const pageKey = `${listKey}|${query}|${pagination.page}|${pagination.pageSize}`;
  const [selectedFor, setSelectedFor] = useState(pageKey);
  if (pageKey !== selectedFor) {
    setSelectedFor(pageKey);
    setSelection(NO_SELECTION);
  }

  /** Вопрос «Discard changes?»: что сделать, если согласятся, и что — если нет. */
  type Asking = { proceed: () => void; cancel: () => void; /** Уход со страницы: фокус потом не возвращается. */ leaves: boolean };
  const [asking, setAskingState] = useState<Asking | null>(null);
  const askingRef = useRef(asking);
  /** Новый вопрос заменяет прежний — прежний отменяется (заблокированный переход не повиснет). */
  const setAsking = (next: Asking | null) => {
    if (next !== null && askingRef.current !== null) askingRef.current.cancel();
    askingRef.current = next;
    setAskingState(next);
  };
  const askingFocus = useRef<HTMLElement | null>(null);
  /** Где был фокус, когда спросили: при замене вопроса фокус уже в окне — прежнее место не теряем. */
  const rememberFocus = () => {
    if (askingRef.current === null) askingFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  };
  const pageRef = useRef<HTMLDivElement | null>(null);
  const keepButtonRef = useRef<HTMLButtonElement | null>(null);
  const discardTextId = useId();
  /** Растёт, когда правки выбрасывают: ответ сохранения, начатого до этого, их не возвращает. */
  const editsEpoch = useRef(0);
  const forgetEdits = () => {
    editsEpoch.current += 1;
    editsRef.current = new Map();
    errorsRef.current = new Map();
    dirtyRef.current = false;
    setEdits(editsRef.current);
    setErrors(errorsRef.current);
    setSaveError(null);
    setStatus('');
  };
  /** Действие, которое уводит с несохранённых правок: сначала вопрос; `onKeep` — если остались. */
  const guard = (action: () => void, onKeep: () => void = () => {}) => {
    if (!dirtyRef.current) {
      action();
      return;
    }
    // Пока идёт Save, правки не выбрасывают и не спрашивают: действие отменено, кроме сообщения — ничего.
    if (savingRef.current) {
      setStatus(WAIT_SAVING);
      onKeep();
      return;
    }
    rememberFocus();
    setAsking({ proceed: action, cancel: onKeep, leaves: false });
  };
  /**
   * Отказ от нового фильтра: поля строки и панели фильтров держат набранный текст сами и с прежней
   * моделью его не сбрасывают. Панель закрывается, строка снимается на один проход — и рисуется
   * заново по модели, до отрисовки на экране.
   */
  const [filterRowReset, setFilterRowReset] = useState(false);
  useLayoutEffect(() => {
    if (filterRowReset) setFilterRowReset(false);
  }, [filterRowReset]);
  const keepFilter = () => {
    apiRef.current?.hideFilterPanel();
    setFilterRowReset(true);
  };
  /** Фокус возвращается туда, откуда спросили; нет его больше — на грид. */
  const restoreFocus = () => {
    const back = askingFocus.current;
    const label = back?.getAttribute('aria-label');
    // После прохода, в котором вопрос пропал: поле строки фильтров к этому времени пересоздано —
    // оно находится по своей подписи среди элементов страницы списка.
    queueMicrotask(() => {
      // Страница могла ещё не отрисоваться без вопроса: недоступной для фокуса её держит `inert`.
      for (const child of pageRef.current?.children ?? []) child.removeAttribute('inert');
      const again = label ? pageRef.current?.querySelector<HTMLElement>(`[aria-label="${CSS.escape(label)}"]`) : null;
      const target = back?.isConnected ? back : again;
      if (target) target.focus();
      else focusGrid(gridBoxRef.current);
    });
  };
  // Вопрос — модальный: остальное на странице недоступно, фокус всякий раз ставится на «Keep editing».
  useLayoutEffect(() => {
    const page = pageRef.current;
    if (!asking || !page) return;
    const dialog = page.querySelector('[role="alertdialog"][aria-modal="true"]');
    const outside = [...page.children].filter((child) => child !== dialog && !child.hasAttribute('inert'));
    for (const child of outside) child.setAttribute('inert', '');
    keepButtonRef.current?.focus();
    return () => {
      for (const child of outside) child.removeAttribute('inert');
    };
  }, [asking]);
  const trapTab = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Tab') return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>('button')];
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };
  const discardAndGo = () => {
    if (!asking) return;
    setAsking(null);
    // Save начали, пока вопрос был открыт: правки трогать нельзя.
    if (savingRef.current) {
      setStatus(WAIT_SAVING);
      asking.cancel();
      restoreFocus();
      return;
    }
    forgetEdits();
    asking.proceed();
    if (!asking.leaves) restoreFocus();
  };
  const keepEditing = () => {
    if (!asking) return;
    setAsking(null);
    asking.cancel();
    restoreFocus();
  };

  // Переходы внутри приложения: меню, поиск, ссылки, «назад» браузера.
  const viewId = view.id;
  const blocker = useBlocker(
    useCallback(
      (({ currentLocation, nextLocation }) =>
        dirtyRef.current && isLeaving(currentLocation, nextLocation, viewId)) satisfies BlockerFunction,
      [viewId],
    ),
  );
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    // Идёт Save: переход отменяется, а правки остаются (список после Save может и не отпустить).
    if (savingRef.current) {
      blocker.reset();
      setStatus(WAIT_SAVING);
      return;
    }
    rememberFocus();
    setAsking({ proceed: () => blocker.proceed(), cancel: () => blocker.reset(), leaves: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocker]);

  // Закрытие и перезагрузка вкладки — предупреждение браузера.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  // Выбранное сохранённое представление отбирает и условиями, которых пользователь не видит:
  // оно называется в каждом запросе списка — страницы, перечитывания после Save, экспорта.
  const savedView = viewParam(view);
  const listed = { view, sort, q: query, filter, include };
  const loadPage = async (signal?: AbortSignal) => {
    const list = await api.listRecords(
      object,
      listQuery(listed, {
        limit: pagination.pageSize,
        offset: pagination.page * pagination.pageSize,
        access: canEdit,
      }),
      signal,
    );
    // Названия связанных записей нужны и скрытым колонкам: их могут включить.
    const ids = new Set([...lookupIds(available, list.records), ...filterRecordIds(filter, available)]);
    const names = await api.names([...ids], signal);
    return { list, names };
  };
  const page = useAsync(
    (signal) => loadPage(signal),
    [object, savedView, pagination.page, pagination.pageSize, listKey, query, available, include.join(), canEdit],
  );
  // Представление удалили, пока список открыт: сервер его не знает, и каждый запрос с ним отвергнут.
  // Перечень перечитывается — список откроется с представления по умолчанию и скажет, что прежнего нет.
  // С несохранёнными правками остаётся ошибка: переход на другое представление их бы стёр.
  const gone = viewIsGone(page.error, savedView) && !dirty;
  const onViewsGoneRef = useRef(onViewsGone);
  onViewsGoneRef.current = onViewsGone;
  useEffect(() => {
    // Перечень не прочитался — остаётся ошибка самого списка.
    if (gone) onViewsGoneRef.current().catch(() => undefined);
  }, [gone]);
  /** Ключ запроса страницы: перечитывание после Save не должно затереть более свежую загрузку. */
  const loadKey = `${object}|${savedView}|${pagination.page}|${pagination.pageSize}|${listKey}|${query}|${include.join()}|${canEdit}`;
  const loadKeyRef = useRef(loadKey);
  loadKeyRef.current = loadKey;

  const pageNames = page.data?.names;
  const names = useMemo(() => (pageNames ? { ...pageNames, ...pickedNames } : undefined), [pageNames, pickedNames]);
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
  const editing = useMemo<ColumnEditing | null>(
    () =>
      canEdit
        ? {
            fields: editableNames,
            editor: (field, params) => <CellEditor params={params} field={field} />,
            view: (field, params, content) => (
              <CellView row={params.row} field={field} api={params.api} editable={params.isEditable}>
                {content}
              </CellView>
            ),
          }
        : null,
    [canEdit, editableNames],
  );
  const columns = useMemo(() => {
    const built = buildColumns(
      object,
      ordered,
      names ?? {},
      model,
      (field) => canSort(field, objects),
      mode,
      available,
      editing,
    );
    return editing ? [MARKER_COLUMN, ...built] : built;
  }, [object, ordered, names, model, objects, mode, available, editing]);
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
  const pageRows = useMemo(() => page.data?.list.records ?? [], [page.data]);
  // Записи с ошибками, которых нет на странице, остаются в списке перед ней: ошибку видно и можно поправить.
  const pinned = useMemo(() => pinnedRows(ctx, edits, errors, pageRows), [ctx, edits, errors, pageRows]);
  const serverRows = useMemo(() => (pinned.length > 0 ? [...pinned, ...pageRows] : pageRows), [pinned, pageRows]);
  const rows = useMemo(() => serverRows.map((row) => displayRow(row, edits.get(row.id))), [serverRows, edits]);
  const serverRowsRef = useRef(serverRows);
  serverRowsRef.current = serverRows;
  const selected = useMemo(() => selectedIds(selection, serverRows.map((r) => r.id)), [selection, serverRows]);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const visibleSet = useMemo(() => new Set(visible), [visible]);
  const labelOf = useCallback(
    (name: string) => available.find((f) => f.name === name)?.label ?? describe.fields.find((f) => f.name === name)?.label ?? name,
    [available, describe],
  );
  const inline = useMemo<InlineEditValue>(
    () => ({
      ctx,
      names: names ?? {},
      edits,
      errors,
      visible: visibleSet,
      labelOf,
      rowValues: (id) => {
        const row = serverRows.find((r) => r.id === id);
        return row ? rowFormValues(ctx, row, edits.get(id)) : {};
      },
      applyOffer: (id) => applyOffer(selected, id),
      previewApply: (commit) => applyTargets(ctx, serverRows, edits, commit, selected).summary,
      editor: editorRef,
    }),
    [ctx, names, edits, errors, visibleSet, labelOf, serverRows, selected],
  );
  const errorCount = useMemo(() => errorIds(ctx, edits, errors).length, [ctx, edits, errors]);

  /** Грид завершил правку ячейки: значение уходит в правки списка, а не на сервер. */
  const processRowUpdate = (newRow: RecordData, oldRow: RecordData, { rowId }: { rowId: GridRowId }) => {
    const id = String(rowId);
    const server = serverRowsRef.current.find((r) => r.id === id);
    const open = editorRef.current?.id === id ? editorRef.current : null;
    const field = open?.field ?? [...editableNames].find((name) => !Object.is(newRow[name], oldRow[name]));
    if (!server || !field) return oldRow;
    const result = commitCell(
      ctx,
      serverRowsRef.current,
      editsRef.current,
      errorsRef.current,
      { id, field, value: newRow[field], apply: open?.apply ?? false, typed: open?.typed },
      selectedRef.current,
    );
    editsRef.current = result.edits;
    errorsRef.current = result.errors;
    setEdits(result.edits);
    setErrors(result.errors);
    const picked = open?.picked;
    if (picked) setPickedNames((current) => ({ ...current, [picked.id]: { name: picked.name, object: picked.object } }));
    setStatus(result.summary ? applySummaryText(result.summary) : '');
    return displayRow(server, result.edits.get(id));
  };

  /** Открытый редактор завершается: его значение должно попасть в правки до Save. */
  const finishOpenEditor = () => {
    const open = editorRef.current;
    const grid = apiRef.current;
    if (open && grid && grid.getCellMode(open.id, open.field) === 'edit') {
      grid.stopCellEditMode({ id: open.id, field: open.field });
    }
  };

  /** `confirmed` — правки, о которых уже ответили «принять»: завершённый сейчас редактор мог добавить и другую квоту. */
  const save = async (confirmed: Edits | null = null) => {
    if (savingRef.current) return;
    finishOpenEditor();
    const start = editsRef.current;
    if (start.size === 0) return;
    if (start !== confirmed && acceptedBy(start) > 0) {
      setAsked(start);
      return;
    }
    setAsked(null);
    const panelHadFocus = (document.activeElement?.closest('.edit-panel') ?? null) !== null;
    const epoch = editsEpoch.current;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    setStatus('');
    const { batches, invalid } = saveBatches(ctx, start);
    let nextEdits = start;
    let nextErrors = errorsRef.current;
    let savedCount = 0;
    let failedCount = invalid.length;
    let failure: Error | null = null;
    const savedIds = new Set<string>();
    // Записи, чьи поля тем временем поменяли: правки остаются поверх нового.
    const clashing = new Map<string, string[]>();
    let unaccepted = 0;
    try {
      for (const batch of batches) {
        const results = await api.saveRecords(object, { all_or_none: false, records: batch });
        const applied = applyBatchResults(nextEdits, nextErrors, batch, results);
        batch.forEach(({ id }, n) => {
          const result = results[n];
          const names = result && 'error' in result ? clashingFields(result.error) : null;
          if (names) clashing.set(id, names);
        });
        nextEdits = applied.edits;
        nextErrors = applied.errors;
        savedCount += applied.saved.length;
        for (const id of applied.saved) savedIds.add(id);
        failedCount += applied.failed.length;
      }
    } catch (error) {
      // Упала пачка целиком (сеть, 5xx): её правки остаются, как и всех следующих.
      failure = error instanceof Error ? error : new Error(String(error));
    }
    if (savedCount > 0 || clashing.size > 0) {
      // Триггеры могли поменять и другие поля: та же страница перечитывается, правки — поверх неё.
      const askedFor = loadKey;
      try {
        const fresh = await loadPage();
        // Квоты, которым поставили «принята»: со страницы они могли и уйти — их отбор больше не находит.
        const meant = [...start].filter(([id, edit]) => savedIds.has(id) && meansAccepted(describe, edit.base, edit.values)).map(([id]) => id);
        const shown = new Map(fresh.list.records.map((r) => [r.id, r]));
        const read = await Promise.all(meant.map((id) => shown.get(id) ?? api.getRecord(object, id).catch(() => null)));
        unaccepted = read.filter((r) => r !== null && looksAccepted(describe, r)).length;
        const changed = await Promise.all([...clashing.keys()].filter((id) => !shown.has(id)).map((id) => api.getRecord(object, id).catch(() => null)));
        if (loadKeyRef.current === askedFor) {
          const rebased = rebaseEdits(ctx, nextEdits, nextErrors, [...fresh.list.records, ...changed.filter((r) => r !== null)], clashing);
          nextEdits = rebased.edits;
          nextErrors = rebased.errors;
          if (editsEpoch.current === epoch) page.setData(fresh);
        } else {
          // Страница, вид или набор колонок за это время сменились: свежее — их загрузка, а не эта.
          page.reload();
        }
      } catch {
        page.reload();
      }
    }
    savingRef.current = false;
    setSaving(false);
    // Пока сохраняли, правки выбросили (Discard ушёл на другую страницу): возвращать нечего.
    if (editsEpoch.current !== epoch) return;
    editsRef.current = nextEdits;
    errorsRef.current = nextErrors;
    setEdits(nextEdits);
    setErrors(nextErrors);
    setSaveError(failure);
    if (failure === null || savedCount > 0) setStatus([savedText(savedCount, failedCount), ...(unaccepted > 0 ? [leftUnaccepted(unaccepted)] : [])].join('. '));
    if (nextEdits.size === 0 && panelHadFocus) focusGrid(gridBoxRef.current);
  };

  const cancelEdits = () => {
    if (savingRef.current) return;
    finishOpenEditor();
    forgetEdits();
    focusGrid(gridBoxRef.current);
  };

  const focusFirstError = () => {
    const grid = apiRef.current;
    const target = firstError(ctx, serverRows, edits, errors, visible);
    const rowIndex = target ? grid?.getRowIndexRelativeToVisibleRows(target.id) ?? -1 : -1;
    if (!grid || !target || rowIndex < 0) {
      // Не молчим: к записи не перейти.
      setStatus(`${errorText(errorCount)} not on this page; Discard or go back`);
      return;
    }
    const field = target.field ?? MARKER_FIELD;
    grid.scrollToIndexes({ rowIndex, colIndex: grid.getColumnIndexRelativeToVisibleColumns(field) });
    grid.setCellFocus(target.id, field);
  };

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
        listQuery(listed),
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
    <div
      className="page list-page"
      ref={pageRef}
      onKeyDown={(event) => {
        // Ctrl+S внутри списка — Save; браузерное «Сохранить страницу» здесь не нужно. Клавиша — по
        // положению (`code`): в русской раскладке `key` — «ы».
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (event.code === 'KeyS' || event.key.toLowerCase() === 's')) {
          event.preventDefault();
          if (canEdit) void save();
        }
      }}
    >
      <header className="page-header">
        <h1>{describe.label}</h1>
        <input
          type="search"
          className="search"
          placeholder="Search by name…"
          aria-label="Search by name"
          value={search}
          onChange={(e) => {
            const text = e.target.value;
            guard(() => {
              setSearch(text);
              setPagination((p) => ({ ...p, page: 0 }));
            });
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
        <button type="button" disabled={exporting !== null} onClick={() => guard(() => void exportCsv())}>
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
              guard(() => url.setFilterModeCleared('row'));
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
        onSelect={(id) => guard(() => onOpenView(id))}
        onReset={() => guard(url.reset)}
        onChanged={onViewsChanged}
      />
      {/* Только администратору: сервер присылает `warnings` ему одному. Сохранение перечитывает перечень. */}
      {viewWarnings(view, available).map((text, index) => (
        <p key={index} className="hint warning">
          {text}
        </p>
      ))}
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
                  <button type="button" aria-label={`Remove filter: ${text}`} onClick={() => guard(() => removeChip(chip))}>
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
      <ErrorBanner error={saveError ?? page.error ?? exported?.error ?? null} />
      {asking && (
        <div
          className="form-actions"
          role="alertdialog"
          aria-label="Discard changes?"
          aria-describedby={discardTextId}
          aria-modal="true"
          onKeyDown={(event) => {
            if (event.key === 'Escape') keepEditing();
            trapTab(event);
          }}
        >
          <span id={discardTextId}>Discard changes? {discardText(edits.size)}</span>
          <button type="button" className="danger" onClick={discardAndGo}>
            Discard changes
          </button>
          <button type="button" ref={keepButtonRef} onClick={keepEditing}>
            Keep editing
          </button>
        </div>
      )}
      <div className="grid-box" ref={gridBoxRef} tabIndex={-1}>
        <InlineEditContext.Provider value={inline}>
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
              guard(() => url.setSort(next ? `${next.sort === 'desc' ? '-' : ''}${next.field}` : view.sort))
            }
            disableMultipleColumnsSorting
            filterMode="server"
            filterModel={model as GridFilterModel}
            onFilterModelChange={(next) => guard(() => change(next as FilterModel), keepFilter)}
            headerFilters={rowShown && !filterRowReset}
            disableColumnFilter={mode === 'row'}
            pagination
            paginationMode="server"
            paginationModel={pagination}
            onPaginationModelChange={(next) =>
              // Страницу за последней грид возвращает сам; правки по Id такую смену переживают.
              isGridClamp(pagination, next, page.data?.list.total ?? 0) ? setPagination(next) : guard(() => setPagination(next))
            }
            pageSizeOptions={PAGE_SIZES}
            rowCount={page.data?.list.total ?? 0}
            disableRowSelectionOnClick
            checkboxSelection={canEdit}
            disableRowSelectionExcludeModel
            rowSelectionModel={selection}
            onRowSelectionModelChange={setSelection}
            editMode="cell"
            isCellEditable={(params) => !saving && isCellEditable(ctx, params.row, params.field)}
            processRowUpdate={processRowUpdate}
            onCellKeyDown={(params, event) => {
              // Флажок и список флажков от набранной буквы не очищаются: редактор открывается со значением.
              if (params.cellMode !== 'view' || !params.isEditable || !isPrintable(event)) return;
              const type = describe.fields.find((f) => f.name === params.field)?.type;
              if (type !== 'checkbox' && type !== 'multipicklist') return;
              event.defaultMuiPrevented = true;
              event.preventDefault();
              apiRef.current?.startCellEditMode({ id: params.id, field: params.field });
            }}
            // Вставки из буфера, протягивания и отмены шаг за шагом в списке нет (docs/inline-edit.md).
            disableClipboardPaste
            historyStackSize={0}
          />
        </InlineEditContext.Provider>
      </div>
      {(dirty || saving) && (
        <div className="edit-panel form-actions" role="region" aria-label="Unsaved changes">
          <span>{changedText(edits.size)}</span>
          {errorCount > 0 && (
            <button type="button" className="link" onClick={focusFirstError}>
              {errorsText(errorCount)}
            </button>
          )}
          {accepting > 0 && <span role="alert">{acceptQuestion(accepting)}</span>}
          <span className="edit-panel-actions">
            {accepting > 0 ? (
              // Свои ключи и «Keep editing» на месте Save: второе нажатие на Save не должно принять квоту.
              <Fragment key="accepting">
                <button type="button" className="primary" onClick={() => void save(edits)}>
                  Accept
                </button>
                <button
                  type="button"
                  autoFocus
                  onClick={() => {
                    setAsked(null);
                    focusGrid(gridBoxRef.current);
                  }}
                >
                  Keep editing
                </button>
              </Fragment>
            ) : (
              <Fragment key="editing">
                <button type="button" aria-disabled={saving || undefined} onClick={cancelEdits}>
                  Cancel
                </button>
                <button type="button" className="primary" aria-disabled={saving || undefined} onClick={() => void save()}>
                  {saving ? 'Saving…' : 'Save'}
                </button>
              </Fragment>
            )}
          </span>
        </div>
      )}
      <p className="edit-status" role="status">
        {status}
      </p>
    </div>
  );
}
