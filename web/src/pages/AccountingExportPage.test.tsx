// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import type { AccountingExport } from '../api';
import { AccountingExportPage, lastMonth } from './AccountingExportPage';

const mocks = vi.hoisted(() => ({ accountingExports: vi.fn(), accountingPreview: vi.fn(), exportAccounting: vi.fn(), accountingFile: vi.fn(), takeBackAccountingExport: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const me = vi.hoisted(() => ({ exports_accounting: true }));
vi.mock('../App', () => ({ useObjects: () => ({ me }) }));
const download = vi.hoisted(() => vi.fn());
vi.mock('../lib/csv', () => ({ download }));

const made = (number: number): AccountingExport => ({ number, from: '2026-11-01', to: '2026-11-30', invoices: 1, payments: 2, created_date: '2026-12-01T10:00:00Z', created_by: 'Ann' });
const none = { invoices: 0, payments: 0, since: null };
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });

beforeEach(() => {
  me.exports_accounting = true;
  mocks.accountingExports.mockResolvedValue([made(3)]);
  mocks.accountingPreview.mockResolvedValue({ invoices: 1, payments: 2, earlier: none });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test('the period is the last month', () => {
  expect(lastMonth(new Date(2027, 0, 31))).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  expect(lastMonth(new Date(2027, 2, 31))).toEqual({ from: '2027-02-01', to: '2027-02-28' });
});

test('what is new is exported, and its files are downloaded', async () => {
  mocks.exportAccounting.mockResolvedValue(made(4));
  mocks.accountingFile.mockResolvedValue({ name: 'export-3-payments.csv', content: 'x' });
  render(<AccountingExportPage />);
  await screen.findByText('To be exported: 1 invoice, 2 payments.');
  fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-01-01' } });
  fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-01-31' } });
  expect(button('Export').disabled).toBe(true);
  await waitFor(() => expect(button('Export').disabled).toBe(false));
  fireEvent.click(button('Export'));
  await screen.findByText('Export 4 is ready: download its files below.');
  expect(mocks.exportAccounting).toHaveBeenCalledWith('2026-01-01', '2026-01-31');
  fireEvent.click(button('Payments of export 3'));
  await waitFor(() => expect(download).toHaveBeenCalledWith('export-3-payments.csv', 'x'));
});

test('what was forgotten earlier is offered', async () => {
  mocks.accountingPreview.mockResolvedValue({ invoices: 0, payments: 0, earlier: { invoices: 2, payments: 1, since: '2026-03-05' } });
  render(<AccountingExportPage />);
  await screen.findByText('There is nothing new to export for these dates.');
  expect(button('Export').disabled).toBe(true);
  fireEvent.click(button('Include them'));
  await waitFor(() => expect(mocks.accountingPreview).toHaveBeenLastCalledWith('2026-03-05', expect.any(String), expect.anything()));
});

test('an export is taken back after a question', async () => {
  mocks.takeBackAccountingExport.mockResolvedValue(undefined);
  render(<AccountingExportPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Take back export 3…' }));
  expect(mocks.takeBackAccountingExport).not.toHaveBeenCalled();
  fireEvent.click(button('Take back'));
  await screen.findByText('Export 3 is taken back: what was in it can be exported again.');
  expect(mocks.takeBackAccountingExport).toHaveBeenCalledWith(3);
});

test('without the rights there is an explanation', () => {
  me.exports_accounting = false;
  render(<AccountingExportPage />);
  expect(screen.getByText(/you need the right to change all invoices/)).toBeTruthy();
  expect(mocks.accountingExports).not.toHaveBeenCalled();
});
