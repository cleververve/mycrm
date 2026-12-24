import { describe, expect, it } from 'vitest';

import type { RecordData } from '../api';
import { editedLine, isOpen, orderTree, shownLine, type LineDraft } from './orders';

const line = (extra: Record<string, unknown> = {}) => ({ id: 'L1', name: 'OL-1', quantity: 10, fulfilled_quantity: 0, status: 'Not started', ...extra }) as unknown as RecordData;

describe('the edit of an order line', () => {
  it('keeps the status and the quantity in agreement', () => {
    const from = line();
    let draft: LineDraft | null = editedLine(from, {}, { fulfilled_quantity: '6' });
    expect(shownLine(from, draft ?? undefined)).toEqual({ status: 'In progress', fulfilled: '6' });
    draft = editedLine(from, draft!, { status: 'Waiting' });
    expect(draft).toEqual({ status: 'Waiting', fulfilled_quantity: '6' });
    draft = editedLine(from, draft!, { status: 'Completed' });
    expect(draft).toEqual({ status: 'Completed' });
    expect(shownLine(from, draft!)).toEqual({ status: 'Completed', fulfilled: '10' });
    draft = editedLine(from, draft!, { fulfilled_quantity: '10' });
    expect(draft).toEqual({ fulfilled_quantity: '10' });
    expect(shownLine(from, draft!).status).toBe('Completed');
    // Вернули как было — сохранять нечего.
    expect(editedLine(from, draft!, { fulfilled_quantity: '0' })).toBeNull();
    expect(editedLine(from, { status: 'Completed' }, { status: 'Not started' })).toBeNull();
  });

  it('starts a completed line again from nothing', () => {
    const whole = line({ fulfilled_quantity: 10, status: 'Completed' });
    expect(shownLine(whole, { status: 'In progress' })).toEqual({ status: 'In progress', fulfilled: '0' });
    expect(shownLine(whole, { status: 'Cancelled' })).toEqual({ status: 'Cancelled', fulfilled: '10' });
    expect(shownLine(whole, { fulfilled_quantity: '0' }).status).toBe('Not started');
    expect(shownLine(whole, { fulfilled_quantity: '4' }).status).toBe('In progress');
  });

  it('counts only the work that is left', () => {
    expect([line(), line({ quantity: 0 }), line({ status: 'Completed' }), line({ status: 'Cancelled' })].map(isOpen)).toEqual([true, false, false, false]);
  });
});

it('puts the parts of a bundle under it', () => {
  const tree = orderTree([line({ id: 'P', parent_line_id: 'B' }), line({ id: 'X', parent_line_id: 'gone' }), line({ id: 'B' })]);
  expect(tree.map(({ line: l, depth }) => `${l.id}${depth}`)).toEqual(['X0', 'B0', 'P1']);
});
