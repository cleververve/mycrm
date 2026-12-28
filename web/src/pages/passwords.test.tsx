// @vitest-environment jsdom
// Пароль: свой (`ChangePassword`) и чужой, который задаёт администратор (`SetUserPassword`).
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api';
import { ChangePassword } from './ChangePassword';
import { SetUserPassword } from './SetUserPassword';

const mocks = vi.hoisted(() => ({ changePassword: vi.fn(), setUserPassword: vi.fn(), getRecord: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const input = (label: string) => screen.getByLabelText<HTMLInputElement>(label);
const values = (...labels: string[]) => labels.map((label) => input(label).value);
const type = (typed: Record<string, string>) => {
  for (const [label, value] of Object.entries(typed)) fireEvent.change(input(label), { target: { value } });
};
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
/** Ответ сервера, которого ждут. */
const pending = (mock: typeof mocks.changePassword) => {
  let answer: () => void = () => {};
  mock.mockImplementation(() => new Promise<void>((resolve) => (answer = resolve)));
  return () => answer();
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('own password', () => {
  const OWN = { 'Current password': 'old secret', 'New password': 'new secret', 'Repeat new password': 'new secret' };
  const change = () => fireEvent.click(button('Change password'));

  it('is changed once, and nothing typed stays on the page', async () => {
    const answer = pending(mocks.changePassword);
    render(<ChangePassword />);
    type(OWN);
    change();
    expect(button('Change password').disabled).toBe(true);
    change();
    answer();
    expect((await screen.findByRole('status')).textContent).toBe('Password changed. Your other sessions were signed out.');
    expect(mocks.changePassword.mock.calls).toEqual([['old secret', 'new secret']]);
    expect(values(...Object.keys(OWN))).toEqual(['', '', '']);
    expect(button('Change password').disabled).toBe(false);
  });

  it('is not sent short or mistyped', () => {
    render(<ChangePassword />);
    type({ ...OWN, 'New password': '1234567', 'Repeat new password': '1234567' });
    change();
    expect(input('New password').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('Use at least 8 characters')).toBeTruthy();
    type({ 'New password': 'new secret' });
    expect(screen.queryByText('Use at least 8 characters')).toBeNull();
    change();
    expect(input('Repeat new password').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('The passwords do not match')).toBeTruthy();
    expect(mocks.changePassword).not.toHaveBeenCalled();
  });

  it('a refusal is shown at its field and keeps what was typed', async () => {
    mocks.changePassword.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'Wrong current password', 'current_password'));
    mocks.changePassword.mockRejectedValueOnce(new Error('no network'));
    render(<ChangePassword />);
    type(OWN);
    change();
    expect((await screen.findByText('Wrong current password')).className).toBe('field-error');
    expect(input('Current password').getAttribute('aria-invalid')).toBe('true');
    expect(values(...Object.keys(OWN))).toEqual(Object.values(OWN));
    change();
    expect((await screen.findByRole('alert')).textContent).toContain('no network');
    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('password of a user', () => {
  const TYPED = { 'New password': 'new secret', 'Repeat new password': 'new secret' };
  const set = () => fireEvent.click(button('Set password'));
  const open = () =>
    render(<RouterProvider router={createMemoryRouter([{ path: '/o/app_user/:id/password', element: <SetUserPassword /> }], { initialEntries: ['/o/app_user/U7/password'] })} />);

  it('is set once for the user of the page', async () => {
    mocks.getRecord.mockResolvedValue({ id: 'U7', name: 'Bob Ray' });
    const answer = pending(mocks.setUserPassword);
    open();
    await screen.findByRole('link', { name: 'Bob Ray' });
    type(TYPED);
    set();
    expect(button('Set password').disabled).toBe(true);
    set();
    answer();
    expect((await screen.findByRole('status')).textContent).toBe('Password set. Bob Ray has to sign in again with it.');
    expect(mocks.setUserPassword.mock.calls).toEqual([['U7', 'new secret']]);
    expect(values(...Object.keys(TYPED))).toEqual(['', '']);
  });

  it('is not sent mistyped, and a refusal is shown at the field', async () => {
    mocks.getRecord.mockResolvedValue({ id: 'U7', name: 'Bob Ray' });
    mocks.setUserPassword.mockRejectedValue(new ApiError(400, 'validation_failed', 'The password is too common', 'password'));
    open();
    await screen.findByRole('link', { name: 'Bob Ray' });
    type({ ...TYPED, 'Repeat new password': 'new secreT' });
    set();
    expect(screen.getByText('The passwords do not match')).toBeTruthy();
    expect(mocks.setUserPassword).not.toHaveBeenCalled();
    type(TYPED);
    set();
    expect((await screen.findByText('The password is too common')).className).toBe('field-error');
    expect(values(...Object.keys(TYPED))).toEqual(Object.values(TYPED));
  });

  it('is not asked for a user who cannot be read', async () => {
    mocks.getRecord.mockRejectedValue(new ApiError(404, 'not_found', 'Record not found', null));
    open();
    expect((await screen.findByRole('alert')).textContent).toContain('Record not found');
    expect(screen.queryByLabelText('New password')).toBeNull();
  });
});
