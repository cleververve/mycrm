import { describe, expect, it } from 'vitest';

import type { FieldMeta } from '../api';
import { fieldTags, fieldTypeLabel, nextPanel, objectNameKind, searchWords } from './setup';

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
