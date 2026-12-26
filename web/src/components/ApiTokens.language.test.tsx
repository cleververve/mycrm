// @vitest-environment jsdom
// Панель «API tokens» на языке пользователя (docs/translations.md): своим файлом, потому что словарь нужен до загрузки модулей.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import ukrainian from '../../../locale/uk/interface.json';
import type { ApiToken } from '../api';

const mocks = vi.hoisted(() => ({ listTokens: vi.fn(), createToken: vi.fn(), revokeToken: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
vi.mock('../App', () => ({ useObjects: () => ({ objects: [], me: { id: '1', is_admin: true, system_user_id: 'SYSTEM' }, reload: () => {} }) }));

const token = (name: string, expires_at: string | null, last_used_at: string | null): ApiToken => ({
  id: name, name, hint: '0000', expires_at, last_used_at, created_at: '2026-12-26T08:00:00Z', created_by: null,
});
const TOKENS = [token('7', '2990-03-05T12:00:00Z', '2026-12-20T10:00:00Z'), token('8', '2020-03-05T12:00:00Z', null), token('9', null, null)];

let ApiTokens: typeof import('./ApiTokens').ApiTokens;
beforeAll(async () => {
  const { setTexts } = await import('../lib/i18n');
  setTexts({ code: 'uk', locale: 'uk-UA', direction: 'ltr', texts: {} }, ukrainian);
  ({ ApiTokens } = await import('./ApiTokens'));
});
beforeEach(() => {
  cleanup();
  mocks.listTokens.mockResolvedValue(TOKENS);
});
afterAll(() => vi.unstubAllGlobals());

/** Всё, что человек видит или слышит, кроме самого токена. */
function said(): string {
  const spoken = [...document.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label'));
  const texts = [...document.querySelectorAll('body *')].filter((e) => e.tagName !== 'PRE').flatMap((e) => [...e.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent));
  return [...spoken, ...texts].join('\n');
}
const english = () => said().replaceAll('API', '').match(/[A-Za-z]{2,}/g) ?? [];

it('speaks the language of the user in every state', async () => {
  render(<ApiTokens userId="2" isActive />);
  expect(english(), 'while it loads').toEqual([]);
  await screen.findByRole('table');
  expect(english()).toEqual([]);
  // «Never» — два разных слова: срок и последнее использование.
  const cells = screen.getAllByRole('row').slice(1).map((row) => [...row.querySelectorAll('td')].slice(2, 4).map((cell) => cell.textContent!));
  expect(cells[0]![0]).toMatch(/^5 бер\. 2990/);
  expect(cells[0]![1]).toMatch(/^20 груд\. 2026/);
  expect(cells[1]![0]).toMatch(/^Закінчився 5 бер\. 2020/);
  expect(cells[2]).toEqual(['Безстроково', 'Жодного разу']);
  expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['30 днів', '90 днів', '365 днів', 'Безстроково']);

  fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Відкликати 7' }));
  expect(screen.getByRole('group', { name: 'Відкликати 7?' })).toBeTruthy();
  expect(english()).toEqual([]);
  mocks.revokeToken.mockResolvedValue(undefined);
  fireEvent.click(screen.getByRole('button', { name: 'Відкликати токен' }));
  await screen.findByText('Токен «7» відкликано.');

  mocks.createToken.mockResolvedValue({ ...token('5', null, null), token: 'mcrm_made_up' });
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '5' } });
  fireEvent.click(screen.getByRole('button', { name: 'Створити токен' }));
  await screen.findByText('Токен «5» створено');
  vi.stubGlobal('navigator', { clipboard: { writeText: () => Promise.resolve() } });
  fireEvent.click(screen.getByRole('button', { name: 'Копіювати токен' }));
  await screen.findByText('Скопійовано.');
  vi.stubGlobal('navigator', { clipboard: undefined });
  fireEvent.click(screen.getByRole('button', { name: 'Копіювати токен' }));
  await screen.findByText(/^Не вдалося скопіювати/);
  expect(english()).toEqual([]);
});

it.each([['2', false], ['SYSTEM', true]])('says in it why there are no tokens: %s', async (user, isActive) => {
  mocks.listTokens.mockResolvedValue([]);
  render(<ApiTokens userId={user} isActive={isActive} />);
  await screen.findByText('Жодна програма не входить від імені цього користувача.');
  expect(english()).toEqual([]);
});
