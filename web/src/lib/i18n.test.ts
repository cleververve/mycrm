import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';

import { known, language, list, rich, t, setTexts, type LanguageState } from './i18n';
import { parse, shape } from './textShape';

const state = (over: Partial<LanguageState>): LanguageState => ({ code: 'en', locale: null, direction: 'ltr', texts: {}, ...over });
afterEach(() => setTexts(state({})));

const RECORDS = '{count, plural, one {# record} other {# records}} of {object}';

describe('the texts of the interface', () => {
  it('are English until a dictionary is loaded', () => {
    expect(t('Save')).toBe('Save');
    expect(t(RECORDS, { count: 1, object: 'Account' })).toBe('1 record of Account');
    expect(t(RECORDS, { count: 0, object: 'Account' })).toBe('0 records of Account');
  });

  it('follow the plural rules of the language', () => {
    setTexts(state({ code: 'uk', locale: 'uk-UA' }), {
      [RECORDS]: '{object}: {count, plural, one {# запис} few {# записи} many {# записів} other {# запису}}',
    });
    const say = (count: number) => t(RECORDS, { count, object: 'X' });
    expect([1, 3, 5, 11, 21, 1.5].map(say)).toEqual(['X: 1 запис', 'X: 3 записи', 'X: 5 записів', 'X: 11 записів', 'X: 21 запис', 'X: 1,5 запису']);
  });

  it('take the words of the administrator first, and an empty one changes nothing', () => {
    setTexts(state({ code: 'uk', texts: { Save: 'Записати', Cancel: '' } }), { Save: 'Зберегти', Cancel: 'Скасувати' });
    expect([t('Save'), t('Cancel'), t('Delete'), known('Save'), known('My own name')]).toEqual(['Записати', 'Скасувати', 'Delete', 'Записати', 'My own name']);
  });

  it('tell the same English words apart by their context', () => {
    setTexts(state({ code: 'uk' }), { Open: 'Відкрито', 'verb|Open': 'Відкрити' });
    expect([t('Open'), t('Open', {}, 'verb'), t('Open', {}, 'unknown')]).toEqual(['Відкрито', 'Відкрити', 'Відкрито']);
  });

  it('keep what is put into them apart in a right-to-left language', () => {
    setTexts(state({ code: 'ar', direction: 'rtl' }), { 'Delete {name}?': 'حذف {name}؟' });
    expect(t('Delete {name}?', { name: 'Acme (US)' })).toBe('حذف \u2068Acme (US)\u2069؟');
    expect(language().direction).toBe('rtl');
  });

  it('carry elements, wherever the translation puts them', () => {
    setTexts(state({ code: 'uk' }), { 'Open <link>{name}</link> now': 'Зараз <link>{name}</link> відкрити' });
    const shown = rich('Open <link>{name}</link> now', { name: createElement('b', null, 'A'), link: (inside) => createElement('a', { href: '/x' }, inside) });
    expect(renderToStaticMarkup(shown)).toBe('Зараз <a href="/x"><b>A</b></a> відкрити');
  });

  it('show a broken translation as it is written', () => {
    setTexts(state({ code: 'uk' }), { 'Hello, {name}': 'Привіт, {name' });
    expect(t('Hello, {name}', { name: 'A' })).toBe('Привіт, {name');
  });

  it('join lists by the rules of the language', () => {
    setTexts(state({ code: 'uk', locale: 'uk-UA' }));
    expect(list(['a', 'b', 'c'])).toBe('a, b і c');
  });

  it('do not fall over a locale the browser does not know', () => {
    setTexts(state({ code: 'xx', locale: 'no such locale' }));
    expect(t('{count, plural, one {# day} other {# days}}', { count: 2 })).toBe('2 days');
  });
});

describe('the shape of a text', () => {
  it('names everything a translation has to keep', () => {
    expect(shape('<b>{a}</b> {n, plural, one {# {x}} other {#}}')).toEqual({ names: ['<b>', 'a', 'n', 'x'], plurals: [{ name: 'n', forms: ['one', 'other'] }] });
  });
  it.each(['{', '{a', '{n, plural, one {x}}', '<b>x', '</b>', 'a } b', '{n, number}'])('refuses %s', (source) => {
    expect(() => parse(source)).toThrow('cannot read');
  });
});
