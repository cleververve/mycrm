// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppInfo, AppSetup, AppTab } from './api';
import { App } from './App';
import { AppPage } from './pages/AppPage';
import { Apps } from './pages/Apps';

const mocks = vi.hoisted(() => ({
  me: vi.fn(),
  listObjects: vi.fn(),
  approvalCount: vi.fn(),
  apps: vi.fn(),
  appsSetup: vi.fn(),
  app: vi.fn(),
  createApp: vi.fn(),
  replaceApp: vi.fn(),
  deleteApp: vi.fn(),
  orderApps: vi.fn(),
  listRecords: vi.fn(),
}));
vi.mock('./api', async (importOriginal) => ({ ...(await importOriginal<typeof import('./api')>()), api: mocks }));

const tabs = (...names: string[]) =>
  names.map((name): AppTab => (name.startsWith('/') ? { type: 'page', name: name.slice(1) } : { type: 'object', name }));
const object = (name: string, label: string) => ({ name, label, permissions: {} });
const OBJECTS = [object('account', 'Account'), object('lead', 'Lead'), object('product', 'Product'), object('role', 'Role')];
const SALES: AppInfo = { id: 'A1', label: 'Sales', tabs: tabs('/home', 'lead', 'account', '/reports', '/config_rules', 'role') };
const CATALOG: AppInfo = { id: 'A2', label: 'Catalog', tabs: tabs('product', '/price_rules') };
const SETUP: AppInfo = { id: 'A3', label: 'Setup', tabs: tabs('role', '/apps') };
const setup = (app: AppInfo, extra: Partial<AppSetup> = {}): AppSetup => ({
  ...app, audience: 'everyone', roles: [], has_home: false, last_modified_by: null, last_modified_date: '2026-12-01T10:00:00Z', ...extra,
});
const me = (extra = {}) => ({ id: 'U1', name: 'Ann', username: 'ann', is_admin: false, manages_pricing: false, ...extra });

const open = (path = '/') => {
  const router = createMemoryRouter(
    [{ element: <App />, children: [{ path: '/apps', element: <Apps /> }, { path: '/apps/:id', element: <AppPage /> }, { path: '*', element: <p>A page</p> }] }],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
};
const menu = () => within(within(screen.getByRole('navigation')).getByRole('list')).queryAllByRole('link').map((a) => a.textContent);
const switcher = () => screen.getByLabelText<HTMLSelectElement>('App');
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  mocks.me.mockResolvedValue(me());
  mocks.listObjects.mockResolvedValue(OBJECTS);
  mocks.approvalCount.mockResolvedValue(2);
  mocks.apps.mockResolvedValue([SALES, CATALOG, SETUP]);
  mocks.listRecords.mockResolvedValue({ records: [], total: 0 });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('the menu', () => {
  it('has the tabs of the open app that are open to the user', async () => {
    const router = open('/o/product/P1');
    await screen.findByText('A page');
    // Запись другого приложения открывается, а меню остаётся.
    expect(menu()).toEqual(['Home', 'Lead', 'Account', 'Reports']);
    expect([...switcher().options].map((o) => o.text)).toEqual(['Sales', 'Catalog', 'All items']);
    expect(screen.getByRole('link', { name: 'My Approvals2' })).toBeTruthy();
    change('App', 'A2');
    await waitFor(() => expect(router.state.location.pathname).toBe('/o/product'));
    expect(menu()).toEqual(['Product']);
    change('App', 'all');
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(menu()).toEqual(['Home', 'Account', 'Lead', 'Product', 'Dashboards', 'Reports']);
  });

  it('remembers the app for the user, and starts with the first one when it is gone', async () => {
    open();
    await screen.findByText('A page');
    change('App', 'A2');
    cleanup();
    open();
    await screen.findByText('A page');
    expect(switcher().value).toBe('A2');
    cleanup();
    // Новая вкладка браузера начинает с последнего выбранного где угодно, а эта держится своего.
    localStorage.setItem('mycrm.app.U1', 'A1');
    open();
    await screen.findByText('A page');
    expect(switcher().value).toBe('A2');
    cleanup();
    mocks.apps.mockResolvedValue([SALES]);
    open();
    await screen.findByText('A page');
    expect(switcher().value).toBe('A1');
    cleanup();
    mocks.apps.mockResolvedValue([SALES, CATALOG]);
    mocks.me.mockResolvedValue(me({ id: 'U2' }));
    open();
    await screen.findByText('A page');
    expect(switcher().value).toBe('A1');
  });

  it('is full when there are no apps, with the pages of an administrator', async () => {
    mocks.apps.mockResolvedValue([]);
    mocks.me.mockResolvedValue(me({ is_admin: true, manages_pricing: true }));
    open();
    await screen.findByText('A page');
    expect(screen.queryByLabelText('App')).toBeNull();
    expect(menu()).toEqual(['Home', 'Account', 'Lead', 'Product', 'Role', 'Dashboards', 'Reports', 'Price Rules', 'Price Procedures',
      'Configuration Rules', 'Document Templates', 'Billing Settings', 'Sales Plans', 'Object Manager', 'Apps']);
  });
});

describe('Apps', () => {
  beforeEach(() => {
    mocks.me.mockResolvedValue(me({ is_admin: true }));
    mocks.appsSetup.mockResolvedValue([setup(SALES, { has_home: true, audience: 'roles', roles: [{ id: 'R1', name: 'Seller' }] }), setup(CATALOG), setup(SETUP, { audience: 'admins' })]);
  });

  it('lists who sees them and changes their order', async () => {
    open('/apps');
    const rows = (await screen.findAllByRole('row')).slice(1).map((r) => [...r.querySelectorAll('td')].slice(1).map((c) => c.textContent));
    expect(rows[0]).toEqual(['Sales', 'Seller', 'Home, Lead, Account, Reports, Configuration Rules, Role', 'Own']);
    expect(rows[1]).toEqual(['Catalog', 'Everyone', 'Product, Price Rules', 'No tab']);
    expect(rows[2]![1]).toBe('Administrators');
    expect(screen.getByRole('link', { name: 'Home page of Sales' }).getAttribute('href')).toBe('/home/setup?app=A1');
    mocks.orderApps.mockResolvedValue([setup(CATALOG), setup(SALES), setup(SETUP)]);
    mocks.apps.mockResolvedValue([CATALOG, SALES, SETUP]);
    click('Move Sales down');
    await screen.findByText('Sales is now number 2 of 3');
    expect(mocks.orderApps).toHaveBeenCalledWith(['A2', 'A1', 'A3']);
    // Переключатель перечитан.
    await waitFor(() => expect(switcher().options[0]!.text).toBe('Catalog'));
  });

  it('makes an app of chosen tabs for chosen roles', async () => {
    const router = open('/apps/new');
    await screen.findByRole('heading', { name: 'New app' });
    change('Name', 'Desk');
    change('Add a tab', 'object:lead');
    change('Add a tab', 'page:reports');
    expect(screen.queryByRole('option', { name: 'Reports' })).toBeNull();
    click('Move Reports up');
    click('Remove Home');
    change('Seen by', 'roles');
    click('Save');
    await screen.findByText(/Choose a role/);
    expect(mocks.createApp).not.toHaveBeenCalled();
    change('Seen by', 'admins');
    mocks.createApp.mockImplementation(async (body) => setup({ id: 'A9', label: 'Desk', tabs: body.tabs }, { audience: 'admins' }));
    mocks.app.mockResolvedValue(setup({ id: 'A9', label: 'Desk', tabs: tabs('/reports', 'lead') }, { audience: 'admins' }));
    click('Save');
    await waitFor(() => expect(router.state.location.pathname).toBe('/apps/A9'));
    expect(mocks.createApp).toHaveBeenCalledWith({ label: 'Desk', audience: 'admins', roles: [], tabs: tabs('/reports', 'lead') });
    expect(mocks.apps).toHaveBeenCalledTimes(2);
  });

  it('keeps the chosen roles, asks before leaving and deletes', async () => {
    mocks.app.mockResolvedValue(setup(SALES, { audience: 'roles', roles: [{ id: 'R1', name: 'Seller' }, { id: 'R2', name: 'Lead of sellers' }] }));
    const router = open('/apps/A1');
    await screen.findByRole('heading', { name: 'Sales' });
    const save = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
    expect(save().disabled).toBe(true);
    change('Seen by', 'everyone');
    expect(save().disabled).toBe(false);
    change('Seen by', 'roles');
    expect(save().disabled).toBe(true);
    click('Remove role Seller');
    await waitFor(() => expect(save().disabled).toBe(false));
    fireEvent.click(screen.getByRole('link', { name: 'Home page' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stay' }));
    mocks.replaceApp.mockImplementation(async (_id, body) => setup(SALES, { audience: 'roles', roles: [{ id: body.roles[0], name: 'Lead of sellers' }] }));
    click('Save');
    await screen.findByText('The app is saved.');
    expect(mocks.replaceApp.mock.calls[0]![1].roles).toEqual(['R2']);
    expect(save().disabled).toBe(true);
    click('Delete the app…');
    click('Delete');
    await waitFor(() => expect(router.state.location.pathname).toBe('/apps'));
    expect(mocks.deleteApp).toHaveBeenCalledWith('A1');
  });
});
