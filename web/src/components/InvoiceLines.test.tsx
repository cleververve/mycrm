// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { setTexts } from '../lib/i18n';
import { InvoiceLines } from './InvoiceLines';

const mocks = vi.hoisted(() => ({ describe: vi.fn(), listRecords: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const speak = (code: string) => setTexts({ code, locale: null, direction: 'ltr', texts: {} });

afterEach(() => {
  cleanup();
  speak('en');
});

it('writes amounts and dates in the language of the user', async () => {
  speak('uk');
  mocks.describe.mockResolvedValue({ name: 'invoice_line', permissions: { create: false, delete: false }, fields: [] });
  const line = { id: 'L1', description: 'Seats', period_start: '2027-01-31', period_end: '2027-02-28', quantity: 1200.5, unit_price: 1000, amount: 2000 };
  mocks.listRecords.mockResolvedValue({ records: [line], total: 1 });
  const shown = async (currency: string) => {
    render(<InvoiceLines invoice={{ id: 'I1', name: 'INV-1', currency }} canEdit={false} onChanged={async () => {}} />, { wrapper: MemoryRouter });
    const row = (await screen.findByText('Seats')).closest('tr')!;
    const cells = [...row.cells].map((cell) => cell.textContent!.replace(/\s/g, ' '));
    cleanup();
    return cells;
  };
  expect(await shown('UAH')).toEqual(['Seats', '31.01.2027', '28.02.2027', '1 200,5', '1 000,00', '2 000,00']);
  expect(await shown('JPY')).toEqual(['Seats', '31.01.2027', '28.02.2027', '1 200,5', '1 000', '2 000']);
});
