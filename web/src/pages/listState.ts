// Общее у таблицы и доски списка: состояние в адресе страницы, фильтр, выгрузка.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

import type { Board, FieldMeta, FilterMode, ListFilter, ListQuery, ListView, ObjectDescribe } from '../api';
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
}

/**
 * То, чем список отличается от своего представления, живёт в адресе страницы:
 * его можно переслать, а «назад» из карточки возвращает тот же список.
 */
export function useListParams(fields: ListFields, view: ListView) {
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
    setBoard: (board: Board | null) => set({ board: boardParam(board, view.board) }),
    reset: () => set({ filter: null, sort: null, columns: null, filters: null, board: null }),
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
