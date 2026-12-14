// Колонки таблицы записей: отображение и операции фильтра по типу поля.

import { Link } from 'react-router-dom';

import {
  GridFilterInputBoolean,
  GridFilterInputMultipleSingleSelect,
  GridFilterInputSingleSelect,
  GridFilterInputValue,
  type GridColDef,
  type GridFilterOperator,
} from '@cleververve/datagrid';

import type { FieldMeta, NameMap, RecordData } from '../api';
import { DateFilterInput } from '../components/DateFilterInput';
import { recordFilterInput } from '../components/RecordFilterInput';
import { formatValue, isReference } from './fields';
import { filterOperators, filterOptions, type FilterInputKind, type FilterModel } from './filters';
import { isRelated } from './relatedFields';

function columnWidth(field: FieldMeta): number {
  if (field.name === 'name') return 240;
  // Начало подписи у полей одной связи общее — «Account › …», — поэтому она видна целиком.
  if (isRelated(field.name)) return Math.min(Math.max(valueWidth(field), field.label.length * 7.5 + 80), 320);
  return valueWidth(field);
}

function valueWidth(field: FieldMeta): number {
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

export function buildColumns(
  object: string,
  fields: FieldMeta[],
  names: NameMap,
  filterModel: FilterModel,
  sortable: (field: FieldMeta) => boolean,
): GridColDef<RecordData>[] {
  return fields.map((field) => {
    const column: GridColDef<RecordData> = {
      field: field.name,
      headerName: field.label,
      width: columnWidth(field),
      sortable: sortable(field),
      filterOperators: gridFilterOperators(field),
    };
    if (field.name === 'name') {
      column.hideable = false;
      column.renderCell = (params) => <Link to={`/o/${object}/${params.row.id}`}>{String(params.value ?? '')}</Link>;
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
      column.valueFormatter = (value: unknown) => formatValue(field, value);
    }
    return column;
  });
}
