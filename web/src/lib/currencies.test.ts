import { describe, expect, it } from 'vitest';

import { otherSide, parseRate, shortRate } from './currencies';

describe('exchange rates', () => {
  it('are shown with eight digits that matter', () => {
    expect(['0.02150537634409', '46.5', '1234567890', '0.0000612'].map(shortRate)).toEqual(['0.021505376', '46.5', '1234567900', '0.0000612']);
  });

  it('are read only as plain numbers above zero', () => {
    expect([' 1.0875 ', '46', '1,087', '0', '0.00', '-1', '1e3', ''].map(parseRate)).toEqual(['1.0875', '46', null, null, null, null, null, null]);
  });

  it('have the other side', () => {
    expect(['46.5', '0.5', 'x'].map(otherSide)).toEqual(['0.021505376', '2', '']);
  });
});
