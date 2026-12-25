import { describe, expect, it } from 'vitest';

import type { FieldRole, ObjectDescribe } from '../api';
import {
  accessChanges,
  alwaysOpenReason,
  apiName,
  detailsProblem,
  draftAccess,
  draftMeta,
  newDraft,
  newFieldBody,
  reachableStep,
  stepOfError,
  valueLines,
  withType,
  type FieldDraft,
  type NewFieldType,
} from './fieldWizard';

const OBJECT = {
  label: 'Invoice',
  fields: [{ ...draftMeta(newDraft()), name: 'code' }],
} as Pick<ObjectDescribe, 'label' | 'fields'>;

const role = (id: string, edit: boolean, access: FieldRole['access'] = 'none'): FieldRole => ({ id, name: id, edit, access });
const WRITER = role('W', true);
const READER = role('R', false);

function draft(type: NewFieldType, label: string, change: Partial<FieldDraft> = {}, form = {}): FieldDraft {
  const base = withType(newDraft(), type);
  return { ...base, ...change, form: { ...base.form, label, ...form } };
}

describe('withType', () => {
  it('gives a text field the default length and drops the marks another type may not have', () => {
    const text = draft('text', 'Code 2', { access: { W: 'read' } }, { externalId: true, required: true, searchable: true });
    expect(text.form.length).toBe('255');
    const date = withType(text, 'date');
    expect(date.form).toMatchObject({ label: 'Code 2', length: '', externalId: false, required: false, searchable: false });
    expect(date.access).toEqual({ W: 'read' });
    expect(withType(text, 'text')).toBe(text);
    expect(withType(draft('lookup', 'Parent', { references: 'invoice' }), 'masterdetail').references).toBe('');
  });
});

describe('apiName', () => {
  it('is suggested by the label until it is typed', () => {
    expect(apiName(draft('text', 'Due Date'))).toBe('due_date');
    expect(apiName(draft('lookup', 'Payer'))).toBe('payer_id');
    expect(apiName(draft('lookup', ''))).toBe('');
    expect(apiName(draft('lookup', 'Payer', { name: 'who' }))).toBe('who');
  });
});

describe('detailsProblem', () => {
  it.each<[string, FieldDraft, RegExp | null]>([
    ['no label', draft('text', '  '), /label/],
    ['a bad API name', draft('text', 'A', { name: '1a' }), /API name starts/],
    ['a taken API name', draft('text', 'Code'), /already has a field with the API name code/],
    ['no parent', draft('lookup', 'Payer'), /refers to/],
    ['no source', draft('rollup', 'Total'), /object to summarize/],
    ['no summarized field', draft('rollup', 'Total', { rollupSource: 'line.invoice_id', rollupFunction: 'sum' }), /field to summarize/],
    ['a count', draft('rollup', 'Total', { rollupSource: 'line.invoice_id' }), null],
    ['no values', draft('picklist', 'Tier', { values: ' \n' }), /at least one value/],
    ['a repeated value', draft('picklist', 'Tier', { values: 'a\nb\n a ' }), /“a” is listed twice/],
    ['a long text', draft('text', 'Note', {}, { length: '300' }), /255/],
    ['bad digits', draft('decimal', 'Sum', {}, { precision: '4', scale: '5' }), /Decimal places/],
    ['a good text', draft('text', 'Note'), null],
  ])('%s', (_, value, expected) => {
    const problem = detailsProblem(value, OBJECT);
    if (expected) expect(problem).toMatch(expected);
    else expect(problem).toBeNull();
  });

  it('opens the steps one after another', () => {
    expect(reachableStep(newDraft(), OBJECT)).toBe(0);
    expect(reachableStep(draft('text', ''), OBJECT)).toBe(1);
    expect(reachableStep(draft('text', 'Note'), OBJECT)).toBe(3);
  });
});

describe('newFieldBody', () => {
  const body = (value: FieldDraft, object = 'invoice') => newFieldBody(value, object, [WRITER, READER, role('N', true)]);

  it('sends the properties, the access and the place on the form', () => {
    const value = draft(
      'text',
      ' Note ',
      { access: { N: 'none' }, onForm: false },
      { length: '40', trackHistory: true, searchable: true, externalId: true },
    );
    expect(body(value)).toEqual({
      name: 'note',
      type: 'text',
      label: 'Note',
      length: 40,
      track_history: true,
      searchable: true,
      external_id: true,
      access: { W: 'edit', R: 'read' },
      on_form: false,
    });
  });

  it('sends only what the type has', () => {
    const access = { W: 'edit', R: 'read', N: 'edit' };
    expect(body(draft('textarea', 'Note'))).toEqual({ name: 'note', type: 'textarea', label: 'Note', access });
    expect(body(draft('decimal', 'Sum', { references: 'account', values: 'x' }))).toEqual({
      name: 'sum', type: 'decimal', label: 'Sum', precision: 18, scale: 2, access,
    });
    expect(body(draft('lookup', 'Payer', { references: 'account' }))).toEqual({
      name: 'payer_id', type: 'lookup', label: 'Payer', references: 'account', access,
    });
    expect(body(draft('picklist', 'Tier', { values: 'Gold\n\n Silver ', firstIsDefault: true })).values).toEqual([
      { value: 'Gold', label: 'Gold', active: true, default: true },
      { value: 'Silver', label: 'Silver', active: true, default: false },
    ]);
  });

  it('never gives a calculated field for editing', () => {
    const value = draft('rollup', 'Total', {
      rollupSource: 'line.invoice_id',
      rollupFunction: 'sum',
      rollupField: 'amount',
      access: { W: 'edit' },
    });
    expect(body(value)).toEqual({
      name: 'total',
      type: 'rollup',
      label: 'Total',
      rollup: { object: 'line', relationship: 'invoice_id', function: 'sum', field: 'amount' },
      money: false,
      access: { W: 'read', R: 'read', N: 'read' },
    });
    expect(body({ ...value, rollupFunction: 'count' }).rollup).not.toHaveProperty('field');
  });

  it('names no roles for a field that is open to all', () => {
    expect(body(draft('date', 'Due', {}, { required: true }))).toEqual({ name: 'due', type: 'date', label: 'Due', required: true });
    expect(body(draft('masterdetail', 'Order', { references: 'order' }))).not.toHaveProperty('access');
    expect(body(draft('date', 'Due'), 'app_user')).not.toHaveProperty('access');
  });
});

describe('access', () => {
  it('starts from what the role can do with the records', () => {
    expect(draftAccess(draft('date', 'Due'), WRITER)).toBe('edit');
    expect(draftAccess(draft('date', 'Due'), READER)).toBe('read');
    expect(draftAccess(draft('date', 'Due', { access: { W: 'none' } }), WRITER)).toBe('none');
  });

  it('sends only the changed levels', () => {
    const roles = [role('A', true, 'edit'), role('B', true, 'read'), role('C', true, 'none')];
    expect(accessChanges(roles, { A: 'none', B: 'read', gone: 'edit' })).toEqual({ A: 'none' });
  });

  it('explains why a field is open to all', () => {
    expect(alwaysOpenReason('role', false)).toMatch(/only administrators/);
    expect(alwaysOpenReason('invoice', true)).toMatch(/required/);
    expect(alwaysOpenReason('invoice', false)).toBeNull();
  });
});

it('shows a refusal at its step', () => {
  expect(stepOfError('access')).toBe(2);
  expect(stepOfError('external_id')).toBe(1);
  expect(stepOfError(null)).toBe(1);
});

it('reads values line by line', () => {
  expect(valueLines(' a \r\n\n b')).toEqual(['a', 'b']);
});
