import { describe, expect, it } from 'vitest';

import { ApiError, type BinRecord, type ObjectInfo } from '../api';
import {
  BIN_DATE_OPERATORS,
  binFilter,
  binFilterKey,
  binObjectOptions,
  binObjects,
  deletedByOptions,
  doneText,
  goneText,
  inOrder,
  listAfterRun,
  purgeQuestion,
  runOnAll,
  shiftDay,
} from './recycleBin';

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

  it('does not call a record that the server no longer finds deleted: it is gone, not purged', async () => {
    const gone = async () => {
      throw new ApiError(404, 'not_found', 'no record', null);
    };
    const purged = await runOnAll([OLD], 'purge', gone);
    expect(names(purged.gone)).toEqual(['old']);
    expect(purged.done).toEqual([]);
    expect(purged.failed).toEqual([]);
    // Восстановление с 404 — отказ, как и прежде.
    const restored = await runOnAll([OLD], 'restore', gone);
    expect(restored.failed).toHaveLength(1);
    expect(restored.gone).toEqual([]);
  });
});

describe('texts', () => {
  it('names one record and counts several', () => {
    expect(doneText('restore', [OLD])).toBe('“old” was restored.');
    expect(doneText('purge', ALL)).toBe('3 records were deleted permanently.');
    expect(goneText([OLD])).toBe('“old” was no longer in the recycle bin.');
    expect(goneText(ALL)).toBe('3 records were no longer in the recycle bin.');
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

describe('binFilter', () => {
  const cell = (field: string, operator: string, value?: unknown) => ({ field, operator, value });

  it('searches Name without * and spaces at the edges', () => {
    expect(binFilter([cell('name', 'contains', '  *acme*  ')])).toEqual({ q: 'acme' });
    expect(binFilter([cell('name', 'contains', '**a*b**')])).toEqual({ q: 'a*b' });
    expect(binFilter([cell('name', 'contains', ' * ')])).toEqual({});
    expect(binFilter([cell('name', 'contains', '')])).toEqual({});
    expect(binFilter([cell('name', 'contains')])).toEqual({});
  });

  it('joins chosen objects and users with commas', () => {
    expect(binFilter([cell('object', 'in', ['account', 'lead'])])).toEqual({ object: 'account,lead' });
    expect(binFilter([cell('deleted_by', 'in', ['005A', '005B'])])).toEqual({ deleted_by: '005A,005B' });
    expect(binFilter([cell('object', 'in', [])])).toEqual({});
    expect(binFilter([cell('deleted_by', 'in')])).toEqual({});
  });

  it('turns the day operations into inclusive bounds', () => {
    const date = (operator: string) => binFilter([cell('deleted_date', operator, '2026-03-01')]);
    expect(date('eq')).toEqual({ deleted_from: '2026-03-01', deleted_to: '2026-03-01' });
    expect(date('gt')).toEqual({ deleted_from: '2026-03-02' });
    expect(date('gte')).toEqual({ deleted_from: '2026-03-01' });
    expect(date('lt')).toEqual({ deleted_to: '2026-02-28' });
    expect(date('lte')).toEqual({ deleted_to: '2026-03-01' });
  });

  it('waits for a whole day', () => {
    for (const value of [undefined, '', '2026-3-1', 'today', { period: 'last_n_days' }]) {
      expect(binFilter([cell('deleted_date', 'eq', value)])).toEqual({});
    }
  });

  it('combines the cells and keeps the narrowest bounds', () => {
    const items = [
      cell('name', 'contains', 'a'),
      cell('object', 'in', ['account']),
      cell('deleted_date', 'gte', '2026-01-10'),
      cell('deleted_date', 'lte', '2026-01-20'),
      cell('deleted_date', 'gt', '2026-01-05'),
      cell('details', 'eq', '1'),
    ];
    expect(binFilter(items)).toEqual({
      q: 'a',
      object: 'account',
      deleted_from: '2026-01-10',
      deleted_to: '2026-01-20',
    });
  });

  it('gives a key that changes with the filter only', () => {
    expect(binFilterKey({ q: 'a', object: 'lead' })).toBe(binFilterKey({ object: 'lead', q: 'a' }));
    expect(binFilterKey({ q: 'a' })).not.toBe(binFilterKey({ object: 'a' }));
    expect(binFilterKey({})).toBe(binFilterKey(binFilter([cell('name', 'contains', '*')])));
  });
});

it('shiftDay crosses months, years and leap days', () => {
  expect(shiftDay('2026-03-01', -1)).toBe('2026-02-28');
  expect(shiftDay('2024-03-01', -1)).toBe('2024-02-29');
  expect(shiftDay('2026-12-31', 1)).toBe('2027-01-01');
  expect(shiftDay('2026-01-01', -1)).toBe('2025-12-31');
});

it('the date cell offers is, after, on or after, before, on or before', () => {
  expect(BIN_DATE_OPERATORS.map((o) => o.label)).toEqual([
    'is',
    'is after',
    'is on or after',
    'is before',
    'is on or before',
  ]);
});

it('binObjectOptions offers the objects the user may delete, by label', () => {
  const object = (name: string, label: string, del: boolean) =>
    ({ name, label, permissions: { read: true, delete: del } }) as ObjectInfo;
  const objects = [object('lead', 'Lead', true), object('account', 'Account', true), object('role', 'Role', false)];
  expect(binObjectOptions(objects)).toEqual([
    { value: 'account', label: 'Account' },
    { value: 'lead', label: 'Lead' },
  ]);
});

describe('deletedByOptions', () => {
  const users = [
    { id: '005B', name: 'Bob' },
    { id: '005M', name: 'Mia' },
    { id: '005Z', name: 'zed' },
  ];

  it('puts the user first as Me, the others in the server order', () => {
    expect(deletedByOptions(users, '005M', [], new Map())).toEqual([
      { value: '005M', label: 'Me' },
      { value: '005B', label: 'Bob' },
      { value: '005Z', label: 'zed' },
    ]);
  });

  it('offers Me even when the user deleted nothing', () => {
    expect(deletedByOptions([], '005M', [], new Map())).toEqual([{ value: '005M', label: 'Me' }]);
  });

  it('has no Me when the user is unknown, and still lists the others and the chosen', () => {
    expect(deletedByOptions(users.slice(0, 1), null, ['005X'], new Map())).toEqual([
      { value: '005B', label: 'Bob' },
      { value: '005X', label: '005X' },
    ]);
  });

  it('keeps a chosen user who is gone from the answer under the name seen before', () => {
    const seen = new Map([['005Q', 'Quinn']]);
    expect(deletedByOptions(users.slice(0, 1), '005M', ['005Q', '005B', '005X'], seen)).toEqual([
      { value: '005M', label: 'Me' },
      { value: '005B', label: 'Bob' },
      { value: '005Q', label: 'Quinn' },
      { value: '005X', label: '005X' },
    ]);
  });
});

describe('listAfterRun', () => {
  const view = { filterKey: 'k', sort: '-deleted_date', page: 2, pageSize: 50 };

  it('steps back when everything went from the last page and the view is the same', () => {
    expect(listAfterRun(view, { ...view }, 3, 3)).toBe('back');
  });

  it('reloads the same page when some records stay or the page is the first', () => {
    expect(listAfterRun(view, { ...view }, 2, 3)).toBe('reload');
    const first = { ...view, page: 0 };
    expect(listAfterRun(first, { ...first }, 3, 3)).toBe('reload');
  });

  it('does nothing when the filter was typed during the run: the page was reset, a new query runs itself', () => {
    expect(listAfterRun(view, { ...view, filterKey: 'other', page: 0 }, 3, 3)).toBe('none');
  });

  it('does nothing when the sort, the page or the page size changed', () => {
    expect(listAfterRun(view, { ...view, sort: 'name', page: 0 }, 3, 3)).toBe('none');
    expect(listAfterRun(view, { ...view, page: 1 }, 3, 3)).toBe('none');
    expect(listAfterRun(view, { ...view, pageSize: 25 }, 3, 3)).toBe('none');
  });
});
