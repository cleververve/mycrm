import { describe, expect, it } from 'vitest';

import type { FieldMeta, FieldType, FieldUsage, ObjectInfo, ObjectUsage } from '../api';
import {
  canBeExternalId,
  counted,
  fieldAbilities,
  fieldChanges,
  fieldForm,
  fieldRemovalEffects,
  hasChanges,
  historyTracking,
  objectChanges,
  objectForm,
  objectRemovalEffects,
  searchOption,
} from './schema';

function field(name: string, type: FieldType, extra: Partial<FieldMeta> = {}): FieldMeta {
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

function object(extra: Partial<ObjectInfo> = {}): ObjectInfo {
  return {
    name: 'project',
    label: 'Project',
    key_prefix: 'a00',
    name_format: null,
    custom: true,
    sharing: 'read_write',
    permissions: { read: true, create: true, edit: true, delete: true, view_all: false, modify_all: false },
    ...extra,
  };
}

const NOTHING: FieldUsage = {
  records: 0,
  blockers: [],
  layout: null,
  views: [],
  personal_views: 0,
  triggers: [],
  related_lists: [],
};

describe('what can be changed in a field', () => {
  const abilities = (f: FieldMeta) => {
    const { required, length, digits, remove } = fieldAbilities(f);
    return [required && 'required', length && 'length', digits && 'digits', remove && 'remove'].filter(Boolean).join(' ');
  };

  it('opens every property that fits the type of a custom field', () => {
    expect(abilities(field('code', 'text', { length: 20 }))).toBe('required length remove');
    expect(abilities(field('notes', 'textarea'))).toBe('required length remove');
    expect(abilities(field('budget', 'decimal', { precision: 10, scale: 2 }))).toBe('required digits remove');
    expect(abilities(field('due', 'date'))).toBe('required remove');
    expect(abilities(field('account_id', 'lookup', { references: 'account' }))).toBe('required remove');
    expect(fieldAbilities(field('due', 'date')).note).toBeNull();
  });

  it('keeps required as it is where it has no choice', () => {
    expect(abilities(field('is_internal', 'checkbox'))).toBe('remove');
    expect(abilities(field('order_id', 'masterdetail', { references: 'order', required: true }))).toBe('remove');
    expect(abilities(field('owner_id', 'lookup', { references: 'app_user', required: true }))).toBe('remove');
    // Обычная ссылка на пользователя — не владелец.
    expect(abilities(field('reviewer_id', 'lookup', { references: 'app_user' }))).toBe('required remove');
    expect(fieldAbilities(field('order_id', 'masterdetail')).note).toMatch(/always required/);
    expect(fieldAbilities(field('owner_id', 'lookup', { references: 'app_user' })).note).toMatch(/owner/);
  });

  it('leaves only the label of system, standard and roll-up fields', () => {
    expect(abilities(field('name', 'text', { system: true, custom: false }))).toBe('');
    expect(abilities(field('industry', 'picklist', { custom: false }))).toBe('');
    const rollup = field('total', 'decimal', {
      read_only: true,
      precision: 18,
      scale: 2,
      rollup: { object: 'line', relationship: 'order_id', function: 'sum', field: 'amount' },
    });
    expect(abilities(rollup)).toBe('remove');
    expect(fieldAbilities(rollup).note).toMatch(/calculated/);
    // У формулы — ещё текст и знаки после запятой; истории, поиска и ключа нет.
    const formula = field('total', 'text', { read_only: true, formula: 'UPPER(name)' });
    expect(fieldAbilities(formula)).toMatchObject({ formula: true, remove: true, history: false, search: false, externalId: false });
    expect(abilities(formula)).toBe('remove');
    expect(fieldAbilities(rollup).formula).toBe(false);
    expect(fieldAbilities(field('industry', 'picklist', { custom: false })).note).toMatch(/standard/i);
    expect(fieldAbilities(field('name', 'text', { system: true, custom: false })).note).toMatch(/system/i);
  });
});

describe('changes of a formula', () => {
  const total = field('total', 'decimal', { read_only: true, precision: 38, scale: 2, formula: 'qty * price' });
  const change = (edits: object) => fieldChanges(total, { ...fieldForm(total), ...edits });

  it('sends the text and the decimal places that changed', () => {
    expect(change({})).toEqual({ changes: {}, problem: null });
    expect(change({ formula: 'qty' })).toEqual({ changes: { formula: 'qty' }, problem: null });
    expect(change({ scale: '0' })).toEqual({ changes: { scale: 0 }, problem: null });
    expect(change({ formula: ' ' }).problem).toBe('Enter a formula.');
    expect(change({ scale: '19' }).problem).toMatch(/0 to 18/);
    expect(change({ scale: '' }).problem).toMatch(/0 to 18/);
  });

  it('has decimal places only when it gives a number', () => {
    const text = field('note', 'text', { read_only: true, formula: 'name' });
    expect(fieldChanges(text, { ...fieldForm(text), scale: '5' })).toEqual({ changes: {}, problem: null });
  });
});

describe('changes of a field', () => {
  const code = field('code', 'text', { label: 'Code', length: 20 });

  it('sends nothing while the form repeats the field', () => {
    const result = fieldChanges(code, fieldForm(code));
    expect(result).toEqual({ changes: {}, problem: null });
    expect(hasChanges(result.changes)).toBe(false);
  });

  it('sends only what differs', () => {
    expect(fieldChanges(code, { ...fieldForm(code), label: '  Project Code ' }).changes).toEqual({
      label: 'Project Code',
    });
    expect(fieldChanges(code, { ...fieldForm(code), required: true, length: ' 40 ' }).changes).toEqual({
      required: true,
      length: 40,
    });
    const budget = field('budget', 'decimal', { precision: 10, scale: 2 });
    expect(fieldChanges(budget, { ...fieldForm(budget), precision: '12' }).changes).toEqual({ precision: 12 });
    expect(fieldChanges(budget, { ...fieldForm(budget), scale: '0' }).changes).toEqual({ scale: 0 });
    expect(hasChanges({ scale: 0 })).toBe(true);
  });

  it('lifts and sets the limit of a text area', () => {
    const notes = field('notes', 'textarea', { length: 100 });
    expect(fieldChanges(notes, { ...fieldForm(notes), length: '' }).changes).toEqual({ length: null });
    const free = field('notes', 'textarea');
    expect(fieldForm(free).length).toBe('');
    expect(fieldChanges(free, fieldForm(free)).changes).toEqual({});
    expect(fieldChanges(free, { ...fieldForm(free), length: '500' }).changes).toEqual({ length: 500 });
  });

  it('names what is wrong in the form', () => {
    const problem = (f: FieldMeta, change: Partial<ReturnType<typeof fieldForm>>) =>
      fieldChanges(f, { ...fieldForm(f), ...change });
    expect(problem(code, { label: '  ' })).toEqual({ changes: {}, problem: 'Enter a label.' });
    expect(problem(code, { length: '' }).problem).toMatch(/1 to 255/);
    expect(problem(code, { length: '0' }).problem).toMatch(/1 or more/);
    expect(problem(code, { length: '1.5' }).problem).toMatch(/whole number/);
    expect(problem(code, { length: 'ten' }).problem).toMatch(/whole number/);
    expect(problem(code, { length: '256' }).problem).toMatch(/255/);
    expect(problem(field('notes', 'textarea'), { length: '100000' }).problem).toBeNull();
    const budget = field('budget', 'decimal', { precision: 10, scale: 2 });
    expect(problem(budget, { precision: '39' }).problem).toMatch(/1 to 38/);
    expect(problem(budget, { precision: '' }).problem).toMatch(/1 to 38/);
    expect(problem(budget, { scale: '11' }).problem).toMatch(/Decimal places/);
    expect(problem(budget, { scale: '-1' }).problem).toMatch(/Decimal places/);
    // Ошибка не даёт отправить и то, что в форме верно.
    expect(problem(code, { label: 'New', length: 'x' }).changes).toEqual({});
  });

  it('never sends what the field does not allow to change', () => {
    const industry = field('industry', 'picklist', { custom: false, label: 'Industry' });
    expect(fieldChanges(industry, { ...fieldForm(industry), label: 'Sector', required: true, length: '5' })).toEqual({
      changes: { label: 'Sector' },
      problem: null,
    });
    const flag = field('is_internal', 'checkbox');
    expect(fieldChanges(flag, { ...fieldForm(flag), required: true, precision: '3' }).changes).toEqual({});
  });
});

describe('changes of an object', () => {
  it('sends the label and, for numbered records, the format', () => {
    const plain = object();
    expect(objectChanges(plain, objectForm(plain))).toEqual({ changes: {}, problem: null });
    expect(objectChanges(plain, { label: ' Initiative ', nameFormat: 'X-{0}' }).changes).toEqual({
      label: 'Initiative',
    });
    const numbered = object({ name_format: 'P-{000}' });
    expect(objectForm(numbered).nameFormat).toBe('P-{000}');
    expect(objectChanges(numbered, { label: 'Project', nameFormat: 'PRJ-{00000}' }).changes).toEqual({
      name_format: 'PRJ-{00000}',
    });
  });

  it('names what is wrong in the form', () => {
    const numbered = object({ name_format: 'P-{000}' });
    expect(objectChanges(numbered, { label: ' ', nameFormat: 'P-{000}' }).problem).toBe('Enter a label.');
    expect(objectChanges(numbered, { label: 'New', nameFormat: 'P-000' })).toEqual({
      changes: {},
      problem: expect.stringMatching(/\{0000\}/),
    });
  });
});

describe('what deleting a field does', () => {
  const code = field('code', 'text');

  it('says what happens to the values', () => {
    expect(fieldRemovalEffects(code, 'Project', NOTHING)).toEqual(['No record has a value in this field.']);
    expect(fieldRemovalEffects(code, 'Project', { ...NOTHING, records: 1 })[0]).toMatch(/^The values in 1 record are deleted/);
    expect(fieldRemovalEffects(code, 'Project', { ...NOTHING, records: 12 })[0]).toMatch(/12 records/);
    expect(fieldRemovalEffects(code, 'Project', { ...NOTHING, records: null })[0]).toMatch(/calculated/);
  });

  it('lists the form and the list views that lose the field', () => {
    const usage: FieldUsage = {
      ...NOTHING,
      records: 2,
      layout: { placed: true, conditions: 2 },
      views: [
        { object: 'project', object_label: 'Project', label: 'By code', filter: true, sort: true, columns: true, board: false },
        { object: 'task', object_label: 'Task', label: 'Coded', filter: false, sort: false, columns: true, board: false },
      ],
      personal_views: 3,
    };
    expect(fieldRemovalEffects(code, 'Project', usage).slice(1)).toEqual([
      'The record form loses the field itself and 2 visibility conditions that use it.',
      'List view “By code” of Project loses its conditions on this field, its sort order and the column.',
      'List view “Coded” of Task loses the column.',
      '3 personal list views lose it the same way.',
    ]);
    const quiet = fieldRemovalEffects(code, 'Project', {
      ...NOTHING,
      layout: { placed: false, conditions: 1 },
      personal_views: 1,
    });
    expect(quiet.slice(1)).toEqual([
      'The record form loses 1 visibility condition that uses it.',
      '1 personal list view loses it the same way.',
    ]);
    // Форма настроена, но поле на ней не стоит — говорить не о чем.
    expect(fieldRemovalEffects(code, 'Project', { ...NOTHING, layout: { placed: false, conditions: 0 } })).toHaveLength(1);
  });

  it('lists the related lists that lose the field', () => {
    const usage: FieldUsage = {
      ...NOTHING,
      related_lists: [
        { object: 'account', object_label: 'Account', columns: true, sort: true },
        { object: 'contact', object_label: 'Contact', columns: false, sort: true },
      ],
    };
    expect(fieldRemovalEffects(code, 'Project', usage).slice(1)).toEqual([
      'The Project related list on the Account record form loses the column and its sort order.',
      'The Project related list on the Contact record form loses its sort order.',
    ]);
  });

  it('warns that detail records become independent', () => {
    const master = field('order_id', 'masterdetail', { references: 'order', required: true });
    expect(fieldRemovalEffects(master, 'Order Line', { ...NOTHING, records: 4 })[1]).toMatch(
      /^Order Line records stop following their master record/,
    );
  });
});

describe('what deleting an object does', () => {
  const EMPTY: ObjectUsage = {
    records: 0,
    deleted_records: 0,
    blockers: [],
    fields: 0,
    views: 0,
    triggers: 0,
    flows: 0,
    reports: 0,
    validation_rules: 0,
    approval_processes: 0,
    approval_requests: 0,
    action_plan_templates: 0,
    action_plans: 0,
    activity_kinds: 0,
    translations: 0,
    apps: 0,
    dashboards: 0,
    home_pages: 0,
    related_forms: 0,
    roles: 0,
    layout: false,
    mentions: [],
  };

  it('counts the records, the recycle bin included', () => {
    expect(objectRemovalEffects(EMPTY)).toEqual(['The object has no records.']);
    expect(objectRemovalEffects({ ...EMPTY, records: 1 })).toEqual([
      '1 record is deleted for good and cannot be restored.',
    ]);
    expect(objectRemovalEffects({ ...EMPTY, deleted_records: 1 })).toEqual([
      '1 record, 1 of them in the recycle bin, is deleted for good and cannot be restored.',
    ]);
    expect(objectRemovalEffects({ ...EMPTY, records: 3, deleted_records: 2 })[0]).toBe(
      '5 records, 2 of them in the recycle bin, are deleted for good and cannot be restored.',
    );
  });

  it('lists what goes with the object', () => {
    expect(
      objectRemovalEffects({ ...EMPTY, fields: 4, views: 1, triggers: 2, flows: 1, roles: 3, layout: true })[1],
    ).toBe(
      'Deleted with it: 4 fields, the record form, 1 list view, 2 triggers, 1 flow with the waiting deliveries and permissions in 3 roles.',
    );
    expect(objectRemovalEffects({ ...EMPTY, fields: 1 })[1]).toBe('Deleted with it: 1 field.');
    const settings = { reports: 3, validation_rules: 1, approval_processes: 2, approval_requests: 1, action_plan_templates: 1, action_plans: 4, activity_kinds: 1, translations: 12 };
    expect(objectRemovalEffects({ ...EMPTY, ...settings }).slice(1)).toEqual([
      'Deleted with it: 3 reports, 1 validation rule, 2 approval processes, 1 pending approval, 1 action plan template, 4 running action plans, 1 activity type and 12 translations.',
    ]);
  });

  it('names the pages that lose a part of themselves', () => {
    expect(objectRemovalEffects({ ...EMPTY, apps: 2, dashboards: 1, home_pages: 1, related_forms: 3 }).slice(1)).toEqual([
      'Its tab, reports, related list or activities also disappear from other places: 2 apps, 1 dashboard, 1 home page and 3 record forms.',
    ]);
  });

  it('counts with the right noun', () => {
    expect([counted(0, 'record'), counted(1, 'record'), counted(2, 'record')]).toEqual([
      '0 records',
      '1 record',
      '2 records',
    ]);
  });
});

describe('tracking the history of a field', () => {
  const rollup = field('total', 'decimal', {
    read_only: true,
    rollup: { object: 'line', relationship: 'order_id', function: 'sum', field: 'amount' },
  });

  it('is offered for fields whose value is entered, standard and system ones too', () => {
    expect(fieldAbilities(field('code', 'text')).history).toBe(true);
    expect(fieldAbilities(field('phone', 'text', { custom: false })).history).toBe(true);
    const name = field('name', 'text', { system: true, custom: false });
    expect(fieldAbilities(name).history).toBe(true);
    // У стандартного и системного поля, кроме подписи, меняется и это.
    expect(fieldAbilities(name).note).toBe('A system field: only its label and history tracking can be changed.');
    expect(fieldAbilities(field('rating', 'picklist', { custom: false })).note).toMatch(/label and history tracking/);
  });

  it('is not offered for values the system sets or calculates', () => {
    const created = field('created_date', 'datetime', { system: true, custom: false, read_only: true });
    expect(fieldAbilities(created).history).toBe(false);
    expect(fieldAbilities(created).note).toBe('A system field: only its label can be changed.');
    expect(fieldAbilities(field('number', 'autonumber', { system: true, custom: false, read_only: true })).history).toBe(
      false,
    );
    expect(fieldAbilities(rollup).history).toBe(false);
    // Сводное поле без признака «только для чтения» всё равно вычисляется.
    expect(fieldAbilities({ ...rollup, read_only: false }).history).toBe(false);
  });

  it('counts the tracked fields and closes the box on the 21st', () => {
    const others = (n: number) => Array.from({ length: n }, (_, i) => field(`f${i}`, 'text', { track_history: true }));
    const phone = field('phone', 'text');
    expect(historyTracking(phone, [phone, ...others(3)])).toEqual({ hint: '3 of 20 fields track history', blocked: null });
    expect(historyTracking(phone, [phone, ...others(19)]).blocked).toBeNull();
    const full = historyTracking(phone, [phone, ...others(20)]);
    expect(full.hint).toBe('20 of 20 fields track history');
    expect(full.blocked).toMatch(/^At most 20 fields of an object can track history/);
    // Отмеченное поле из двадцати можно снять.
    const twentieth = field('f19', 'text', { track_history: true });
    expect(historyTracking(twentieth, others(20)).blocked).toBeNull();
  });

  it('sends the box only when it changes, alone or with other changes', () => {
    const phone = field('phone', 'text', { custom: false, label: 'Phone' });
    expect(fieldChanges(phone, fieldForm(phone)).changes).toEqual({});
    expect(fieldChanges(phone, { ...fieldForm(phone), trackHistory: true }).changes).toEqual({ track_history: true });
    const tracked = field('code', 'text', { label: 'Code', length: 20, track_history: true });
    expect(fieldChanges(tracked, { ...fieldForm(tracked), trackHistory: false, label: 'Code 2' }).changes).toEqual({
      label: 'Code 2',
      track_history: false,
    });
    // У поля, которое отслеживать нельзя, флажка нет — и в запрос он не попадает.
    expect(fieldChanges(rollup, { ...fieldForm(rollup), trackHistory: true }).changes).toEqual({});
  });
});

describe('the Searchable box of a field', () => {
  it('is offered for text and text area fields, own and standard ones', () => {
    expect(fieldAbilities(field('code', 'text')).search).toBe(true);
    expect(fieldAbilities(field('notes', 'textarea')).search).toBe(true);
    const phone = field('phone', 'text', { custom: false });
    expect(fieldAbilities(phone).search).toBe(true);
    expect(fieldAbilities(phone).note).toBe(
      'A standard field: its label, history tracking, search and external ID can be changed, and it cannot be deleted.',
    );
    expect(fieldAbilities(field('notes', 'textarea', { custom: false })).note).toBe(
      'A standard field: its label, history tracking and search can be changed, and it cannot be deleted.',
    );
    expect(searchOption(phone)).toEqual({ locked: false, hint: expect.stringMatching(/Global search/) });
  });

  it('is not offered for other types and for system fields', () => {
    for (const type of ['integer', 'decimal', 'checkbox', 'date', 'datetime', 'picklist', 'multipicklist', 'lookup'] as const) {
      expect(fieldAbilities(field('f', type)).search, type).toBe(false);
      expect(searchOption(field('f', type)), type).toBeNull();
    }
    const system = field('external_key', 'text', { system: true, custom: false });
    expect(fieldAbilities(system).search).toBe(false);
    expect(searchOption(system)).toBeNull();
    expect(fieldAbilities(system).note).toBe('A system field: only its label and history tracking can be changed.');
  });

  it('is shown ticked and locked on Name, which is always searched', () => {
    const name = field('name', 'text', { system: true, custom: false, searchable: true });
    expect(searchOption(name)).toEqual({ locked: true, hint: 'Name is always searched.' });
    const number = field('name', 'autonumber', { system: true, custom: false, read_only: true, searchable: true });
    expect(searchOption(number)?.locked).toBe(true);
    // Флажок Name в запрос не попадает, даже если форму подменили.
    expect(fieldChanges(name, { ...fieldForm(name), searchable: false }).changes).toEqual({});
  });

  it('sends the box only when it changes, alone or with other changes', () => {
    const phone = field('phone', 'text', { custom: false, label: 'Phone' });
    expect(fieldForm(phone).searchable).toBe(false);
    expect(fieldChanges(phone, fieldForm(phone)).changes).toEqual({});
    expect(fieldChanges(phone, { ...fieldForm(phone), searchable: true }).changes).toEqual({ searchable: true });
    const searched = field('code', 'text', { label: 'Code', length: 20, searchable: true });
    expect(fieldForm(searched).searchable).toBe(true);
    expect(fieldChanges(searched, { ...fieldForm(searched), searchable: false, label: 'Code 2' }).changes).toEqual({
      label: 'Code 2',
      searchable: false,
    });
    // У поля, где флажка нет, он в запрос не попадает.
    const amount = field('amount', 'decimal', { precision: 10, scale: 2 });
    expect(fieldChanges(amount, { ...fieldForm(amount), searchable: true }).changes).toEqual({});
  });
});

describe('the External ID box of a field', () => {
  it('is offered for text and integer fields that are typed in, own and standard ones', () => {
    expect(canBeExternalId(field('code', 'text'))).toBe(true);
    expect(canBeExternalId(field('legacy_no', 'integer'))).toBe(true);
    expect(canBeExternalId(field('email', 'text', { custom: false }))).toBe(true);
    expect(fieldAbilities(field('email', 'text', { custom: false })).externalId).toBe(true);
  });

  it('is not offered for other types, Name, system, read-only and roll-up fields', () => {
    for (const type of ['textarea', 'decimal', 'checkbox', 'date', 'datetime', 'picklist', 'multipicklist', 'lookup'] as const) {
      expect(canBeExternalId(field('f', type)), type).toBe(false);
    }
    expect(canBeExternalId(field('name', 'text', { system: true, custom: false }))).toBe(false);
    expect(canBeExternalId(field('name', 'text'))).toBe(false);
    expect(canBeExternalId(field('created_by', 'text', { system: true }))).toBe(false);
    expect(canBeExternalId(field('total', 'integer', { read_only: true }))).toBe(false);
    const rollup = { object: 'line', relationship: 'order_id', function: 'count', field: null } as FieldMeta['rollup'];
    expect(canBeExternalId(field('lines', 'integer', { rollup }))).toBe(false);
    expect(fieldAbilities(field('lines', 'integer', { rollup, read_only: true })).externalId).toBe(false);
  });

  it('sends the box only when it changes', () => {
    const code = field('code', 'text', { label: 'Code', length: 20 });
    expect(fieldForm(code).externalId).toBe(false);
    expect(fieldChanges(code, fieldForm(code)).changes).toEqual({});
    expect(fieldChanges(code, { ...fieldForm(code), externalId: true }).changes).toEqual({ external_id: true });
    const keyed = field('code', 'text', { label: 'Code', length: 20, external_id: true });
    expect(fieldChanges(keyed, { ...fieldForm(keyed), externalId: false }).changes).toEqual({ external_id: false });
    // У поля, которое ключом быть не может, флажок в запрос не попадает.
    const amount = field('amount', 'decimal', { precision: 10, scale: 2 });
    expect(fieldChanges(amount, { ...fieldForm(amount), externalId: true }).changes).toEqual({});
  });
});

describe('the Money box of a field', () => {
  it('is there for own numbers, calculated ones too', () => {
    const has = (f: FieldMeta) => fieldAbilities(f).money;
    const rollup = (fn: string) => ({ object: 'line', relationship: 'order_id', function: fn, field: null }) as FieldMeta['rollup'];
    expect(has(field('fee', 'decimal'))).toBe(true);
    expect(has(field('share', 'decimal', { read_only: true, formula: 'fee / 2' }))).toBe(true);
    expect(has(field('fees', 'decimal', { read_only: true, rollup: rollup('sum') }))).toBe(true);
    expect(has(field('lines', 'integer', { read_only: true, rollup: rollup('count') }))).toBe(false);
    expect(has(field('note', 'text'))).toBe(false);
    expect(has(field('amount', 'decimal', { custom: false, money: true }))).toBe(false);
  });

  it('is sent only when it changes', () => {
    const fee = field('fee', 'decimal', { precision: 10, scale: 2 });
    expect(fieldChanges(fee, fieldForm(fee)).changes).toEqual({});
    expect(fieldChanges(fee, { ...fieldForm(fee), money: true }).changes).toEqual({ money: true });
  });
});
