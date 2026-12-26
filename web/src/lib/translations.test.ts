import { describe, expect, it } from 'vitest';

import type { TranslationItem } from '../api';
import { changesFromCsv, itemsToCsv } from './translations';

const item = (part: string, more: Partial<TranslationItem> = {}): TranslationItem => ({
  kind: 'interface', owner: '', part, source: part, place: '', text: null, shipped: null, outdated: false, ...more,
});

describe('a file of translations', () => {
  const known = [item('Save', { shipped: 'Gem' }), item('=1+1', { text: '-x' }), item('Two\nlines'), item('Name', { kind: 'field', owner: 'account.name', part: 'label' })];

  it('changes nothing when it comes back untouched', () => {
    expect(changesFromCsv(itemsToCsv(known), known)).toEqual({ changes: [], unknown: 0, outdated: 0 });
  });

  it('gives only what is translated anew', () => {
    const file = itemsToCsv([{ ...known[0]!, text: 'Bevar' }, { ...known[2]!, text: 'To\r\nlinjer' }, { ...known[3]!, text: '' }]);
    expect(changesFromCsv(file, known).changes).toEqual([
      { kind: 'interface', owner: '', part: 'Save', text: 'Bevar' },
      { kind: 'interface', owner: '', part: 'Two\nlines', text: 'To\r\nlinjer' },
    ]);
  });

  it('skips a text that CRM does not have and one that has changed since', () => {
    const file = itemsToCsv([item('Gone', { text: 'Væk' }), { ...known[0]!, source: 'Store', text: 'Gem nu' }]);
    expect(changesFromCsv(file, known)).toEqual({ changes: [], unknown: 1, outdated: 1 });
  });

  it('says which column is missing', () => {
    expect(() => changesFromCsv('kind,owner,part\nfield,a,b\n', known)).toThrow('no column “translation”');
  });
});
