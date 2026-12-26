// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';

import { language, msg, setTexts } from './i18n';
import { requestLanguage, restartInOwnLanguage, standardTitle, startLanguage } from './languages';

const state = (code: string, texts = {}) => ({ code, locale: null, direction: code === 'ar' ? ('rtl' as const) : ('ltr' as const), texts });
const answers = (body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: body ? 200 : 500 })));

afterEach(() => {
  setTexts(state('en'));
  localStorage.clear();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('asks the server for names in the language of the user, but not on the pages of setup', () => {
  setTexts(state('eo', { Details: 'Detaloj' }));
  expect(['/o/account', '/', '/my-settings', '/setupx'].map(requestLanguage)).toEqual(['eo', 'eo', 'eo', 'eo']);
  expect(['/setup', '/setup/account', '/home/setup', '/languages/eo', '/custom-labels', '/apps/1'].map(requestLanguage)).toEqual(Array(6).fill(null));
  expect(standardTitle(msg('Details'))).toBe('Detaloj');
  // Форму сохранят с этим названием.
  window.history.replaceState(null, '', '/setup/account/form');
  expect(standardTitle(msg('Details'))).toBe('Details');
  setTexts(state('en'));
  expect(requestLanguage('/o/account')).toBeNull();
});

it('starts in the language of the server and remembers it for the time the server is silent', async () => {
  answers(state('ar', { Save: 'حفظ' }));
  await startLanguage();
  expect([language().code, document.documentElement.lang, document.documentElement.dir]).toEqual(['ar', 'ar', 'rtl']);
  answers(null);
  setTexts(state('en'));
  await startLanguage();
  expect(language().code).toBe('ar');
});

it('starts again only when the language or its texts are different', async () => {
  const reload = vi.fn();
  setTexts(state('eo', { Save: 'Konservi' }));
  answers(state('eo', { Save: 'Konservi' }));
  expect(await restartInOwnLanguage(reload)).toBe(false);
  answers(state('eo', { Save: 'Gardi' }));
  expect(await restartInOwnLanguage(reload)).toBe(true);
  answers(null);
  expect(await restartInOwnLanguage(reload)).toBe(false);
  expect(reload).toHaveBeenCalledOnce();
});
