import { describe, expect, it } from 'vitest';

import type { FieldMeta, FieldType, ObjectDescribe } from '../api';
import {
  BATCH_ROWS,
  MAX_ROWS,
  autoMapping,
  batchOutcomes,
  externalIdFields,
  failedRows,
  importTargets,
  keyHint,
  keyProblem,
  makeBatches,
  mappingForMode,
  mappingProblem,
  readImportFile,
  rowValues,
  rowsMayCreate,
  summarize,
  unmappedRequired,
  upsertLabel,
  dotColumns,
  usesDecimalComma,
} from './csvImport';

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
    ...extra,
  } as FieldMeta;
}

const DESCRIBE = {
  name: 'contact',
  label: 'Contact',
  fields: [
    field('id', 'id', { read_only: true, label: 'Record ID' }),
    field('name', 'text', { read_only: true }),
    field('last_name', 'text', { label: 'Last Name', required: true }),
    field('email', 'text'),
    field('account_id', 'lookup', { label: 'Account', references: 'account' }),
    field('owner_id', 'lookup', { label: 'Owner', required: true, references: 'app_user' }),
    field('active', 'checkbox', { required: true }),
    field('created_date', 'datetime', { read_only: true, label: 'Created Date' }),
  ],
} as unknown as ObjectDescribe;

describe('readImportFile', () => {
  it('takes the header, skips blank rows and numbers rows as Excel does', () => {
    const file = readImportFile([[' Id ', 'Last Name'], ['', 'Ann'], ['', ' '], ['x', 'Bob', ''], ['y', 'Cy', 'extra']]);
    expect(file.headers).toEqual(['Id', 'Last Name']);
    expect(file.rows).toEqual([
      { row: 2, cells: ['', 'Ann'] },
      { row: 4, cells: ['x', 'Bob', ''] },
    ]);
    expect(file.problems).toEqual([
      { row: 5, cells: ['y', 'Cy', 'extra'], message: 'The row has 3 values, but the header has 2 columns' },
    ]);
  });

  it('refuses a file without a header or with too many rows', () => {
    expect(() => readImportFile([])).toThrow('no header');
    const many = Array.from({ length: MAX_ROWS + 1 }, (_, i) => [`r${i}`]);
    expect(() => readImportFile([['Name'], ...many])).toThrow('at most');
  });
});

describe('mapping', () => {
  it('matches labels and API names once; Id only when updating', () => {
    const headers = ['ID', 'last name', 'Email', 'EMAIL', 'Account', 'Account › Industry', 'Created Date'];
    expect(autoMapping(headers, DESCRIBE, 'upsert')).toEqual(['id', 'last_name', 'email', null, 'account_id', null, null]);
    expect(autoMapping(headers, DESCRIBE, 'insert')).toEqual([null, 'last_name', 'email', null, 'account_id', null, null]);
    // Файл с исходными подписями читается и на другом языке, а одинаковый перевод двух полей выбирает человек.
    const named = (label: string) => (f: (typeof DESCRIBE.fields)[number]) => (f.name === 'last_name' || f.name === 'email' ? { ...f, label, source_label: f.label } : f);
    const translated = { ...DESCRIBE, fields: DESCRIBE.fields.map(named('Ad')) };
    expect(autoMapping(['last name', 'Ad', 'email'], translated, 'insert')).toEqual(['last_name', null, 'email']);
    const two = ['Id', 'Email'];
    expect(mappingForMode(['id', 'email'], 'insert', two, null, DESCRIBE)).toEqual([null, 'email']);
    expect(mappingForMode(['id', 'email'], 'upsert', two, null, DESCRIBE)).toEqual(['id', 'email']);
    // Файл выбран в режиме создания, режим сменён на обновление: Id снова сопоставлен.
    expect(mappingForMode([null, 'email'], 'upsert', two, null, DESCRIBE)).toEqual(['id', 'email']);
    // Колонку Id пользователь отдал другому полю — её не трогаем.
    expect(mappingForMode(['email', null], 'upsert', two, null, DESCRIBE)).toEqual(['email', null]);
  });

  it('offers writable fields, and Id when updating', () => {
    expect(importTargets(DESCRIBE, 'insert', null).map((t) => t.value)).toEqual(['last_name', 'email', 'account_id', 'owner_id', 'active']);
    expect(importTargets(DESCRIBE, 'upsert', null)[0]).toEqual({ value: 'id', label: 'Id (record to update)' });
  });

  it('refuses two columns for one field and a mapping without fields', () => {
    expect(mappingProblem(['email', null, 'email'], DESCRIBE)).toBe('Two columns are mapped to Email');
    expect(mappingProblem(['id', 'id'], DESCRIBE)).toBe('Two columns are mapped to Id');
    expect(mappingProblem([null], DESCRIBE)).toBe('Map at least one column to a field');
    expect(mappingProblem(['email', 'id'], DESCRIBE)).toBeNull();
  });

  it('warns about required fields without a default', () => {
    expect(unmappedRequired(DESCRIBE, ['email']).map((f) => f.name)).toEqual(['last_name']);
    expect(unmappedRequired(DESCRIBE, ['last_name'])).toEqual([]);
    const withPicklists = {
      ...DESCRIBE,
      fields: [
        field('stage', 'picklist', { required: true, picklist_values: [{ value: 'new', label: 'New', active: true, default: true }] }),
        field('status', 'picklist', { required: true, picklist_values: [{ value: 'x', label: 'X', active: false, default: true }] }),
      ],
    } as ObjectDescribe;
    expect(unmappedRequired(withPicklists, []).map((f) => f.name)).toEqual(['status']);
  });
});

describe('matching by an external ID', () => {
  const KEYED = {
    ...DESCRIBE,
    fields: [
      ...DESCRIBE.fields,
      field('code', 'text', { label: 'Contact Code', external_id: true }),
      field('legacy_no', 'integer', { label: 'Legacy No', external_id: true, read_only: true }),
    ],
  } as ObjectDescribe;

  // Ключ ищет запись, а не правит её: роль, которая его только читает, тоже ищет по нему (MC-17).
  // Поле только для чтения по природе ключом не бывает, поэтому `read_only` у ключа — от роли.
  it('offers every key the user sees, also one the role only reads', () => {
    expect(externalIdFields(KEYED).map((f) => f.name)).toEqual(['code', 'legacy_no']);
    expect(externalIdFields(DESCRIBE)).toEqual([]);
  });

  it('maps the column of a key the role only reads only while matching by it', () => {
    const values = (targets: { value: string }[]) => targets.map((t) => t.value);
    expect(values(importTargets(KEYED, 'upsert', 'legacy_no'))).toContain('legacy_no');
    expect(values(importTargets(KEYED, 'upsert', 'code'))).not.toContain('legacy_no');
    expect(values(importTargets(KEYED, 'upsert', null))).not.toContain('legacy_no');
    expect(values(importTargets(KEYED, 'insert', 'legacy_no'))).not.toContain('legacy_no');
    const headers = ['Legacy No', 'Email'];
    expect(autoMapping(headers, KEYED, 'upsert', 'legacy_no')).toEqual(['legacy_no', 'email']);
    expect(autoMapping(headers, KEYED, 'upsert', 'code')).toEqual([null, 'email']);
    // Выбран такой ключ — его свободная колонка сопоставлена сама; выбран другой, Id или
    // режим создания — снята: писать в поле роль не вправе.
    expect(mappingForMode([null, 'email'], 'upsert', headers, 'legacy_no', KEYED)).toEqual(['legacy_no', 'email']);
    expect(mappingForMode(['legacy_no', 'email'], 'upsert', headers, 'code', KEYED)).toEqual([null, 'email']);
    expect(mappingForMode(['legacy_no', 'email'], 'upsert', headers, null, KEYED)).toEqual([null, 'email']);
    expect(mappingForMode(['legacy_no', 'email'], 'insert', headers, null, KEYED)).toEqual([null, 'email']);
    // Колонку пользователь отдал другому полю — её не трогаем, а ключ просит колонку.
    expect(mappingForMode(['email', null], 'upsert', headers, 'legacy_no', KEYED)).toEqual(['email', null]);
    expect(keyProblem(['email', null], KEYED, 'legacy_no')).toBe('Map a column to Legacy No to match records by it');
    // Ключ, который роль правит, — как раньше: колонка остаётся при любом выборе.
    expect(mappingForMode(['code', 'email'], 'upsert', ['Contact Code', 'Email'], null, KEYED)).toEqual(['code', 'email']);
  });

  it('maps the column of a key the role only reads by its API name too, and only once', () => {
    // Заголовок — API-имя ключа, не подпись.
    expect(mappingForMode([null, 'email'], 'upsert', ['legacy_no', 'Email'], 'legacy_no', KEYED)).toEqual(['legacy_no', 'email']);
    // Подходят две колонки (подпись и API-имя): сопоставляется одна, первая.
    const both = ['Legacy No', 'legacy_no'];
    expect(mappingForMode([null, null], 'upsert', both, 'legacy_no', KEYED)).toEqual(['legacy_no', null]);
    // Колонка ключа уже сопоставлена (в том числе вручную): второго сопоставления того же поля нет.
    expect(mappingForMode(['legacy_no', null], 'upsert', both, 'legacy_no', KEYED)).toEqual(['legacy_no', null]);
    expect(mappingForMode([null, 'legacy_no'], 'upsert', both, 'legacy_no', KEYED)).toEqual([null, 'legacy_no']);
  });

  it('words the Create and update choice by what a row without a match does', () => {
    const head = 'Create and update records: a row with ';
    expect(upsertLabel(KEYED, null)).toBe(`${head}an Id updates that record, a row without one creates a new record`);
    expect(upsertLabel(KEYED, 'code')).toBe(
      `${head}a matching Contact Code updates that record, a row without one creates a new record`,
    );
    expect(upsertLabel(KEYED, 'legacy_no')).toBe(
      `${head}a matching Legacy No updates that record, a row with an empty Legacy No creates a new record`,
    );
  });

  it('says that rows of a key the role only reads create no records unless the key is empty', () => {
    expect(keyHint(KEYED, null)).toBeNull();
    expect(keyHint(KEYED, 'code')).toBe('A row whose Contact Code matches a record updates it; other rows create new records.');
    expect(keyHint(KEYED, 'legacy_no')).toBe(
      'A row whose Legacy No matches a record updates it. Your roles cannot set Legacy No, so a row whose Legacy No ' +
        'matches no record you can edit creates nothing and is reported as an error; a row with an empty Legacy No creates a new record.',
    );
    // Строка с пустым ключом создаёт запись: предупреждение про обязательные поля остаётся.
    expect(rowsMayCreate('upsert', 'legacy_no', ['legacy_no', 'email'])).toBe(true);
  });

  it('takes Id out of the targets and the mapping, and maps the key column as a field', () => {
    expect(importTargets(KEYED, 'upsert', 'code').map((t) => t.value)).not.toContain('id');
    expect(importTargets(KEYED, 'upsert', null)[0]?.value).toBe('id');
    const headers = ['Id', 'Contact Code', 'Email'];
    expect(autoMapping(headers, KEYED, 'upsert', 'code')).toEqual([null, 'code', 'email']);
    expect(autoMapping(headers, KEYED, 'upsert')).toEqual(['id', 'code', 'email']);
    // Выбран ключ: Id снимается с сопоставления; снова Id — колонка Id сопоставлена сама.
    expect(mappingForMode(['id', 'code', 'email'], 'upsert', headers, 'code', KEYED)).toEqual([null, 'code', 'email']);
    expect(mappingForMode([null, 'code', 'email'], 'upsert', headers, null, KEYED)).toEqual(['id', 'code', 'email']);
    // Режим создания ключа не знает: Id не сопоставляется и без него.
    expect(mappingForMode(['id', 'code'], 'insert', headers, null, KEYED)).toEqual([null, 'code']);
  });

  it('blocks the import until a column is mapped to the key', () => {
    expect(keyProblem([null, 'email'], KEYED, 'code')).toBe('Map a column to Contact Code to match records by it');
    expect(keyProblem(['code', 'email'], KEYED, 'code')).toBeNull();
    expect(keyProblem([null, 'email'], KEYED, null)).toBeNull();
  });

  it('warns about required fields, because rows without a match create records', () => {
    expect(rowsMayCreate('upsert', 'code', ['code', 'email'])).toBe(true);
    expect(rowsMayCreate('upsert', null, ['id', 'email'])).toBe(false);
    expect(rowsMayCreate('upsert', null, ['email'])).toBe(true);
    expect(rowsMayCreate('insert', null, ['email'])).toBe(true);
  });
});

describe('batches', () => {
  it('sends mapped cells, at most BATCH_ROWS rows per batch', () => {
    expect(rowValues(['1', 'Ann', 'skip'], ['id', 'last_name', null])).toEqual({ id: '1', last_name: 'Ann' });
    expect(rowValues(['Ann'], ['last_name', 'email'])).toEqual({ last_name: 'Ann', email: '' });
    const rows = Array.from({ length: BATCH_ROWS * 2 + 1 }, (_, i) => ({ row: i + 2, cells: [`n${i}`] }));
    const batches = makeBatches(rows, ['last_name']);
    expect(batches.map((b) => b.rows.length)).toEqual([BATCH_ROWS, BATCH_ROWS, 1]);
    expect(batches[2]).toEqual({ rows: [BATCH_ROWS * 2 + 2], values: [{ last_name: `n${BATCH_ROWS * 2}` }] });
  });

  it('splits large rows by size in UTF-8 bytes', () => {
    const big = 'x'.repeat(400_000);
    const rows = [1, 2, 3].map((n) => ({ row: n + 1, cells: [big] }));
    expect(makeBatches(rows, ['email']).map((b) => b.rows)).toEqual([[2, 3], [4]]);
    // Иероглиф — 3 байта: 200 000 символов уже 600 000 байт.
    const wide = [1, 2, 3].map((n) => ({ row: n + 1, cells: ['字'.repeat(200_000)] }));
    expect(makeBatches(wide, ['email']).map((b) => b.rows)).toEqual([[2], [3], [4]]);
  });
});

describe('report', () => {
  it('pairs answers with file rows and names fields by label', () => {
    const outcomes = batchOutcomes(
      [2, 3, 4, 5],
      [
        { id: 'a', action: 'created' },
        { error: { code: 'invalid_value', message: 'bad', field: 'last_name' } },
        { error: { code: 'not_found', message: 'gone', field: 'id' } },
        { id: 'b', action: 'unchanged' },
      ],
      DESCRIBE,
    );
    expect(outcomes).toEqual([
      { row: 2, action: 'created' },
      { row: 3, error: { field: 'Last Name', message: 'bad' } },
      { row: 4, error: { field: 'Id', message: 'gone' } },
      { row: 5, action: 'unchanged' },
    ]);
    expect(summarize(outcomes)).toEqual({ created: 1, updated: 0, unchanged: 1, failed: 2 });
  });

  it('downloads failed rows as they were, with an Error column', () => {
    const file = readImportFile([['Last Name', 'Email'], ['Ann', 'a@x'], ['', 'b@x', 'extra']]);
    const outcomes = [
      ...file.problems.map((p) => ({ row: p.row, error: { field: '', message: p.message } })),
      { row: 2, error: { field: 'Last Name', message: 'bad' } },
    ];
    expect(failedRows(file, outcomes)).toEqual([
      ['Last Name', 'Email', 'Error'],
      ['Ann', 'a@x', 'Last Name: bad'],
      ['', 'b@x', 'The row has 3 values, but the header has 2 columns'],
    ]);
  });
});

describe('fields the roles open in new or in existing records only', () => {
  const limited = (create: boolean, edit: boolean) =>
    ({
      ...DESCRIBE,
      permissions: { read: true, create, edit, delete: false, view_all: false, modify_all: false },
      fields: [
        ...DESCRIBE.fields,
        field('fax', 'text', { label: 'Fax', read_only_on: 'edit' }),
        field('code', 'text', { label: 'Code', read_only_on: 'create', external_id: true }),
      ],
    }) as ObjectDescribe;
  const labels = (describe: ObjectDescribe, mode: 'insert' | 'upsert', key: string | null) =>
    importTargets(describe, mode, key)
      .filter((t) => ['fax', 'code'].includes(t.value))
      .map((t) => t.label);

  it('offers them where they can be saved and says in which rows they work', () => {
    expect(labels(limited(true, true), 'insert', null)).toEqual(['Fax']);
    expect(labels(limited(true, true), 'upsert', null)).toEqual(['Fax (new records only)', 'Code (existing records only)']);
    expect(labels(limited(true, true), 'upsert', 'code')).toEqual(['Fax (new records only)', 'Code']);
    // Создавать и так нельзя: пояснение у каждого поля ничего не добавило бы.
    expect(labels(limited(false, true), 'upsert', null)).toEqual(['Fax', 'Code']);
  });

  it('drops a column of an existing-only field when the mode changes to creating', () => {
    expect(mappingForMode(['code', 'fax'], 'insert', ['Code', 'Fax'], null, limited(true, true))).toEqual([null, 'fax']);
  });

  it('maps the column of an existing-only field when the mode changes to updating, but not when the key does', () => {
    const headers = ['Code', 'Fax', 'code'];
    const after = (mapping: (string | null)[], previous?: 'insert' | 'upsert') =>
      mappingForMode(mapping, 'upsert', headers, null, limited(true, true), previous);
    expect(after([null, 'fax', null], 'insert')).toEqual(['code', 'fax', null]);
    // Колонку отдали другому полю — берётся следующая подходящая; поле уже сопоставлено — второй раз нет.
    expect(after(['email', 'fax', null], 'insert')).toEqual(['email', 'fax', 'code']);
    expect(after([null, 'code', null], 'insert')).toEqual([null, 'code', null]);
    // Режим прежний: «Don’t import» выбрал пользователь. И поле, доступное везде, само не возвращается.
    expect(after([null, 'fax', null], 'upsert')).toEqual([null, 'fax', null]);
    expect(after([null, null, null], 'insert')).toEqual(['code', null, null]);
  });

  it('warns that a key which cannot be set in a new record creates nothing', () => {
    expect(keyHint(limited(true, true), 'code')).toMatch(/Your roles cannot set Code/);
    expect(keyHint(limited(false, true), 'code')).not.toMatch(/cannot set/);
  });
});

it('notices a decimal comma in the numbers of the file', () => {
  const describe_ = { fields: [{ name: 'price', type: 'decimal' }, { name: 'name', type: 'text' }] } as unknown as ObjectDescribe;
  const uses = (price: string, name = 'x') => usesDecimalComma([{ row: 2, cells: [name, price] }], ['name', 'price'], describe_);
  for (const text of ['12,5', '-0,25', '1.234,56', '1 234,5', '1.234.567', '1,2345', "'-7,5"]) expect([text, uses(text)]).toEqual([text, true]);
  for (const text of ['12,500', '12.5', '1,234.5', '1,234,567', 'a,b', ',', '', '2026,', '12.500']) expect([text, uses(text)]).toEqual([text, false]);
  expect(uses('1', '12,5')).toBe(false);
});

it('points at numbers whose dot could separate thousands', () => {
  const fields = { fields: [{ name: 'price', type: 'decimal', label: 'Price' }] } as unknown as ObjectDescribe;
  const found = (...cells: string[]) => dotColumns(cells.map((cell, row) => ({ row, cells: [cell] })), ['price'], fields);
  expect(found('12.500', '900', '')).toEqual([{ label: 'Price', example: '12.500' }]);
  expect([found('12.500', '7.25'), found('12.500', '7,5'), found('0.500'), found('12')]).toEqual([[], [], [], []]);
});
