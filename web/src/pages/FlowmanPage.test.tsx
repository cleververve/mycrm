// @vitest-environment jsdom
// Подключение Flowman (docs/flows.md, MC-74). Подменён `fetch`: видно, что уходит серверу.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, Link, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ObjectInfo } from '../api';
import { closingWarns } from '../test/dom';
import { FlowmanPage } from './FlowmanPage';

const app = vi.hoisted(() => ({ objects: [] as unknown[] }));
vi.mock('../App', () => ({ useObjects: () => app }));

const TOKEN = 'flowman_pat_not-a-real-token';
const SAVED = { url: 'https://flows.example.com/', token_tail: 'wxyz' };

type Answer = [status: number, payload?: unknown];
/** Ответы сервера: «метод путь» → ответ; запрос без ответа роняет тест. */
let routes: Record<string, (body: unknown) => Answer | Promise<Answer>>;
let sent: { method: string; path: string; body: unknown }[];
const refused = (status: number, code: string, message: string, field: string | null = null): Answer => [status, { error: { code, message, field } }];
const requests = (method: string, path: string) => sent.filter((r) => r.method === method && r.path === path);

beforeEach(() => {
  sent = [];
  app.objects = [{ name: 'deal', label: 'Deal' }, { name: 'account', label: 'Account' }, { name: 'app_user', label: 'User' }] as ObjectInfo[];
  routes = {
    'GET /api/flowman': () => [200, SAVED],
    'GET /api/flowman/flows': () => [200, { flows: [{ id: 7, name: 'Check', description: null }, { id: 8, name: 'Send', description: null }] }],
    'GET /api/objects/deal/flows': () => [200, { flows: [{ id: 'F1', label: 'Discounts', flow_id: 7 }, { id: 'F2', label: 'By address', flow_id: null }] }],
    'GET /api/objects/account/flows': () => [200, { flows: [] }],
  };
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
    sent.push({ method: init.method!, path, body });
    const handler = routes[`${init.method} ${path}`];
    if (!handler) throw new Error(`Unexpected request: ${init.method} ${path}`);
    const [status, payload] = await handler(body);
    return new Response(status === 204 ? null : JSON.stringify(payload), { status });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function open() {
  const router = createMemoryRouter(
    [
      {
        element: (
          <>
            <Link to="/elsewhere">Elsewhere</Link>
            <Outlet />
          </>
        ),
        children: [
          { path: '/flowman', element: <FlowmanPage /> },
          { path: '/elsewhere', element: <p>Another page</p> },
        ],
      },
    ],
    { initialEntries: ['/flowman'] },
  );
  render(<RouterProvider router={router} />);
  await screen.findByLabelText('Address of Flowman');
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const input = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string) => fireEvent.change(input(label), { target: { value } });
const described = (label: string) => input(label).getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent);

describe('the connection of Flowman', () => {
  it('is set up with an address and a token, and is checked at once', async () => {
    routes['GET /api/flowman'] = () => [200, null];
    routes['PUT /api/flowman'] = () => [200, SAVED];
    await open();
    expect(screen.queryByRole('region', { name: 'Connection' })).toBeNull();
    screen.getByText(/The token lets CRM do everything this user can do/);
    type('Access token', TOKEN);
    click('Save');
    expect(described('Address of Flowman')).toContain('Enter the address of Flowman.');
    expect(document.activeElement).toBe(input('Address of Flowman'));
    type('Address of Flowman', 'https://flows.example.com');
    expect(input('Address of Flowman').getAttribute('aria-invalid')).toBe('false');
    expect(described('Address of Flowman')).not.toContain('Enter the address of Flowman.');
    type('Access token', ' ');
    click('Save');
    expect(described('Access token')).toContain('Enter the access token.');
    expect(document.activeElement).toBe(input('Access token'));
    expect(requests('PUT', '/api/flowman')).toEqual([]);
    type('Address of Flowman', ' https://flows.example.com ');
    type('Access token', ` ${TOKEN} `);
    expect([input('Access token').type, input('Access token').autocomplete]).toEqual(['password', 'off']);
    click('Save');
    await screen.findByText('Connected, 2 flows');
    expect(requests('PUT', '/api/flowman').map((r) => r.body)).toEqual([{ url: 'https://flows.example.com', token: TOKEN }]);
    // Токена на странице больше нет, только его конец.
    expect([input('Address of Flowman').value, input('Access token').value]).toEqual(['https://flows.example.com/', '']);
    expect(described('Access token')).toEqual(['Saved: ••••wxyz. Leave blank to keep it; another server needs a new one.']);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Flowman' }));
    expect(closingWarns()).toBe(false);
  });

  it('keeps the token unless a new one is typed', async () => {
    routes['PUT /api/flowman'] = () => refused(400, 'validation_failed', 'the server is another one: enter its access token', 'token');
    await open();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
    type('Address of Flowman', 'https://other.example.com');
    expect(closingWarns()).toBe(true);
    click('Save');
    await screen.findByText('the server is another one: enter its access token');
    expect(requests('PUT', '/api/flowman').map((r) => r.body)).toEqual([{ url: 'https://other.example.com' }]);
    expect(input('Access token').getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(input('Access token'));
    // Набранное осталось; вернули прежний адрес — и другого токена не нужно.
    expect(input('Address of Flowman').value).toBe('https://other.example.com');
    type('Address of Flowman', SAVED.url);
    expect(screen.queryByText('the server is another one: enter its access token')).toBeNull();
    expect(requests('GET', '/api/flowman/flows')).toEqual([]);
  });

  it('warns that chosen flows keep their numbers when the address changes', async () => {
    routes['PUT /api/flowman'] = () => [200, { url: 'https://other.example.com/', token_tail: 'abcd' }];
    await open();
    // Тот же адрес, набранный иначе, — не другой Flowman.
    type('Address of Flowman', 'https://flows.example.com');
    expect(requests('GET', '/api/objects/deal/flows')).toEqual([]);
    type('Address of Flowman', 'https://other.example.com');
    const link = await screen.findByRole('link', { name: 'Discounts' });
    expect(link.getAttribute('href')).toBe('/setup/deal/flows/F1');
    screen.getByText(/in another Flowman the same numbers belong to other flows/);
    // Подписка с ручным адресом ни при чём.
    expect(screen.queryByRole('link', { name: 'By address' })).toBeNull();
    type('Access token', TOKEN);
    click('Save');
    await screen.findByText('Connected, 2 flows');
    // Выбирать заново — теперь: перечень на месте.
    screen.getByRole('link', { name: 'Discounts' });
  });

  it('does not warn about the address when no flow is chosen from the list', async () => {
    routes['GET /api/objects/deal/flows'] = () => [200, { flows: [{ id: 'F2', label: 'By address', flow_id: null }] }];
    await open();
    type('Address of Flowman', 'https://other.example.com');
    await waitFor(() => expect(requests('GET', '/api/objects/account/flows')).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText(/another Flowman/)).toBeNull();
  });

  it('warns about the address even when the chosen flows cannot be read', async () => {
    routes['GET /api/objects/deal/flows'] = () => refused(500, 'internal', 'broken');
    await open();
    type('Address of Flowman', 'https://other.example.com');
    await screen.findByText(/in another Flowman the same numbers belong to other flows/);
  });

  it.each([
    ['flowman_refused', 'Flowman does not accept the access token'],
    ['flowman_unavailable', 'Flowman did not answer'],
  ])('is checked by hand, and the reason is shown: %s', async (code, message) => {
    routes['GET /api/flowman/flows'] = () => refused(502, code, message);
    await open();
    click('Check the connection');
    screen.getByText('Checking…');
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    routes['GET /api/flowman/flows'] = () => [200, { flows: [] }];
    click('Check the connection');
    await screen.findByText('Connected, no flows for records yet');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the answer to the last check, not to the one before', async () => {
    routes['PUT /api/flowman'] = () => [200, { url: 'https://other.example.com/', token_tail: 'abcd' }];
    let answer = (_: Answer) => {};
    routes['GET /api/flowman/flows'] = () => new Promise<Answer>((resolve) => (answer = resolve));
    await open();
    click('Check the connection');
    await waitFor(() => expect(requests('GET', '/api/flowman/flows')).toHaveLength(1));
    routes['GET /api/flowman/flows'] = () => refused(502, 'flowman_refused', 'Flowman refused the access token');
    type('Address of Flowman', 'https://other.example.com');
    type('Access token', TOKEN);
    click('Save');
    await screen.findByText('Flowman refused the access token');
    await act(async () => answer([200, { flows: [] }]));
    screen.getByText('Flowman refused the access token');
    expect(screen.queryByText(/^Connected/)).toBeNull();
  });

  it('is removed after a question', async () => {
    routes['DELETE /api/flowman'] = () => [204];
    await open();
    click('Disconnect…');
    expect(document.activeElement?.textContent).toBe('Keep it');
    click('Keep it');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Disconnect…' }));
    expect(requests('DELETE', '/api/flowman')).toEqual([]);
    click('Disconnect…');
    click('Disconnect Flowman');
    await screen.findByText('Flowman is disconnected.');
    expect([input('Address of Flowman').value, screen.queryByRole('region', { name: 'Connection' })]).toEqual(['', null]);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Flowman' }));
  });

  it('is not removed while flows chosen from its list are used, and names them', async () => {
    routes['DELETE /api/flowman'] = () => refused(409, 'in_use', 'some objects use it');
    await open();
    click('Disconnect…');
    click('Disconnect Flowman');
    await screen.findByText(/^Flowman cannot be disconnected/);
    await screen.findByRole('link', { name: 'Discounts' });
    expect(input('Address of Flowman').value).toBe('https://flows.example.com/');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Disconnect…' }));
  });

  it('asks before leaving a typed token', async () => {
    await open();
    type('Access token', TOKEN);
    fireEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));
    await screen.findByRole('alertdialog');
    click('Keep editing');
    expect(input('Access token').value).toBe(TOKEN);
  });
});
