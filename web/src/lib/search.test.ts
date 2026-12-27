import { describe, expect, it } from 'vitest';

import type { SearchGroup, SearchRecord, SearchResults } from '../api';
import {
  alwaysSearched,
  canSearch,
  canSuggest,
  enterTarget,
  firstResults,
  hasMoreResults,
  isSearchable,
  matchText,
  moveActive,
  recordPath,
  searchPath,
  suggestRows,
  withMoreResults,
} from './search';

const record = (id: string, match: SearchRecord['match'] = null): SearchRecord => ({ id, name: `Name ${id}`, match });
const group = (object: string, total: number, ids: string[]): SearchGroup => ({
  object,
  label: object.charAt(0).toUpperCase() + object.slice(1),
  total,
  records: ids.map((id) => record(id)),
});
const results = (...groups: SearchGroup[]): SearchResults => ({ q: 'ac', groups });

describe('which fields can be searched', () => {
  it('allows text and text area fields that are not system ones', () => {
    expect(canSearch({ type: 'text', system: false, formula: null })).toBe(true);
    expect(canSearch({ type: 'textarea', system: false, formula: null })).toBe(true);
    expect(canSearch({ type: 'text', system: true, formula: null })).toBe(false);
    expect(canSearch({ type: 'integer', system: false, formula: null })).toBe(false);
    expect(canSearch({ type: 'picklist', system: false, formula: null })).toBe(false);
    expect(canSearch({ type: 'text', system: false, formula: 'UPPER(name)' })).toBe(false);
  });

  it('always searches Name', () => {
    expect(alwaysSearched({ name: 'name' })).toBe(true);
    expect(alwaysSearched({ name: 'company' })).toBe(false);
  });
});

describe('the query', () => {
  it('needs two characters other than spaces', () => {
    expect(isSearchable('')).toBe(false);
    expect(isSearchable('a')).toBe(false);
    expect(isSearchable(' a ')).toBe(false);
    expect(isSearchable('a b')).toBe(true);
    expect(isSearchable('ac')).toBe(true);
    // Символ вне BMP — один символ, как на сервере, а не две половинки.
    expect(isSearchable('😀')).toBe(false);
    expect(isSearchable('😀x')).toBe(true);
  });

  it('is suggested while typing from three letters or digits in a row', () => {
    for (const text of ['acm', 'ac acm', 'Ірм', 'x-123', 'हिन्दी', 'И\u0306од', '東京都']) expect(canSuggest(text)).toBe(true);
    for (const text of ['', 'ac', 'ac me', 'a-b', '...', '😀😀😀', 'e\u0301a\u0301', '東京']) expect(canSuggest(text)).toBe(false);
  });

  it('builds the links of the results page and of a record', () => {
    expect(searchPath('  acme & co ')).toBe('/search?q=acme+%26+co');
    expect(recordPath('account', 'a/1')).toBe('/o/account/a%2F1');
  });

  it('shows where the record matched, unless it matched by name', () => {
    expect(matchText(null)).toBe('');
    expect(matchText({ field: 'phone', label: 'Phone', value: '555-0101' })).toBe('Phone: 555-0101');
  });
});

describe('the drop-down list', () => {
  const two = results(group('account', 12, ['a1', 'a2']), group('contact', 1, ['c1']));

  it('lists the records of every group and then “Show all results”', () => {
    const rows = suggestRows(two);
    expect(rows.map((r) => (r.kind === 'record' ? `${r.object}:${r.record.id}` : r.kind))).toEqual([
      'account:a1',
      'account:a2',
      'contact:c1',
      'all',
    ]);
  });

  it('has only “Show all results” while waiting and no rows when nothing matches', () => {
    expect(suggestRows(null)).toEqual([{ kind: 'all' }]);
    expect(suggestRows(results())).toEqual([]);
  });

  it('moves with the arrows over every row, around the ends', () => {
    expect(moveActive(null, 4, 1)).toBe(0);
    expect(moveActive(null, 4, -1)).toBe(3);
    expect(moveActive(0, 4, 1)).toBe(1);
    expect(moveActive(2, 4, 1)).toBe(3);
    expect(moveActive(3, 4, 1)).toBe(0);
    expect(moveActive(0, 4, -1)).toBe(3);
    // Строк стало меньше, чем номер выбранной: начинаем с края.
    expect(moveActive(5, 2, 1)).toBe(0);
    expect(moveActive(1, 0, 1)).toBeNull();
  });

  it('opens the chosen record, or the results page with nothing or “Show all” chosen', () => {
    const rows = suggestRows(two);
    expect(enterTarget(rows, 2, 'ac')).toBe('/o/contact/c1');
    expect(enterTarget(rows, 3, ' ac ')).toBe('/search?q=ac');
    expect(enterTarget(rows, null, 'ac')).toBe('/search?q=ac');
    expect(enterTarget([], null, 'a')).toBeNull();
  });
});

describe('the results page', () => {
  it('starts from the first page of every group', () => {
    const shown = firstResults(results(group('account', 25, ['a1', 'a2']), group('lead', 2, ['l1', 'l2'])));
    expect(shown.map((g) => [g.object, g.label, g.total, g.records.length, g.next])).toEqual([
      ['account', 'Account', 25, 2, 2],
      ['lead', 'Lead', 2, 2, 2],
    ]);
    expect(shown.map(hasMoreResults)).toEqual([true, false]);
  });

  it('adds the next page of the group', () => {
    const [shown] = firstResults(results(group('account', 4, ['a1', 'a2'])));
    const more = withMoreResults(shown!, results(group('account', 4, ['a3', 'a4'])));
    expect(more.records.map((r) => r.id)).toEqual(['a1', 'a2', 'a3', 'a4']);
    expect(more.next).toBe(4);
    expect(hasMoreResults(more)).toBe(false);
  });

  it('drops records already shown when the results moved', () => {
    const [shown] = firstResults(results(group('account', 5, ['a1', 'a2'])));
    // Появилась новая запись в начале: a2 сдвинулась на третье место.
    const more = withMoreResults(shown!, results(group('account', 6, ['a2', 'a3'])));
    expect(more.records.map((r) => r.id)).toEqual(['a1', 'a2', 'a3']);
    expect(more.total).toBe(6);
    expect(more.next).toBe(4);
    expect(hasMoreResults(more)).toBe(true);
  });

  it('stops when the object no longer matches anything', () => {
    const [shown] = firstResults(results(group('account', 30, ['a1', 'a2'])));
    const gone = withMoreResults(shown!, results());
    expect(gone.records.map((r) => r.id)).toEqual(['a1', 'a2']);
    expect(hasMoreResults(gone)).toBe(false);
    // offset за концом: группа есть, записей нет.
    const past = withMoreResults(shown!, results(group('account', 2, [])));
    expect(past.records).toHaveLength(2);
    expect(hasMoreResults(past)).toBe(false);
  });
});
