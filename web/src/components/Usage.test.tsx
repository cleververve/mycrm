// @vitest-environment jsdom
// Использование (MC-51): условия в строке квоты, расход подписки и клиента. Сервер подменён.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ApiError, type LineUsage, type UsagePeriod } from '../api';
import { draftError, lineDraft, linesRequest, newLine, rebase, type UsageDraft } from '../lib/quoteLines';
import { AccountUsage, SubscriptionUsage, UsageTermsEditor } from './Usage';

const mocks = vi.hoisted(() => ({ subscriptionUsage: vi.fn(), accountUsage: vi.fn(), describe: vi.fn(), createRecord: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const period = (more: Partial<UsagePeriod> = {}): UsagePeriod => ({
  period_start: '2026-01-01', period_end: '2026-01-31', is_closed: true, used: '12500.0000', included: '10000', carried: '0', from_carried: '0',
  from_packs: '0', billed: '2500', by_minimum: false, amount: '250.00', ...more,
});

beforeEach(() => {
  mocks.describe.mockResolvedValue({ permissions: { read: true, create: true, edit: true, delete: true }, fields: [] });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const usage: LineUsage = {
  name: 'API calls', unit: 'calls', terms: { period: 'Month', included: 1000, price: 0.05 },
  offered: { period: 'Month', included: 1000, tiering: 'Graduated', tiers: [{ above: 0, price: 0.1 }, { above: 5000, price: 0.085 }] },
};

it('shows the terms of a line next to the usual ones', () => {
  function Host() {
    const [draft, setDraft] = useState<UsageDraft>({});
    return (
      <UsageTermsEditor id="L1" name="Platform" usage={usage} model="Term" currency="EUR" draft={draft} saved={{ included_usage: 1000, usage_price: 0.05 }}
        shown={(f) => f !== 'usage_rollover'} disabled={() => false} invalid={null} describedBy="e" onChange={setDraft} />
    );
  }
  render(<Host />);
  expect(screen.getAllByRole('textbox').map((e) => (e as HTMLInputElement).value)).toEqual(['1000', '0.05', '']);
  // Своя цена вместо ступеней видна сразу, включённое — как у всех.
  expect(screen.getByText('usually 0.10, above 5,000 — 0.085')).toBeTruthy();
  expect(screen.queryByText('usually 1,000')).toBeNull();
  fireEvent.change(screen.getByLabelText('Included per month, each, Platform'), { target: { value: '1500' } });
  expect(screen.getByText('usually 1,000')).toBeTruthy();
});

it('sends only the terms that were changed', () => {
  const names = { E1: { object: 'pricebook_entry', name: 'Seat' } };
  const saved = (more: object = {}) => lineDraft({ id: 'L1', name: 'L1', pricebook_entry_id: 'E1', quantity: 2, included_usage: 1000, usage_price: 0.1, ...more }, names);
  const loaded = [saved()];
  const typed = (more: UsageDraft) => [{ ...loaded[0]!, usage: { ...loaded[0]!.usage, ...more } }];
  expect(linesRequest(typed({ included_usage: '1000.00' }), loaded, false)).toBeNull();
  expect(linesRequest(typed({ usage_price: '', usage_minimum: '7,5' }), loaded, false)?.body.lines).toEqual([{ id: 'L1', usage_price: null, usage_minimum: '7.5' }]);
  expect(linesRequest([...loaded, { ...newLine('n', 'E1', 'Seat'), usage: { usage_price: '0,02' } }], loaded, false)?.body.lines).toEqual([
    { pricebook_entry_id: 'E1', quantity: '1', usage_price: '0.02' },
  ]);
  expect(draftError(typed({ usage_price: 'x' })[0]!)).toMatch(/numbers/);
  expect(draftError(typed({ usage_rollover: '1.5' })[0]!)).toMatch(/whole/);
  // Своя правка остаётся, чужая — видна.
  const merged = rebase(typed({ usage_price: '0.05' }), loaded, [saved({ included_usage: 3000, usage_price: 0.2 })], false).drafts[0]!;
  expect(merged.usage).toEqual({ included_usage: '3000', usage_price: '0.05' });
});

it('shows what a subscription has used and records more', async () => {
  mocks.subscriptionUsage.mockResolvedValue({ name: 'API calls', unit: 'calls', measure: 'Sum', periods: [period({ is_closed: false }), period({ period_start: '2025-12-01', carried: '300', by_minimum: true })] });
  mocks.createRecord.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'the subscription was not active on this day', 'used_on')).mockResolvedValue({ id: 'U1' });
  render(<SubscriptionUsage id="S1" account="A1" currency="EUR" version="1" />);
  expect(await screen.findByRole('columnheader', { name: 'Kept from before' })).toBeTruthy();
  expect(screen.queryByRole('columnheader', { name: 'From prepaid' })).toBeNull();
  expect(screen.getAllByRole('row').map((r) => r.textContent)).toContain('1/1/20261/31/2026 so far12,50010,00002,500250.00 EUR');
  fireEvent.change(await screen.findByLabelText('Quantity, calls'), { target: { value: '40' } });
  fireEvent.click(screen.getByRole('button', { name: 'Record usage' }));
  expect(await screen.findByText(/was not active/)).toBeTruthy();
  // Набранное не пропало.
  fireEvent.click(screen.getByRole('button', { name: 'Record usage' }));
  expect(await screen.findByText('The usage is recorded.')).toBeTruthy();
  expect(mocks.createRecord).toHaveBeenLastCalledWith('usage_record', { account_id: 'A1', subscription_id: 'S1', used_on: null, quantity: 40 });
  await waitFor(() => expect(mocks.subscriptionUsage).toHaveBeenCalledTimes(2));
  // Записано, а перечитать не вышло: таблица и «записано» остаются — второй раз заносить не надо.
  mocks.subscriptionUsage.mockRejectedValue(new Error('no network'));
  fireEvent.change(screen.getByLabelText('Quantity, calls'), { target: { value: '7' } });
  fireEvent.click(screen.getByRole('button', { name: 'Record usage' }));
  expect(await screen.findByText(/out of date/)).toBeTruthy();
  expect(screen.getByText('The usage is recorded.')).toBeTruthy();
  expect(screen.getByRole('columnheader', { name: 'Used' })).toBeTruthy();
});

it('sums up the account and is silent without rights', async () => {
  mocks.accountUsage.mockResolvedValueOnce({
    subscriptions: [{ ...period({ is_closed: false, from_packs: '500' }), subscription_id: 'S1', subscription: 'Platform', name: 'API calls', unit: 'calls', currency: 'EUR' }],
    packs: [{ order_line_id: 'O1', name: 'API calls', unit: 'calls', quantity: '12345678901234.0000', left: '500.0000', valid_until: '2026-12-31', starts_on: null }, { order_line_id: 'O2', name: 'API calls', unit: 'calls', quantity: '900', left: '900', valid_until: '2028-12-31', starts_on: '2028-01-01' }],
  });
  render(<AccountUsage id="A1" version="1" />, { wrapper: MemoryRouter });
  expect(await screen.findByText(/500 of 12,345,678,901,234 calls left, until 12\/31\/2026/)).toBeTruthy();
  expect(screen.getByText(/900 calls left, from 1\/1\/2028, until 12\/31\/2028/)).toBeTruthy();
  expect(screen.getAllByRole('listitem')[0]!.textContent).toBe('Platform: 12,500 of 10,500 calls by 1/31/2026, 250.00 EUR to pay so far');
  cleanup();
  // Объёмы закрыты: видно только израсходованное.
  const closed = { included: null, carried: null, from_carried: null, from_packs: null, billed: null, amount: null };
  mocks.subscriptionUsage.mockResolvedValue({ name: 'API calls', unit: null, measure: 'Sum', periods: [period(closed)] });
  render(<SubscriptionUsage id="S1" account="A1" currency="EUR" version="1" />);
  expect((await screen.findAllByRole('columnheader')).map((e) => e.textContent)).toEqual(['From', 'To', 'Used']);
  cleanup();
  mocks.accountUsage.mockRejectedValueOnce(new ApiError(403, 'forbidden', 'no', null));
  const { container } = render(<AccountUsage id="A1" version="1" />, { wrapper: MemoryRouter });
  await waitFor(() => expect(mocks.accountUsage).toHaveBeenCalledTimes(2));
  expect(container.textContent).toBe('');
});

it('asks to look before the usage is recorded again when the answer is lost', async () => {
  mocks.subscriptionUsage.mockResolvedValue({ name: 'API calls', unit: 'calls', measure: 'Sum', periods: [period({ is_closed: false })] });
  mocks.createRecord.mockRejectedValueOnce(new ApiError(502, 'http_error', 'bad gateway', null)).mockRejectedValueOnce(new ApiError(503, 'unavailable', 'try again in a minute', null)).mockResolvedValue({ id: 'U1' });
  render(<SubscriptionUsage id="S1" account="A1" currency="EUR" version="1" />);
  fireEvent.change(await screen.findByLabelText('Quantity, calls'), { target: { value: '40' } });
  fireEvent.click(screen.getByRole('button', { name: 'Record usage' }));
  expect(await screen.findByText(/may be recorded already: the usage. Check the table/)).toBeTruthy();
  await waitFor(() => expect(mocks.subscriptionUsage).toHaveBeenCalledTimes(2));
  // Сервер ещё занят: о первой записи это ничего не говорит.
  fireEvent.click(await screen.findByRole('button', { name: 'Record usage again' }));
  await waitFor(() => expect(mocks.subscriptionUsage).toHaveBeenCalledTimes(3));
  expect(screen.getByRole('alert').textContent).toMatch(/may be recorded already: the usage/);
  fireEvent.click(await screen.findByRole('button', { name: 'Record usage again' }));
  expect(await screen.findByText('The usage is recorded.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Record usage' })).toBeTruthy();
});
