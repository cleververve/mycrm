// Колонки таблицы записей: отображение и операции фильтра по типу поля.

import { Link } from 'react-router-dom';

import type { ReactNode } from 'react';

import {
  GRID_BOOLEAN_COL_DEF,
  GridFilterInputBoolean,
  GridFilterInputDate,
  GridFilterInputMultipleSingleSelect,
  GridFilterInputSingleSelect,
  GridFilterInputTriState,
  GridFilterInputValue,
  gridClasses,
  type GridColDef,
  type GridFilterOperator,
  type GridRenderCellParams,
  type GridRenderEditCellParams,
} from '@cleververve/datagrid';

import type { FieldMeta, FilterMode, NameMap, ObjectDescribe, RecordData } from '../api';
import { DateFilterInput } from '../components/DateFilterInput';
import { EnumFilterInput } from '../components/EnumFilterInput';
import { Money } from '../components/Money';
import { recordFilterInput } from '../components/RecordFilterInput';
import { columnCurrency } from './currencies';
import { formatValue, isReference } from './fields';
import { rowKind, rowOperators } from './filterRow';
import { filterOperators, filterOptions, type FilterInputKind, type FilterModel } from './filters';
import { t } from './i18n';
import { isRelated } from './relatedFields';

function columnWidth(field: FieldMeta): number {
  if (field.name === 'name') return 240;
  // Начало подписи у полей одной связи общее — «Account › …», — поэтому она видна целиком.
  if (isRelated(field.name)) return Math.min(Math.max(valueWidth(field), field.label.length * 7.5 + 80), 320);
  return valueWidth(field);
}

/** Место под код валюты: прибавка, чтобы число помещалось то же, что и без кода. */
const CODE_WIDTH = 40;

function valueWidth(field: FieldMeta): number {
  return baseWidth(field) + (field.money ? CODE_WIDTH : 0);
}

function baseWidth(field: FieldMeta): number {
  switch (field.type) {
    case 'checkbox':
      return 110;
    case 'integer':
    case 'decimal':
    case 'date':
      return 140;
    case 'datetime':
      return 180;
    default:
      return 170;
  }
}

function filterInput(kind: FilterInputKind, field: FieldMeta): GridFilterOperator['InputComponent'] {
  switch (kind) {
    case 'none':
      return undefined;
    case 'text':
    case 'number':
      return GridFilterInputValue;
    case 'date':
      return DateFilterInput;
    case 'boolean':
      return GridFilterInputBoolean;
    case 'option':
      return GridFilterInputSingleSelect;
    case 'options':
      return GridFilterInputMultipleSingleSelect;
    case 'record':
      return recordFilterInput(field.references ?? '');
  }
}

function gridFilterOperators(field: FieldMeta): GridFilterOperator[] {
  return filterOperators(field).map(({ op, label, input }) => ({
    value: op,
    label,
    InputComponent: filterInput(input, field),
    requiresFilterValue: input !== 'none',
    // Отбирает сервер: строки загруженной страницы таблица не фильтрует.
    getApplyFilterFn: () => null,
  }));
}

/**
 * Операции ячейки строки фильтров (docs/filter-row.md); `null` — колонку строкой не фильтруют.
 * У текста, ссылки, списка и флажка операция одна, и меню операции в ячейке нет.
 */
function rowFilterOperators(field: FieldMeta, available: FieldMeta[]): GridFilterOperator[] | null {
  const kind = rowKind(field, available);
  if (kind === null) return null;
  const operators = rowOperators(field, kind);
  return operators.map(({ op, label, input }) => {
    const operator: GridFilterOperator = {
      value: op,
      label,
      requiresFilterValue: input !== 'none',
      hideHeaderFilterMenu: operators.length === 1,
      getApplyFilterFn: () => null,
    };
    switch (kind) {
      case 'text':
      case 'reference':
        operator.InputComponent = GridFilterInputValue;
        operator.InputComponentProps = { placeholder: field.label, 'aria-label': t('Filter {field}', { field: field.label }) };
        break;
      case 'options':
        operator.InputComponent = EnumFilterInput;
        break;
      case 'checkbox':
        operator.InputComponent = GridFilterInputTriState;
        break;
      case 'date':
        // Периоды — в панели: ячейке хватает места только на день.
        operator.InputComponent = input === 'none' ? undefined : GridFilterInputDate;
        operator.InputComponentProps = { 'aria-label': t('Filter {field}', { field: field.label }) };
        break;
      default:
        operator.InputComponent = filterInput(input, field);
    }
    return operator;
  });
}

/** Правка в ячейках (docs/inline-edit.md): какие колонки правятся и чем рисуются. */
export interface ColumnEditing {
  /** Поля, которые правятся в ячейке; право на запись проверяет `isCellEditable` грида. */
  fields: ReadonlySet<string>;
  /** Редактор ячейки. */
  editor: (field: FieldMeta, params: GridRenderEditCellParams<RecordData>) => ReactNode;
  /** Ячейка с отметками правки и ошибки вокруг обычного содержимого. */
  view: (field: FieldMeta, params: GridRenderCellParams<RecordData>, content: ReactNode) => ReactNode;
}

export function buildColumns(
  describe: ObjectDescribe,
  fields: FieldMeta[],
  names: NameMap,
  filterModel: FilterModel,
  sortable: (field: FieldMeta) => boolean,
  mode: FilterMode = 'panel',
  available: FieldMeta[] = fields,
  editing: ColumnEditing | null = null,
  /** Валюта компании. */
  company?: string,
): GridColDef<RecordData>[] {
  return fields.map((field) => {
    const rowOps = mode === 'row' ? rowFilterOperators(field, available) : null;
    const column: GridColDef<RecordData> = {
      field: field.name,
      headerName: field.label,
      width: columnWidth(field),
      sortable: sortable(field),
      filterable: mode === 'panel' || rowOps !== null,
      filterOperators: rowOps ?? gridFilterOperators(field),
    };
    if (field.name === 'name') {
      column.hideable = false;
      column.renderCell = (params) => <Link to={`/o/${describe.name}/${params.row.id}`}>{String(params.value ?? '')}</Link>;
    } else if (isReference(field)) {
      column.renderCell = (params) => {
        const id = typeof params.value === 'string' ? params.value : '';
        const target = names[id];
        return target ? <Link to={`/o/${target.object}/${id}`}>{target.name}</Link> : null;
      };
    } else if (field.type === 'checkbox') {
      column.type = 'boolean';
    } else {
      if (field.type === 'integer' || field.type === 'decimal') column.type = 'number';
      if (field.type === 'picklist') column.type = 'singleSelect';
      if (field.picklist_values) column.valueOptions = filterOptions(field, filterModel);
      const currency = (row: RecordData) => columnCurrency(describe, field, row, company);
      // Без кода валюты: этот текст грид копирует по Ctrl+C, а в электронной таблице нужно число.
      column.valueFormatter = (value: unknown, row: RecordData) => formatValue(field, value, undefined, currency(row));
      if (field.money) {
        column.renderCell = (params) => (
          <span className={gridClasses.cellContent}>
            <Money text={shownText(params)} currency={currency(params.row)} />
          </span>
        );
      }
    }
    if (editing?.fields.has(field.name)) {
      column.editable = true;
      column.renderEditCell = (params) => editing.editor(field, params);
      // Редактор отдаёт значение сразу в виде для API: разбор типа колонки (число — `Number`) его бы испортил.
      column.valueParser = (value: unknown) => value;
      const content = column.renderCell ?? (field.type === 'checkbox' ? GRID_BOOLEAN_COL_DEF.renderCell : plainCell);
      column.renderCell = (params) => editing.view(field, params, content?.(params) ?? null);
    }
    return column;
  });
}

const shownText = (params: GridRenderCellParams<RecordData>): string => String(params.formattedValue ?? '');

/** Содержимое ячейки без своего `renderCell`, как его рисует грид: показанный текст. */
function plainCell(params: GridRenderCellParams<RecordData>): ReactNode {
  return <span className={gridClasses.cellContent}>{shownText(params)}</span>;
}
