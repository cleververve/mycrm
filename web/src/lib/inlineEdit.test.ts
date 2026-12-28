import { describe, expect, it } from 'vitest';

import type { BatchResult, FieldMeta, FieldType, ObjectDescribe, RecordData } from '../api';
import {
  applyBatchResults,
  NO_ANSWER,
  applyOffer,
  applySummaryText,
  applyTargets,
  cellError,
  cellFields,
  changedText,
  clientErrors,
  commitCell,
  discardText,
  displayRow,
  errorIds,
  errorsText,
  firstError,
  isCellEditable,
  isGridClamp,
  isLeaving,
  markerMessages,
  pickedName,
  pinnedRows,
  rebaseEdits,
  rowFormValues,
  rowErrorsFrom,
  sameFieldValue,
  saveBatches,
  savedText,
  selectedIds,
  type EditContext,
  type Edits,
  type RowEdit,
  type SaveErrors,
} from './inlineEdit';
import { UNCHOSEN } from './lookup';

function field(name: string, type: FieldType, extra: Partial<FieldMeta> = {}): FieldMeta {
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

const option = (value: string) => ({ value, label: value, active: true, default: false });

const FIELDS: FieldMeta[] = [
  field('id', 'id', { read_only: true, system: true }),
  field('name', 'text'),
  field('amount', 'decimal', { scale: 2 }),
  field('qty', 'integer'),
  field('country', 'picklist', { picklist_values: [option('US'), option('DE')] }),
  field('state', 'picklist', {
    controlling_field: 'country',
    picklist_values: [option('CA'), option('NY'), option('BY')],
    dependencies: { US: ['CA', 'NY'], DE: ['BY'] },
  }),
  field('tags', 'multipicklist', { picklist_values: [option('a'), option('b'), option('c')] }),
  field('vip', 'checkbox'),
  field('account_id', 'lookup', { references: 'account' }),
  field('deal_id', 'masterdetail', { references: 'deal' }),
  field('total', 'decimal', { read_only: true }),
  field('due', 'datetime'),
  field('is_admin', 'checkbox'),
  field('owner_id', 'lookup', { references: 'app_user' }),
];

function object(name: string): ObjectDescribe {
  return {
    name,
    label: name,
    fields: FIELDS,
    child_relationships: [],
  } as unknown as ObjectDescribe;
}

const ctx: EditContext = { describe: object('item'), me: { id: 'u1', name: 'Me', username: 'me', is_admin: true } };

const can = { read: true, edit: true, delete: true };
const cannot = { read: true, edit: false, delete: false };

function row(id: string, values: Record<string, unknown> = {}, access = can): RecordData {
  return {
    id,
    name: `Row ${id}`,
    amount: 12.5,
    qty: 3,
    country: 'US',
    state: 'CA',
    tags: ['a', 'b'],
    vip: false,
    account_id: null,
    deal_id: 'd1',
    total: 100,
    due: null,
    is_admin: false,
    owner_id: 'u1',
    _access: access,
    ...values,
  };
}

const NONE: Edits = new Map();
const NO_ERRORS: SaveErrors = new Map();

function commit(
  rows: RecordData[],
  id: string,
  name: string,
  value: unknown,
  options: { edits?: Edits; errors?: SaveErrors; apply?: boolean; selected?: string[] } = {},
) {
  return commitCell(
    ctx,
    rows,
    options.edits ?? NONE,
    options.errors ?? NO_ERRORS,
    { id, field: name, value, apply: options.apply ?? false },
    options.selected ?? [],
  );
}

describe('a record typed but not chosen', () => {
  const typed = (rows: RecordData[], id: string, text: string, edits = NONE, apply = false) =>
    commitCell(ctx, rows, edits, NO_ERRORS, { id, field: 'account_id', value: null, apply, typed: text }, ['1', '2']).edits;

  it('is an edit that cannot be saved until it is chosen or erased', () => {
    const rows = [row('1'), row('2', { account_id: 'a2' })];
    // Значение было пустым и осталось пустым — но набранное не пропадает.
    const edits = typed(rows, '1', 'Acme');
    expect(cellError(ctx, edits, NO_ERRORS, '1', 'account_id')).toBe(UNCHOSEN);
    expect(saveBatches(ctx, edits)).toEqual({ batches: [], invalid: ['1'] });
    // Свежая страница его не снимает.
    expect(rebaseEdits(ctx, edits, NO_ERRORS, rows).edits.get('1')?.unchosen).toEqual({ account_id: 'Acme' });
    // Коллега поставил клиента: «пусто» поверх него не остаётся.
    expect(rebaseEdits(ctx, edits, NO_ERRORS, [row('1', { account_id: 'a9' })]).edits.size).toBe(0);
    // Правка соседней ячейки — тоже.
    expect(cellError(ctx, commit(rows, '1', 'name', 'New', { edits }).edits, NO_ERRORS, '1', 'account_id')).toBe(UNCHOSEN);
    expect(typed(rows, '1', ' ', edits).size).toBe(0);
    expect(commit(rows, '1', 'account_id', 'a7', { edits }).edits.get('1')).toEqual({ base: rows[0], values: { account_id: 'a7' } });
  });

  it('does not clear the other selected records', () => {
    const rows = [row('1'), row('2', { account_id: 'a2' })];
    expect([...typed(rows, '1', 'Acme', NONE, true).keys()]).toEqual(['1']);
  });
});

describe('which cells are edited', () => {
  it('takes the fields of the edit form: no read-only, system, formula fields or the master', () => {
    expect(cellFields(ctx.describe).map((f) => f.name)).toEqual([
      'name',
      'amount',
      'qty',
      'country',
      'state',
      'tags',
      'vip',
      'account_id',
      'due',
      'is_admin',
      'owner_id',
    ]);
  });

  it('needs the right to edit the record, as on the record page', () => {
    expect(isCellEditable(ctx, row('1'), 'name')).toBe(true);
    expect(isCellEditable(ctx, row('1', {}, cannot), 'name')).toBe(false);
    // Без `_access` (список не спросил) правки нет.
    const { _access, ...unknown } = row('1');
    void _access;
    expect(isCellEditable(ctx, unknown as RecordData, 'name')).toBe(false);
    expect(isCellEditable(ctx, row('1'), 'deal_id')).toBe(false);
    expect(isCellEditable(ctx, row('1'), 'account_id.industry')).toBe(false);
  });

  it('does not edit a converted lead or the access of the own user', () => {
    const lead = { ...ctx, describe: object('lead') };
    expect(isCellEditable(lead, row('1', { is_converted: true }), 'name')).toBe(false);
    expect(isCellEditable(lead, row('1', { is_converted: false }), 'name')).toBe(true);
    const users = { ...ctx, describe: object('app_user') };
    expect(isCellEditable(users, row('u1'), 'is_admin')).toBe(false);
    expect(isCellEditable(users, row('u1'), 'name')).toBe(true);
    expect(isCellEditable(users, row('u2'), 'is_admin')).toBe(true);
  });
});

describe('changed values', () => {
  it('compares values as the user sees them', () => {
    const amount = FIELDS.find((f) => f.name === 'amount')!;
    const qty = FIELDS.find((f) => f.name === 'qty')!;
    const tags = FIELDS.find((f) => f.name === 'tags')!;
    const name = FIELDS.find((f) => f.name === 'name')!;
    expect(sameFieldValue(amount, '12.50', 12.5)).toBe(true);
    expect(sameFieldValue(amount, '12,5', 12.5)).toBe(true);
    expect(sameFieldValue(amount, '12.51', 12.5)).toBe(false);
    expect(sameFieldValue(qty, '+003', 3)).toBe(true);
    expect(sameFieldValue(qty, null, 0)).toBe(false);
    expect(sameFieldValue(tags, ['b', 'a'], ['a', 'b'])).toBe(true);
    expect(sameFieldValue(tags, null, [])).toBe(true);
    expect(sameFieldValue(name, ' Acme ', 'Acme')).toBe(true);
    expect(sameFieldValue(name, null, '')).toBe(true);
  });

  it('keeps a new value as an edit over the server row', () => {
    const rows = [row('1')];
    const { edits } = commit(rows, '1', 'name', 'Acme');
    expect(edits.get('1')).toEqual({ base: rows[0], values: { name: 'Acme' } });
    expect(displayRow(rows[0]!, edits.get('1')).name).toBe('Acme');
  });

  it('forgets the edit when the old value is typed again', () => {
    const rows = [row('1')];
    const first = commit(rows, '1', 'amount', '15');
    expect(first.edits.size).toBe(1);
    const back = commit(rows, '1', 'amount', '12.50', { edits: first.edits });
    expect(back.edits.size).toBe(0);
  });

  it('keeps the other edited cells of the row when one goes back', () => {
    const rows = [row('1')];
    let state = commit(rows, '1', 'amount', '15');
    state = commit(rows, '1', 'name', 'Acme', { edits: state.edits });
    state = commit(rows, '1', 'amount', '12.5', { edits: state.edits });
    expect(state.edits.get('1')?.values).toEqual({ name: 'Acme' });
  });

  it('leaves an untouched cell as it is when the editor closes without a change', () => {
    const rows = [row('1')];
    expect(commit(rows, '1', 'qty', 3).edits.size).toBe(0);
    expect(commit(rows, '1', 'tags', ['b', 'a']).edits.size).toBe(0);
  });
});

describe('dependent picklists', () => {
  it('clears a dependent value the new controlling value does not allow; the cleared cell is changed', () => {
    const rows = [row('1')];
    const { edits } = commit(rows, '1', 'country', 'DE');
    expect(edits.get('1')?.values).toEqual({ country: 'DE', state: null });
  });

  it('keeps a dependent value that is still allowed', () => {
    const rows = [row('1', { country: 'DE', state: 'BY' })];
    const { edits } = commit(rows, '1', 'country', 'DE');
    expect(edits.size).toBe(0);
    const empty = [row('2', { state: null })];
    expect(commit(empty, '2', 'country', 'DE').edits.get('2')?.values).toEqual({ country: 'DE' });
  });

  it('brings the cleared dependent back when the controlling value goes back', () => {
    const rows = [row('1')];
    const there = commit(rows, '1', 'country', 'DE');
    // Обратно — пустой штат остаётся правкой: его очистили, как на форме.
    const back = commit(rows, '1', 'country', 'US', { edits: there.edits });
    expect(back.edits.get('1')?.values).toEqual({ state: null });
  });
});

describe('dependent picklist whose controlling field is hidden', () => {
  // Скрытого правами роли поля нет в описании объекта и в записях (docs/field-permissions.md).
  const hidden: EditContext = {
    ...ctx,
    describe: { ...ctx.describe, fields: FIELDS.filter((f) => f.name !== 'country') },
  };
  const rows = ['1', '2'].map((id) => {
    const { country: _, ...rest } = row(id, { state: null });
    return rest as RecordData;
  });

  it('takes any of its values, in one row and in every selected one', () => {
    const one = commitCell(hidden, rows, NONE, NO_ERRORS, { id: '1', field: 'state', value: 'BY', apply: false }, []);
    expect(one.edits.get('1')?.values).toEqual({ state: 'BY' });
    const all = commitCell(hidden, rows, NONE, NO_ERRORS, { id: '1', field: 'state', value: 'NY', apply: true }, ['1', '2']);
    expect([...all.edits.keys()]).toEqual(['1', '2']);
    expect(all.summary).toEqual({ applied: 2, total: 2, skipped: 0 });
  });
});

describe('dependent picklist whose controlling field the user only reads', () => {
  // Роль даёт управляющему полю только чтение: значение — из записи каждой строки.
  const readOnly: EditContext = {
    ...ctx,
    describe: { ...ctx.describe, fields: FIELDS.map((f) => (f.name === 'country' ? { ...f, read_only: true } : f)) },
  };
  const rows = [row('1', { country: 'DE', state: null }), row('2', { country: 'US', state: null }), row('3', { country: 'DE', state: null })];

  it('narrows the values by the saved controlling value of the row', () => {
    expect(rowFormValues(readOnly, rows[0]!, undefined)).toMatchObject({ country: 'DE', state: '' });
    const one = commitCell(readOnly, rows, NONE, NO_ERRORS, { id: '1', field: 'state', value: 'BY', apply: false }, []);
    expect(one.edits.get('1')?.values).toEqual({ state: 'BY' });
  });

  it('applies to the selected rows whose own controlling value allows it', () => {
    const all = commitCell(readOnly, rows, NONE, NO_ERRORS, { id: '1', field: 'state', value: 'BY', apply: true }, ['1', '2', '3']);
    expect([...all.edits.keys()]).toEqual(['1', '3']);
    expect(all.summary).toEqual({ applied: 2, total: 3, skipped: 1 });
  });
});

describe('Apply to N selected records', () => {
  const rows = [
    row('1'),
    row('2'),
    row('3', {}, cannot),
    row('4', { country: 'DE', state: 'BY' }),
    row('5'),
    row('6'),
  ];
  const selected = ['1', '2', '3', '4', '5'];

  it('is offered to a selected row when more than one is selected', () => {
    expect(applyOffer(selected, '1')).toBe(5);
    expect(applyOffer(selected, '6')).toBeNull();
    expect(applyOffer(['1'], '1')).toBeNull();
  });

  it('sets the value of every selected row where the cell is edited and skips the others', () => {
    const result = commit(rows, '1', 'state', 'NY', { apply: true, selected });
    expect([...result.edits.keys()]).toEqual(['1', '2', '5']);
    expect(result.edits.get('5')?.values).toEqual({ state: 'NY' });
    // Нет права (3); у зависимого значение недопустимо при стране строки (4); не выбрана (6).
    expect(result.summary).toEqual({ applied: 3, total: 5, skipped: 2 });
    expect(applySummaryText(result.summary!)).toBe('Applied to 3 of 5 records; 2 cannot be edited');
  });

  it('counts the same records before the edit ends as it applies them', () => {
    const preview = applyTargets(ctx, rows, NONE, { id: '1', field: 'state', value: 'NY', apply: true }, selected);
    expect(preview.summary).toEqual({ applied: 3, total: 5, skipped: 2 });
    expect(applySummaryText({ applied: 5, total: 5, skipped: 0 })).toBe('Applied to 5 of 5 records');
  });

  it('clears the dependents of each row by its own values', () => {
    const result = commit(rows, '1', 'country', 'DE', { apply: true, selected });
    expect(result.edits.get('2')?.values).toEqual({ country: 'DE', state: null });
    // У четвёртой страна уже DE: ничего не поменялось.
    expect(result.edits.has('4')).toBe(false);
    expect(result.summary).toEqual({ applied: 4, total: 5, skipped: 1 });
  });

  it('applies to the row alone without the flag', () => {
    const result = commit(rows, '1', 'name', 'Same', { apply: false, selected });
    expect([...result.edits.keys()]).toEqual(['1']);
    expect(result.summary).toBeNull();
  });

  it('applies to the row alone when the row is not selected', () => {
    const result = commit(rows, '6', 'name', 'Same', { apply: true, selected });
    expect([...result.edits.keys()]).toEqual(['6']);
    expect(result.summary).toBeNull();
  });

  it('applies a value the row already has to the others', () => {
    const result = commit(rows, '1', 'name', 'Row 1', { apply: true, selected: ['1', '2'] });
    expect([...result.edits.keys()]).toEqual(['2']);
    expect(result.summary).toEqual({ applied: 2, total: 2, skipped: 0 });
  });

  it('reads the selection model of the grid in the order of the page', () => {
    const ids = ['1', '2', '3'];
    expect(selectedIds({ type: 'include', ids: new Set(['3', '1']) }, ids)).toEqual(['1', '3']);
    expect(selectedIds({ type: 'exclude', ids: new Set(['2']) }, ids)).toEqual(['1', '3']);
  });
});

describe('errors', () => {
  const rows = [row('1'), row('2'), row('3')];
  const edited = (values: Record<string, unknown>, id = '1'): RowEdit => ({ base: rows.find((r) => r.id === id)!, values });

  it('shows a format error in the cell at once and keeps the value', () => {
    const { edits } = commit(rows, '1', 'qty', '12x');
    expect(edits.get('1')?.values).toEqual({ qty: '12x' });
    expect(clientErrors(ctx, edits.get('1'))).toEqual({ qty: 'Enter a whole number' });
    expect(cellError(ctx, edits, NO_ERRORS, '1', 'qty')).toBe('Enter a whole number');
  });

  it('lays the errors of a batch out by rows and cells', () => {
    const edits: Edits = new Map([
      ['1', edited({ name: 'A' }, '1')],
      ['2', edited({ name: '', qty: '4' }, '2')],
      ['3', edited({ amount: '1' }, '3')],
    ]);
    const sent = [
      { id: '1', name: 'A' },
      { id: '2', name: '', qty: '4' },
      { id: '3', amount: '1' },
    ];
    const results: BatchResult[] = [
      { id: '1', action: 'updated' },
      { error: { code: 'required_field', message: 'name is required', field: 'name' } },
      {
        error: {
          code: 'validation_failed',
          message: 'Too small; Check the deal',
          field: 'amount',
          errors: [
            { message: 'Too small', field: 'amount' },
            { message: 'Check the deal', field: null },
            { message: 'Also positive', field: 'amount' },
          ],
        },
      },
    ];
    const outcome = applyBatchResults(edits, new Map([['1', { cells: { name: 'old' }, row: [] }]]), sent, results);
    expect(outcome.saved).toEqual(['1']);
    expect(outcome.failed).toEqual(['2', '3']);
    expect([...outcome.edits.keys()]).toEqual(['2', '3']);
    expect(outcome.errors.has('1')).toBe(false);
    expect(outcome.errors.get('2')).toEqual({ cells: { name: 'This field is required' }, row: [] });
    expect(outcome.errors.get('3')).toEqual({ cells: { amount: 'Too small Also positive' }, row: ['Check the deal'] });
    expect(cellError(ctx, outcome.edits, outcome.errors, '3', 'amount')).toBe('Too small Also positive');
    expect(errorIds(ctx, outcome.edits, outcome.errors)).toEqual(['2', '3']);
  });

  it('puts an error without a field, or of a field without a shown column, on the row marker', () => {
    expect(rowErrorsFrom({ code: 'trigger_failed', message: 'No way', field: null })).toEqual({ cells: {}, row: ['No way'] });
    const edits: Edits = new Map([['1', edited({ qty: '1x', name: 'B' })]]);
    const errors: SaveErrors = new Map([['1', { cells: { name: 'Taken', amount: 'Too big' }, row: ['No way'] }]]);
    const visible = new Set(['name']);
    const labelOf = (name: string) => FIELDS.find((f) => f.name === name)!.label;
    expect(markerMessages(ctx, edits, errors, '1', visible, labelOf)).toEqual([
      'No way',
      'Amount: Too big',
      'Qty: Enter a whole number',
    ]);
  });

  it('takes the error off a cell as soon as the cell is edited', () => {
    const edits: Edits = new Map([['1', edited({ name: 'A', qty: '5' })]]);
    const errors: SaveErrors = new Map([['1', { cells: { name: 'Taken', qty: 'Too big' }, row: ['No way'] }]]);
    const result = commit(rows, '1', 'name', 'B', { edits, errors });
    expect(result.errors.get('1')).toEqual({ cells: { qty: 'Too big' }, row: ['No way'] });
    // Та же правка ещё раз ошибку не снимает: ячейку не поправили.
    const same = commit(rows, '1', 'qty', '5', { edits, errors });
    expect(same.errors.get('1')?.cells.qty).toBe('Too big');
    // Строка вернулась к прежним значениям — правок и ошибок у неё нет.
    let back = commit(rows, '1', 'name', 'Row 1', { edits, errors });
    back = commit(rows, '1', 'qty', 3, { edits: back.edits, errors: back.errors });
    expect(back.edits.has('1')).toBe(false);
    expect(back.errors.has('1')).toBe(false);
  });

  it('finds the first error in the order of the page and of the shown columns', () => {
    const edits: Edits = new Map([
      ['3', edited({ qty: 'x' }, '3')],
      ['2', edited({ name: 'Z', amount: '1' }, '2')],
    ]);
    const errors: SaveErrors = new Map([['2', { cells: { amount: 'Too big' }, row: [] }]]);
    expect(firstError(ctx, rows, edits, errors, ['qty', 'name', 'amount'])).toEqual({ id: '2', field: 'amount' });
    expect(firstError(ctx, rows, edits, errors, ['name'])).toEqual({ id: '2', field: null });
    expect(firstError(ctx, rows, new Map([['1', edited({ name: 'Z' })]]), NO_ERRORS, ['name'])).toBeNull();
  });
});

describe('saving', () => {
  it('sends only the changed fields with the id, in batches of 200', () => {
    const edits: Edits = new Map(
      Array.from({ length: 450 }, (_, i): [string, RowEdit] => [String(i), { base: row(String(i)), values: { name: `N${i}` } }]),
    );
    const { batches, invalid } = saveBatches(ctx, edits);
    expect(batches.map((b) => b.length)).toEqual([200, 200, 50]);
    expect(batches[0]![0]).toEqual({ id: '0', name: 'N0', _seen: { name: row('0').name } });
    expect(batches[2]![49]).toEqual({ id: '449', name: 'N449', _seen: { name: row('449').name } });
    expect(invalid).toEqual([]);
    expect(saveBatches(ctx, new Map()).batches).toEqual([]);
    expect(saveBatches(ctx, edits, 450).batches.length).toBe(1);
  });

  it('remembers what was seen until the clash is told, and then sends the fresh value', () => {
    const edits: Edits = new Map([['1', { base: row('1', { name: 'Old', qty: 1 }), values: { name: 'Mine', qty: '5' } }]]);
    const seenOf = (e: Edits) => saveBatches(ctx, e).batches[0]![0]!._seen;
    const theirs = row('1', { name: 'Theirs', qty: 2 });
    const quiet = rebaseEdits(ctx, edits, NO_ERRORS, [theirs]).edits;
    expect(quiet.get('1')!.base.name).toBe('Theirs');
    expect(seenOf(quiet)).toEqual({ name: 'Old', qty: 1 });
    const told = rebaseEdits(ctx, quiet, NO_ERRORS, [theirs], new Map([['1', ['name']]])).edits;
    expect(seenOf(told)).toEqual({ name: 'Theirs', qty: 1 });
  });

  it('keeps the records with format errors back', () => {
    const edits: Edits = new Map([
      ['1', { base: row('1'), values: { qty: '1.5' } }],
      ['2', { base: row('2'), values: { qty: '2' } }],
    ]);
    const { batches, invalid } = saveBatches(ctx, edits);
    expect(batches).toEqual([[{ id: '2', qty: '2', _seen: { qty: row('2').qty } }]]);
    expect(invalid).toEqual(['1']);
  });

  it('counts a record without an answer as failed and says so on its row', () => {
    const edits: Edits = new Map([
      ['1', { base: row('1'), values: { name: 'A' } }],
      ['2', { base: row('2'), values: { name: 'B' } }],
    ]);
    const sent = [{ id: '1', name: 'A' }, { id: '2', name: 'B' }];
    const outcome = applyBatchResults(edits, NO_ERRORS, sent, [{ id: '1', action: 'updated' }]);
    expect(outcome.saved).toEqual(['1']);
    expect(outcome.failed).toEqual(['2']);
    expect([...outcome.edits.keys()]).toEqual(['2']);
    expect(outcome.errors.get('2')).toEqual({ cells: {}, row: ['No answer from the server for this record'] });
    expect(NO_ANSWER).toBe('No answer from the server for this record');
    const none = applyBatchResults(edits, NO_ERRORS, sent, []);
    expect(none.saved).toEqual([]);
    expect(none.failed).toEqual(['1', '2']);
  });

  it('drops the error of a cell whose edit the fresh page made moot, and keeps the error of a kept edit', () => {
    const edits: Edits = new Map([
      ['1', { base: row('1'), values: { name: 'Same' } }],
      ['2', { base: row('2'), values: { name: 'Other' } }],
    ]);
    const errors: SaveErrors = new Map([
      ['1', { cells: { name: 'Taken' }, row: [] }],
      ['2', { cells: { name: 'Taken' }, row: [] }],
    ]);
    const rebased = rebaseEdits(ctx, edits, errors, [row('1', { name: 'Same' }), row('2')]);
    expect(rebased.edits.has('1')).toBe(false);
    expect(rebased.errors.has('1')).toBe(false);
    expect(rebased.edits.has('2')).toBe(true);
    expect(rebased.errors.get('2')).toEqual({ cells: { name: 'Taken' }, row: [] });
  });

  it('keeps the rows with errors that are not on the page, in front of it', () => {
    const edits: Edits = new Map([
      ['8', { base: row('8'), values: { name: 'A' } }],
      ['9', { base: row('9'), values: { name: 'B' } }],
      ['1', { base: row('1'), values: { name: 'C' } }],
      ['7', { base: row('7'), values: { qty: 'x' } }],
    ]);
    const errors: SaveErrors = new Map([
      ['8', { cells: {}, row: ['No way'] }],
      ['1', { cells: {}, row: ['No way'] }],
    ]);
    expect(pinnedRows(ctx, edits, errors, [row('1')]).map((r) => r.id)).toEqual(['8', '7']);
    expect(pinnedRows(ctx, NONE, NO_ERRORS, [row('1')])).toEqual([]);
  });

  it('tells the page the grid clamped from the page the user chose', () => {
    // 41 записей по 20: последняя страница — 2. Пользователь на 3-й после сохранения.
    expect(isGridClamp({ page: 3, pageSize: 20 }, { page: 2, pageSize: 20 }, 41)).toBe(true);
    expect(isGridClamp({ page: 3, pageSize: 20 }, { page: 0, pageSize: 20 }, 15)).toBe(true);
    expect(isGridClamp({ page: 2, pageSize: 20 }, { page: 1, pageSize: 20 }, 41)).toBe(false);
    expect(isGridClamp({ page: 3, pageSize: 20 }, { page: 2, pageSize: 50 }, 41)).toBe(false);
    expect(isGridClamp({ page: 3, pageSize: 20 }, { page: 1, pageSize: 20 }, 41)).toBe(false);
  });

  it('names a record picked in a lookup cell right away', () => {
    const lookup = FIELDS.find((f) => f.name === 'deal_id')!;
    expect(pickedName(lookup, 'd2', 'Deal 2')).toEqual({ d2: { name: 'Deal 2', object: lookup.references ?? '' } });
    expect(pickedName(lookup, '', '')).toEqual({});
  });

  it('keeps the failed edits over the fresh page and drops the ones it now matches', () => {
    const edits: Edits = new Map([
      ['1', { base: row('1'), values: { name: 'A', qty: '5' } }],
      ['2', { base: row('2'), values: { name: 'B' } }],
      ['9', { base: row('9'), values: { name: 'Gone' } }],
    ]);
    const errors: SaveErrors = new Map([['2', { cells: {}, row: ['No way'] }]]);
    const fresh = [row('1', { qty: 5, amount: 99 }), row('2', { name: 'B' })];
    const rebased = rebaseEdits(ctx, edits, errors, fresh);
    expect(rebased.edits.get('1')).toEqual({ base: fresh[0], values: { name: 'A' } });
    expect(rebased.edits.has('2')).toBe(false);
    expect(rebased.errors.has('2')).toBe(false);
    expect(rebased.edits.get('9')?.values).toEqual({ name: 'Gone' });
  });
});

describe('leaving the list', () => {
  const at = (pathname: string, search = '') => ({ pathname, search });

  it('is another page of the app', () => {
    expect(isLeaving(at('/o/account'), at('/o/account/001'), 'v')).toBe(true);
    expect(isLeaving(at('/o/account'), at('/o/contact'), 'v')).toBe(true);
    expect(isLeaving(at('/o/account'), at('/o/account/new'), 'v')).toBe(true);
  });

  it('is another filter, order or view of the same list', () => {
    expect(isLeaving(at('/o/account', '?sort=name'), at('/o/account'), 'v')).toBe(true);
    expect(isLeaving(at('/o/account'), at('/o/account', '?filter=x'), 'v')).toBe(true);
    // Доска вместо таблицы: ячеек с правкой на ней нет.
    expect(isLeaving(at('/o/account'), at('/o/account', '?board=x'), 'v')).toBe(true);
    expect(isLeaving(at('/o/account', '?view=a'), at('/o/account', '?view=b'), 'a')).toBe(true);
    // Без представления в адресе откроется то, что по умолчанию.
    expect(isLeaving(at('/o/account', '?view=a'), at('/o/account'), 'a')).toBe(true);
  });

  it('is not a change of the columns or of the way of filtering', () => {
    expect(isLeaving(at('/o/account'), at('/o/account', '?columns=name,phone'), 'v')).toBe(false);
    expect(isLeaving(at('/o/account', '?sort=name&filters=row'), at('/o/account', '?filters=panel&sort=name'), 'v')).toBe(
      false,
    );
  });

  it('is not the address naming the view already shown', () => {
    expect(isLeaving(at('/o/account'), at('/o/account', '?view=v'), 'v')).toBe(false);
    expect(isLeaving(at('/o/account'), at('/o/account', '?view=w'), 'v')).toBe(true);
  });
});

describe('texts', () => {
  it('counts records', () => {
    expect(changedText(1)).toBe('1 record changed');
    expect(changedText(3)).toBe('3 records changed');
    expect(errorsText(1)).toBe('1 record has errors');
    expect(errorsText(2)).toBe('2 records have errors');
    expect(savedText(5, 2)).toBe('Saved 5 records; 2 have errors');
    expect(savedText(1, 1)).toBe('Saved 1 record; 1 has errors');
    expect(savedText(4, 0)).toBe('Saved 4 records');
    expect(discardText(3)).toBe('3 records have unsaved changes.');
  });
});
