// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MySettings } from './MySettings';

const mocks = vi.hoisted(() => ({ currencies: vi.fn(), setOwnCurrency: vi.fn(), changePassword: vi.fn(), languages: vi.fn(), setOwnLanguage: vi.fn() }));
const restart = vi.hoisted(() => vi.fn());
const updateMe = vi.hoisted(() => vi.fn());
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
vi.mock('../lib/languages', async (importOriginal) => ({ ...(await importOriginal<typeof import('../lib/languages')>()), restartInOwnLanguage: restart }));
vi.mock('../App', () => ({ useObjects: () => ({ updateMe }) }));

const currency = (code: string, active = true) => ({ code, label: code, active, rate: null, inverse_rate: null, date: null });
const speech = (code: string, name: string, active = true) => ({ code, name, locale: null, direction: 'ltr', active });
beforeEach(() => {
  restart.mockResolvedValue(true);
  mocks.languages.mockResolvedValue({ company: 'en', own: null, languages: [speech('en', 'English'), speech('uk', 'Українська'), speech('de', 'Deutsch', false)] });
  mocks.currencies.mockResolvedValue({ company: 'USD', own: 'CHF', currencies: [currency('USD'), currency('EUR'), currency('PLN', false), currency('CHF', false)] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const select = () => screen.getByLabelText<HTMLSelectElement>('My currency');
const pick = (value: string) => fireEvent.change(select(), { target: { value } });
const form = (name: string) => within(screen.getByRole('form', { name }));
const save = () => fireEvent.click(form('Currency').getByRole('button', { name: 'Save' }));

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
  expect(form('Currency').getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(false);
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

it('changes the own language and starts the page again in it', async () => {
  render(<MySettings />);
  const language = screen.getByLabelText<HTMLSelectElement>('My language');
  await waitFor(() => expect(language.disabled).toBe(false));
  expect([...language.options].map((o) => o.textContent)).toEqual(['The company language, English', 'English', 'Українська']);
  fireEvent.change(language, { target: { value: 'uk' } });
  fireEvent.click(form('Language').getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(restart).toHaveBeenCalledOnce());
  expect(mocks.setOwnLanguage).toHaveBeenCalledWith('uk');
});

it('says why the language was not saved and does not restart', async () => {
  mocks.setOwnLanguage.mockRejectedValue(new Error('the language "uk" is not active'));
  render(<MySettings />);
  const language = screen.getByLabelText<HTMLSelectElement>('My language');
  await waitFor(() => expect(language.disabled).toBe(false));
  fireEvent.change(language, { target: { value: 'uk' } });
  fireEvent.click(form('Language').getByRole('button', { name: 'Save' }));
  await screen.findByText(/is not active/);
  expect([language.value, restart.mock.calls.length]).toEqual(['uk', 0]);
});
