// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { createMemoryRouter, Link, RouterProvider, useParams } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type AppInfo, type AppSetup, type AppTab } from './api';
import { App } from './App';
import { LeaveGuard } from './components/LeaveGuard';
import { useAsync } from './hooks';
import { AppPage } from './pages/AppPage';
import { Apps } from './pages/Apps';
import { addFrom } from './test/dom';

const mocks = vi.hoisted(() => ({
  me: vi.fn(),
  listObjects: vi.fn(),
  approvalCount: vi.fn(),
  backups: vi.fn(),
  apps: vi.fn(),
  appsSetup: vi.fn(),
  app: vi.fn(),
  createApp: vi.fn(),
  replaceApp: vi.fn(),
  deleteApp: vi.fn(),
  orderApps: vi.fn(),
  listRecords: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  channels: vi.fn(),
  describe: vi.fn(),
  phoneMatches: vi.fn(),
  saveRecordByKey: vi.fn(),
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

const open = (path: string | { pathname: string; state: unknown } = '/') => {
  const router = createMemoryRouter(
    [{ element: <App />, children: [{ path: '/apps', element: <Apps /> }, { path: '/apps/:id', element: <AppPage /> }, { path: '*', element: <p>A page</p> }] }],
    { initialEntries: [path] },
  );
  render(<StrictMode><RouterProvider router={router} /></StrictMode>);
  return router;
};
const menu = () => within(within(screen.getByRole('navigation')).getByRole('list')).queryAllByRole('link').map((a) => a.textContent);
const switcher = () => screen.getByRole('button', { name: /^App: / });
const inApp = () => switcher().textContent!.replace('▾', '');
const offered = () => screen.getAllByRole('menuitemradio').map((item) => item.textContent);
const openApp = (label: string) => {
  fireEvent.click(switcher());
  fireEvent.click(screen.getByRole('menuitemradio', { name: label }));
};
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  mocks.me.mockResolvedValue(me());
  mocks.listObjects.mockResolvedValue(OBJECTS);
  mocks.approvalCount.mockResolvedValue(2);
  mocks.backups.mockResolvedValue({ problem: null, last: null });
  mocks.apps.mockResolvedValue([SALES, CATALOG, SETUP]);
  mocks.listRecords.mockResolvedValue({ records: [], total: 0 });
  mocks.channels.mockResolvedValue([]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('understands a number pasted the way the page shows it', async () => {
  open();
  await screen.findByText('A page');
  const input = Object.assign(document.createElement('input'), { type: 'number' });
  document.body.append(input);
  fireEvent.paste(input, { clipboardData: { getData: (type: string) => (type === 'text/plain' ? '1,200' : '') } });
  expect(input.value).toBe('1200');
  // Приложение закрыли — следить больше некому.
  cleanup();
  fireEvent.paste(input, { clipboardData: { getData: (type: string) => (type === 'text/plain' ? '1,300' : '') } });
  expect(input.value).toBe('1200');
  input.remove();
});

it('tells only an administrator that the backups stopped', async () => {
  const last = new Date(2026, 11, 20, 12).getTime() / 1000;
  mocks.backups.mockResolvedValue({ problem: 'late', last });
  open();
  await screen.findByText('A page');
  expect([mocks.backups.mock.calls.length, screen.queryByText(/backup/i)]).toEqual([0, null]);
  cleanup();

  mocks.me.mockResolvedValue(me({ is_admin: true }));
  open();
  expect((await screen.findByText(/backups of the database/)).textContent).toMatch(/not being made\. The newest copy was made on 2026-12-20\./);
  cleanup();

  mocks.backups.mockResolvedValue({ problem: 'failed', last: null });
  open();
  expect((await screen.findByText(/backup of the database failed/)).textContent).toContain('There are no copies yet.');
  cleanup();

  mocks.backups.mockResolvedValue({ problem: null, last });
  open();
  await screen.findByText('A page');
  await waitFor(() => expect(mocks.backups).toHaveBeenCalled());
  expect(screen.queryByText(/backup/i)).toBeNull();
});

describe('the menu', () => {
  it('has the tabs of the open app that are open to the user', async () => {
    const router = open('/o/product/P1');
    await screen.findByText('A page');
    // Запись другого приложения открывается, а меню остаётся.
    expect(menu()).toEqual(['Home', 'Lead', 'Account', 'Reports']);
    fireEvent.click(switcher());
    expect(offered()).toEqual(['Sales', 'Catalog', 'All items']);
    // Стрелки только переводят фокус.
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement!.textContent).toBe('All items');
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(document.activeElement).toBe(switcher());
    expect(inApp()).toBe('Sales');
    expect(screen.getByRole('link', { name: 'My Approvals2' })).toBeTruthy();
    openApp('Catalog');
    await waitFor(() => expect(router.state.location.pathname).toBe('/o/product'));
    expect(menu()).toEqual(['Product']);
    openApp('All items');
    await waitFor(() => expect(router.state.location.pathname).toBe('/'));
    expect(menu()).toEqual(['Home', 'Account', 'Lead', 'Product', 'Dashboards', 'Reports']);
  });

  it('remembers the app for the user, and starts with the first one when it is gone', async () => {
    open();
    await screen.findByText('A page');
    openApp('Catalog');
    await waitFor(() => expect(inApp()).toBe('Catalog'));
    cleanup();
    open();
    await screen.findByText('A page');
    expect(inApp()).toBe('Catalog');
    cleanup();
    // Новая вкладка браузера начинает с последнего выбранного где угодно, а эта держится своего.
    localStorage.setItem('mycrm.app.U1', 'A1');
    open();
    await screen.findByText('A page');
    expect(inApp()).toBe('Catalog');
    cleanup();
    mocks.apps.mockResolvedValue([SALES]);
    open();
    await screen.findByText('A page');
    expect(inApp()).toBe('Sales');
    cleanup();
    mocks.apps.mockResolvedValue([SALES, CATALOG]);
    mocks.me.mockResolvedValue(me({ id: 'U2' }));
    open();
    await screen.findByText('A page');
    expect(inApp()).toBe('Sales');
  });

  it('goes back to the app of the page, and does not take that for a new choice', async () => {
    const router = open();
    await screen.findByText('A page');
    openApp('Catalog');
    await waitFor(() => expect(inApp()).toBe('Catalog'));
    await act(() => router.navigate(-1));
    expect([router.state.location.pathname, inApp()]).toEqual(['/', 'Sales']);
    await act(() => router.navigate(1));
    expect([router.state.location.pathname, inApp()]).toEqual(['/o/product', 'Catalog']);
    // В другой вкладке браузера тем временем выбрали своё.
    localStorage.setItem('mycrm.app.U1', 'A9');
    await act(() => router.navigate(-1));
    await act(() => router.navigate(1));
    expect([localStorage.getItem('mycrm.app.U1'), sessionStorage.getItem('mycrm.app.U1')]).toEqual(['A9', 'A2']);
  });

  it('does not give the next user the app of the previous one', async () => {
    localStorage.setItem('mycrm.app.U2', 'A1');
    mocks.me.mockResolvedValue(me({ id: 'U2' }));
    open({ pathname: '/o/product', state: { app: 'A2', user: 'U1' } });
    await screen.findByText('A page');
    expect(inApp()).toBe('Sales');
    expect(localStorage.getItem('mycrm.app.U2')).toBe('A1');
  });

  it('opens with a button on a narrow screen, and closes when a page is chosen', async () => {
    const router = open();
    await screen.findByText('A page');
    const toggle = screen.getByRole('button', { name: 'Menu' });
    const isOpen = () => [toggle.getAttribute('aria-expanded'), screen.getByRole('navigation').hasAttribute('data-open')];
    expect(isOpen()).toEqual(['false', false]);
    fireEvent.click(toggle);
    expect(isOpen()).toEqual(['true', true]);
    await act(() => router.navigate('/o/lead'));
    expect(isOpen()).toEqual(['false', false]);
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(isOpen()).toEqual(['false', false]);
    // Переход мог и не состояться: его вопрос под открытым меню не увидеть.
    fireEvent.click(toggle);
    const account = screen.getByRole('link', { name: 'Account' });
    account.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(account);
    expect([isOpen(), router.state.location.pathname]).toEqual([['false', false], '/o/lead']);
  });

  it('is full when there are no apps, with the pages of an administrator', async () => {
    mocks.apps.mockResolvedValue([]);
    mocks.me.mockResolvedValue(me({ is_admin: true, manages_pricing: true }));
    open();
    await screen.findByText('A page');
    expect(screen.queryByRole('button', { name: /^App: / })).toBeNull();
    expect(menu()).toEqual(['Home', 'Account', 'Lead', 'Product', 'Role', 'Dashboards', 'Reports', 'Price Rules', 'Price Procedures',
      'Configuration Rules', 'Document Templates', 'Billing Settings', 'Currencies', 'Languages', 'Custom labels', 'Flowman connection', 'Sales Plans', 'Object Manager', 'Apps']);
  });
});

describe('the phone', () => {
  it('stands under the pages, and going to another page does not close it', async () => {
    mocks.channels.mockResolvedValue([{ key: 'practice', kind: 'phone', label: 'Practice phone', adapter: 'practice', settings: {} }]);
    const router = open();
    await screen.findByText('A page');
    fireEvent.click(await screen.findByRole('button', { name: 'Phone' }));
    const panel = screen.getByRole('region', { name: 'Phone' });
    // Не в прокрутке страницы.
    expect([panel.closest('.content-body'), panel.closest('main') === null]).toEqual([null, false]);
    fireEvent.change(within(panel).getByLabelText('Phone number'), { target: { value: '102' } });
    await act(() => router.navigate('/o/lead'));
    expect(screen.getByRole('region', { name: 'Phone' })).toBe(panel);
    expect(within(panel).getByLabelText<HTMLInputElement>('Phone number').value).toBe('102');
  });

  it('does not let sign out in the middle of a call', async () => {
    mocks.channels.mockResolvedValue([{ key: 'practice', kind: 'phone', label: 'Practice phone', adapter: 'practice', settings: {} }]);
    mocks.describe.mockRejectedValue(new Error('not asked here'));
    mocks.phoneMatches.mockResolvedValue({ number: '102', matches: [], more: false });
    mocks.saveRecordByKey.mockResolvedValue({ id: 'R1', last_modified_date: '2026-12-28T10:00:00Z' });
    mocks.logout.mockResolvedValue(undefined);
    open();
    await screen.findByText('A page');
    fireEvent.click(await screen.findByRole('button', { name: 'Phone' }));
    fireEvent.change(screen.getByLabelText('Call me from'), { target: { value: '102' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ring' }));
    await screen.findByRole('button', { name: 'Answer' });
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('Finish the call before signing out.')).toBeTruthy();
    expect(mocks.logout).not.toHaveBeenCalled();

    // Кончился, но ещё не сохранён: выход потерял бы последнее, как и закрытие вкладки.
    let saved = (_: unknown) => {};
    mocks.saveRecordByKey.mockImplementationOnce(() => new Promise((resolve) => (saved = resolve)));
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    // Причина прежнего отказа ушла — ушёл и он.
    await waitFor(() => expect(screen.queryByText('Finish the call before signing out.')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    const unsaved = 'The call is not saved yet. Finish with it in the Phone panel, then sign out.';
    expect(await screen.findByText(unsaved)).toBeTruthy();
    expect(mocks.logout).not.toHaveBeenCalled();

    await act(async () => saved({ id: 'R1', last_modified_date: '2026-12-28T10:00:05Z' }));
    await waitFor(() => expect(screen.queryByText(unsaved)).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(mocks.logout).toHaveBeenCalled());
  });

  it('is not there without a channel', async () => {
    open();
    await screen.findByText('A page');
    await waitFor(() => expect(mocks.channels).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Phone' })).toBeNull();
  });
});

describe('the editor of flows', () => {
  const admin = { is_admin: true, manages_pricing: true };
  const start = async (flows: boolean | null) => {
    mocks.apps.mockResolvedValue([]);
    mocks.me.mockResolvedValue(me({ ...admin, flows }));
    open();
    await screen.findByText('A page');
    return screen.queryByRole('link', { name: 'Flows' });
  };

  it('is a page of its own, not a route of this one', async () => {
    const link = await start(true);
    expect(link?.getAttribute('href')).toBe('/flowman/');
    // Маршрут перехватил бы щелчок и показал «нет такой страницы».
    expect(fireEvent.click(link!)).toBe(true);
  });

  it('is on the menu when flows are broken, and not when they are off', async () => {
    const warning = () => screen.queryByText(/Flows do not work/);
    expect([await start(false), warning()].map(Boolean)).toEqual([true, true]);
    cleanup();
    expect([await start(null), warning()].map(Boolean)).toEqual([false, false]);
  });
});

describe('going to a page', () => {
  const Page = ({ name }: { name: string }) => (
    <>
      <header>
        <a className="crumb" href="/x">Leads</a>
        <h1>{name}</h1>
      </header>
      <Link to="/record/2">Next</Link>
    </>
  );
  /** Страница одна на все записи, как карточка: переход её не размонтирует. */
  const Record = () => <Page name={`Lead ${useParams().id}`} />;
  const start = async () => {
    const router = createMemoryRouter(
      [{ element: <App />, children: [
        { path: '/record/:id', element: <Record /> },
        { path: '/form', element: <input aria-label="Name" autoFocus /> },
        { path: '*', element: <p>A page</p> },
      ] }],
      { initialEntries: ['/record/1'] },
    );
    render(<StrictMode><RouterProvider router={router} /></StrictMode>);
    await screen.findByRole('heading', { name: 'Lead 1' });
    return router;
  };
  /** Прокручивается она: фокус рядом с ней отобрал бы у пробела и PageDown прокрутку. */
  const page = () => document.querySelector('.content-body');
  const press = (element: HTMLElement) => {
    element.focus();
    fireEvent.click(element);
  };

  it('names the browser tab after it', async () => {
    const router = await start();
    await waitFor(() => expect(document.title).toBe('Lead 1 · Leads · mycrm'));
    await act(() => router.navigate('/record/2'));
    await waitFor(() => expect(document.title).toBe('Lead 2 · Leads · mycrm'));
    // Заголовка нет — остаётся название программы.
    await act(() => router.navigate('/o/lead'));
    await waitFor(() => expect(document.title).toBe('mycrm'));
    await act(() => router.navigate('/record/2'));
    await waitFor(() => expect(document.title).toBe('Lead 2 · Leads · mycrm'));
    cleanup();
    expect(document.title).toBe('mycrm');
  });

  it('moves the focus to it, unless the page has taken it', async () => {
    const router = await start();
    expect(document.activeElement).toBe(document.body);
    press(screen.getByRole('link', { name: 'Next' }));
    await screen.findByRole('heading', { name: 'Lead 2' });
    expect(document.activeElement).toBe(page());
    press(screen.getByRole('link', { name: 'Account' }));
    await screen.findByText('A page');
    expect(document.activeElement).toBe(page());
    screen.getByRole('link', { name: 'Account' }).focus();
    // Тот же адрес с другими параметрами — та же страница.
    await act(() => router.navigate('/o/account?q=1'));
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Account' }));
    await act(() => router.navigate('/form'));
    expect(document.activeElement).toBe(screen.getByLabelText('Name'));
    // Страница сменилась, пока человек печатал в общем поиске: остаток набора — туда же.
    const search = screen.getByRole('combobox', { name: /Search/ });
    search.focus();
    await act(() => router.navigate('/record/2'));
    expect(document.activeElement).toBe(search);
    // Enter отправляет набранное, и дальше фокус — на том, что нашлось.
    fireEvent.change(search, { target: { value: 'acme' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    await screen.findByText('A page');
    expect([router.state.location.pathname, document.activeElement]).toEqual(['/search', page()]);
  });
});

describe('the session that has ended', () => {
  const Draft = () => <input aria-label="Draft" />;
  /** Ответ «сессии нет» на любой запрос. */
  const end = () => act(() => unauthorized());
  let unauthorized = () => {};
  const start = async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'No session' } }), { status: 401 })));
    const { api: real } = await vi.importActual<typeof import('./api')>('./api');
    unauthorized = () => void real.approvalCount().catch(() => {});
    render(<RouterProvider router={createMemoryRouter([{ element: <App />, children: [{ path: '*', element: <Draft /> }] }])} />);
    fireEvent.change(await screen.findByLabelText('Draft'), { target: { value: 'typed' } });
    end();
    await screen.findByRole('dialog', { name: 'Sign in again' });
  };
  const signIn = (user: string) => {
    mocks.login.mockResolvedValue(me({ id: user }));
    change('Password', 'secret');
    click('Sign in');
  };
  afterEach(() => vi.unstubAllGlobals());

  it('asks to sign in over the page, and gives the page back as it was', async () => {
    await start();
    expect(document.querySelector('.shell')!.hasAttribute('inert')).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Username').value).toBe('ann');
    expect(document.activeElement).toBe(screen.getByLabelText('Password'));
    signIn('U1');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.querySelector('.shell')!.hasAttribute('inert')).toBe(false);
    expect(screen.getByLabelText<HTMLInputElement>('Draft').value).toBe('typed');
  });

  it('loads a page that could not load without a session', async () => {
    const load = vi.fn().mockRejectedValueOnce(new ApiError(401, 'unauthorized', 'No session', null)).mockResolvedValue('The list');
    const List = () => {
      const { data, error } = useAsync(load, []);
      return <p>{error ? 'An error' : (data as string | null) ?? 'Loading…'}</p>;
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'unauthorized' } }), { status: 401 })));
    const { api: real } = await vi.importActual<typeof import('./api')>('./api');
    render(<RouterProvider router={createMemoryRouter([{ element: <App />, children: [{ path: '*', element: <List /> }] }])} />);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    await act(async () => void (await real.approvalCount().catch(() => {})));
    expect(screen.queryByText('An error')).toBeNull();
    signIn('U1');
    expect(await screen.findByText('The list')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('leaves nothing of it to another user', async () => {
    await start();
    signIn('U2');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await screen.findByLabelText<HTMLInputElement>('Draft')).value).toBe('');
  });
});

describe('Sign out', () => {
  const Form = () => (
    <>
      <LeaveGuard />
      <p>A form</p>
    </>
  );
  const start = async (at: string) => {
    mocks.logout.mockResolvedValue(undefined);
    const router = createMemoryRouter([{ element: <App />, children: [{ path: '/form', element: <Form /> }, { path: '*', element: <p>A page</p> }] }], { initialEntries: [at] });
    render(<StrictMode><RouterProvider router={router} /></StrictMode>);
    await screen.findByText(at === '/form' ? 'A form' : 'A page');
    // Сторож встаёт следом за страницей.
    await act(async () => {});
    screen.getByRole('button', { name: 'Sign out' }).focus();
    click('Sign out');
    return router;
  };

  it('goes to the first page, and then out', async () => {
    const router = await start('/o/lead');
    await screen.findByRole('heading', { name: 'mycrm' });
    expect([mocks.logout.mock.calls.length, router.state.location.pathname]).toEqual([1, '/']);
  });

  it('asks about what is not saved first', async () => {
    const router = await start('/form');
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect([mocks.logout.mock.calls.length, router.state.location.pathname]).toEqual([0, '/form']);
    // Вопрос ушёл вместе с нажатой кнопкой: фокус там, откуда уходили.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Sign out' }));
    click('Sign out');
    fireEvent.click(await screen.findByRole('button', { name: 'Leave' }));
    await screen.findByRole('heading', { name: 'mycrm' });
    expect([mocks.logout.mock.calls.length, router.state.location.pathname]).toEqual([1, '/']);
  });

  it('leaves the user in when the server did not answer', async () => {
    mocks.logout.mockRejectedValue(new Error('no network'));
    open();
    await screen.findByText('A page');
    click('Sign out');
    expect(await screen.findByText('Could not sign out. Try again.')).toBeTruthy();
    expect(screen.getByText('A page')).toBeTruthy();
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
    fireEvent.click(switcher());
    await waitFor(() => expect(offered()[0]).toBe('Catalog'));
  });

  it('makes an app of chosen tabs for chosen roles', async () => {
    const router = open('/apps/new');
    await screen.findByRole('heading', { name: 'New app' });
    change('Name', 'Desk');
    addFrom(screen.getByLabelText('Add a tab'), 'object:lead');
    addFrom(screen.getByLabelText('Add a tab'), 'page:reports');
    expect(screen.queryByRole('option', { name: 'Reports' })).toBeNull();
    click('Move Reports up');
    click('Remove Home');
    change('Seen by', 'roles');
    click('Save');
    await screen.findByText(/Choose a role/);
    expect(mocks.createApp).not.toHaveBeenCalled();
    change('Seen by', 'admins');
    const read = mocks.apps.mock.calls.length;
    mocks.createApp.mockImplementation(async (body) => setup({ id: 'A9', label: 'Desk', tabs: body.tabs }, { audience: 'admins' }));
    mocks.app.mockResolvedValue(setup({ id: 'A9', label: 'Desk', tabs: tabs('/reports', 'lead') }, { audience: 'admins' }));
    click('Save');
    await waitFor(() => expect(router.state.location.pathname).toBe('/apps/A9'));
    expect(mocks.createApp).toHaveBeenCalledWith({ label: 'Desk', audience: 'admins', roles: [], tabs: tabs('/reports', 'lead') });
    // Меню перечитано.
    await waitFor(() => expect(mocks.apps.mock.calls.length).toBeGreaterThan(read));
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

  it('keeps the focus when a tab is removed and when it asks about deleting', async () => {
    mocks.app.mockResolvedValue(setup(CATALOG));
    open('/apps/A2');
    await screen.findByRole('heading', { name: 'Catalog' });
    const press = (name: string) => {
      screen.getByRole('button', { name }).focus();
      click(name);
    };
    const focused = () => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent;
    addFrom(screen.getByLabelText('Add a tab'), 'object:lead');
    press('Remove Price Rules');
    expect(focused()).toBe('Remove Lead');
    press('Remove Lead');
    expect(focused()).toBe('Remove Product');
    press('Remove Product');
    expect(document.activeElement).toBe(screen.getByLabelText('Add a tab'));
    press('Delete the app…');
    expect(focused()).toBe('Cancel');
    press('Cancel');
    expect(focused()).toBe('Delete the app…');
  });

  it('stays in its app with unsaved changes, and asks about leaving once', async () => {
    mocks.app.mockResolvedValue(setup(SALES));
    const router = open('/apps/A1');
    await screen.findByRole('heading', { name: 'Sales' });
    change('Name', 'Selling');
    openApp('Catalog');
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Stay' }));
    expect(inApp()).toBe('Sales');
    expect(localStorage.length + sessionStorage.length).toBe(0);
    // Сохранили вместо ответа: вопрос больше не вернётся.
    openApp('Catalog');
    await screen.findByRole('alertdialog');
    mocks.replaceApp.mockResolvedValue(setup({ ...SALES, label: 'Selling' }));
    click('Save');
    await screen.findByText('The app is saved.');
    change('Name', 'Selling!');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    openApp('Catalog');
    fireEvent.click(await screen.findByRole('button', { name: 'Discard them' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/o/product'));
    expect(inApp()).toBe('Catalog');
  });

  it('keeps the menu and the page when they cannot be read again', async () => {
    mocks.app.mockResolvedValue(setup(CATALOG));
    open('/apps/A2');
    await screen.findByRole('heading', { name: 'Catalog' });
    // Вкладки Home нет — и страницу показать негде.
    expect(screen.queryByRole('link', { name: 'Home page' })).toBeNull();
    mocks.apps.mockRejectedValueOnce(new Error('No connection'));
    mocks.replaceApp.mockResolvedValue(setup({ ...CATALOG, label: 'Goods' }));
    change('Name', 'Goods');
    click('Save');
    await screen.findByText('No connection');
    expect(screen.getByRole('heading', { name: 'Goods' })).toBeTruthy();
    expect(inApp()).toBe('Sales');
    click('Try again');
    await waitFor(() => expect(screen.queryByText('No connection')).toBeNull());
  });
});
