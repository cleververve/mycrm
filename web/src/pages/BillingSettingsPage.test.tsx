// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, test, vi } from 'vitest';

import { ApiError, type BillingSettings } from '../api';
import { BillingSettingsPage } from './BillingSettingsPage';

const mocks = vi.hoisted(() => ({ billingSettings: vi.fn(), saveBillingSettings: vi.fn(), mailSettings: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test('the days of the reminders are set here', async () => {
  const settings: BillingSettings = { invoice_format: 'INV-{0}', credit_format: 'CN-{0}', next_invoice: 1, next_credit: 1, payment_days: 30, time_zone: null, reminder_days: [3, 14, 30] };
  mocks.billingSettings.mockResolvedValue(settings);
  mocks.mailSettings.mockResolvedValue({ configured: false });
  render(<RouterProvider router={createMemoryRouter([{ path: '/', element: <BillingSettingsPage /> }])} />);
  // Почта — такая же страница, что и форма: с теми же полями по краям.
  expect((await screen.findByRole('region', { name: 'Email for invoices' })).parentElement!.className).toBe('page');
  const group = await screen.findByRole('group', { name: 'When it is time to remind of an overdue invoice' });
  const days = [...group.querySelectorAll('input')];
  expect(days.map((day) => day.value)).toEqual(['3', '14', '30']);
  fireEvent.change(screen.getByLabelText('Second reminder'), { target: { value: '2' } });
  mocks.saveBillingSettings.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'each greater than the one before', 'reminder_days'));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText('each greater than the one before');
  expect(days.map((day) => day.getAttribute('aria-invalid'))).toEqual(['true', 'true', 'true']);
  fireEvent.change(screen.getByLabelText('Second reminder'), { target: { value: '10' } });
  mocks.saveBillingSettings.mockResolvedValue({ ...settings, reminder_days: [3, 10, 30] });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText('Saved');
  await waitFor(() => expect(mocks.saveBillingSettings).toHaveBeenLastCalledWith({ ...settings, reminder_days: [3, 10, 30] }));
});
