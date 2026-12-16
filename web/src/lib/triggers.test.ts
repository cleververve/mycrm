import { describe, expect, it } from 'vitest';

import {
  errorLine,
  eventsFor,
  isChanged,
  newTrigger,
  parseValues,
  recordNames,
  shownValue,
  suggest,
  templateFor,
  triggerMoment,
  withScope,
} from './triggers';

const vocabulary = {
  fields: [
    { name: 'phone', label: 'Phone' },
    { name: 'name', label: 'Name' },
  ],
  objects: [{ name: 'contact', label: 'Contact' }],
};
const labels = (before: string) => suggest(before, vocabulary)?.options.map((o) => o.label) ?? null;

describe('triggers', () => {
  it('describes when a trigger runs', () => {
    expect(triggerMoment({ timing: 'before', events: ['update', 'insert'] })).toBe('Before insert, update');
    expect(triggerMoment({ timing: 'after', events: ['undelete'] })).toBe('After undelete');
    expect(eventsFor('before')).toEqual(['insert', 'update', 'delete']);
    expect(eventsFor('after')).toContain('undelete');
  });

  it('notices changes', () => {
    const saved = { ...newTrigger(), label: 'T' };
    expect(isChanged(newTrigger(), null)).toBe(false);
    expect(isChanged({ ...saved, label: ' T ' }, saved)).toBe(false);
    expect(isChanged({ ...saved, events: ['update', 'insert'] }, saved)).toBe(false);
    for (const change of [
      { label: 'U' },
      { active: false },
      { timing: 'after' as const },
      { events: ['insert' as const] },
      { order: 1 },
      { scope: 'batch' as const },
      { source: '' },
    ]) {
      expect(isChanged({ ...saved, ...change }, saved)).toBe(true);
    }
  });

  it('reads the values of a test', () => {
    expect(parseValues('  ')).toEqual({});
    expect(parseValues('{"phone": null}')).toEqual({ phone: null });
    for (const text of ['{phone: 1}', '[1]', 'null', '5']) {
      expect(() => parseValues(text)).toThrow('must be a JSON object');
    }
    expect([null, 'x', 5, ['a']].map(shownValue)).toEqual(['—', 'x', '5', '["a"]']);
  });

  it('finds the line of an error', () => {
    expect(errorLine('line 12: Unexpected token')).toBe(12);
    expect(errorLine('the name is taken on line 3: x')).toBe(null);
  });

  it('suggests what fits the place', () => {
    expect(labels('record.')).toEqual(['phone', 'name']);
    expect(labels('if (old!.ph')).toEqual(['phone', 'name']);
    expect(labels('old?.')).toEqual(['phone', 'name']);
    expect(suggest('x = record.ph', vocabulary)?.typed).toBe('ph');
    expect(labels("changed('")).toEqual(['phone', 'name']);
    expect(labels("db.query('co")).toEqual(['contact']);
    expect(labels('db.')).toContain('query');
    expect(labels('user.')).toContain('role');
    expect(labels('user.')).toContain('roles');
    expect(labels('re')).toContain('record');
    expect(labels('if (cha')).toContain('changed');
  });

  it('starts a batch trigger with an example over records', () => {
    const batch = withScope(newTrigger(), 'batch');
    expect(batch.scope).toBe('batch');
    expect(batch.source).toBe(templateFor('batch'));
    expect(batch.source).toContain('records.forEach((r) =>');
    expect(withScope(batch, 'record').source).toBe(newTrigger().source);
    // Свой код при смене вида остаётся.
    expect(withScope({ ...newTrigger(), source: 'record.name = 1;' }, 'batch').source).toBe('record.name = 1;');
  });

  it('suggests what a batch trigger has', () => {
    const batch = (before: string) => suggest(before, { ...vocabulary, scope: 'batch' })?.options.map((o) => o.label) ?? null;
    expect(batch('re')).toContain('records');
    expect(batch('re')).not.toContain('record');
    expect(labels('re')).not.toContain('records');
    expect(suggest('fa', { ...vocabulary, scope: 'batch' })?.options.find((o) => o.label === 'fail')?.detail).toBe(
      '(record, message, field?)',
    );
    expect(batch('records[0].')).toEqual(['phone', 'name']);
    expect(batch('old[r.id!].')).toEqual(['phone', 'name']);
    expect(batch("changed(r, 'p")).toEqual(['phone', 'name']);
    expect(batch('record.')).toBe(null);
    expect(labels("changed(r, '")).toBe(null);
  });

  it('suggests fields for names bound to records', () => {
    const batch = (before: string, earlier = '') =>
      suggest(before, { ...vocabulary, scope: 'batch' }, earlier)?.options.map((o) => o.label) ?? null;
    expect(batch('records.forEach((r) => r.')).toEqual(['phone', 'name']);
    expect(batch('records.map(rec => rec.na')).toEqual(['phone', 'name']);
    expect(batch('  r.', 'for (const r of records) {\n')).toEqual(['phone', 'name']);
    expect(batch('  x?.', 'records.filter((x) => x.phone)\n.forEach(function (y) {\n')).toEqual(['phone', 'name']);
    expect(batch('  y.', 'records.filter((x) => x.phone)\n.forEach(function (y) {\n')).toBe(null);
    expect(batch('  r.')).toBe(null);
    expect(batch('r.', 'for (const r of other) {\n')).toBe(null);
    expect(recordNames('records.forEach(function (f) {}); records.map(async function named(g) {})')).toEqual(['f', 'g']);
    expect(recordNames('records.some(async (a) => a); for (let b of records) {}')).toEqual(['a', 'b']);
  });

  it('stays silent elsewhere', () => {
    for (const before of ['', 'contact.', 'contact.na', "fail('re", "'it\\'s re", '// re', 'x.record.', 'myrecord.']) {
      expect(labels(before), before).toBe(null);
    }
  });
});
