// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api';
import { SubscriptionChanges } from '../components/SubscriptionChanges';
import { today } from '../lib/subscriptions';
import { AccountSubscriptions } from './AccountSubscriptions';

const mocks = vi.hoisted(() => ({
  getRecord: vi.fn(),
  listRecords: vi.fn(),
  names: vi.fn(),
  quoteSubscriptions: vi.fn(),
  subscriptionChanges: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const row = (id: string, extra = {}) => ({ id, name: `SUB-${id}`, product_id: 'P1', quantity: 9, unit_price: 900, currency: 'EUR', billing_period: 'Year', selling_model: 'Term', start_date: '2027-01-01', end_date: '2027-12-31', ...extra });

function open(path = '/o/account/A1/subscriptions') {
  const router = createMemoryRouter(
    [
      { path: '/o/account/:id/subscriptions', element: <AccountSubscriptions /> },
      { path: '/o/quote/:id/lines', element: <p>the lines</p> },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}
const button = () => screen.getByRole('button', { name: /Create the quote/ }) as HTMLButtonElement;

beforeEach(() => {
  mocks.getRecord.mockResolvedValue({ id: 'A1', name: 'Acme' });
  mocks.listRecords.mockResolvedValue({ records: [row('1'), row('2', { selling_model: 'Evergreen', end_date: null })], total: 2 });
  mocks.names.mockResolvedValue({ P1: { object: 'product', name: 'Seat' } });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('subscriptions of an account', () => {
  it('makes a quote for the chosen ones and opens its lines', async () => {
    mocks.quoteSubscriptions.mockRejectedValueOnce(new ApiError(409, 'price_deleted', 'the price was deleted', null));
    mocks.quoteSubscriptions.mockResolvedValue({ id: 'Q1', opportunity_id: 'O1' });
    open();
    await screen.findByText('until cancelled');
    expect(button().disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Choose SUB-1'));
    fireEvent.click(button());
    await screen.findByText('the price was deleted');
    expect(mocks.quoteSubscriptions).toHaveBeenCalledWith({ subscriptions: ['1'], kind: 'change', start_date: today(), opportunity_id: null });
    fireEvent.click(button());
    await screen.findByText('the lines');
  });

  it('renews from the day after the end unless a day is given', async () => {
    mocks.quoteSubscriptions.mockResolvedValue({ id: 'Q1', opportunity_id: 'O1' });
    // Отмеченная по ссылке, которой в списке уже нет, в запрос не попадает.
    open('/o/account/A1/subscriptions?subscription=2&subscription=gone');
    await screen.findByRole('button', { name: 'Create the quote (1)' });
    fireEvent.change(screen.getByLabelText('What to do'), { target: { value: 'renew' } });
    fireEvent.click(button());
    await screen.findByText('the lines');
    expect(mocks.quoteSubscriptions).toHaveBeenCalledWith({ subscriptions: ['2'], kind: 'renew', start_date: null, opportunity_id: null });
  });

  it('shows the history without the prices that are hidden from the user', async () => {
    mocks.subscriptionChanges.mockResolvedValue([
      { version: 2, changed_on: '2027-08-08', quantity: '10.00', unit_price: null, period_total: null, amount: null, quote_id: 'Q2', quote: 'Q-2' },
      { version: 1, changed_on: '2027-01-01', quantity: '9.00', unit_price: '900', period_total: '8100.00', amount: '8100.00', quote_id: null, quote: null },
    ]);
    const router = createMemoryRouter([{ path: '/', element: <SubscriptionChanges id="1" currency="EUR" /> }]);
    render(<RouterProvider router={router} />);
    const rows = (await screen.findAllByRole('row')).slice(1).map((r) => [...r.querySelectorAll('td')].map((cell) => cell.textContent));
    expect(rows).toEqual([['2027-08-08', 'Q-2', '10', '', '', ''], ['2027-01-01', '', '9', '900.00', '8,100.00', '8,100.00 EUR']]);
  });

  it('knows today by the clock of the user', () => {
    expect(today(new Date(2027, 0, 5, 23, 59))).toBe('2027-01-05');
  });
});
