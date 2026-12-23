import { describe, expect, it } from 'vitest';

import { ApiError, type RecordData } from '../api';
import { calculatedLines, draftError, isTemporary, isUncertain, lineDraft, linesRequest, money, newLine, rebase, type LineDraft } from './quoteLines';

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
    const at = (id: string, fields: Partial<LineDraft> = {}): LineDraft => ({ key: id, id, entryId: 'E1', entryName: 'Seat', quantity: '1', term: '1', discount: '', discountKind: 'percent', ...fields });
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

  it('shows money with at least two decimals and nothing for no value', () => {
    expect([money(1234.5, 'EUR'), money('49.45'), money(0.333333), money(null)]).toEqual(['1,234.50 EUR', '49.45', '0.333333', '']);
  });
});
