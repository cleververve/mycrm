import { describe, expect, it } from 'vitest';

import { errorLine, eventsFor, isChanged, newTrigger, parseValues, shownValue, suggest, triggerMoment } from './triggers';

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
    expect(labels('re')).toContain('record');
    expect(labels('if (cha')).toContain('changed');
  });

  it('stays silent elsewhere', () => {
    for (const before of ['', 'contact.', 'contact.na', "fail('re", "'it\\'s re", '// re', 'x.record.', 'myrecord.']) {
      expect(labels(before), before).toBe(null);
    }
  });
});
