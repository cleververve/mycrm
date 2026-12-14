import { describe, expect, it } from 'vitest';

import { ApiError, type BinRecord, type ObjectInfo } from '../api';
import { binObjects, doneText, inOrder, purgeQuestion, runOnAll } from './recycleBin';

function record(name: string, deleted_date: string, details = 0): BinRecord {
  return { id: name, name, object: 'account', deleted_by: { id: 'u', name: 'Dana' }, deleted_date, details };
}

const MASTER = record('master', '2026-12-11T10:00:00.000002+00:00', 2);
const DETAIL = record('detail', '2026-12-11T10:00:00.000001+00:00');
const OLD = record('old', '2026-12-01T10:00:00+00:00');
const ALL = [DETAIL, OLD, MASTER];

const names = (records: BinRecord[]) => records.map((r) => r.name);

describe('inOrder', () => {
  it('restores the last deleted first and purges the first deleted first', () => {
    expect(names(inOrder(ALL, 'restore'))).toEqual(['master', 'detail', 'old']);
    expect(names(inOrder(ALL, 'purge'))).toEqual(['old', 'detail', 'master']);
    expect(names(ALL)).toEqual(['detail', 'old', 'master']);
  });

  it('compares moments, not text', () => {
    const earlier = record('earlier', '2026-12-11T11:00:00+02:00');
    const later = record('later', '2026-12-11T10:00:00+00:00');
    expect(names(inOrder([earlier, later], 'restore'))).toEqual(['later', 'earlier']);
  });
});

describe('runOnAll', () => {
  it('goes on after a refusal and reports it', async () => {
    const seen: string[] = [];
    const result = await runOnAll(ALL, 'restore', async (r) => {
      seen.push(r.name);
      if (r === DETAIL) throw new ApiError(409, 'duplicate_value', 'taken', null);
    });
    expect(seen).toEqual(['master', 'detail', 'old']);
    expect(names(result.done)).toEqual(['master', 'old']);
    expect(result.failed).toEqual([{ record: DETAIL, message: 'taken' }]);
  });

  it('counts a record that is already gone as purged, but not as restored', async () => {
    const gone = async () => {
      throw new ApiError(404, 'not_found', 'no record', null);
    };
    expect(names((await runOnAll([OLD], 'purge', gone)).done)).toEqual(['old']);
    expect((await runOnAll([OLD], 'restore', gone)).failed).toHaveLength(1);
  });
});

describe('texts', () => {
  it('names one record and counts several', () => {
    expect(doneText('restore', [OLD])).toBe('“old” was restored.');
    expect(doneText('purge', ALL)).toBe('3 records were deleted permanently.');
  });

  it('warns about detail records', () => {
    expect(purgeQuestion([OLD])).toBe('Delete “old” permanently? This cannot be undone.');
    expect(purgeQuestion([{ ...OLD, details: 1 }])).toBe(
      'Delete “old” permanently together with 1 detail record? This cannot be undone.',
    );
    expect(purgeQuestion(ALL)).toBe(
      'Delete 3 records permanently together with 2 detail records? This cannot be undone.',
    );
  });
});

it('binObjects keeps the objects whose records the user may delete', () => {
  const object = (name: string, del: boolean) => ({ name, permissions: { read: true, delete: del } }) as ObjectInfo;
  expect(binObjects([object('account', true), object('lead', false)]).map((o) => o.name)).toEqual(['account']);
});
