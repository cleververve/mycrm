import { describe, expect, it } from 'vitest';

import type { RecordData } from '../api';
import { continued, cutChanges, cutDraft, cutError, groupError, nextName, nextPeriod, newGroup, rebaseGroups, withoutGroup, type GroupDraft } from './quoteGroups';
import { draftError, lineDraft, linesRequest, newLine, rebase, withoutBadTerm, type LineDraft } from './quoteLines';

const group = (key: string, more: Partial<GroupDraft> = {}): GroupDraft => ({ key, id: key, name: key, start: '', end: '', cut: cutDraft(null), ...more });
const line = (key: string, more: Partial<LineDraft> = {}): LineDraft => ({ ...newLine(key, `E-${key}`, key), id: key, groupKey: 'G1', ...more });

describe('quote groups', () => {
  it('finds the next period of the same length', () => {
    expect(nextPeriod('2027-01-01', '2027-12-31')).toEqual({ start: '2028-01-01', end: '2028-12-31' });
    expect(nextPeriod('2027-02-01', '2027-02-28')).toEqual({ start: '2027-03-01', end: '2027-03-31' });
    expect(nextPeriod('2027-01-15', '2027-04-14')).toEqual({ start: '2027-04-15', end: '2027-07-14' });
    expect(nextPeriod('2027-01-01', '2027-01-10')).toEqual({ start: '2027-01-11', end: '2027-01-20' });
    expect([nextName('Year 1'), nextName('9'), nextName('Pilot')]).toEqual(['Year 2', '10', 'Pilot, next period']);
  });

  it('sends one kind of discount and only when it changed', () => {
    const loaded = cutDraft({ id: 'Q', discount_percent: 10 } as unknown as RecordData);
    expect(cutChanges({ ...loaded, value: '10' }, loaded)).toEqual({});
    expect(cutChanges({ kind: 'target_total', value: '900,5', split: 'Equally' }, loaded)).toEqual({ discount_percent: null, target_total: '900.5', discount_split: 'Equally' });
    expect(cutChanges({ ...loaded, value: '' }, loaded)).toEqual({ discount_percent: null });
    expect([cutError({ ...loaded, value: '101' }), cutError({ ...loaded, value: 'x' }), cutError(loaded)].map((e) => e === null)).toEqual([false, false, true]);
    expect(groupError(group('A', { start: '2027-02-01', end: '2027-01-01' }))).toBe('The last day is before the first');
    expect(newGroup('n', [group('Group 2'), group('B')]).name).toBe('Group 3');
  });

  it('continues a period with lines that follow the old ones', () => {
    const drafts = [
      line('A', { quantity: '5', discount: '10' }), line('B', { parentKey: 'A', componentId: 'C1', componentQuantity: '2' }),
      line('Fee'), line('Gone', { quantity: '0', amendment: true }), line('Other', { groupKey: null }),
    ];
    let n = 0;
    const lineOf = (key: string) => (key === 'A' ? ({ id: 'A', attributes: { color: 'red' } } as unknown as RecordData) : undefined);
    const next = continued(group('G1', { name: 'Year 1', start: '2027-01-01', end: '2027-12-31' }), drafts, () => `n${(n += 1)}`, lineOf, (d) => d.key === 'Fee');
    expect(next.group).toMatchObject({ key: 'n1', id: null, name: 'Year 2', start: '2028-01-01' });
    expect(next.lines.map((l) => [l.key, l.parentKey, l.groupKey, l.continues, l.quantity])).toEqual([['n2', null, 'n1', 'A', '5'], ['n3', 'n2', 'n1', 'B', '1']]);
    const request = linesRequest([...drafts, ...next.lines], drafts, false, { quote: {}, groups: [{ key: 'n1', id: null, values: { name: 'Year 2' } }], removedGroups: ['G9'] })!;
    expect(request.body.groups).toEqual([{ key: 'n1', name: 'Year 2' }]);
    expect(request.body.delete_groups).toEqual(['G9']);
    expect(request.body.lines).toEqual([
      expect.objectContaining({ key: 'n2', continues: 'A', group: 'n1', defaults: false, discount_percent: '10', attributes: { color: 'red' } }),
      expect.objectContaining({ parent: 'n2', continues: 'B', bundle_component_id: 'C1', component_quantity: '2' }),
    ]);
    expect(request.body.lines![1]).not.toHaveProperty('group');
    expect(withoutGroup(drafts, 'G1').map((l) => l.key)).toEqual(['Other']);
  });

  it('keeps changes of groups over what others saved', () => {
    const loaded = [group('A'), group('B'), group('C')];
    const mine = [group('A', { name: 'Mine' }), group('B', { start: '2027-01-01' }), { ...group('n1'), id: null, name: 'New' }];
    const fresh = [group('A', { name: 'Theirs', end: '2027-05-01' }), group('C'), group('D', { name: 'New' })];
    const sure = rebaseGroups(mine, loaded, fresh, false);
    expect(sure.groups.map((g) => [g.key, g.name, g.end])).toEqual([['A', 'Mine', '2027-05-01'], ['D', 'New', ''], ['n1', 'New', '']]);
    expect(sure.lost).toEqual(['B']);
    const unsure = rebaseGroups(mine, loaded, fresh, true);
    expect([unsure.groups.map((g) => g.key), [...unsure.saved]]).toEqual([['A', 'D'], [['n1', 'D']]]);
  });

  it('does not add a line of a period twice when the answer to Save was lost', () => {
    const starts = new Map([['G1', '2027-01-01']]);
    const added = { ...newLine('n', 'E', 'Seat'), groupKey: 'G1' };
    const saved = lineDraft({ id: 'L9', pricebook_entry_id: 'E', quantity: 1, quote_group_id: 'G1', start_date: '2027-01-01', end_date: '2027-12-31' } as unknown as RecordData, {});
    expect(rebase([added], [], [saved], true, new Map(), starts).drafts.map((l) => l.key)).toEqual(['L9']);
    expect(rebase([added], [], [{ ...saved, groupKey: null }], true, new Map(), starts).drafts).toHaveLength(2);
    // Своя дата у строки в группе без дат: это строка кого-то другого.
    expect(rebase([added], [], [saved], true).drafts).toHaveLength(2);
    // Дату набрали, а группа поставила свою: такой её посчитал предпросмотр.
    const typed = { ...added, start: '2026-05-05' };
    const line = { id: 'tmp', quantity: 1, start_date: '2027-01-01', end_date: '2027-12-31' } as unknown as RecordData;
    expect(rebase([typed], [], [{ ...saved, start: '2027-01-01' }], true, new Map([['n', line]])).drafts.map((l) => l.key)).toEqual(['L9']);
  });

  it('asks for no dates that the group gives, and never continues a line without an end', () => {
    const blank = { ...newLine('n', 'E', 'Seat'), termKind: 'end' as const };
    expect([draftError(blank), draftError(blank, true, true, true)]).toEqual(['Enter the first and the last day', null]);
    // Негодный срок, набранный до переноса в группу, не виден — и не уходит.
    expect([withoutBadTerm({ ...blank, termKind: 'periods', term: 'abc' }, undefined).term, withoutBadTerm({ ...blank, termKind: 'periods', term: '3' }, undefined).term]).toEqual(['', '3']);
    const drafts = [line('A'), line('B', { parentKey: 'A' })];
    const lineOf = (key: string) => ({ id: key, selling_model: key === 'B' ? 'Evergreen' : 'Term' }) as unknown as RecordData;
    const { lines } = continued(group('G1', { start: '2027-01-01', end: '2027-12-31' }), drafts, () => `n${Math.random()}`, lineOf, () => false);
    expect(lines.map((l) => l.continues)).toEqual(['A', null]);
  });
});
