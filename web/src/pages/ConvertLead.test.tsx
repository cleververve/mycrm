// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { testField } from '../test/describe';
import { ConvertLead } from './ConvertLead';

const mocks = vi.hoisted(() => ({ getRecord: vi.fn(), describe: vi.fn(), leadConversion: vi.fn(), convertLead: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const user = vi.hoisted(() => ({ is_admin: false }));
const OBJECTS = ['account', 'contact', 'opportunity'].map((name) => ({ name, permissions: { create: true } }));
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: user }) }));

const open = () => {
  mocks.getRecord.mockResolvedValue({ id: 'L1', name: 'Ann Lee', company: 'Globex', is_converted: false, _access: { edit: true } });
  mocks.describe.mockResolvedValue({ name: 'lead', fields: [testField('rating', 'picklist', { label: 'Rating' }), testField('lead_source', 'picklist', { label: 'Lead Source' })] });
  render(<RouterProvider router={createMemoryRouter([{ path: '/o/lead/:id/convert', element: <ConvertLead /> }], { initialEntries: ['/o/lead/L1/convert'] })} />);
};
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  user.is_admin = false;
});

it('says which filled fields stay on the lead', async () => {
  mocks.leadConversion.mockResolvedValue({ fields: [{ name: 'rating', to: [] }, { name: 'lead_source', to: ['opportunity'] }] });
  open();
  expect((await screen.findByRole('note')).textContent).toBe('Stays only on the lead: Rating.');
  fireEvent.click(screen.getByLabelText('Create an opportunity'));
  expect(screen.getByRole('note').textContent).toBe('Stays only on the lead: Rating, Lead Source.');
});

it('converts even when the list of fields cannot be read', async () => {
  mocks.leadConversion.mockRejectedValue(new Error('no network'));
  open();
  expect(await screen.findByText('no network')).toBeTruthy();
  expect(screen.queryByRole('note')).toBeNull();
  expect(screen.getByRole('button', { name: 'Convert' })).toHaveProperty('disabled', false);
});
