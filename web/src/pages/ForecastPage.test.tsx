// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type Forecast, type ForecastCell, type SalesPlans } from '../api';
import { closingWarns, installDomStubs, restoreDomStubs } from '../test/dom';
import { ForecastPage } from './ForecastPage';
import { SalesPlansPage } from './SalesPlansPage';

const mocks = vi.hoisted(() => ({ forecast: vi.fn(), salesPlans: vi.fn(), changeSalesPlans: vi.fn() }));
const user = vi.hoisted(() => ({ is_admin: true }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
vi.mock('../App', () => ({ useObjects: () => ({ objects: [], me: user, reload: () => {} }) }));

const cell = (extra: Partial<ForecastCell> = {}): ForecastCell => ({
  plan: null, plan_without_rate: false, closed: '0.00', commit: '0.00', best_case: '0.00', pipeline: '0.00', expected: '0.00', count: 0, ...extra,
});
const FIRST = cell({ plan: '1000.00', closed: '250.40', commit: '100.00', pipeline: '50.00', expected: '345.40', count: 3 });
const SECOND = cell({ pipeline: '70.00', expected: '7.00', count: 1 });
const FORECAST: Forecast = {
  periods: [{ start: '2027-01-01', end: '2027-04-01' }, { start: '2027-04-01', end: '2027-07-01' }],
  total: [FIRST, SECOND],
  people: [
    { id: 'max', name: 'Max', depth: 0, cells: [FIRST, SECOND], own: [cell({ closed: '50.00', commit: '20.00' }), cell()] },
    { id: 'ann', name: 'Ann', depth: 1, cells: [cell({ plan: '400.00', closed: '200.40' }), SECOND] },
  ],
  stages: [
    { period: 0, stage: 'New', label: 'New', type: 'open', amount: '150.00', expected: '95.00', count: 2 },
    { period: 0, stage: 'Won', label: 'Won', type: 'won', amount: '250.40', expected: '250.40', count: 1 },
    { period: 1, stage: 'New', label: 'New', type: 'open', amount: '70.00', expected: '7.00', count: 1 },
  ],
  currency: 'USD',
  company_currency: 'USD',
  own_currency: null,
  left_out: [],
  plans_without_rate: [],
};
const PLANS: SalesPlans = {
  year: 2027,
  currency: 'USD',
  people: [
    { id: 'ann', name: 'Ann', manager_id: 'max', active: true, months: { '2027-01-01': '100.00', '2027-02-01': '50.50' } },
    { id: 'max', name: 'Max', manager_id: null, active: false, months: {} },
  ],
};

function open(path: string) {
  const router = createMemoryRouter(
    [
      { path: '/forecast', element: <ForecastPage /> },
      { path: '/sales-plans', element: <SalesPlansPage /> },
      { path: '/o/:object', element: <p>The list</p> },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const cells = (name: RegExp) => within(screen.getByRole('row', { name })).getAllByRole('cell').map((c) => c.textContent);
const input = (name: string) => screen.getByLabelText<HTMLInputElement>(name);
const type = (name: string, value: string) => fireEvent.change(input(name), { target: { value } });

beforeEach(() => {
  installDomStubs();
  user.is_admin = true;
  mocks.forecast.mockResolvedValue(FORECAST);
  mocks.salesPlans.mockResolvedValue(PLANS);
});
afterEach(() => {
  cleanup();
  restoreDomStubs();
  vi.clearAllMocks();
});

describe('the forecast', () => {
  it('shows the plan and the deals of a period by person', async () => {
    open('/forecast?by=quarter&year=2027&period=2027-01-01');
    await screen.findByText('Q1 2027: by person');
    expect(mocks.forecast.mock.calls[0]![0]).toEqual({ by: 'quarter', from: '2027-01-01', count: 4 });
    expect(cells(/^Max/)).toEqual(['1,000.00', '250.40', '100.00', '0.00', '50.00', '25%', '345.40', '35%', '3']);
    expect(cells(/^Ann/)).toEqual(['400.00', '200.40', '0.00', '0.00', '0.00', '50%', '0.00', '0%', '0']);
    expect(cells(/^Total/)).toEqual(cells(/^Max/));
    expect(screen.getByText('25% of the plan 1,000.00')).toBeTruthy();
    expect(screen.getByRole('rowheader', { name: 'Max' }).title).toBe('Own deals: closed 50.00, open 20.00');
  });

  it('has the decimals of its currency', async () => {
    // У пересчитанных сумм шесть знаков: показаны сотые, хвост — нет.
    const total = cell({ plan: '1000.000000', closed: '250.400000', commit: '0.333333', best_case: '0.1', pipeline: '0.2', expected: '345.000000', count: 1 });
    mocks.forecast.mockResolvedValue({ ...FORECAST, currency: 'JPY', total: [total, SECOND], people: [{ id: 'max', name: 'Max', depth: 0, cells: [total, SECOND] }] });
    open('/forecast?year=2027&period=2027-01-01');
    await screen.findByText('Q1 2027: by person');
    expect(cells(/^Max/)).toEqual(['1,000', '250.4', '0.33', '0.1', '0.2', '25%', '345', '35%', '1']);
    expect(screen.getByText('25% of the plan 1,000')).toBeTruthy();
    expect(screen.getByText('Open deals').nextElementSibling!.textContent).toBe('0.63');
    expect(screen.getByText(/Expected Revenue \(JPY\): 345$/)).toBeTruthy();
  });

  it('opens another period, a person and another span by the address', async () => {
    const router = open('/forecast?year=2027&period=2027-01-01');
    await screen.findByText('Q1 2027: by person');
    click('Q2 2027');
    await screen.findByText('Q2 2027: by person');
    expect(cells(/^Max/)[0]).toBe('–');
    expect(screen.getByText('No sales plan is set for this period.')).toBeTruthy();
    expect(mocks.forecast).toHaveBeenCalledTimes(1);

    click('Ann');
    await waitFor(() => expect(mocks.forecast.mock.calls[1]![0]).toMatchObject({ user: 'ann' }));
    await screen.findByRole('button', { name: 'Everyone' });
    click('Everyone');
    await waitFor(() => expect(router.state.location.search).not.toContain('user'));

    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'month' } });
    await waitFor(() => expect(mocks.forecast.mock.lastCall![0]).toEqual({ by: 'month', from: '2027-01-01', count: 12 }));
    expect(router.state.location.search).not.toContain('period');
    click('Next year');
    await waitFor(() => expect(mocks.forecast.mock.lastCall![0]).toMatchObject({ from: '2028-01-01' }));
  });

  it('hides the plan only of those who have no rate for it', async () => {
    const blind = cell({ plan_without_rate: true, closed: '250.40' });
    const people = [
      { id: 'ann', name: 'Ann', depth: 0, cells: [blind, SECOND] },
      { id: 'bob', name: 'Bob', depth: 0, cells: [cell({ plan: '400.00' }), SECOND] },
    ];
    mocks.forecast.mockResolvedValue({ ...FORECAST, total: [blind, SECOND], people, plans_without_rate: ['2027-01-01'] });
    open('/forecast');
    const plan = async (name: string) => (await screen.findByRole('rowheader', { name })).nextElementSibling?.textContent;
    expect([await plan('Ann'), await plan('Bob'), await plan('Total')]).toEqual(['no rate', '400.00', 'no rate']);
    expect(screen.getByText('The sales plan is not shown: there is no exchange rate for it.')).toBeTruthy();
  });

  it('is in the currency of the viewer, or of the company, and says what is left out', async () => {
    open('/forecast');
    await screen.findByText(/All amounts are in USD/);
    expect(screen.queryByLabelText('In')).toBeNull();
    expect(screen.queryByText(/not included/)).toBeNull();
    cleanup();
    mocks.forecast.mockResolvedValue({ ...FORECAST, currency: 'EUR', own_currency: 'EUR', left_out: [{ currency: 'GBP', count: 2, first_rate: null }, { currency: 'PLN', count: 1, first_rate: null }], plans_without_rate: ['2027-01-01'] });
    const router = open('/forecast');
    await screen.findByText(/2 deals are not included: there is no exchange rate of GBP/);
    expect(screen.getByText(/1 deal is not included.*PLN/)).toBeTruthy();
    expect(screen.getByText(/The plan is not shown where it covers Jan 2027.*EUR/)).toBeTruthy();
    expect(mocks.forecast.mock.lastCall![0]).not.toHaveProperty('currency');
    fireEvent.change(screen.getByLabelText('In'), { target: { value: 'USD' } });
    await waitFor(() => expect(mocks.forecast.mock.lastCall![0]).toMatchObject({ currency: 'USD' }));
    fireEvent.change(screen.getByLabelText('In'), { target: { value: 'EUR' } });
    await waitFor(() => expect(router.state.location.search).not.toContain('currency'));
  });

  it('says when there is nothing to forecast and when it failed', async () => {
    mocks.forecast.mockResolvedValueOnce({ ...FORECAST, people: [], stages: [] });
    open('/forecast');
    await screen.findByText(/there are no deals/);
    cleanup();
    mocks.forecast.mockResolvedValueOnce({ ...FORECAST, people: [], stages: [], left_out: [{ currency: 'GBP', count: 1 }] });
    open('/forecast');
    await screen.findByText(/Nothing else to forecast/);
    expect(screen.queryByText(/there are no deals/)).toBeNull();
    cleanup();
    mocks.forecast.mockRejectedValueOnce(new ApiError(403, 'forbidden', 'the forecast needs the field "amount"', null));
    user.is_admin = false;
    open('/forecast');
    await screen.findByText(/needs the field "amount"/);
    expect(screen.queryByRole('link', { name: 'Sales plans' })).toBeNull();
  });
});

describe('sales plans', () => {
  it('shows what the team adds up to and saves only the changes', async () => {
    const saved = { ...PLANS, people: [{ ...PLANS.people[0]!, months: { '2027-01-01': '100.00', '2027-02-01': '60.00' } }, PLANS.people[1]!] };
    mocks.changeSalesPlans.mockResolvedValue(saved);
    open('/sales-plans?year=2027');
    await screen.findByLabelText('Ann: year');
    expect(input('Ann: year').value).toBe('150.50');
    expect([input('Max: year').value, input('Max: year').placeholder, input('Max: Jan 2027').placeholder, input('Max: Mar 2027').placeholder]).toEqual(['', '150.50', '100', '']);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save plans' }).disabled).toBe(true);

    type('Ann: Feb 2027', '60');
    expect(input('Max: Feb 2027').placeholder).toBe('60');
    expect(closingWarns()).toBe(true);
    click('Save plans');
    await screen.findByText('Saved.');
    expect(mocks.changeSalesPlans).toHaveBeenCalledWith(2027, [{ user_id: 'ann', month: '2027-02-01', amount: '60' }]);
    expect(closingWarns()).toBe(false);
  });

  it('spreads the sum of a year, and leaves the months alone when it is the same', async () => {
    open('/sales-plans?year=2027');
    await screen.findByLabelText('Ann: year');
    type('Ann: year', '150,5');
    fireEvent.blur(input('Ann: year'));
    expect(input('Ann: Jan 2027').value).toBe('100');
    type('Max: year', '1200');
    expect(input('Max: Jan 2027').value).toBe('');
    fireEvent.blur(input('Max: year'));
    expect([input('Max: Jan 2027').value, input('Max: Dec 2027').value]).toEqual(['100', '100']);
    type('Max: year', '');
    fireEvent.blur(input('Max: year'));
    expect(input('Max: Dec 2027').value).toBe('');
  });

  it('does not lose a year that it cannot read', async () => {
    open('/sales-plans?year=2027');
    await screen.findByLabelText('Max: year');
    type('Max: year', '240,000');
    fireEvent.blur(input('Max: year'));
    expect(closingWarns()).toBe(true);
    // И вместе с верной правкой другого поля.
    type('Ann: Feb 2027', '60');
    click('Save plans');
    await screen.findByText(/Max, the year 2027: “240,000” is not an amount/);
    expect(document.activeElement).toBe(input('Max: year'));
    expect(mocks.changeSalesPlans).not.toHaveBeenCalled();
    // Передумали: месяцы целы.
    fireEvent.keyDown(input('Max: year'), { key: 'Escape' });
    type('Ann: Feb 2027', '50.5');
    expect(closingWarns()).toBe(false);
  });

  it('saves a year that is typed and not left yet', async () => {
    mocks.changeSalesPlans.mockResolvedValue(PLANS);
    open('/sales-plans?year=2027');
    await screen.findByLabelText('Max: year');
    type('Max: year', '1200');
    click('Save plans');
    await screen.findByText('Saved.');
    const sent = mocks.changeSalesPlans.mock.lastCall![1];
    expect([sent.length, sent[0]]).toEqual([12, { user_id: 'max', month: '2027-01-01', amount: '100' }]);
  });

  it('does not save a wrong amount and asks before leaving', async () => {
    const router = open('/sales-plans?year=2027');
    await screen.findByLabelText('Ann: year');
    type('Ann: Jan 2027', '50,000');
    expect(input('Ann: Jan 2027').getAttribute('aria-invalid')).toBe('true');
    click('Save plans');
    await screen.findByText(/Ann, Jan 2027: “50,000” is not an amount/);
    expect(mocks.changeSalesPlans).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input('Ann: Jan 2027'));
    click('Next year');
    await screen.findByRole('alertdialog');
    click('Stay');
    expect(router.state.location.search).toBe('?year=2027');
    click('Next year');
    click('Discard them');
    await waitFor(() => expect(mocks.salesPlans.mock.lastCall![0]).toBe(2028));
  });
});
