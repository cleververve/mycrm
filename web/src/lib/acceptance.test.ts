import { expect, it } from 'vitest';

import type { ObjectDescribe } from '../api';
import { alsoAccepts, daysText, isExpired, looksAccepted, notAcceptedText, startsText, startText, wouldAccept } from './acceptance';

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

it('says when the subscriptions start', () => {
  const text = (date: unknown) => startText(date, '2027-02-10');
  expect(text(undefined)).toBe('');
  expect([text(null), text(''), text('2027-02-10')].every((t) => / starts today\.$/.test(t))).toBe(true);
  expect(text('2027-03-01')).toMatch(/starts on 3\/1\/2027\.$/);
  expect(text('2027-01-31')).toMatch(/1\/31\/2027, which is in the past: it is invoiced from that day\.$/);
  expect(startsText(['2027-03-01'], '2027-02-10')).toBe(text('2027-03-01'));
  expect(startsText(['2027-03-01', null, undefined], '2027-02-10')).toBe('');
  expect(startsText(['2027-01-31', '2027-03-01', '2027-02-09'], '2027-02-10')).toMatch(/of 2 of them is in the past/);
});

it('tells an expired quote until it is accepted', () => {
  const today = '2027-02-10';
  const expired = (more: object) => isExpired(quote, { ...draft, valid_until: '2027-02-09', ...more }, today);
  expect(expired({})).toBe(true);
  // Последний день — ещё не просрочена.
  expect([today, '2027-02-11', '', null, undefined].map((valid_until) => expired({ valid_until }))).toEqual([false, false, false, false, false]);
  expect([{ accepted_date: '2027-02-10' }, { accepted_date: undefined }, { status: 'Rejected' }].map(expired)).toEqual([false, false, false]);
  expect(isExpired({ ...quote, name: 'other' }, { ...draft, valid_until: '2027-02-09' }, today)).toBe(false);
});

it('names the expired offers in the question', () => {
  const text = (...days: unknown[]) => daysText(days.map((valid_until) => ({ valid_until })), '2027-02-10');
  expect(text('2027-02-09')).toMatch(/^ The offer was valid until 2\/9\/2027 and has expired/);
  expect([text('2027-02-10'), text(null), text(undefined), text(null, '2027-02-10')]).toEqual(['', '', '', '']);
  expect(text('2027-02-09', null)).toMatch(/^ 1 of them has expired/);
  expect(text('2027-02-09', '2020-01-01', '2027-02-10')).toMatch(/^ 2 of them have expired/);
  // Вместе с тем, когда начнутся подписки.
  expect(alsoAccepts([{ valid_until: '2027-02-09', effective_date: '2027-01-31' }], '2027-02-10')).toMatch(/also accepts a quote.*has expired.*1\/31\/2027, which is in the past/);
});
