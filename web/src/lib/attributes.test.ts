import { describe, expect, it } from 'vitest';

import type { ProductAttribute } from '../api';
import { attributeChanges, attributeDraft, attributeOverrides, attributesText, rebaseAttributes, sameAttribute, settingsOf } from './attributes';
import { calculatedLines, linesRequest, newLine } from './quoteLines';

describe('attribute values of a line', () => {
  it('compares numbers by value and text as it is', () => {
    expect(sameAttribute('2,50', 2.5)).toBe(true);
    expect(sameAttribute('1.10', '1.1')).toBe(false);
    expect(sameAttribute('007', '7')).toBe(false);
    expect(sameAttribute('', undefined)).toBe(true);
    expect(sameAttribute('0', '')).toBe(false);
    expect(sameAttribute('Red', 'red')).toBe(false);
  });

  it('sends what changed; a cleared value is null', () => {
    const loaded = attributeDraft({ ram: '32', seats: 5, rush: true });
    expect(loaded).toEqual({ ram: '32', seats: 5, rush: 'true' });
    expect(attributeChanges({ ...loaded, seats: '5.0', ram: '' }, loaded)).toEqual({ ram: null });
    expect(attributeChanges(loaded, loaded)).toEqual({});
    expect(attributeChanges({ v: '1.10' }, { v: '1.1' })).toEqual({ v: '1.10' });
  });

  it('sends a cleared default of a new line', () => {
    const draft = { ...newLine('new-1', 'E1', 'Seat'), attributes: { ram: '' } };
    expect(linesRequest([draft], [], false)?.body.lines).toEqual([{ pricebook_entry_id: 'E1', quantity: '1', attributes: { ram: null } }]);
    expect(calculatedLines({ quote: null, lines: [], pricing: {}, withdrawn: [] }, ['new-1']).size).toBe(0);
  });

  it('puts the changes of the user over fresh values', () => {
    expect(rebaseAttributes({ ram: '64', color: 'Red' }, { ram: '16', color: 'Red' }, { ram: '32', color: 'Blue' })).toEqual({ ram: '64', color: 'Blue' });
    expect(rebaseAttributes({ v: '1.10' }, { v: '1.1' }, { v: '1.1' })).toEqual({ v: '1.10' });
  });

  it('writes values and exceptions as text', () => {
    expect(attributesText({ ram: '32', rush: false })).toBe('ram: 32; rush: false');
    expect(attributesText({ ram: { default: '16' }, color: { hidden: true } })).toBe('ram; color');
    expect(attributesText(null)).toBe('');
  });
});

describe('exceptions of a product', () => {
  const own = { values: ['16', '32'], default: '16', required: true, read_only: false, hidden: false };
  const ram: ProductAttribute = { code: 'ram', label: 'RAM', type: 'List', ...own, class: own };

  it('names only what differs from the class', () => {
    expect(attributeOverrides([ram], { ram: settingsOf(ram) })).toEqual({});
    expect(attributeOverrides([ram], { ram: { ...own, values: ['32'], default: '', required: false } })).toEqual({
      ram: { values: ['32'], default: null, required: false },
    });
  });
});
