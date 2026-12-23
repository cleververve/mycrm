import { describe, expect, it } from 'vitest';

import { ApiError, type RecordData } from '../api';
import { calculatedLines, describeChange, draftError, isTemporary, isUncertain, lineDraft, linesRequest, money, newLine, rebase, surprising, type LineDraft } from './quoteLines';

const record = (id: string, more: Partial<RecordData> = {}): RecordData => ({
  id, name: id, pricebook_entry_id: 'E1', quantity: 2, term: null, discount_percent: 5, discount_amount: null, ...more,
});
const names = { E1: { object: 'pricebook_entry', name: 'Seat' } };

describe('quote lines', () => {
  const loaded = [lineDraft(record('L1'), names), lineDraft(record('L2', { discount_percent: null, discount_amount: 3 }), names)];

  it('sends nothing when nothing changed', () => {
    expect(linesRequest(loaded, loaded, false)).toBeNull();
    // Вернули прежнее значение — правки нет.
    expect(linesRequest([{ ...loaded[0]!, quantity: ' 2 ' }, loaded[1]!], loaded, false)).toBeNull();
    expect(linesRequest(loaded, loaded, true)?.body).toEqual({ lines: [], delete: [], reprice: true });
  });

  it('sends only what changed, switching the kind of discount included', () => {
    const drafts = [{ ...loaded[0]!, discountKind: 'amount' as const, discount: '7,5' }, newLine('new-1', 'E2', 'Setup')];
    expect(linesRequest(drafts, loaded, false)).toEqual({
      body: {
        lines: [
          { id: 'L1', discount_percent: null, discount_amount: '7.5' },
          { pricebook_entry_id: 'E2', quantity: '1' },
        ],
        delete: ['L2'],
        reprice: false,
      },
      keys: ['L1', 'new-1'],
    });
  });

  it('clears a value by sending null', () => {
    expect(linesRequest([{ ...loaded[0]!, discount: '' }, loaded[1]!], loaded, false)?.body.lines).toEqual([
      { id: 'L1', discount_percent: null },
    ]);
  });

  it('names what is wrong with a typed value', () => {
    const wrong = (more: object) => draftError({ ...newLine('n', 'E1', 'Seat'), ...more });
    expect([{}, { quantity: '2,5' }, { quantity: '.5', term: '12', discount: '100' }, { discount: '101', discountKind: 'amount' }].map(wrong)).toEqual([null, null, null, null]);
    expect([{ quantity: ' ' }, { quantity: 'x' }, { quantity: '0' }, { quantity: '-1' }, { quantity: '0.001' }, { quantity: '10000000000' }, { term: '1201' }, { term: '1.5' }, { term: '0' }, { discount: '-5' }, { discount: '101' }].map(wrong)).not.toContain(null);
  });

  it('finds a new line by its place in the request', () => {
    const answer = { quote: null, lines: [record('L1'), record('X9')], pricing: {}, withdrawn: [], line_ids: ['L1', 'X9'] };
    const found = calculatedLines(answer, ['L1', 'new-1']);
    expect([found.get('L1')?.id, found.get('new-1')?.id]).toEqual(['L1', 'X9']);
  });

  it('tells a refusal of the data from a failure worth repeating', () => {
    const errors = [new TypeError('Failed to fetch'), new ApiError(502, 'http_error', '', null), new ApiError(409, 'conflict', '', null), new ApiError(400, 'validation_failed', '', null)];
    expect(errors.map(isTemporary)).toEqual([true, true, true, false]);
    expect(errors.map(isUncertain)).toEqual([true, true, false, false]);
  });

  it('puts the changes over lines that changed on the server', () => {
    const at = (id: string, fields: Partial<LineDraft> = {}): LineDraft => ({ ...newLine(id, 'E1', 'Seat'), id, term: '1', ...fields });
    const loaded = [at('L1'), at('L2'), at('L3'), at('L4')];
    const added = [{ ...newLine('new-1', 'E2', 'Setup'), quantity: '2,0' }, newLine('new-2', 'E2', 'Setup')];
    // Мои правки: L1 — количество, L2 удалена, L3 не тронута; L4 тем временем удалили на сервере.
    const drafts = [at('L1', { quantity: '5' }), at('L3'), at('L4', { quantity: '9' }), ...added];
    const fresh = [at('L1', { discount: '10' }), at('L2'), at('L3', { quantity: '7' }), at('L5', { entryId: 'E2', quantity: '2' })];
    const { drafts: next, lost } = rebase(drafts, loaded, fresh, true);
    expect(lost).toEqual(['Seat']);
    expect(next.map((l) => [l.key, l.quantity, l.discount])).toEqual([['L1', '5', '10'], ['L3', '7', ''], ['L5', '2', ''], ['new-2', '1', '']]);
    expect(linesRequest(next, fresh, false)?.body).toEqual({ lines: [{ id: 'L1', quantity: '5' }, { pricebook_entry_id: 'E2', quantity: '1' }], delete: ['L2'], reprice: false });
    // Прошлый Save точно не дошёл: такая же строка — чужая, и своя остаётся.
    expect(rebase(drafts, loaded, fresh, false).drafts.map((l) => l.key)).toEqual(['L1', 'L3', 'L5', 'new-1', 'new-2']);
  });

  it('takes the term from the number of periods or from the last day', () => {
    const line = lineDraft(record('L1', { start_date: '2027-01-01', term: 2, end_date: null, change_type: 'New' }), names);
    const sent = (draft: LineDraft) => linesRequest([draft], [line], false)?.body.lines;
    const byDay = { ...line, termKind: 'end' as const, end: '2027-04-10' };
    expect(sent(byDay)).toEqual([{ id: 'L1', term: null, end_date: '2027-04-10' }]);
    expect([byDay, { ...byDay, end: '' }, { ...byDay, start: '' }, { ...byDay, end: '2026-12-31' }].map((d) => draftError(d) === null)).toEqual([true, false, false, false]);
    // Набранное для другого вида срока не мешает.
    expect(draftError({ ...byDay, term: 'x' })).toBeNull();
    expect(sent({ ...line, end: '2027-04-10' })).toBeUndefined();
    const own = { ...byDay, start: '2027-01-15' };
    expect(rebase([own], [line], [line], false).drafts[0]?.start).toBe('2027-01-15');
    // Та же новая строка с другим первым днём — чужая.
    const added = { ...newLine('new-1', 'E1', 'Seat'), quantity: '2', start: '2027-05-01', discount: '5' };
    expect(['2027-06-01', '2027-05-01'].map((start) => ({ ...line, key: 'L9', id: 'L9', term: '1', start })).map((l) => rebase([added], [], [l], true).drafts.length)).toEqual([2, 1]);
    const fresh = lineDraft(record('L1', { start_date: '2027-02-01', term: 3, end_date: null, change_type: 'New' }), names);
    expect(rebase([byDay], [line], [fresh], false).drafts[0]).toMatchObject({ start: '2027-02-01', termKind: 'end', end: '2027-04-10' });
  });

  it('cancels a subscription with zero and leaves its last day alone', () => {
    const line = lineDraft(record('L1', { change_type: 'No change', start_date: '2027-03-01', end_date: '2027-12-31' }), names);
    expect([draftError({ ...line, quantity: '0' }), draftError({ ...line, quantity: '-1' }) === null]).toEqual([null, false]);
    expect(linesRequest([{ ...line, quantity: '0', start: '2027-04-01' }], [line], false)?.body.lines).toEqual([{ id: 'L1', quantity: '0', start_date: '2027-04-01' }]);
    expect(lineDraft(record('L1', { change_type: 'Changed renewal' }), names).amendment).toBe(false);
    // Вид строки скрыт от пользователя — его выдаёт сама ссылка на подписку.
    const hidden = [false, true].map((is_renewal) => lineDraft(record('L1', { subscription_id: 'S1', is_renewal }), names).amendment);
    expect(hidden).toEqual([true, false]);
  });

  it('tells what a line does to a subscription', () => {
    const line = record('L1', { change_type: 'Increase', prior_quantity: 9, prior_price: 900, total_price: -40 });
    expect([line, { ...line, prior_price: undefined }, record('L2', { change_type: 'New' }), undefined].map(describeChange)).toEqual(['Increase, was 9 × 900.00', 'Increase, was 9', '', '']);
    expect([line, { ...line, total_price: 40 }, { ...line, change_type: 'Decrease', total_price: 22 }, { ...line, change_type: 'Decrease' }].map(surprising)).toEqual([true, false, true, false]);
  });

  it('shows money with at least two decimals and nothing for no value', () => {
    expect([money(1234.5, 'EUR'), money('49.45'), money(0.333333), money(null)]).toEqual(['1,234.50 EUR', '49.45', '0.333333', '']);
  });
});
