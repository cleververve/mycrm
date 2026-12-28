// Общее у таблицы и доски списка: состояние в адресе страницы, фильтр, выгрузка.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigationType, useSearchParams } from 'react-router-dom';

import type { Board, FieldMeta, FilterMode, ListFilter, ListQuery, ListView, ObjectDescribe } from '../api';
import { useDebounced } from '../hooks';
import { boardParam } from '../lib/board';
import { downloadCsv } from '../lib/csv';
import { EXPORT_LIMIT, exportFileName, exportList } from '../lib/csvExport';
import { NO_FILTER, filterKey, filterParam, type FilterModel } from '../lib/filters';
import { locale, t } from '../lib/i18n';
import type { ListFields } from '../lib/relatedFields';
import { nextShown, shownFilter, shownToFilter, withoutChip, type Chip, type ShownFilter } from '../lib/shownFilter';
import { columnsFromParam, columnsParam } from '../lib/views';

/** Страница списка — таблица или доска — при выбранном представлении. */
export interface ListPageProps {
  describe: ObjectDescribe;
  fields: ListFields;
  views: ListView[];
  view: ListView;
  missing: boolean;
  onOpenView: (id: string | null) => void;
  /** Открытого представления на сервере больше нет: перечень представлений нужно перечитать. */
  onViewsGone: () => Promise<void>;
  onViewsChanged: (id: string | null) => Promise<void>;
  /** Строка поиска: общая у таблицы и доски. */
  search: string;
  onSearch: (text: string) => void;
  /** Поиск, по которому отобран список: набранное, когда его перестали менять. */
  q: string;
}

export const PAGE_SIZES = [25, 50, 100];
const PAGE_SIZE = 50;

/** Адрес списка и правка его параметров: новых записей в истории браузера она не делает. */
function useAddress() {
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
  return { params, set };
}

/** Поиск по названию: набранное остаётся в поле, а в адрес уходит, когда набирать перестали. */
export function useListSearch() {
  const { params, set } = useAddress();
  const { key } = useLocation();
  const came = useNavigationType();
  const q = (params.get('q') ?? '').trim();
  const [search, setSearch] = useState(q);
  // Перешли по ссылке или «назад» на тот же список: поиск — из нового адреса. Свои правки адреса — всегда REPLACE.
  const [seen, setSeen] = useState(key);
  if (key !== seen) {
    setSeen(key);
    if (came !== 'REPLACE') setSearch(q);
  }
  const text = search.trim();
  const settled = useDebounced(text, 250);
  useEffect(() => {
    if (settled === text && text !== q) set({ q: text || null, page: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- set новая при каждой отрисовке, а адрес правят, только когда сменилось набранное
  }, [settled, text, q]);
  return { search, onSearch: setSearch, q };
}

/**
 * То, чем список отличается от своего представления, живёт в адресе страницы, и поиск со страницей тоже:
 * его можно переслать, а «назад» из карточки возвращает тот же список.
 */
export function useListParams(fields: ListFields, view: ListView) {
  const { params, set } = useAddress();

  const columnsText = params.get('columns');
  const modeText = params.get('filters');
  const filterMode: FilterMode = modeText === 'row' || modeText === 'panel' ? modeText : view.filter_mode;
  const modeParam = (mode: FilterMode) => (mode === view.filter_mode ? null : mode);
  const page = Math.max(1, Number(/^\d{1,6}$/.exec(params.get('page') ?? '')?.[0] ?? 1)) - 1;
  const size = Number(params.get('size'));
  const pageSize = PAGE_SIZES.includes(size) ? size : PAGE_SIZE;
  // Другой отбор или порядок открывается с первой страницы: `page: null`.
  return {
    filterText: params.get('filter'),
    setFilter: (filter: ListFilter) => set({ filter: filterParam(filter, view.filter), page: null }),
    filterMode,
    setFilterMode: (mode: FilterMode) => set({ filters: modeParam(mode) }),
    /** Другой способ фильтрации с пустым фильтром: прежний он показать не может. */
    setFilterModeCleared: (mode: FilterMode) =>
      set({ filters: modeParam(mode), filter: filterParam(NO_FILTER, view.filter), page: null }),
    sort: params.get('sort') || view.sort,
    setSort: (sort: string) => set({ sort: sort === view.sort ? null : sort, page: null }),
    columns: useMemo(() => columnsFromParam(columnsText, view, fields), [columnsText, view, fields]),
    setColumns: (columns: string[]) => set({ columns: columnsParam(columns, view, fields) }),
    setBoard: (board: Board | null) => set({ board: boardParam(board, view.board) }),
    pagination: useMemo(() => ({ page, pageSize }), [page, pageSize]),
    setPagination: (next: { page: number; pageSize: number }) =>
      set({ page: next.page === 0 ? null : String(next.page + 1), size: next.pageSize === PAGE_SIZE ? null : String(next.pageSize) }),
    reset: () => set({ filter: null, sort: null, columns: null, filters: null, board: null, page: null }),
  };
}

/**
 * Модель фильтра: готовые условия приходят из адреса, недописанные хранятся только здесь.
 * При способе «строка» условия раскладываются по ячейкам (docs/filter-row.md).
 */
export function useFilterModel(
  fromUrl: ListFilter,
  fields: FieldMeta[],
  mode: FilterMode,
  save: (filter: ListFilter) => void,
) {
  const [shown, setShown] = useState<ShownFilter>(() => shownFilter(fromUrl, fields, mode));
  const filter = useMemo(() => shownToFilter(shown, fields), [shown, fields]);
  const urlKey = `${mode} ${filterKey(fromUrl)}`;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- фильтр из адреса — по содержанию (urlKey)
  const listed = useMemo(() => shownToFilter(shownFilter(fromUrl, fields, mode), fields), [urlKey, fields]);

  // Фильтр или способ сменился не отсюда: кнопка «назад», ссылка, сброс к представлению, шестерёнка.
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
    /** Фильтр из адреса — для запросов: поиск, порядок и страница меняются вместе с ним, а набранный опережает их на отрисовку. */
    listed,
    change: (model: FilterModel) => apply({ ...shown, model }),
    removeChip: (chip: Chip) => apply(withoutChip(shown, chip)),
  };
}

/** Выгрузка списка в CSV: показанные колонки, весь отбор. */
export function useCsvExport(object: string) {
  /** Выгрузка идёт: сколько записей получено из скольких; итог — сообщение или ошибка. */
  const [exporting, setExporting] = useState<{ done: number; total: number } | null>(null);
  const [exported, setExported] = useState<{ notice: string | null; error: Error | null } | null>(null);
  // Ушли со списка — выгрузка прерывается, файл не скачивается.
  const exportAbort = useRef<AbortController | null>(null);
  useEffect(() => () => exportAbort.current?.abort(), []);
  const exportCsv = async (query: ListQuery, fields: FieldMeta[], expected: number) => {
    const controller = new AbortController();
    exportAbort.current = controller;
    setExporting({ done: 0, total: expected });
    setExported(null);
    try {
      const result = await exportList(
        object,
        query,
        fields,
        (done, total) => setExporting({ done, total }),
        controller.signal,
      );
      downloadCsv(exportFileName(object), result.csv);
      setExported({
        notice:
          result.total > result.exported
            ? t('{total, plural, one {The list has # records; the file has the first {limit}.} other {The list has # records; the file has the first {limit}.}}', {
                total: result.total,
                limit: EXPORT_LIMIT.toLocaleString(locale()),
              })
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
  return { exporting, exported, exportCsv };
}
