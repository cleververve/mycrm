// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { ApiError, type CurrentUser } from '../api';
import { Login } from './Login';

const mocks = vi.hoisted(() => ({ login: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const ANN = { id: 'U1', name: 'Ann Lee', username: 'ann', is_admin: false } as CurrentUser;
const onSignedIn = vi.fn();
const input = (label: string) => screen.getByLabelText<HTMLInputElement>(label);
const button = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Sign in' });
const signIn = (username: string, password: string) => {
  fireEvent.change(input('Username'), { target: { value: username } });
  fireEvent.change(input('Password'), { target: { value: password } });
  fireEvent.click(button());
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('signs in with what was typed, once', async () => {
  let answer: (me: CurrentUser) => void = () => {};
  mocks.login.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  render(<Login onSignedIn={onSignedIn} />);
  signIn('ann', ' secret ');
  // Пробел мог быть частью пароля.
  expect(mocks.login).toHaveBeenCalledWith('ann', ' secret ');
  expect(button().disabled).toBe(true);
  fireEvent.click(button());
  expect(onSignedIn).not.toHaveBeenCalled();
  answer(ANN);
  await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(ANN));
  expect(mocks.login).toHaveBeenCalledOnce();
});

it('a refused password is typed again, the name is not', async () => {
  mocks.login.mockRejectedValueOnce(new ApiError(401, 'invalid_credentials', 'Wrong username or password', null)).mockResolvedValue(ANN);
  render(<Login onSignedIn={onSignedIn} />);
  signIn('ann', 'wrong');
  expect((await screen.findByRole('alert')).textContent).toContain('Wrong username or password');
  expect([input('Username').value, input('Password').value, button().disabled]).toEqual(['ann', '', false]);
  signIn('ann', 'right');
  expect(screen.queryByRole('alert')).toBeNull();
  await waitFor(() => expect(onSignedIn).toHaveBeenCalledWith(ANN));
});

it('a session that has ended asks for the password of the same user over the page', () => {
  render(<Login onSignedIn={onSignedIn} expired={ANN} />);
  expect(screen.getByRole('dialog', { name: 'Sign in again' }).textContent).toContain('Sign in as ann');
  expect(input('Username').value).toBe('ann');
  expect(document.activeElement).toBe(input('Password'));
});
