import { describe, expect, it } from 'vitest';

import type { FieldMeta, FieldType, ListFilter, ObjectDescribe, RecordLayout, RecordPageLayout } from '../api';
import {
  defaultLayout,
  describeVisibility,
  formRecord,
  missingRequired,
  moveField,
  newSection,
  patchSection,
  placeField,
  placedNames,
  removeField,
  setFieldVisibility,
  shownSection,
  unplacedFields,
  type ShownSection,
} from './layouts';
import { asSectionBlock, shownPage } from './page';
import type { VisibilityContext } from './visibility';

function field(name: string, type: FieldType = 'text', extra: Partial<FieldMeta> = {}): FieldMeta {
  return {
    name,
    label: name.charAt(0).toUpperCase() + name.slice(1),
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

const SYSTEM = [
  field('id', 'id', { system: true, read_only: true }),
  field('is_deleted', 'checkbox', { system: true, read_only: true }),
  field('created_by_id', 'lookup', { system: true, read_only: true, references: 'app_user' }),
  field('created_date', 'datetime', { system: true, read_only: true }),
  field('last_modified_by_id', 'lookup', { system: true, read_only: true, references: 'app_user' }),
  field('last_modified_date', 'datetime', { system: true, read_only: true }),
  field('system_modstamp', 'datetime', { system: true, read_only: true }),
];

function object(name: string, fields: FieldMeta[]): ObjectDescribe {
  return {
    name,
    label: name,
    key_prefix: 'a00',
    custom: false,
    name_format: null,
    sharing: 'read_write',
    permissions: { read: true, create: true, edit: true, delete: true, view_all: false, modify_all: false },
    child_relationships: [],
    fields: [...SYSTEM, ...fields],
  };
}

const DEAL = object('deal', [
  field('name', 'text', { required: true }),
  field('stage', 'picklist'),
  field('amount', 'decimal'),
  field('reason', 'textarea'),
  field('owner_id', 'lookup', { references: 'app_user', required: true }),
  field('total', 'decimal', { read_only: true }),
]);

const LOST: ListFilter = { conditions: [{ field: 'stage', op: 'eq', value: 'Lost' }] };
const BIG: ListFilter = { conditions: [{ field: 'amount', op: 'gte', value: 1000 }] };

/** Форма одной строкой: `Main/2: name, reason? | Money?/1: amount`. */
function text(layout: RecordLayout): string {
  const mark = (filter: ListFilter | null) => (filter ? '?' : '');
  return layout.sections
    .map((s) => `${s.label}${mark(s.visibility)}/${s.columns}: ${s.fields.map((f) => f.field + mark(f.visibility)).join(', ')}`)
    .join(' | ');
}

/** Секции, которые карточка покажет на странице из одной области с секциями формы (`shownPage`). */
function shownSections(
  layout: RecordLayout,
  describe: ObjectDescribe,
  record: Record<string, unknown>,
  context: VisibilityContext,
  fields?: FieldMeta[],
): ShownSection[] {
  const page: RecordPageLayout = { template: 'one_column', regions: { main: layout.sections.map(asSectionBlock) } };
  return shownPage(page, describe, record, context, { fields })
    .flatMap((r) => r.blocks)
    .flatMap((b) => (b.type === 'tabs' ? b.tabs.flatMap((t) => t.blocks) : [b]))
    .flatMap((b) => (b.type === 'section' ? [b.section] : []));
}

const section = (label: string, fields: string[], visibility: ListFilter | null = null) => ({
  label,
  columns: 2,
  visibility,
  fields: fields.map((name) => ({ field: name, visibility: null })),
});

const FORM: RecordLayout = {
  sections: [section('Main', ['name', 'stage', 'reason']), section('Money', ['amount', 'total'], BIG)],
};

describe('standard form', () => {
  it('lists the fields of the object, then who created and changed the record', () => {
    expect(text(defaultLayout(DEAL))).toBe(
      'Details/3: name, stage, amount, reason, owner_id, total | ' +
        'System Information/3: created_by_id, created_date, last_modified_by_id, last_modified_date',
    );
  });

  it('shows the conversion fields of a lead only once it is converted', () => {
    const lead = object('lead', [
      field('name'),
      field('company'),
      field('is_converted', 'checkbox', { read_only: true }),
      field('converted_date', 'date', { read_only: true }),
      field('converted_account_id', 'lookup', { read_only: true, references: 'account' }),
    ]);
    const layout = defaultLayout(lead);
    expect(text(layout)).toBe(
      'Details/3: name, company | Conversion?/3: is_converted, converted_date, converted_account_id | ' +
        'System Information/3: created_by_id, created_date, last_modified_by_id, last_modified_date',
    );
    const shown = (record: Record<string, unknown>) =>
      shownSections(layout, lead, record, { userId: null }).map((s) => s.label);
    expect(shown({ is_converted: false })).toEqual(['Details', 'System Information']);
    expect(shown({ is_converted: true })).toEqual(['Details', 'Conversion', 'System Information']);
    // У других объектов поля с такими именами — обычные поля.
    expect(text(defaultLayout({ ...lead, name: 'project' }))).toMatch(/^Details\/3: name, company, is_converted, /);
  });
});

describe('what a form shows', () => {
  const context = { userId: null };
  const shown = (layout: RecordLayout, record: Record<string, unknown>, fields?: FieldMeta[]) =>
    shownSections(layout, DEAL, record, context, fields)
      .map((s) => `${s.index} ${s.label}/${s.columns}: ${s.fields.map((f) => f.name).join(', ')}`)
      .join(' | ');

  it('keeps the order of the form and hides sections whose conditions are not met', () => {
    expect(shown(FORM, { amount: 500 })).toBe('0 Main/2: name, stage, reason');
    expect(shown(FORM, { amount: 1000 })).toBe('0 Main/2: name, stage, reason | 1 Money/2: amount, total');
  });

  it('hides fields whose conditions are not met', () => {
    const layout = setFieldVisibility(FORM, 'reason', LOST);
    expect(shown(layout, { stage: 'Open' })).toBe('0 Main/2: name, stage');
    expect(shown(layout, { stage: 'Lost' })).toBe('0 Main/2: name, stage, reason');
  });

  it('drops a section that has nothing to show, and keeps the numbers of the others', () => {
    const layout: RecordLayout = {
      sections: [section('Empty', []), { ...section('Why', ['reason']), fields: [{ field: 'reason', visibility: LOST }] }, section('Main', ['name'])],
    };
    expect(shown(layout, { stage: 'Open' })).toBe('2 Main/2: name');
    expect(shown(layout, { stage: 'Lost' })).toBe('1 Why/2: reason | 2 Main/2: name');
  });

  it('shows only the fields it is given, but checks conditions against all of them', () => {
    // Форма правки: без полей, которые нельзя менять.
    const editable = DEAL.fields.filter((f) => !f.read_only);
    expect(shown(FORM, { amount: 2000 }, editable)).toBe('0 Main/2: name, stage, reason | 1 Money/2: amount');
    const byTotal = patchSection(FORM, 1, { visibility: { conditions: [{ field: 'total', op: 'gt', value: 0 }] } });
    expect(shown(byTotal, { total: 5 }, editable)).toBe('0 Main/2: name, stage, reason | 1 Money/2: amount');
    expect(shown(byTotal, { total: 0 }, editable)).toBe('0 Main/2: name, stage, reason');
  });

  it('skips fields the object no longer has', () => {
    const layout: RecordLayout = { sections: [section('Main', ['name', 'gone']), section('Old', ['gone'])] };
    expect(shown(layout, {})).toBe('0 Main/2: name');
  });

  it('shows one section under the number it is given', () => {
    expect(shownSection(FORM.sections[1]!, 7, DEAL, { amount: 1000 }, context)).toEqual({
      index: 7,
      label: 'Money',
      columns: 2,
      fields: [DEAL.fields.find((f) => f.name === 'amount'), DEAL.fields.find((f) => f.name === 'total')],
    });
    expect(shownSection(FORM.sections[1]!, 7, DEAL, { amount: 5 }, context)).toBeNull();
  });

  it('checks conditions against the record as the form would save it', () => {
    const record = { id: 'a00', name: 'Old', stage: 'Open', amount: 10, total: 7 };
    const values = { name: ' New ', stage: 'Lost', amount: '1 500', reason: '', owner_id: '' };
    expect(formRecord(DEAL, record, values)).toEqual({
      id: 'a00',
      name: 'New',
      stage: 'Lost',
      amount: '1 500',
      reason: null,
      owner_id: null,
      // Нередактируемое поле остаётся как в записи.
      total: 7,
    });
    // Флажок, которого в форме новой записи нет, база поставит сама: «равно ложь» верно и до сохранения.
    const flagged = (checked: boolean) => ({ ...DEAL, fields: [...DEAL.fields, field('flag', 'checkbox', { read_only: true, default_checked: checked })] });
    expect(formRecord(flagged(false), null, { name: 'New' })).toEqual({ name: 'New', is_deleted: false, flag: false });
    expect(formRecord(flagged(true), null, {})).toEqual({ is_deleted: false, flag: true });
    expect(formRecord(flagged(true), { id: 'a00' }, {})).toEqual({ id: 'a00' });
    const layout = setFieldVisibility(FORM, 'reason', LOST);
    expect(shown(layout, formRecord(DEAL, record, values))).toBe('0 Main/2: name, stage, reason');
    expect(shown(layout, formRecord(DEAL, record, { ...values, stage: 'Won' }))).toBe('0 Main/2: name, stage');
  });
});

describe('fields and the form', () => {
  it('knows which fields are on the form and which can be added', () => {
    expect([...placedNames(FORM)]).toEqual(['name', 'stage', 'reason', 'amount', 'total']);
    // Служебные поля, которых в карточке не бывает, не предлагаются.
    expect(unplacedFields(DEAL, FORM).map((f) => f.name)).toEqual([
      'owner_id',
      'created_by_id',
      'created_date',
      'last_modified_by_id',
      'last_modified_date',
    ]);
    expect(unplacedFields(DEAL, defaultLayout(DEAL))).toEqual([]);
  });

  it('warns about required fields that are not on the form', () => {
    expect(missingRequired(DEAL, FORM).map((f) => f.name)).toEqual(['owner_id']);
    expect(missingRequired(DEAL, removeField(FORM, 'name')).map((f) => f.name)).toEqual(['name', 'owner_id']);
    expect(missingRequired(DEAL, defaultLayout(DEAL))).toEqual([]);
    // Поле, которое заполняет система, форме не нужно.
    const auto = object('ticket', [field('name', 'autonumber', { required: true, read_only: true })]);
    expect(missingRequired(auto, { sections: [section('Main', [])] })).toEqual([]);
  });
});

describe('editing a form', () => {
  it('moves fields within a section and stops at its edges', () => {
    expect(text(moveField(FORM, 'stage', -1))).toBe('Main/2: stage, name, reason | Money?/2: amount, total');
    expect(text(moveField(FORM, 'stage', 1))).toBe('Main/2: name, reason, stage | Money?/2: amount, total');
    expect(moveField(FORM, 'name', -1)).toEqual(FORM);
    expect(moveField(FORM, 'reason', 1)).toEqual(FORM);
    expect(moveField(FORM, 'gone', 1)).toBe(FORM);
  });

  it('adds a field to the end of a section and moves it between sections with its conditions', () => {
    expect(text(placeField(FORM, 'owner_id', 1))).toBe('Main/2: name, stage, reason | Money?/2: amount, total, owner_id');
    const conditional = setFieldVisibility(FORM, 'reason', LOST);
    const moved = placeField(conditional, 'reason', 1);
    expect(text(moved)).toBe('Main/2: name, stage | Money?/2: amount, total, reason?');
    expect(moved.sections[1]?.fields[2]?.visibility).toEqual(LOST);
    // Уже там, либо такой секции нет.
    expect(placeField(FORM, 'name', 0)).toBe(FORM);
    expect(placeField(FORM, 'name', 5)).toBe(FORM);
    expect([...placedNames(placeField(FORM, 'name', 1))]).toHaveLength(5);
  });

  it('removes fields', () => {
    expect(text(removeField(FORM, 'stage'))).toBe('Main/2: name, reason | Money?/2: amount, total');
    expect(removeField(FORM, 'gone')).toBe(FORM);
  });

  it('sets and clears the conditions of a field', () => {
    const conditional = setFieldVisibility(FORM, 'reason', LOST);
    expect(text(conditional)).toBe('Main/2: name, stage, reason? | Money?/2: amount, total');
    expect(setFieldVisibility(conditional, 'reason', null)).toEqual(FORM);
    expect(setFieldVisibility(FORM, 'gone', LOST)).toBe(FORM);
  });

  it('changes sections', () => {
    expect(text(patchSection(FORM, 1, { label: 'Cash', columns: 1, visibility: null }))).toBe(
      'Main/2: name, stage, reason | Cash/1: amount, total',
    );
    // Поля секции, которой не стало, можно добавить снова (перестановки и удаление секций — в page.test.ts).
    const one = { sections: FORM.sections.slice(1) };
    expect(unplacedFields(DEAL, one).map((f) => f.name)).toContain('name');
  });

  it('names a new section so that it does not repeat', () => {
    expect(newSection(FORM)).toEqual({ label: 'New Section', columns: 2, visibility: null, fields: [] });
    const once = { sections: [...FORM.sections, { ...newSection(FORM), label: ' new section ' }] };
    expect(newSection(once).label).toBe('New Section 2');
  });

  it('keeps what the editor stores with a section', () => {
    const keyed = { sections: FORM.sections.map((s, key) => ({ ...s, key })) };
    const moved = placeField(setFieldVisibility(keyed, 'name', LOST), 'owner_id', 1);
    expect(moved.sections.map((s) => s.key)).toEqual([0, 1]);
  });
});

describe('conditions in words', () => {
  const fields = [
    ...DEAL.fields,
    field('account_id', 'lookup', { references: 'account' }),
  ];

  it('says when a field or a section is shown', () => {
    expect(describeVisibility(null, fields, {})).toBe('Always shown');
    expect(describeVisibility({ conditions: [] }, fields, {})).toBe('Always shown');
    expect(describeVisibility(LOST, fields, {})).toBe('Shown when Stage is Lost');
    const twice = [...LOST.conditions, ...LOST.conditions];
    expect(describeVisibility({ conditions: twice, expression: '1 OR NOT 2' }, fields, {})).toBe(
      'Shown when Stage is Lost or not (Stage is Lost)',
    );
    expect(describeVisibility({ conditions: twice, expression: '1 OR' }, fields, {})).toBe('The condition logic has an error');
    const both: ListFilter = { conditions: [...LOST.conditions, ...BIG.conditions] };
    expect(describeVisibility(both, fields, {})).toBe('Shown when Stage is Lost and Amount ≥ 1,000');
    expect(describeVisibility({ ...both, logic: 'or' }, fields, {})).toBe('Shown when Stage is Lost or Amount ≥ 1,000');
  });

  it('names the records chosen in conditions', () => {
    const byAccount: ListFilter = { conditions: [{ field: 'account_id', op: 'eq', value: '001A' }] };
    expect(describeVisibility(byAccount, fields, { '001A': { name: 'Acme', object: 'account' } })).toBe(
      'Shown when Account_id is Acme',
    );
  });
});
