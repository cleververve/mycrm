import { describe, expect, it } from 'vitest';

import type { FieldMeta } from '../api';
import {
  distinctValues,
  fieldTags,
  fieldTypeLabel,
  nextPanel,
  objectNameKind,
  searchWords,
  textMatcher,
} from './setup';

const field = (props: Partial<FieldMeta>) => ({ name: 'x', label: 'X', custom: true, system: false, ...props }) as FieldMeta;

describe('fieldTypeLabel', () => {
  it('shows the parameters of the type', () => {
    expect(fieldTypeLabel(field({ type: 'text', length: 80 }))).toBe('Text (80)');
    expect(fieldTypeLabel(field({ type: 'text' }))).toBe('Text');
    expect(fieldTypeLabel(field({ type: 'decimal', precision: 18, scale: 2 }))).toBe('Decimal (18, 2)');
    expect(fieldTypeLabel(field({ type: 'lookup', references: 'account' }))).toBe('Lookup (account)');
    expect(fieldTypeLabel(field({ type: 'multipicklist' }))).toBe('Multi-select picklist');
  });

  it('names a roll-up summary by its function', () => {
    const rollup = { object: 'contact', relationship: 'account_id', function: 'count' } as FieldMeta['rollup'];
    expect(fieldTypeLabel(field({ type: 'integer', rollup }))).toMatch(/^Roll-up summary \(/);
  });
});

describe('fieldTags', () => {
  it('marks system and standard fields, not custom ones', () => {
    expect(fieldTags(field({ system: true, custom: false }), true)).toEqual(['System']);
    expect(fieldTags(field({ custom: false }), true)).toEqual(['Standard']);
    expect(fieldTags(field({}), true)).toEqual([]);
  });

  it('marks a field that is not on the record form', () => {
    expect(fieldTags(field({ custom: false }), false)).toEqual(['Standard', 'Not on the form']);
    expect(fieldTags(field({}), false)).toEqual(['Not on the form']);
  });

  it('marks fields whose history is tracked and fields the global search looks in', () => {
    expect(fieldTags(field({ custom: false, track_history: true, searchable: true }), true)).toEqual([
      'Standard',
      'History',
      'Search',
    ]);
    // Name ищется всегда: метка не говорила бы ничего.
    expect(fieldTags(field({ system: true, searchable: true }), true)).toEqual(['System']);
  });

  it('marks external IDs', () => {
    expect(fieldTags(field({ custom: false, external_id: true }), true)).toEqual(['Standard', 'External ID']);
    expect(fieldTags(field({ external_id: true, searchable: true }), true)).toEqual(['Search', 'External ID']);
  });
});

describe('objectNameKind', () => {
  it('tells an auto number from a typed name', () => {
    expect(objectNameKind({ name_format: 'A-{0000}' })).toBe('Auto number A-{0000}');
    expect(objectNameKind({ name_format: null })).toBe('Text');
  });
});

describe('searchWords', () => {
  it('splits the search by any whitespace and drops the empty words', () => {
    expect(searchWords('  lookup   acc\tx ')).toEqual(['lookup', 'acc', 'x']);
    expect(searchWords('   ')).toEqual([]);
  });
});

describe('nextPanel', () => {
  it('keeps one panel: the one just opened', () => {
    expect(nextPanel(['a', 'b'], 'a')).toBe('b');
    expect(nextPanel(['b'], null)).toBe('b');
  });

  it('keeps the open panel while the grid still lists it and closes it when not', () => {
    expect(nextPanel(['a'], 'a')).toBe('a');
    expect(nextPanel([], 'a')).toBeNull();
    expect(nextPanel([], null)).toBeNull();
  });
});

describe('textMatcher', () => {
  it('finds a substring regardless of the case and of the stars at the edges', () => {
    const match = textMatcher(' *ACC* ');
    expect(match?.('Account')).toBe(true);
    expect(match?.('Contact')).toBe(false);
    expect(match?.(null)).toBe(false);
    expect(textMatcher('  ')).toBeNull();
    expect(textMatcher(undefined)).toBeNull();
  });
});

describe('distinctValues', () => {
  it('lists every value once, sorted, without the empty one', () => {
    const rows = [{ tags: ['System'] }, { tags: [] }, { tags: ['Standard', 'Not on the form'] }, { tags: ['', 'System'] }];
    expect(distinctValues(rows, (r) => r.tags)).toEqual(['Not on the form', 'Standard', 'System']);
  });
});


