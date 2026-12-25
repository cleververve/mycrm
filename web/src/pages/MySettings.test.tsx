// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MySettings } from './MySettings';

const mocks = vi.hoisted(() => ({ currencies: vi.fn(), setOwnCurrency: vi.fn(), changePassword: vi.fn() }));
const updateMe = vi.hoisted(() => vi.fn());
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
vi.mock('../App', () => ({ useObjects: () => ({ updateMe }) }));

const currency = (code: string, active = true) => ({ code, label: code, active, rate: null, inverse_rate: null, date: null });
beforeEach(() => {
  mocks.currencies.mockResolvedValue({ company: 'USD', own: 'CHF', currencies: [currency('USD'), currency('EUR'), currency('PLN', false), currency('CHF', false)] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const select = () => screen.getByLabelText<HTMLSelectElement>('My currency');
const pick = (value: string) => fireEvent.change(select(), { target: { value } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

it('saves the own currency and passes the new user on', async () => {
  render(<MySettings />);
  await waitFor(() => expect(select().disabled).toBe(false));
  // Своя остаётся в списке, даже неактивная; прочие неактивные — нет.
  expect([...select().options].map((o) => o.textContent)).toEqual(['The company currency, USD', 'USD', 'EUR', 'CHF']);
  mocks.setOwnCurrency.mockResolvedValue({ id: 'u', currency: null });
  pick('');
  save();
  await screen.findByText('Saved.');
  expect(mocks.setOwnCurrency).toHaveBeenCalledWith(null);
  expect(updateMe).toHaveBeenCalledWith({ id: 'u', currency: null });
  // Прежнюю можно выбрать снова.
  pick('EUR');
  expect(screen.queryByText('Saved.')).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(false);
});

it('says why the currency was not saved', async () => {
  render(<MySettings />);
  await waitFor(() => expect(select().disabled).toBe(false));
  mocks.setOwnCurrency.mockRejectedValue(new Error('the currency "EUR" is inactive'));
  pick('EUR');
  save();
  await screen.findByText(/is inactive/);
  expect([select().value, updateMe.mock.calls.length]).toEqual(['EUR', 0]);
});
