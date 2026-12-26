// @vitest-environment jsdom
// Панель «API tokens» карточки пользователя (docs/program-access.md): токен виден один раз, отзыв спрашивает в самой странице,
// фокус не теряется. Сервер подменён на уровне модуля `../api`.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type ApiToken } from '../api';
import { EXPIRY_OPTIONS, expiryLabel } from '../lib/apiTokens';
import { ApiTokens } from './ApiTokens';

const mocks = vi.hoisted(() => ({ listTokens: vi.fn(), createToken: vi.fn(), revokeToken: vi.fn() }));

vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const SYSTEM = '005000000000000SYS';
vi.mock('../App', () => ({ useObjects: () => ({ objects: [], me: { id: '005000000000001AAA', is_admin: true, system_user_id: SYSTEM }, reload: () => {} }) }));

const USER = '005000000000002AAA';
const MADE_UP = `mcrm_${'0'.repeat(60)}beef`;

const row = (name: string, more: Partial<ApiToken> = {}): ApiToken => ({
  id: `id-of-${name}`,
  name,
  hint: 'c0de',
  expires_at: '2990-01-01T00:00:00Z',
  last_used_at: null,
  created_at: '2026-12-26T08:00:00Z',
  created_by: null,
  ...more,
});

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const nameInput = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Name' });
const names = () => screen.queryAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[0]!.textContent);

async function open(tokens: ApiToken[], isActive = true, user = USER) {
  mocks.listTokens.mockResolvedValue(tokens);
  render(<ApiTokens userId={user} isActive={isActive} />);
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
}

function create(name: string, expires?: string) {
  fireEvent.change(nameInput(), { target: { value: name } });
  if (expires !== undefined) fireEvent.change(screen.getByRole('combobox', { name: 'Expires' }), { target: { value: expires } });
  fireEvent.click(button('Create token'));
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ApiTokens', () => {
  it('lists the tokens with their hint, end and last use', async () => {
    await open([
      row('Nightly', { hint: 'a1b2', last_used_at: '2026-12-20T10:00:00Z' }),
      row('Old', { expires_at: '2020-01-02T00:00:00Z' }),
      row('Forever', { expires_at: null, last_used_at: '2026-12-21T10:00:00Z' }),
    ]);
    const cells = screen.getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell').slice(0, 4).map((c) => c.textContent));
    expect(cells[0]!.slice(0, 2)).toEqual(['Nightly', '…a1b2']);
    expect(cells[0]![2]).toContain('2990');
    expect(cells[0]![3]).toContain('2026');
    expect(cells[1]![2]).toMatch(/^Expired .*2020/);
    expect(cells[1]![3]).toBe('Never');
    expect(cells[2]![2]).toBe('Never');
    expect(mocks.listTokens).toHaveBeenCalledWith(USER, expect.any(AbortSignal));
  });

  it('shows a new token once, with a way to copy it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }));
    await open([row('Nightly')]);
    mocks.createToken.mockResolvedValue({ ...row('Flowman', { hint: 'beef' }), token: MADE_UP });
    create('  Flowman ');
    const shown = await screen.findByRole('group', { name: 'Token “Flowman” is created' });
    // Год — срок по умолчанию.
    expect(mocks.createToken).toHaveBeenCalledWith(USER, 'Flowman', 365);
    expect(within(shown).getByText(MADE_UP)).toBeTruthy();
    expect(within(shown).getByText(/will not be shown again/)).toBeTruthy();
    expect(document.activeElement?.textContent).toBe('Token “Flowman” is created');
    expect(names()).toEqual(['Flowman', 'Nightly']);
    // Второй токен убрал бы первый с экрана нескопированным.
    expect(screen.queryByRole('form', { name: 'New API token' })).toBeNull();

    fireEvent.click(button('Copy token'));
    expect(await screen.findByText('Copied.')).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith(MADE_UP);

    fireEvent.click(button('I have copied it'));
    expect(screen.queryByText(MADE_UP)).toBeNull();
    expect(document.activeElement).toBe(nameInput());
    expect(nameInput().value).toBe('');
    expect(names()).toEqual(['Flowman', 'Nightly']);
  });

  it('offers 30, 90 and 365 days or no end', async () => {
    await open([]);
    expect(screen.getByText('No programs sign in as this user.')).toBeTruthy();
    expect(EXPIRY_OPTIONS.map((o) => o.label)).toEqual(['30 days', '90 days', '365 days', 'Never']);
    mocks.createToken.mockResolvedValue({ ...row('A'), token: MADE_UP });
    create('A', '30');
    await waitFor(() => expect(mocks.createToken).toHaveBeenLastCalledWith(USER, 'A', 30));
    await screen.findByText(MADE_UP);
    fireEvent.click(button('I have copied it'));
    expect(screen.queryByText(/until you revoke it/)).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Expires' }), { target: { value: '' } });
    expect(screen.getByText(/until you revoke it/)).toBeTruthy();
    create('B');
    await waitFor(() => expect(mocks.createToken).toHaveBeenLastCalledWith(USER, 'B', null));
  });

  it('asks before it revokes a token', async () => {
    await open([row('Nightly'), row('Flowman')]);
    mocks.revokeToken.mockResolvedValue(undefined);
    fireEvent.click(button('Revoke Flowman'));
    const question = screen.getByRole('group', { name: 'Revoke Flowman?' });
    expect(within(question).getByText('Programs that use it will stop working at once.')).toBeTruthy();
    const cancel = within(question).getByRole('button', { name: 'Cancel' });
    expect(document.activeElement).toBe(cancel);
    // Enter всё ещё держат с кнопки Revoke: вопрос от этого не закрывается.
    expect(fireEvent.keyDown(cancel, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(cancel, { key: 'Enter' })).toBe(true);
    fireEvent.click(within(question).getByRole('button', { name: 'Cancel' }));
    expect(document.activeElement).toBe(button('Revoke Flowman'));
    expect(mocks.revokeToken).not.toHaveBeenCalled();

    fireEvent.click(button('Revoke Flowman'));
    fireEvent.click(button('Revoke token'));
    expect(await screen.findByText('The token “Flowman” is revoked.')).toBeTruthy();
    expect(mocks.revokeToken).toHaveBeenCalledWith(USER, 'id-of-Flowman');
    expect(names()).toEqual(['Nightly']);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'API tokens' }));
  });

  it('hides a new token when it is revoked', async () => {
    await open([]);
    mocks.createToken.mockResolvedValue({ ...row('Flowman'), token: MADE_UP });
    mocks.revokeToken.mockResolvedValue(undefined);
    create('Flowman');
    await screen.findByText(MADE_UP);
    fireEvent.click(button('Revoke Flowman'));
    fireEvent.click(button('Revoke token'));
    await waitFor(() => expect(screen.queryByText(MADE_UP)).toBeNull());
  });

  it('treats a token revoked elsewhere as revoked, and keeps one that could not be revoked', async () => {
    await open([row('Nightly'), row('Flowman')]);
    mocks.revokeToken.mockRejectedValueOnce(new ApiError(503, 'busy', 'try later', null));
    fireEvent.click(button('Revoke Flowman'));
    fireEvent.click(button('Revoke token'));
    expect((await screen.findByRole('alert')).textContent).toBe('try later');
    expect(names()).toEqual(['Nightly', 'Flowman']);
    await waitFor(() => expect(mocks.listTokens).toHaveBeenCalledTimes(2));

    mocks.revokeToken.mockRejectedValueOnce(new ApiError(404, 'not_found', 'gone', null));
    fireEvent.click(button('Revoke token'));
    await waitFor(() => expect(names()).toEqual(['Nightly']));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('puts the refusal of the name at the name, and other refusals above the list', async () => {
    await open([row('Nightly')]);
    mocks.createToken.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'bad name', 'name'));
    create('x');
    expect((await screen.findByRole('alert')).id).toBe(nameInput().getAttribute('aria-describedby'));
    expect(nameInput().getAttribute('aria-invalid')).toBe('true');
    fireEvent.change(nameInput(), { target: { value: 'y' } });
    expect(screen.queryByRole('alert')).toBeNull();

    mocks.createToken.mockRejectedValueOnce(new ApiError(400, 'too_many_tokens', 'at most 20', null));
    fireEvent.click(button('Create token'));
    expect((await screen.findByRole('alert')).className).toBe('error-banner');
    expect(nameInput().value).toBe('y');
    // Отказ ничего не создал: перечитывать нечего.
    expect(mocks.listTokens).toHaveBeenCalledTimes(1);
  });

  it('does not offer tokens for a user who cannot use them, but lets revoke the old ones', async () => {
    await open([row('Nightly')], false);
    expect(screen.queryByRole('button', { name: 'Create token' })).toBeNull();
    expect(screen.getByText(/^This user is not active/)).toBeTruthy();
    expect(button('Revoke Nightly')).toBeTruthy();
    cleanup();
    await open([], true, SYSTEM);
    expect(screen.queryByRole('button', { name: 'Create token' })).toBeNull();
    expect(screen.getByText('The system user cannot have API tokens.')).toBeTruthy();
  });

  it('knows when a token has expired', () => {
    const end = { expires_at: '2026-12-26T08:00:00Z' };
    expect(expiryLabel(end, Date.parse(end.expires_at) - 1)).not.toContain('Expired');
    expect(expiryLabel(end, Date.parse(end.expires_at))).toContain('Expired');
  });
});
