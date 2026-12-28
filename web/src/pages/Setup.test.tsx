// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ApiError } from '../api';
import { testInvoice } from '../test/describe';
import { installDomStubs, restoreDomStubs } from '../test/dom';
import { Setup } from './Setup';

const mocks = vi.hoisted(() => ({ createObject: vi.fn(), reload: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const OBJECTS = vi.hoisted(() => [] as unknown[]);
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, reload: mocks.reload }) }));

/** Поле формы: такие же подписи есть и у таблицы. */
const input = (label: string) => screen.getByLabelText<HTMLInputElement>(label, { selector: '.fields input' });
const type = (label: string, value: string) => fireEvent.change(input(label), { target: { value } });
const button = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Create object' });
const open = () => {
  const router = createMemoryRouter([{ path: '/setup', element: <Setup /> }, { path: '/setup/:object', element: <p>The object</p> }], { initialEntries: ['/setup'] });
  render(<RouterProvider router={router} />);
  return router;
};

beforeEach(() => {
  installDomStubs();
  OBJECTS.splice(0, OBJECTS.length, testInvoice([]));
});
afterEach(() => {
  cleanup();
  restoreDomStubs();
  vi.resetAllMocks();
});

it('lists the objects with a way to each', async () => {
  open();
  expect((await screen.findByRole('link', { name: 'Invoice' })).getAttribute('href')).toBe('/setup/invoice');
});

it('creates an object once, named after its label, and opens it', async () => {
  let answer: (made: object) => void = () => {};
  mocks.createObject.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  const router = open();
  expect(button().disabled).toBe(true);
  type('Label', 'Site Visit ');
  expect(input('API name').value).toBe('site_visit');
  fireEvent.click(input('Number records automatically'));
  type('Name format', 'SV-{000}');
  fireEvent.click(input('Records have an owner'));
  fireEvent.click(button());
  expect(button().disabled).toBe(true);
  fireEvent.click(button());
  answer({ name: 'site_visit' });
  await screen.findByText('The object');
  expect(router.state.location.pathname).toBe('/setup/site_visit');
  expect(mocks.createObject.mock.calls).toEqual([[{ name: 'site_visit', label: 'Site Visit', owner: false, name_format: 'SV-{000}' }]]);
  // Новый объект появился в меню.
  expect(mocks.reload).toHaveBeenCalledOnce();
});

it('a refusal keeps what was typed, and an own name does not follow the label', async () => {
  mocks.createObject.mockRejectedValue(new ApiError(409, 'duplicate', 'Object "visit" already exists', 'name'));
  open();
  type('Label', 'Visit');
  type('API name', 'my_visit');
  type('Label', 'Visits');
  fireEvent.click(button());
  expect((await screen.findByRole('alert')).textContent).toContain('already exists');
  expect([input('Label').value, input('API name').value, button().disabled]).toEqual(['Visits', 'my_visit', false]);
  expect(mocks.createObject.mock.calls[0]).toEqual([{ name: 'my_visit', label: 'Visits', owner: true }]);
  expect(mocks.reload).not.toHaveBeenCalled();
});
