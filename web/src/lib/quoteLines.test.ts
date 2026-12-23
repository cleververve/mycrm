import { describe, expect, it } from 'vitest';

import { ApiError, type RecordData } from '../api';
import { calculatedLines, draftError, isTemporary, isUncertain, lineDraft, linesChanged, linesRequest, money, newLine } from './quoteLines';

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

  it('notices that the lines were saved by somebody', () => {
    const answer = (date: string) => ({ quote: null, lines: [record('L1', { last_modified_date: date })], pricing: {}, withdrawn: [] });
    expect([linesChanged(answer('a'), answer('a')), linesChanged(answer('a'), answer('b'))]).toEqual([false, true]);
  });

  it('shows money with at least two decimals and nothing for no value', () => {
    expect([money(1234.5, 'EUR'), money('49.45'), money(0.333333), money(null)]).toEqual(['1,234.50 EUR', '49.45', '0.333333', '']);
  });
});
