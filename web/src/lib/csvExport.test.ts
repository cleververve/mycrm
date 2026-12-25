import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FieldMeta, FieldType, RecordData } from '../api';
import { exportCell, exportFileName, exportList, exportRows, localDateTime } from './csvExport';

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

const VALUES = [
  { value: 'a', label: 'Alpha', active: true, default: false },
  { value: 'b', label: 'Beta', active: true, default: false },
];
const NAMES = { '001000000000000001': { name: 'Acme', object: 'account' } };

describe('exportCell', () => {
  it('writes values as on screen, dates in ISO and numbers plainly', () => {
    expect(exportCell(field('active', 'checkbox'), true, {})).toBe('Yes');
    expect(exportCell(field('active', 'checkbox'), false, {})).toBe('No');
    expect(exportCell(field('qty', 'integer'), 1200, {})).toBe('1200');
    expect(exportCell(field('price', 'decimal'), -1234.5, {})).toBe('-1234.5');
    expect(exportCell(field('made', 'date'), '2024-03-05', {})).toBe('2024-03-05');
    expect(exportCell(field('seen', 'datetime'), '2026-12-15T09:30:05Z', {})).toBe('2026-12-15 09:30:05');
    expect(exportCell(field('kind', 'picklist', { picklist_values: VALUES }), 'b', {})).toBe('Beta');
    expect(exportCell(field('tags', 'multipicklist', { picklist_values: VALUES }), ['a', 'x'], {})).toBe('Alpha; x');
    expect(exportCell(field('account_id', 'lookup'), '001000000000000001', NAMES)).toBe('Acme');
    expect(exportCell(field('account_id', 'lookup'), '001000000000000002', NAMES)).toBe('001000000000000002');
    expect(exportCell(field('name', 'text'), null, {})).toBe('');
    expect(exportCell(field('name', 'text'), '=1+1', {})).toBe("'=1+1");
  });
});

describe('localDateTime', () => {
  it('uses the browser time zone (UTC in tests) and keeps unknown text', () => {
    expect(localDateTime('2026-01-02T03:04:05+03:00')).toBe('2026-01-02 00:04:05');
    expect(localDateTime('soon')).toBe('soon');
  });
});

describe('exportRows', () => {
  it('starts with Id and the column labels', () => {
    const columns = [field('name', 'text'), field('account_id.industry', 'picklist', { label: 'Account › Industry', picklist_values: VALUES })];
    const records = [{ id: 'r1', name: 'One', 'account_id.industry': 'a' }] as RecordData[];
    expect(exportRows(columns, records, {})).toEqual([
      ['Id', 'Name', 'Account › Industry'],
      ['r1', 'One', 'Alpha'],
    ]);
  });
});

describe('exportFileName', () => {
  it('names the file after the object and the day', () => {
    expect(exportFileName('account', new Date(2026, 11, 5))).toBe('account-2026-12-05.csv');
  });
});

describe('exportList', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks every page of the export with the chosen view', async () => {
    // Выбранное представление отбирает и условиями по скрытым полям (docs/field-permissions.md).
    const asked: URL[] = [];
    vi.stubGlobal('fetch', async (path: string) => {
      const url = new URL(path, 'http://crm.test');
      asked.push(url);
      const offset = Number(url.searchParams.get('offset'));
      const records = Array.from({ length: Math.min(500, 600 - offset) }, (_, i) => ({ id: `r${offset + i}`, name: 'n' }));
      return new Response(JSON.stringify({ records, total: 600, limit: 500, offset }), { status: 200 });
    });
    const result = await exportList('account', { view: 'v1', sort: 'name' }, [field('name', 'text')], () => {});
    expect(result.exported).toBe(600);
    expect(asked.map((url) => [url.pathname, url.searchParams.get('offset'), url.searchParams.get('view')])).toEqual([
      ['/api/records/account', '0', 'v1'],
      ['/api/records/account', '500', 'v1'],
    ]);
  });
});
