import type { FieldMeta, FieldType, ObjectDescribe } from '../api';

/** Описание поля для тестов: своё, без свойств; остальное — в `extra`. */
export function testField(name: string, type: FieldType, extra: Partial<FieldMeta> = {}): FieldMeta {
  return {
    name,
    label: name,
    type,
    required: false,
    read_only: false,
    system: false,
    custom: true,
    length: null,
    precision: null,
    scale: null,
    references: null,
    controlling_field: null,
    picklist_values: null,
    dependencies: null,
    rollup: null,
    formula: null,
    default_checked: null,
    track_history: false,
    searchable: false,
    external_id: false,
    money: false,
    text_format: null,
    ...extra,
  };
}

/** Свой объект `invoice` (подпись — Invoice) с этими полями; права — полные. */
export function testInvoice(fields: FieldMeta[]): ObjectDescribe {
  return {
    name: 'invoice',
    label: 'Invoice',
    key_prefix: 'a01',
    name_format: null,
    custom: true,
    sharing: 'private',
    permissions: { read: true, create: true, edit: true, delete: true, view_all: true, modify_all: true },
    fields,
    child_relationships: [],
  };
}
