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
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const row = (id: string, extra = {}) => ({ id, name: `SUB-${id}`, product_id: 'P1', quantity: 9, unit_price: 900, currency: 'EUR', billing_period: 'Year', selling_model: 'Term', start_date: '2027-01-01', end_date: '2099-12-31', ...extra });

/** Действующие подписки, те, что продлевают другую, и отменённые вперёд. */
function list(rows: unknown[], renewals: unknown[] = [], total = rows.length, leaving: unknown[] = []) {
  mocks.listRecords.mockImplementation(async (_: string, query: ListQuery) => {
    const fields = query.filter!.conditions.map((c) => c.field);
    if (fields.includes('renewed_from_id')) return { records: renewals, total: renewals.length };
    if (fields.includes('cancelled_on')) return { records: leaving, total: leaving.length };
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

  it('shows the cancelled one until its day and offers nothing to do with it', async () => {
    const gone = (id: string, extra = {}) => row(id, { status: 'Cancelled', cancelled_on: '2099-06-01', quantity: 0, quantity_today: 9, ...extra });
    list([row('1')], [], 1, [gone('2'), gone('3', { start_date: '2099-06-01' }), gone('4', { selling_model: 'Evergreen', end_date: null })]);
    open();
    await screen.findByText('SUB-2');
    const asked = mocks.listRecords.mock.calls.map((call) => (call[1] as ListQuery).filter!.conditions).find((all) => all.some((c) => c.field === 'cancelled_on'));
    expect(asked).toEqual([
      { field: 'account_id', op: 'eq', value: 'A1' },
      { field: 'status', op: 'eq', value: 'Cancelled' },
      { field: 'cancelled_on', op: 'gt', value: today() },
    ]);
    const cells = [...screen.getByText('SUB-2').closest('tr')!.cells].map((cell) => cell.textContent);
    expect([cells[1], cells[3], cells[6]]).toEqual(['SUB-2Cancelled from 6/1/2099', '09 today', '5/31/2099']);
    expect(screen.getByText('SUB-4').closest('tr')!.cells[6]!.textContent).toBe('5/31/2099');
    // Отменена с первого же дня — не начнётся.
    expect(screen.queryByText('SUB-3')).toBeNull();
    for (const kind of ['change', 'renew', 'cancel']) {
      fireEvent.change(screen.getByLabelText('What to do'), { target: { value: kind } });
      expect((screen.getByLabelText('Choose SUB-2') as HTMLInputElement).disabled).toBe(true);
    }
    fireEvent.click(screen.getByLabelText('Choose all'));
    screen.getByRole('button', { name: 'Create the quote (1)' });
  });

  it('has no quote to make when all of them are cancelled', async () => {
    list([], [], 0, [row('2', { status: 'Cancelled', cancelled_on: '2099-06-01' })]);
    open();
    await screen.findByText('SUB-2');
    expect(screen.queryByText('Make a quote for the chosen ones')).toBeNull();
    expect(screen.queryByText(/No active subscriptions/)).toBeNull();
  });

  it('tells a failure from a hidden field', async () => {
    const read = mocks.listRecords.getMockImplementation()!;
    const fail = (error: ApiError) =>
      mocks.listRecords.mockImplementation(async (object: string, query: ListQuery) => {
        if (query.filter!.conditions.some((c) => c.field === 'cancelled_on')) throw error;
        return read(object, query);
      });
    for (const error of [new ApiError(503, 'unavailable', 'the database is busy', null), new ApiError(400, 'invalid_filter', 'a wrong operator', null)]) {
      fail(error);
      open();
      await screen.findByText(new RegExp(error.message));
      cleanup();
    }
    fail(new ApiError(400, 'unknown_field', 'hidden', null));
    open();
    await screen.findByText('SUB-1');
  });

  it('asks nothing of a role that cannot see the renewals', async () => {
    const read = mocks.listRecords.getMockImplementation()!;
    mocks.listRecords.mockImplementation(async (object: string, query: ListQuery) => {
      if (query.filter!.conditions.some((c) => c.field === 'renewed_from_id')) throw new ApiError(400, 'unknown_field', 'hidden', null);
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
    const changes = [
      { version: 2, changed_on: '2027-08-08', quantity: '1200.50', unit_price: null, period_total: null, amount: null, quote_id: 'Q2', quote: 'Q-2' },
      { version: 1, changed_on: '2027-01-01', quantity: '9.00', unit_price: '900', period_total: '8100.00', amount: '8100.00', quote_id: null, quote: null },
    ];
    const router = createMemoryRouter([{ path: '/', element: <SubscriptionChanges changes={changes} error={null} currency="EUR" /> }]);
    render(<RouterProvider router={router} />);
    const rows = (await screen.findAllByRole('row')).slice(1).map((r) => [...r.querySelectorAll('td')].map((cell) => cell.textContent));
    expect(rows).toEqual([['8/8/2027', 'Q-2', '1,200.5', '', '', ''], ['1/1/2027', '', '9', '900.00', '8,100.00', '8,100.00 EUR']]);
  });

  it('says in the row what is in effect today, unless it is hidden', async () => {
    list([
      row('1', { quantity: 7, quantity_today: 1200, unit_price_today: 900 }),
      row('2', { quantity_today: 9, unit_price_today: 1000 }),
      row('3', { quantity_today: 9, unit_price_today: 900 }),
      row('4'),
      row('5', { quantity: undefined, quantity_today: 9, unit_price_today: null }),
    ]);
    open();
    const cells = (name: string) => [3, 4].map((n) => screen.getByText(name).closest('tr')!.cells[n]!.textContent);
    await screen.findByText('SUB-1');
    expect(cells('SUB-1')).toEqual(['71,200 today', '900.00 EUR per year']);
    expect(cells('SUB-2')).toEqual(['9', '900.00 EUR per year1,000.00 EUR today']);
    for (const name of ['SUB-3', 'SUB-4']) expect(cells(name)).toEqual(['9', '900.00 EUR per year']);
    expect(cells('SUB-5')).toEqual(['', '900.00 EUR per year']);
  });

  describe('what will change', () => {
    /** История: «день, количество, цена», по порядку версий; ответ сервера — последнее первым. */
    const history = (...versions: [string, number | null, number | null][]) =>
      versions.map(([changed_on, quantity, price], n) => ({
        version: n + 1, changed_on, quantity: quantity === null ? null : quantity.toFixed(2), unit_price: price === null ? null : price.toFixed(6),
        period_total: null, amount: null, quote_id: null, quote: null,
      })).reverse();
    const later = (changes: ReturnType<typeof history>, extra = {}) =>
      laterText({ id: '1', quantity_today: 9, unit_price_today: 900, currency: 'EUR', end_date: null, cancelled_on: null, ...extra } as never, changes, '2027-02-01');
    const sold: [string, number, number] = ['2027-01-01', 9, 900];

    it('gives each value the day it changes on', () => {
      expect(later(history(sold, ['2027-03-01', 7, 900], ['2027-04-01', 7, 800]))).toBe('Quantity: 9 today, 7 from 3/1/2027. Net price: 900.00 today, 800.00 from 4/1/2027.');
      expect(later(history(sold, ['2027-03-01', 7, 900], ['2027-04-01', 12, 900]))).toBe('Quantity: 9 today, 7 from 3/1/2027, 12 from 4/1/2027.');
      // Вернулось к прежнему: сегодняшнее равно последнему, а изменения есть.
      expect(later(history(sold, ['2027-03-01', 7, 900], ['2027-04-01', 9, 900]))).toBe('Quantity: 9 today, 7 from 3/1/2027, 9 from 4/1/2027.');
      // Из двух изменений одного дня верно последнее; сегодняшнее уже вступило.
      expect(later(history(['2027-01-01', 5, 900], ['2027-02-01', 9, 900], ['2027-03-01', 7, 900], ['2027-03-01', 8, 900]))).toBe('Quantity: 9 today, 8 from 3/1/2027.');
    });

    it('tells when it starts, ends and is cancelled', () => {
      const waiting = { quantity_today: 0, unit_price_today: null };
      expect(later(history(['2027-03-01', 9, 900], ['2027-04-01', 12, 800]), waiting)).toBe('Quantity: 0 today, 9 from 3/1/2027, 12 from 4/1/2027. Net price: 900.00 from 3/1/2027, 800.00 from 4/1/2027.');
      expect(later(history(['2027-03-01', 9, 900]), { ...waiting, end_date: '2027-12-31' })).toBe('Quantity: 0 today, 9 from 3/1/2027, 0 from 1/1/2028.');
      // После отмены срок уже ничего не меняет, а цены нет.
      expect(later(history(sold, ['2027-03-01', 0, 850]), { cancelled_on: '2027-03-01', end_date: '2027-12-31' })).toBe('Quantity: 9 today, 0 from 3/1/2027.');
      expect(later(history(sold, ['2027-03-01', 0, 900]), { cancelled_on: undefined, end_date: '2027-12-31' })).toBe('Quantity: 9 today, 0 from 3/1/2027.');
      // Одна дата конца видна и в своём поле.
      expect(later(history(sold), { end_date: '2027-12-31' })).toBeNull();
      expect(later(history(sold), { end_date: '2027-01-31', quantity_today: 0, unit_price_today: null })).toBeNull();
    });

    it('counts what it does not list', () => {
      const months = [3, 4, 5, 6, 7].map((month, n): [string, number, number] => [`2027-0${month}-01`, n + 1, 900]);
      expect(later(history(sold, ...months))).toBe('Quantity: 9 today, 1 from 3/1/2027, 2 from 4/1/2027, 3 from 5/1/2027 … and 2 more changes.');
      expect(later(history(sold, ...months.slice(0, 4)))).toMatch(/3 from 5\/1\/2027 … and 1 more change\.$/);
      expect(later(history(sold, ...months.slice(0, 3)))).toMatch(/3 from 5\/1\/2027\.$/);
    });

    it('does not guess', () => {
      const changes = history(sold, ['2027-03-01', 7, 800]);
      expect(later(changes, { quantity_today: undefined })).toBe('Net price: 900.00 today, 800.00 from 3/1/2027.');
      expect(later(changes, { unit_price_today: undefined })).toBe('Quantity: 9 today, 7 from 3/1/2027.');
      expect(later(history(['2027-01-01', null, 900], ['2027-03-01', null, 800]))).toBe('Net price: 900.00 today, 800.00 from 3/1/2027.');
      expect(later(history(['2027-01-01', null, null], ['2027-03-01', null, null]))).toBeNull();
      // Условия расхода значений не меняют.
      expect(later(history(sold, ['2027-03-01', 9, 900]))).toBeNull();
      // История неполна: на сегодня CRM показывает другое.
      expect(later(history(['2027-03-01', 7, 900]))).toBeNull();
      expect(later([])).toBeNull();
    });
  });

  it('knows today by the clock of the user', () => {
    expect(today(new Date(2027, 0, 5, 23, 59))).toBe('2027-01-05');
  });
});
