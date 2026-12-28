import { describe, expect, it } from 'vitest';

import type { FieldMeta, FieldType, ObjectDescribe, RecordData } from '../api';
import {
  describeFor,
  allowedPicklistValues,
  applyChange,
  buildPayload,
  detailFields,
  detailObjects,
  editableFields,
  formFields,
  totalProblem,
  formatValue,
  fromFormValue,
  initialFormValues,
  listFields,
  lookupIds,
  picklistOptions,
  presetFromParams,
  relatedListFields,
  rollupSourceFields,
  rollupSummary,
  suggestApiName,
  suggestFieldName,
  systemInfoFields,
  toFormValue,
  toLocalInput,
  validateValues,
  withFixedControlling,
} from './fields';

function field(name: string, type: FieldType, extra: Partial<FieldMeta> = {}): FieldMeta {
  return {
    name,
    label: name,
    type,
    required: false,
    read_only: false,
    system: false,
    custom: false,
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

const value = (v: string, extra: { active?: boolean; default?: boolean; label?: string } = {}) => ({
  value: v,
  label: extra.label ?? v.toUpperCase(),
  active: extra.active ?? true,
  default: extra.default ?? false,
});

const system = { system: true, read_only: true };

const item: ObjectDescribe = {
  name: 'item',
  label: 'Item',
  key_prefix: 'a00',
  custom: false,
  name_format: null,
  sharing: 'read_write',
  permissions: { read: true, create: true, edit: true, delete: true, view_all: false, modify_all: false },
  child_relationships: [],
  fields: [
    field('id', 'id', system),
    field('name', 'text', { system: true, required: true }),
    field('is_deleted', 'checkbox', system),
    field('created_by_id', 'lookup', { ...system, references: 'app_user' }),
    field('created_date', 'datetime', system),
    field('last_modified_by_id', 'lookup', { ...system, references: 'app_user' }),
    field('last_modified_date', 'datetime', system),
    field('system_modstamp', 'datetime', system),
    field('quantity', 'integer'),
    field('price', 'decimal', { precision: 10, scale: 2 }),
    field('is_active', 'checkbox'),
    field('due_on', 'date'),
    field('shipped_at', 'datetime'),
    field('notes', 'textarea'),
    field('account_id', 'lookup', { references: 'account' }),
    field('country', 'picklist', {
      picklist_values: [value('ua', { default: true }), value('pl'), value('old', { active: false })],
    }),
    field('city', 'picklist', {
      controlling_field: 'country',
      picklist_values: [value('kyiv'), value('lviv'), value('krakow')],
      dependencies: { ua: ['kyiv', 'lviv'], pl: ['krakow'] },
    }),
    field('tags', 'multipicklist', {
      controlling_field: 'is_active',
      picklist_values: [value('hot', { default: true }), value('cold')],
      dependencies: { true: ['hot', 'cold'], false: ['cold'] },
    }),
    field('last_viewed_date', 'datetime', system),
    field('last_referenced_date', 'datetime', system),
  ],
};

const names = (fields: FieldMeta[]) => fields.map((f) => f.name);

describe('field layout', () => {
  it('splits a record page into details and system information', () => {
    expect(names(detailFields(item))).toEqual([
      'name', 'quantity', 'price', 'is_active', 'due_on', 'shipped_at', 'notes', 'account_id', 'country', 'city', 'tags',
    ]);
    expect(names(systemInfoFields(item))).toEqual([
      'created_by_id', 'created_date', 'last_modified_by_id', 'last_modified_date',
    ]);
  });

  it('leaves read-only fields out of the form', () => {
    const contact: ObjectDescribe = {
      ...item,
      fields: [field('name', 'text', { system: true, read_only: true }), field('last_name', 'text')],
    };
    expect(names(editableFields(contact))).toEqual(['last_name']);
    expect(names(detailFields(contact))).toEqual(['name', 'last_name']);
  });

  it('lists detail fields without long text, then the audit dates', () => {
    expect(names(listFields(item))).toEqual([
      'name', 'quantity', 'price', 'is_active', 'due_on', 'shipped_at', 'account_id', 'country', 'city', 'tags',
      'created_date', 'last_modified_date',
    ]);
  });
});

describe('form values', () => {
  const record = {
    id: 'a00000000000001AAA',
    name: 'Widget',
    quantity: 3,
    price: 10.5,
    is_active: true,
    due_on: '2026-12-31',
    shipped_at: '2026-12-10T08:30:00+00:00',
    notes: null,
    account_id: '001000000000002AAA',
    country: 'old',
    city: null,
    tags: ['hot'],
  } as RecordData;

  it('turns a record into form values and back', () => {
    const values = initialFormValues(item, record);
    expect(values).toEqual({
      name: 'Widget',
      quantity: '3',
      price: '10.5',
      is_active: true,
      due_on: '2026-12-31',
      shipped_at: '2026-12-10T08:30', // тесты идут в UTC
      notes: '',
      account_id: '001000000000002AAA',
      country: 'old',
      city: '',
      tags: ['hot'],
    });
    expect(buildPayload(item, values, values)).toEqual({});
  });

  it('sends only what changed, with empty values as null', () => {
    const initial = initialFormValues(item, record);
    const changed = {
      ...initial,
      name: '  Gadget ',
      quantity: '',
      price: '10.50',
      is_active: false,
      shipped_at: '2026-12-11T09:00',
      notes: ' line one\nline two ',
      account_id: '',
      tags: [],
    };
    expect(buildPayload(item, changed, initial)).toEqual({
      name: 'Gadget',
      quantity: null,
      price: '10.50',
      is_active: false,
      shipped_at: '2026-12-11T09:00:00.000Z',
      notes: ' line one\nline two ',
      account_id: null,
      tags: null,
    });
  });

  it('starts a new record from defaults and sends only filled fields', () => {
    const values = initialFormValues(item, null);
    expect(values.country).toBe('ua');
    // Умолчание `hot` разрешено только активному, а новая запись не активна.
    expect(values.tags).toEqual([]);
    expect(values.is_active).toBe(false);
    expect(values.name).toBe('');
    // Флажок уходит всегда: запись получает то, что видно в форме.
    expect(buildPayload(item, { ...values, name: 'New', quantity: ' 7 ' }, null)).toEqual({
      name: 'New',
      quantity: '7',
      country: 'ua',
      is_active: false,
    });
    expect(buildPayload(item, { ...values, is_active: true }, null)).toMatchObject({ is_active: true });

    const preset = initialFormValues(item, null, { is_active: true });
    expect(preset.is_active).toBe(true);
    expect(preset.tags).toEqual(['hot']);
    expect(buildPayload(item, { ...preset, is_active: false }, null)).toMatchObject({ is_active: false });
  });

  it('gives a new record only the defaults that the picklist dependencies allow', () => {
    // Как в `server/src/picklists.rs`: завод B — умолчание, но разрешён только в US.
    const plant = (region: Partial<FieldMeta> = {}, extra: FieldMeta[] = []): ObjectDescribe => ({
      ...item,
      fields: [
        // Зависимый стоит раньше управляющего: порядок полей в форме ни на что не влияет.
        field('plant', 'picklist', {
          controlling_field: 'region',
          picklist_values: [value('a'), value('b', { default: true })],
          dependencies: { eu: ['a'], us: ['a', 'b'] },
        }),
        field('region', 'picklist', { picklist_values: [value('eu', { default: true }), value('us')], ...region }),
        ...extra,
      ],
    });
    expect(initialFormValues(plant(), null)).toEqual({ region: 'eu', plant: '' });
    const american = { picklist_values: [value('eu'), value('us', { default: true })] };
    expect(initialFormValues(plant(american), null)).toEqual({ region: 'us', plant: 'b' });
    // Значение из адреса — такое же управляющее, как умолчание.
    expect(initialFormValues(plant(), null, { region: 'us' })).toEqual({ region: 'us', plant: 'b' });
    // Заполненного зависимого умолчание управляющего не портит.
    expect(initialFormValues(plant(), null, { plant: 'b' })).toEqual({ region: '', plant: 'b' });
    // Управляющее закрыто ролью: сервер поставит ему его умолчание, а с ним завод B не сочетается.
    expect(initialFormValues(plant({ read_only: true }), null)).toEqual({ plant: '' });
    expect(initialFormValues(plant({ read_only: true, ...american }), null)).toEqual({ plant: 'b' });
    // Ставить ему нечего — ограничивать нечем.
    expect(initialFormValues(plant({ read_only: true, picklist_values: [value('eu'), value('us')] }), null)).toEqual({ plant: 'b' });
    // Цепочка: у линии управляющий — завод, который сам остался пустым.
    const line = field('line', 'multipicklist', {
      controlling_field: 'plant',
      picklist_values: [value('l1', { default: true }), value('l2', { default: true })],
      dependencies: { b: ['l1', 'l2'] },
    });
    expect(initialFormValues(plant({}, [line]), null)).toEqual({ region: 'eu', plant: '', line: [] });
    expect(initialFormValues(plant(american, [line]), null)).toEqual({ region: 'us', plant: 'b', line: ['l1', 'l2'] });
  });

  it('presets values of a new record only', () => {
    expect(initialFormValues(item, null, { account_id: 'A', nope: 'x' })).toMatchObject({ account_id: 'A' });
    expect(initialFormValues(item, null, { nope: 'x' })).not.toHaveProperty('nope');
    expect(initialFormValues(item, record, { account_id: 'A' }).account_id).toBe('001000000000002AAA');
  });

  it('checks number formats before saving', () => {
    const base = initialFormValues(item, null);
    expect(validateValues(item, base)).toBeNull();
    expect(validateValues(item, { ...base, quantity: ' -12 ', price: '1,5' })).toBeNull();
    expect(validateValues(item, { ...base, price: '.5' })).toBeNull();
    expect(validateValues(item, { ...base, quantity: 'many' })).toEqual({ field: 'quantity', message: 'Enter a whole number' });
    expect(validateValues(item, { ...base, quantity: '1.5' })?.field).toBe('quantity');
    expect(validateValues(item, { ...base, price: '1.2.3' })).toEqual({ field: 'price', message: 'Enter a number' });
    expect(validateValues(item, { ...base, price: '1 000' })?.field).toBe('price');
    expect(fromFormValue(field('n', 'decimal'), ' 1,50 ')).toBe('1.50');
    expect(fromFormValue(field('n', 'text'), '1,50')).toBe('1,50');
  });

  it('converts single values', () => {
    expect(toFormValue(field('n', 'decimal'), 0)).toBe('0');
    expect(toFormValue(field('n', 'checkbox'), null)).toBe(false);
    expect(toFormValue(field('n', 'multipicklist'), null)).toEqual([]);
    expect(toFormValue(field('n', 'datetime'), 'garbage')).toBe('');
    expect(fromFormValue(field('n', 'datetime'), '')).toBeNull();
    expect(fromFormValue(field('n', 'textarea'), '   ')).toBeNull();
    expect(fromFormValue(field('n', 'text'), '   ')).toBeNull();
    expect(toLocalInput('2026-01-05T03:04:59Z')).toBe('2026-01-05T03:04');
  });
});

describe('picklists', () => {
  const country = item.fields.find((f) => f.name === 'country')!;
  const city = item.fields.find((f) => f.name === 'city')!;
  const tags = item.fields.find((f) => f.name === 'tags')!;
  const values = (list: { value: string }[]) => list.map((v) => v.value);

  it('offers active values only', () => {
    expect(values(allowedPicklistValues(country, {}, item.fields))).toEqual(['ua', 'pl']);
  });

  it('keeps a saved value that is not in the list as an option', () => {
    expect(picklistOptions(country, { country: 'old' }, item.fields)).toEqual([
      { value: 'ua', label: 'UA' },
      { value: 'pl', label: 'PL' },
      { value: 'old', label: 'OLD' },
    ]);
    expect(picklistOptions(country, { country: 'atlantis' }, item.fields).at(-1)).toEqual({ value: 'atlantis', label: 'atlantis' });
  });

  it('narrows a dependent picklist by the controlling value', () => {
    expect(values(allowedPicklistValues(city, { country: 'ua' }, item.fields))).toEqual(['kyiv', 'lviv']);
    expect(values(allowedPicklistValues(city, { country: 'pl' }, item.fields))).toEqual(['krakow']);
    expect(values(allowedPicklistValues(city, { country: '' }, item.fields))).toEqual([]);
    expect(values(allowedPicklistValues(city, { country: 'old' }, item.fields))).toEqual([]);
    expect(values(allowedPicklistValues(tags, { is_active: false }, item.fields))).toEqual(['cold']);
    expect(values(allowedPicklistValues(tags, { is_active: true }, item.fields))).toEqual(['hot', 'cold']);
  });

  it('offers every value of a dependent picklist whose controlling field is hidden', () => {
    // Скрытого правами роли поля нет в описании объекта (docs/field-permissions.md).
    const visible = item.fields.filter((f) => f.name !== 'country' && f.name !== 'is_active');
    expect(values(allowedPicklistValues(city, {}, visible))).toEqual(['kyiv', 'lviv', 'krakow']);
    expect(values(allowedPicklistValues(tags, {}, visible))).toEqual(['hot', 'cold']);
    // Пустое управляющее поле, которое видно, по-прежнему не разрешает ничего.
    expect(values(allowedPicklistValues(city, {}, item.fields))).toEqual([]);
    expect(picklistOptions(city, { city: 'lviv' }, visible).map((o) => o.value)).toEqual(['kyiv', 'lviv', 'krakow']);
  });

  it('takes a controlling field the user does not change from the saved record', () => {
    // Роль даёт управляющим полям только чтение: в описании они есть, в значениях формы — нет.
    const fields = item.fields.map((f) => (f.name === 'country' || f.name === 'is_active' ? { ...f, read_only: true } : f));
    const record = { id: 'X', name: 'n', country: 'pl', is_active: false };
    const form = withFixedControlling(fields, { city: '', tags: [] }, record);
    expect(form).toEqual({ city: '', tags: [], country: 'pl', is_active: false });
    expect(values(allowedPicklistValues(city, form, fields))).toEqual(['krakow']);
    expect(values(allowedPicklistValues(tags, form, fields))).toEqual(['cold']);
    expect(picklistOptions(city, form, fields).map((o) => o.value)).toEqual(['krakow']);
    // Пустое сохранённое значение не разрешает ничего, как пустое поле в форме.
    const empty = withFixedControlling(fields, {}, { id: 'Y', name: 'n', country: null });
    expect(values(allowedPicklistValues(city, empty, fields))).toEqual([]);
  });

  it('offers every value at a new record whose controlling field the user does not set', () => {
    const fields = item.fields.map((f) => (f.name === 'country' ? { ...f, read_only: true } : f));
    // Значение поставит умолчание или триггер: у новой записи его ещё нет.
    expect(withFixedControlling(fields, { city: '' }, null)).toEqual({ city: '' });
    expect(values(allowedPicklistValues(city, { city: '' }, fields))).toEqual(['kyiv', 'lviv', 'krakow']);
  });

  it('keeps the form value of a controlling field the user changes, even an empty one', () => {
    const form = { country: '', city: '' };
    expect(withFixedControlling(item.fields, form, { id: 'X', name: 'n', country: 'pl' })).toBe(form);
    expect(values(allowedPicklistValues(city, form, item.fields))).toEqual([]);
  });

  it('clears dependent values that the new controlling value does not allow', () => {
    const start = { country: 'ua', city: 'lviv', is_active: true, tags: ['hot', 'cold'], name: 'x' };
    expect(applyChange(item, start, 'country', 'pl')).toMatchObject({ country: 'pl', city: '' });
    expect(applyChange(item, { ...start, city: 'kyiv' }, 'country', 'ua').city).toBe('kyiv');
    expect(applyChange(item, start, 'is_active', false).tags).toEqual(['cold']);
    expect(applyChange(item, start, 'name', 'y')).toEqual({ ...start, name: 'y' });
  });

  it('brings the probability and the forecast category of another stage', () => {
    const stage = (value: string, probability: number, category: string) => ({
      value, label: value, active: true, default: false, stage: { type: 'open' as const, probability, category },
    });
    const deal = { ...item, fields: [field('stage', 'picklist', { picklist_values: [stage('New', 10, 'Pipeline'), stage('Agreed', 90, 'Commit')] })] };
    const start = { stage: 'New', probability: '35', forecast_category: 'Best Case' };
    expect(applyChange(deal, start, 'stage', 'Agreed')).toEqual({ stage: 'Agreed', probability: '90', forecast_category: 'Commit' });
    expect(applyChange(deal, start, 'stage', 'New')).toEqual(start);
    // Полей, которых в форме нет, стадия не добавляет.
    expect(applyChange(deal, { stage: 'New' }, 'stage', 'Agreed')).toEqual({ stage: 'Agreed' });
  });
});

describe('display', () => {
  it('formats values for reading', () => {
    expect(formatValue(field('n', 'checkbox'), true)).toBe('Yes');
    expect(formatValue(field('n', 'checkbox'), false)).toBe('No');
    expect(formatValue(field('n', 'text'), null)).toBe('');
    expect(formatValue(field('n', 'integer'), 1234567, 'en-US')).toBe('1,234,567');
    expect(formatValue(field('n', 'decimal', { scale: 2 }), 1500.5, 'en-US')).toBe('1,500.50');
    expect(formatValue(field('n', 'decimal', { scale: 2 }), 0, 'en-US')).toBe('0.00');
    expect(formatValue(field('n', 'date'), '2026-03-01', 'en-US')).toBe('3/1/2026');
    expect(formatValue(field('n', 'datetime'), '2026-03-01T15:04:00Z', 'en-US')).toBe('Mar 1, 2026, 3:04 PM');
    const country = item.fields.find((f) => f.name === 'country')!;
    expect(formatValue(country, 'pl')).toBe('PL');
    expect(formatValue(country, 'atlantis')).toBe('atlantis');
    expect(formatValue(item.fields.find((f) => f.name === 'tags')!, ['hot', 'x'])).toBe('HOT; x');
  });

  it('collects lookup ids once', () => {
    const records = [
      { account_id: 'A', created_by_id: 'U', name: 'not a lookup' },
      { account_id: 'A', created_by_id: null },
      { account_id: '', created_by_id: 'V' },
    ];
    expect(lookupIds(item.fields, records).sort()).toEqual(['A', 'U', 'V']);
  });

  it('treats master-detail as a reference that is chosen once', () => {
    const line: ObjectDescribe = {
      ...item,
      name: 'line',
      fields: [
        field('name', 'text', { system: true, required: true }),
        field('invoice_id', 'masterdetail', { required: true, references: 'invoice' }),
        field('account_id', 'lookup', { references: 'account' }),
      ],
    };
    const names = (fields: FieldMeta[]) => fields.map((f) => f.name);
    expect(names(formFields(line, true))).toEqual(['name', 'invoice_id', 'account_id']);
    expect(names(formFields(line, false))).toEqual(['name', 'account_id']);
    expect(lookupIds(line.fields, [{ invoice_id: 'I', account_id: 'A' }]).sort()).toEqual(['A', 'I']);
    // Новая запись отправляет главную, правка — нет, пока её не трогали.
    const created = buildPayload(line, { ...initialFormValues(line, null), name: 'L', invoice_id: 'I' }, null);
    expect(created).toEqual({ name: 'L', invoice_id: 'I' });
    const loaded = initialFormValues(line, { id: 'X', name: 'L', invoice_id: 'I', account_id: null });
    expect(buildPayload(line, { ...loaded, name: 'L2' }, loaded)).toEqual({ name: 'L2' });
  });

  it('lists the objects whose records are deleted with the master', () => {
    expect(detailObjects(item)).toEqual([]);
    const invoice: ObjectDescribe = {
      ...item,
      child_relationships: [
        { object: 'line', field: 'invoice_id', type: 'masterdetail' },
        { object: 'line', field: 'credited_invoice_id', type: 'masterdetail' },
        { object: 'payment', field: 'invoice_id', type: 'lookup' },
        { object: 'approval', field: 'invoice_id', type: 'masterdetail' },
      ],
    };
    expect(detailObjects(invoice)).toEqual(['line', 'approval']);
  });

  it('suggests an API name from a label', () => {
    expect(suggestApiName('Annual Revenue')).toBe('annual_revenue');
    expect(suggestApiName('  SLA (hours)!  ')).toBe('sla_hours');
    expect(suggestApiName('2nd Phone')).toBe('n2nd_phone');
    expect(suggestApiName('Ёж')).toBe('');
    expect(suggestApiName('x'.repeat(60))).toHaveLength(40);
    expect(suggestApiName('Tab')).toBe('tab');
    expect(suggestFieldName('Tab')).toBe('tab_field');
    expect(suggestFieldName('Annual Revenue')).toBe('annual_revenue');
  });
});

describe('roll-up summary fields', () => {
  const line: ObjectDescribe = {
    name: 'invoice_line',
    label: 'Invoice Line',
    key_prefix: 'a01',
    custom: false,
    name_format: null,
    sharing: 'read_write',
    permissions: { read: true, create: true, edit: true, delete: true, view_all: false, modify_all: false },
    child_relationships: [],
    fields: [
      field('id', 'id', { system: true, read_only: true }),
      field('name', 'text', { system: true, required: true }),
      field('created_date', 'datetime', { system: true, read_only: true }),
      field('invoice_id', 'masterdetail', { references: 'invoice', required: true }),
      field('amount', 'decimal'),
      field('quantity', 'integer'),
      field('due', 'date'),
      field('note', 'text'),
      field('comment', 'textarea'),
      field('is_paid', 'checkbox'),
    ],
  };

  it('offers only fields the function can summarize', () => {
    const names = (fn: 'count' | 'sum' | 'min' | 'max') => rollupSourceFields(line, fn).map((f) => f.name);
    expect(names('count')).toEqual([]);
    expect(names('sum')).toEqual(['amount', 'quantity']);
    expect(names('min')).toEqual(['created_date', 'amount', 'quantity', 'due']);
    expect(names('max')).toEqual(names('min'));
    const formula = field('margin', 'decimal', { read_only: true, formula: 'amount / 2' });
    expect(rollupSourceFields({ ...line, fields: [formula] }, 'sum')).toEqual([]);
  });

  it('says what a roll-up counts', () => {
    expect(rollupSummary({ object: 'invoice_line', relationship: 'invoice_id', function: 'sum', field: 'amount' })).toBe(
      'sum of invoice_line.amount',
    );
    expect(rollupSummary({ object: 'invoice_line', relationship: 'invoice_id', function: 'count', field: null })).toBe(
      'count of invoice_line',
    );
  });

  it('picks related list columns: no link to the parent, no long text, no hidden fields', () => {
    expect(relatedListFields(line, 'invoice_id').map((f) => f.name)).toEqual([
      'name',
      'amount',
      'quantity',
      'due',
      'note',
      'is_paid',
    ]);
    const wide: ObjectDescribe = {
      ...line,
      fields: [...line.fields, ...Array.from({ length: 6 }, (_, i) => field(`extra_${i}`, 'text'))],
    };
    expect(relatedListFields(wide, 'invoice_id')).toHaveLength(7);
  });

  it('presets only reference fields of the form from the page address', () => {
    const params = new URLSearchParams({ invoice_id: 'a00000000000001AAA', note: 'hi', id: 'x', nope: '1' });
    expect(presetFromParams(line, params)).toEqual({ invoice_id: 'a00000000000001AAA' });
    expect(presetFromParams(line, new URLSearchParams())).toEqual({});
    expect(presetFromParams(line, new URLSearchParams({ invoice_id: '' }))).toEqual({});
  });
});

describe('checkbox defaults', () => {
  it('a new record starts with the checkbox as the database would set it', () => {
    const product: ObjectDescribe = {
      name: 'product',
      label: 'Product',
      key_prefix: '01t',
      custom: false,
      name_format: null,
      sharing: 'read_write',
      permissions: { read: true, create: true, edit: true, delete: true, view_all: false, modify_all: false },
      child_relationships: [],
      fields: [
        field('name', 'text', { system: true, required: true }),
        field('is_active', 'checkbox', { default_checked: true }),
        field('is_bundle', 'checkbox', { default_checked: false }),
        field('is_legacy', 'checkbox'),
      ],
    };
    const values = initialFormValues(product, null);
    expect(values).toMatchObject({ is_active: true, is_bundle: false, is_legacy: false });
    expect(buildPayload(product, { ...values, name: 'Laptop' }, null)).toMatchObject({ is_active: true, is_bundle: false });
    // Значение существующей записи умолчанием не подменяется.
    const record = { id: '01t000000000001AAA', name: 'Old', is_active: false } as RecordData;
    expect(initialFormValues(product, record).is_active).toBe(false);
  });
});

describe('describeFor', () => {
  it('makes a field read-only in the kind of save the roles do not open it for', () => {
    const limited: ObjectDescribe = {
      ...item,
      fields: [
        field('code', 'text', { read_only_on: 'edit' }),
        field('note', 'text', { read_only_on: 'create' }),
        field('phone', 'text', {}),
      ],
    };
    const writable = (saving: 'create' | 'edit') => editableFields(describeFor(limited, saving)).map((f) => f.name);
    expect(writable('create')).toEqual(['code', 'phone']);
    expect(writable('edit')).toEqual(['note', 'phone']);
    // Менять нечего — то же описание: по нему кэшируются поля ячеек списка.
    expect(describeFor(item, 'edit')).toBe(item);
  });
});

describe('totalProblem', () => {
  it('names the missing rates, but not to those who do not see the records', () => {
    const missing = [
      { currency: 'EUR', date: '2025-12-30', records: 2 },
      { currency: 'UAH', date: '2026-01-02', records: 1 },
    ];
    expect(totalProblem({ currency: 'USD', reason: null, missing: [] })).toBeNull();
    expect(totalProblem({ currency: 'USD', reason: 'rates', missing })).toBe('Not calculated: no exchange rate for EUR on 12/30/2025, UAH on 1/2/2026.');
    expect(totalProblem({ currency: 'USD', reason: 'rates', missing: [] })).toBe('Not calculated: an exchange rate to USD is missing.');
    expect(totalProblem({ currency: 'USD', reason: 'too_large', missing: [] })).toMatch(/does not fit/);
    expect(totalProblem({ currency: 'USD', reason: 'totals', missing: [] })).toMatch(/one of the totals/);
  });
});
