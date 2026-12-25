// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ApiError } from '../api';
import { localDay } from '../lib/periods';
import { CurrenciesPage } from './CurrenciesPage';

const mocks = vi.hoisted(() => ({ currencies: vi.fn(), exchangeRates: vi.fn(), changeExchangeRates: vi.fn(), setCompanyCurrency: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const currency = (code: string, rate: string | null = null, active = true) => ({ code, label: code, active, rate, inverse_rate: null, date: rate && '2026-01-01' });
const rate = (date: string, value: string, inverse: string) => ({ currency: 'UAH', date, rate: value, inverse_rate: inverse, last_modified_by: 'Ann', last_modified_date: date });

beforeEach(() => {
  mocks.currencies.mockResolvedValue({ company: 'USD', currencies: [currency('USD'), currency('EUR', '1.0875'), currency('UAH'), currency('CHF', null, false)] });
  mocks.exchangeRates.mockResolvedValue({ rates: [rate('2026-01-01', '0.02150537634409', '46.5')], next: null });
  mocks.changeExchangeRates.mockResolvedValue({ results: [{ result: 'set' }] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const show = () => {
  const router = createMemoryRouter([{ path: '/currencies', element: <CurrenciesPage /> }, { path: '*', element: <p>Elsewhere</p> }], { initialEntries: ['/currencies'] });
  render(<RouterProvider router={router} />);
  return router;
};
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label);
const type = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const open = async () => {
  const router = show();
  fireEvent.click(await screen.findByRole('button', { name: 'Rates of UAH' }));
  await screen.findByText('46.5 UAH');
  return router;
};

it('shows the rates of today and offers no rates of the company currency', async () => {
  show();
  const table = await screen.findByRole('table', { name: 'Exchange rates today' });
  expect(within(table).getAllByRole('row').slice(1).map((r) => r.textContent)).toEqual(['EUR1 EUR = 1.0875 USD2026-01-01Rates of EUR', 'UAHNo rate yet–Rates of UAH']);
});

it('takes a rate from either side', async () => {
  await open();
  type('UAH for 1 USD', '41.5');
  expect(field('USD for 1 UAH').value).toBe('0.024096386');
  click('Save rate');
  await waitFor(() => expect(mocks.changeExchangeRates).toHaveBeenCalledWith('set', [{ currency: 'UAH', date: localDay(new Date()), inverse_rate: '41.5' }]));
  await screen.findByText(/is saved/);
  expect(field('UAH for 1 USD').value).toBe('');
  type('USD for 1 UAH', '0.025');
  type('From', '2026-01-01');
  expect(screen.getByText(/Replaces 1 UAH = 0.021505376 USD/)).toBeTruthy();
  click('Save rate');
  await waitFor(() => expect(mocks.changeExchangeRates).toHaveBeenLastCalledWith('set', [{ currency: 'UAH', date: '2026-01-01', rate: '0.025' }]));
});

it('keeps a wrong rate on the screen and says why', async () => {
  await open();
  type('UAH for 1 USD', '41,5');
  click('Save rate');
  expect(await screen.findByText(/“41,5” is not a rate/)).toBeTruthy();
  expect(mocks.changeExchangeRates).not.toHaveBeenCalled();
  mocks.changeExchangeRates.mockResolvedValue({ results: [{ error: { code: 'validation_failed', message: 'the currency "UAH" is inactive', field: 'currency' } }] });
  type('UAH for 1 USD', '41.5');
  click('Save rate');
  expect(await screen.findByText(/is inactive/)).toBeTruthy();
  expect(field('UAH for 1 USD').value).toBe('41.5');
});

it('does not lose a typed rate', async () => {
  const router = await open();
  type('UAH for 1 USD', '41.5');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Rates of EUR' }).disabled).toBe(true);
  void router.navigate('/elsewhere');
  await screen.findByText(/The rate is not saved/);
  click('Keep editing');
  expect(field('UAH for 1 USD').value).toBe('41.5');
  type('UAH for 1 USD', '');
  click('Rates of EUR');
  expect(await screen.findByRole('heading', { name: 'Rates of EUR' })).toBeTruthy();
});

it('asks before it deletes a rate', async () => {
  await open();
  click('Delete the rate from 2026-01-01…');
  expect(mocks.changeExchangeRates).not.toHaveBeenCalled();
  mocks.changeExchangeRates.mockResolvedValue({ results: [{ result: 'deleted' }] });
  click('Delete the rate from 2026-01-01');
  await waitFor(() => expect(mocks.changeExchangeRates).toHaveBeenCalledWith('delete', [{ currency: 'UAH', date: '2026-01-01' }]));
});

it('shows why the company currency cannot be changed', async () => {
  show();
  fireEvent.change(await screen.findByLabelText('Company currency'), { target: { value: 'EUR' } });
  mocks.setCompanyCurrency.mockRejectedValue(new ApiError(409, 'rates_exist', 'the exchange rates are given in USD', 'currency'));
  click('Save');
  expect(await screen.findByText(/are given in USD/)).toBeTruthy();
  expect(field('Company currency').value).toBe('EUR');
});

it('says which deals have no rate and offers their first day', async () => {
  mocks.exchangeRates.mockResolvedValue({ rates: [rate('2026-01-01', '0.02150537634409', '46.5')], next: null, early_deals: { count: 253, from: '2025-01-09' } });
  await open();
  expect(screen.getByText(/^253 deals close before the first rate of UAH, the earliest on 2025-01-09\./)).toBeTruthy();
  click('Enter a rate from 2025-01-09');
  expect(field('From').value).toBe('2025-01-09');
  expect(screen.queryByRole('button', { name: /^Enter a rate from/ })).toBeNull();
  // Все сделки с курсом — говорить не о чем.
  mocks.exchangeRates.mockResolvedValue({ rates: [rate('2025-01-09', '0.02150537634409', '46.5')], next: null, early_deals: { count: 0, from: null } });
  type('UAH for 1 USD', '46.5');
  click('Save rate');
  await waitFor(() => expect(screen.queryByText(/before the first rate/)).toBeNull());
});
