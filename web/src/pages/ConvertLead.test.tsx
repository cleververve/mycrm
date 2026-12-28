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

const STATUS = testField('status', 'picklist', {
  label: 'Status', picklist_values: ['New', 'Closed - Converted'].map((name) => ({ value: name, label: name, active: true, default: false })),
});

const open = (lead = {}) => {
  mocks.getRecord.mockResolvedValue({ id: 'L1', name: 'Ann Lee', company: 'Globex', is_converted: false, _access: { edit: true }, ...lead });
  mocks.describe.mockResolvedValue({ name: 'lead', fields: [testField('rating', 'picklist', { label: 'Rating' }), testField('lead_source', 'picklist', { label: 'Lead Source' }), STATUS] });
  render(<RouterProvider router={createMemoryRouter([{ path: '/o/lead/:id/convert', element: <ConvertLead /> }, { path: '/o/lead/:id', element: <p>The card of the lead</p> }], { initialEntries: ['/o/lead/L1/convert'] })} />);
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

it('converts once, into what was chosen, and goes back to the lead', async () => {
  mocks.leadConversion.mockResolvedValue({ fields: [] });
  let answer: (made: object) => void = () => {};
  mocks.convertLead.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  open();
  fireEvent.change(await screen.findByLabelText('Opportunity name'), { target: { value: ' Big deal ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Convert' }));
  const busy = screen.getByRole<HTMLButtonElement>('button', { name: 'Converting…' });
  expect(busy.disabled).toBe(true);
  fireEvent.click(busy);
  expect(screen.queryByText('The card of the lead')).toBeNull();
  answer({});
  await screen.findByText('The card of the lead');
  expect(mocks.convertLead.mock.calls).toEqual([['L1', { create_opportunity: true, status: 'Closed - Converted', opportunity_name: 'Big deal' }]]);
});

it('asks for the account to use before sending anything', async () => {
  mocks.leadConversion.mockResolvedValue({ fields: [] });
  open();
  fireEvent.click(await screen.findByLabelText('Use an existing account'));
  fireEvent.click(screen.getByRole('button', { name: 'Convert' }));
  expect(screen.getByText('Choose an account or create a new one').className).toBe('field-error');
  expect(mocks.convertLead).not.toHaveBeenCalled();
});

it('a refusal keeps what was entered', async () => {
  mocks.leadConversion.mockResolvedValue({ fields: [] });
  mocks.convertLead.mockRejectedValueOnce(new Error('Amount is required')).mockResolvedValueOnce({});
  open();
  fireEvent.change(await screen.findByLabelText('Opportunity name'), { target: { value: 'Big deal' } });
  fireEvent.click(screen.getByRole('button', { name: 'Convert' }));
  expect((await screen.findByRole('alert')).textContent).toContain('Amount is required');
  expect(screen.getByLabelText<HTMLInputElement>('Opportunity name').value).toBe('Big deal');
  fireEvent.click(screen.getByRole('button', { name: 'Convert' }));
  await screen.findByText('The card of the lead');
});

it.each([
  ['a converted lead', { is_converted: true, _access: { edit: true } }, 'This lead is already converted.'],
  ['a lead of someone else', { is_converted: false, _access: { edit: false } }, 'You cannot change this lead, so you cannot convert it.'],
])('%s is not offered for conversion', async (_, lead, said) => {
  open(lead);
  await screen.findByText(new RegExp(said));
  expect(screen.queryByRole('button', { name: 'Convert' })).toBeNull();
});
