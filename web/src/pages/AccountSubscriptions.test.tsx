// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type ListQuery } from '../api';
import { SubscriptionChanges } from '../components/SubscriptionChanges';
import { laterText, today, unavailable } from '../lib/subscriptions';
import { AccountSubscriptions } from './AccountSubscriptions';

const mocks = vi.hoisted(() => ({
  getRecord: vi.fn(),
  listRecords: vi.fn(),
  names: vi.fn(),
  quoteSubscriptions: vi.fn(),
  subscriptionChanges: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const row = (id: string, extra = {}) => ({ id, name: `SUB-${id}`, product_id: 'P1', quantity: 9, unit_price: 900, currency: 'EUR', billing_period: 'Year', selling_model: 'Term', start_date: '2027-01-01', end_date: '2099-12-31', ...extra });

/** Действующие подписки и те, что продлевают другую. */
function list(rows: unknown[], renewals: unknown[] = [], total = rows.length) {
  mocks.listRecords.mockImplementation(async (_: string, query: ListQuery) => {
    const fields = query.filter!.conditions.map((c) => c.field);
    if (fields.includes('renewed_from_id')) return { records: renewals, total: renewals.length };
    // `in` сервер для Id не знает.
    const one = query.filter!.conditions.find((c) => c.field === 'id' && c.op === 'eq');
    if (one) return { records: [row(String(one.value))], total: 1 };
    if (fields.includes('id')) throw new ApiError(400, 'invalid_filter', 'unknown operator', null);
    return { records: rows, total };
  });
}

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
  list([row('1'), row('2', { selling_model: 'Evergreen', end_date: null })]);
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
    expect(mocks.quoteSubscriptions).toHaveBeenCalledWith({ subscriptions: ['1'], kind: 'change', start_date: null, opportunity_id: null });
    fireEvent.click(button());
    await screen.findByText('the lines');
  });

  it('does not start another deal when the typed one is not chosen', async () => {
    mocks.quoteSubscriptions.mockResolvedValue({ id: 'Q1', opportunity_id: 'O1' });
    open('/o/account/A1/subscriptions?subscription=1');
    fireEvent.change(await screen.findByLabelText('Opportunity'), { target: { value: 'Renewal 2027' } });
    fireEvent.click(button());
    await screen.findByText(/Opportunity: Choose a record/);
    expect(mocks.quoteSubscriptions).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Opportunity'), { target: { value: '' } });
    fireEvent.click(button());
    await screen.findByText('the lines');
  });

  it('keeps the typed day and offers only what the action allows', async () => {
    mocks.quoteSubscriptions.mockResolvedValue({ id: 'Q1', opportunity_id: 'O1' });
    list([row('1'), row('2', { selling_model: 'Evergreen', end_date: null }), row('3', { end_date: '2020-12-31' }), row('4')], [row('5', { renewed_from_id: '4' })]);
    // Отмеченная по ссылке, которой в списке уже нет, в запрос не попадает.
    open('/o/account/A1/subscriptions?subscription=2&subscription=gone');
    await screen.findByRole('button', { name: 'Create the quote (1)' });
    screen.getByText('Ended: renew it instead');
    fireEvent.change(screen.getByLabelText('First day'), { target: { value: '2100-02-01' } });
    fireEvent.change(screen.getByLabelText('What to do'), { target: { value: 'renew' } });
    // Бессрочной продление не нужно, а продлённую второй раз не примут.
    screen.getByText('Has no end and needs no renewal');
    screen.getByText('Already renewed');
    expect(button().disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Choose all'));
    fireEvent.click(button());
    await screen.findByText('the lines');
    expect(mocks.quoteSubscriptions).toHaveBeenCalledWith({ subscriptions: ['1', '3'], kind: 'renew', start_date: '2100-02-01', opportunity_id: null });
  });

  it('hides what is over and finds the linked one beyond the list', async () => {
    list([row('1'), row('3', { end_date: '2020-12-31' })], [row('5', { renewed_from_id: '3' })], 300);
    open('/o/account/A1/subscriptions?subscription=old');
    await screen.findByRole('button', { name: 'Create the quote (1)' });
    expect((screen.getByLabelText('Choose SUB-old') as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByText('SUB-3')).toBeNull();
    screen.getByText('Showing the latest 2 of 300.');
  });

  it('asks nothing of a role that cannot see the renewals', async () => {
    const read = mocks.listRecords.getMockImplementation()!;
    mocks.listRecords.mockImplementation(async (object: string, query: ListQuery) => {
      if (query.filter!.conditions.some((c) => c.field === 'renewed_from_id')) throw new ApiError(400, 'invalid_filter', 'hidden', null);
      return read(object, query);
    });
    open();
    await screen.findByText('SUB-1');
    expect(unavailable(row('1') as never, 'renew', new Set(), '2027-01-01')).toBeNull();
  });

  it('groups the digits of the quantity', async () => {
    list([row('1', { quantity: 1200 })]);
    open();
    expect((await screen.findByText('SUB-1')).closest('tr')!.textContent).toContain('Seat1,200900.00 EUR');
  });

  it('shows the history without the prices that are hidden from the user', async () => {
    mocks.subscriptionChanges.mockResolvedValue([
      { version: 2, changed_on: '2027-08-08', quantity: '1200.50', unit_price: null, period_total: null, amount: null, quote_id: 'Q2', quote: 'Q-2' },
      { version: 1, changed_on: '2027-01-01', quantity: '9.00', unit_price: '900', period_total: '8100.00', amount: '8100.00', quote_id: null, quote: null },
    ]);
    const router = createMemoryRouter([{ path: '/', element: <SubscriptionChanges id="1" currency="EUR" /> }]);
    render(<RouterProvider router={router} />);
    const rows = (await screen.findAllByRole('row')).slice(1).map((r) => [...r.querySelectorAll('td')].map((cell) => cell.textContent));
    expect(rows).toEqual([['8/8/2027', 'Q-2', '1,200.5', '', '', ''], ['1/1/2027', '', '9', '900.00', '8,100.00', '8,100.00 EUR']]);
  });

  it('names the accepted change that has not started yet', () => {
    const later = (extra = {}) => laterText(row('1', { status: 'Active', changed_on: '2027-03-01', quantity: 7, quantity_today: 1200, unit_price_today: 900, ...extra }) as never, '2027-02-28');
    expect(later()).toBe('Quantity: 1,200 today, 7 from 3/1/2027.');
    expect(later({ unit_price: 800.5 })).toBe('Quantity: 1,200 today, 7 from 3/1/2027. Net price: 900.00 today, 800.50 from 3/1/2027.');
    expect(later({ status: 'Cancelled', quantity: 0, unit_price: 800 })).toBe('Quantity: 1,200 today, 0 from 3/1/2027.');
    // Ещё не началась: цены сегодня нет.
    expect(later({ quantity_today: 0, unit_price_today: null })).toBe('Quantity: 0 today, 7 from 3/1/2027.');
    // Уже вступило, ничего не изменило или скрыто от пользователя.
    expect(later({ changed_on: '2027-02-28' })).toBeNull();
    expect(later({ quantity_today: 7 })).toBeNull();
    expect(later({ quantity: undefined })).toBeNull();
    expect(later({ quantity_today: undefined })).toBeNull();
  });

  it('knows today by the clock of the user', () => {
    expect(today(new Date(2027, 0, 5, 23, 59))).toBe('2027-01-05');
  });
});
