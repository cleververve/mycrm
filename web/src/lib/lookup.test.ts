import { describe, expect, it } from 'vitest';

import type { RecordData } from '../api';
import { MAX_FETCHED, RESULT_LIMIT, fetchLimit, suggestions } from './lookup';

const record = (n: number): RecordData => ({ id: `005${String(n).padStart(3, '0')}`, name: `User ${n}` });
const records = (count: number) => Array.from({ length: count }, (_, i) => record(i + 1));
const ids = (list: readonly RecordData[]) => list.map((r) => r.id);

describe('lookup', () => {
  it('asks for the usual number of rows when nothing is excluded', () => {
    expect(RESULT_LIMIT).toBe(8);
    expect(fetchLimit(undefined)).toBe(8);
    expect(fetchLimit([])).toBe(8);
  });

  it('asks for a row more for every excluded record, up to the cap', () => {
    expect(fetchLimit(['005001', '005002', '005003'])).toBe(11);
    // Повтор Id лишней строки не просит.
    expect(fetchLimit(['005001', '005001'])).toBe(9);
    expect(MAX_FETCHED).toBe(50);
    expect(fetchLimit(ids(records(42)))).toBe(50);
    expect(fetchLimit(ids(records(100)))).toBe(50);
  });

  it('drops the excluded records and keeps at most the usual number of suggestions', () => {
    expect(ids(suggestions(records(3), undefined))).toEqual(['005001', '005002', '005003']);
    expect(ids(suggestions(records(11), ['005001', '005003', '005999']))).toEqual([
      '005002',
      '005004',
      '005005',
      '005006',
      '005007',
      '005008',
      '005009',
      '005010',
    ]);
    expect(suggestions(records(2), ['005001', '005002'])).toEqual([]);
  });
});
