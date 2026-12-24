import { expect, it } from 'vitest';

import type { ObjectDescribe } from '../api';
import { looksAccepted, notAcceptedText, wouldAccept } from './acceptance';

const status = (value: string, accepted: boolean) => ({ value, label: value, active: true, default: false, accepted });
const quote = { name: 'quote', fields: [{ name: 'status', picklist_values: [status('Draft', false), status('Accepted', true), status('Signed', true)] }] } as unknown as ObjectDescribe;
const draft = { status: 'Draft', is_primary: true, accepted_date: null };

it('knows which save accepts a quote', () => {
  expect(wouldAccept(quote, draft, { status: 'Accepted' })).toBe(true);
  expect(wouldAccept(quote, { ...draft, status: 'Accepted' }, { status: 'Signed' })).toBe(true);
  // Признак «основная» принимает и сам, если статус уже такой.
  expect(wouldAccept(quote, { ...draft, status: 'Signed', is_primary: false }, { is_primary: true })).toBe(true);
  expect(wouldAccept(quote, { ...draft, is_primary: false }, { status: 'Accepted', is_primary: true })).toBe(true);
  // Роль не видит, основная ли квота: лучше спросить.
  expect(wouldAccept(quote, { status: 'Draft' }, { status: 'Accepted' })).toBe(true);

  expect(wouldAccept(quote, { ...draft, is_primary: false }, { status: 'Accepted' })).toBe(false);
  expect(wouldAccept(quote, { ...draft, status: 'Accepted' }, { name: 'Q' })).toBe(false);
  expect(wouldAccept(quote, { ...draft, status: 'Accepted' }, { status: 'Draft' })).toBe(false);
  expect(wouldAccept(quote, { ...draft, status: 'Accepted', accepted_date: '2026-12-01' }, { status: 'Signed' })).toBe(false);
  expect(wouldAccept({ ...quote, name: 'other' }, draft, { status: 'Accepted' })).toBe(false);
});

it('tells a quote that only looks accepted', () => {
  expect(looksAccepted(quote, { ...draft, status: 'Accepted' })).toBe(true);
  expect(looksAccepted(quote, draft)).toBe(false);
  expect(looksAccepted(quote, { status: 'Accepted', accepted_date: '2026-12-01' })).toBe(false);
  // Поле закрыто ролью: принята ли она, не известно.
  expect(looksAccepted(quote, { status: 'Accepted' })).toBe(false);
  expect(looksAccepted({ ...quote, name: 'other' }, { ...draft, status: 'Accepted' })).toBe(false);
  expect(notAcceptedText({ is_primary: false })).toContain('not the primary quote');
  expect(notAcceptedText({ is_primary: true })).toContain('has lines');
});
