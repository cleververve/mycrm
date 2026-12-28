// @vitest-environment jsdom
// Подписки на события записей (docs/flows.md, MC-64). Подменён `fetch`: видно, что уходит серверу.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Link, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Flow, FlowDelivery, FlowInput, ObjectInfo } from '../api';
import { FlowList } from '../components/FlowList';
import { testField, testInvoice } from '../test/describe';
import { closingWarns } from '../test/dom';
import { FlowPage } from './FlowPage';

const app = vi.hoisted(() => ({ objects: [] as unknown[], me: null as unknown }));
vi.mock('../App', () => ({ useObjects: () => app }));

const SECRET = 'not-a-real-secret-0123';
const flow = (extra: Partial<Flow> = {}): Flow => ({
  id: 'F1',
  kind: 'events',
  roles: [],
  label: 'Send to billing',
  is_active: true,
  events: ['created', 'changed'],
  watched_fields: ['amount'],
  sent_fields: ['name', 'amount'],
  ignored_user: { id: 'U7', name: 'Robot' },
  condition: null,
  on_failure: null,
  is_own: false,
  flow_id: null,
  flow_name: null,
  host: 'flows.example.com',
  counts: { pending: 3, failed: 1 },
  last_done_at: null,
  ...extra,
});
const delivery = (extra: Partial<FlowDelivery> = {}): FlowDelivery => ({
  id: 'D1',
  call_id: null,
  event: 'changed',
  record_id: 'a01000001',
  record_name: 'INV-7',
  status: 'failed',
  attempts: 4,
  next_try_at: null,
  error: 'answered 404',
  run_id: null,
  run_status: null,
  run_error: null,
  run_ended_at: null,
  created_date: '2026-12-26T08:00:00Z',
  finished_date: '2026-12-26T08:01:00Z',
  ...extra,
});

type Answer = [status: number, payload?: unknown];
type Handler = (body: unknown, url: URL) => Answer | Promise<Answer>;
/** Ответы сервера: «метод путь» → ответ; запрос без ответа роняет тест. */
let routes: Record<string, Handler>;
let sent: { method: string; path: string; body: unknown }[];
const FLOWS = '/api/objects/invoice/flows';
const refused = (status: number, code: string, message: string, field: string | null = null): [number, unknown] => [status, { error: { code, message, field } }];
const requests = (method: string, path: string) => sent.filter((r) => r.method === method && r.path.split('?')[0] === path);

/** Flowman подключён, и в его списке эти флоу. */
const CONNECTED = { url: 'https://flows.example.com/', token_tail: 'wxyz' };
const LISTED = [
  { id: 7, name: 'Check the discount', description: 'Refuses more than 30%' },
  { id: 8, name: 'Send to billing', description: null },
];
function connect(flows: unknown[] = LISTED) {
  routes['GET /api/flowman'] = () => [200, CONNECTED];
  routes['GET /api/flowman/flows'] = () => [200, { flows, is_own: false }];
}
/** Флоу до сохранения со всем, что у него бывает. */
const before = (extra: Partial<Flow> = {}) =>
  flow({
    kind: 'before',
    label: 'Discounts',
    condition: { logic: 'or', conditions: [{ field: 'amount', op: 'gt', value: 100 }, { field: '$record', op: 'new' }] },
    on_failure: 'skip',
    flow_id: 7,
    flow_name: 'Check the discount',
    counts: { pending: 0, failed: 0 },
    ...extra,
  });
/** Что ушло на сохранение подписки F1. */
const saved = () => requests('PUT', `${FLOWS}/F1`).map((r) => r.body as FlowInput);
/** Открывает подписку, которую сервер сохраняет такой, какой её прислали. */
async function openSaved(one: Flow) {
  routes[`GET ${FLOWS}`] = () => [200, { flows: [one] }];
  routes[`PUT ${FLOWS}/F1`] = () => [200, one];
  open('F1');
  await screen.findByLabelText('Name');
}

beforeEach(() => {
  sent = [];
  app.objects = [];
  app.me = null;
  routes = {
    'GET /api/objects/invoice': () => [
      200,
      testInvoice([
        testField('id', 'id', { system: true, label: 'Record ID' }),
        testField('name', 'text', { system: true, label: 'Number' }),
        testField('amount', 'decimal', { label: 'Amount' }),
        testField('stage', 'picklist', { label: 'Stage' }),
        testField('margin', 'decimal', { label: 'Margin', formula: 'amount * 2' }),
        testField('last_modified_date', 'datetime', { system: true, label: 'Last Modified Date' }),
      ]),
    ],
    [`GET ${FLOWS}`]: () => [200, { flows: [flow()] }],
    'GET /api/flowman': () => [200, null],
    [`GET ${FLOWS}/F1/deliveries`]: () => [200, { total: 0, rows: [] }],
  };
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const url = new URL(path, 'http://crm');
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
    sent.push({ method: init.method!, path, body });
    const handler = routes[`${init.method} ${url.pathname}`];
    if (!handler) throw new Error(`Unexpected request: ${init.method} ${path}`);
    const [status, payload] = await handler(body, url);
    return new Response(status === 204 ? null : JSON.stringify(payload), { status });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function open(id?: string) {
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
          { path: '/setup/:object', element: <FlowList object="invoice" /> },
          { path: '/setup/:object/flows/:id', element: <FlowPage /> },
          { path: '/elsewhere', element: <p>Another page</p> },
        ],
      },
    ],
    { initialEntries: [id === undefined ? '/setup/invoice' : `/setup/invoice/flows/${id}`] },
  );
  render(<RouterProvider router={router} />);
  return router;
}
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const input = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const group = (name: string) => within(screen.getByRole('group', { name }));
const names = (name: string) => group(name).getAllByRole('checkbox').map((box) => box.closest('label')!.textContent);

describe('the flows of an object', () => {
  it('are listed with what waits and what failed', async () => {
    routes[`GET ${FLOWS}`] = () => [200, { flows: [flow(), flow({ id: 'F2', label: 'Paused', is_active: false, last_done_at: '2026-12-26T08:00:00Z' })] }];
    open();
    expect((await screen.findByRole('link', { name: 'Send to billing' })).getAttribute('href')).toBe('/setup/invoice/flows/F1');
    const [, first, second] = screen.getAllByRole('row').map((row) => [...row.querySelectorAll('td')].slice(0, 7).map((cell) => cell.textContent));
    expect(first).toEqual(['Send to billing', 'After saving: Created, Changed', 'flows.example.com', 'Yes', '3', '1', '–']);
    expect(second!.slice(3, 6)).toEqual(['No', '3', '1']);
    expect(second![6]).toContain('2026');
    expect(screen.getByRole('link', { name: 'New flow' }).getAttribute('href')).toBe('/setup/invoice/flows/new');
  });

  it('say who sees a button', async () => {
    const button = (id: string, roles: Flow['roles']) => flow({ id, label: id, kind: 'button', events: [], roles });
    routes[`GET ${FLOWS}`] = () => [200, { flows: [button('B1', [{ id: 'R1', name: 'Sales' }, { id: 'R2', name: 'Support' }]), button('B2', [])] }];
    open();
    await screen.findByRole('link', { name: 'B1' });
    expect(screen.getAllByRole('row').slice(1).map((row) => row.querySelectorAll('td')[1]!.textContent)).toEqual(['Button for Sales, Support', 'Button for administrators only']);
  });

  it('say when they run, which flow it is and whether it is for every record', async () => {
    const after = flow({ id: 'F2', flow_id: 8, flow_name: 'Send to billing', label: 'Billing', events: ['deleted'], counts: { pending: 2, failed: 0 } });
    routes[`GET ${FLOWS}`] = () => [200, { flows: [before(), after] }];
    open();
    await screen.findByRole('link', { name: 'Discounts' });
    const rows = screen.getAllByRole('row').slice(1).map((row) => [...row.querySelectorAll('td')].slice(1, 6).map((cell) => cell.textContent));
    // Доставок у флоу до сохранения не бывает.
    expect(rows).toEqual([
      ['Before saving: Created, ChangedOnly records that meet conditions', 'Check the discount', 'Yes', '–', '–'],
      ['After saving: Deleted', 'Send to billing', 'Yes', '2', '0'],
    ]);
    click('Delete Discounts…');
    screen.getByText('Records will be saved without it.');
    expect(screen.queryByText(/will not be sent/)).toBeNull();
  });

  it.each([
    [{ pending: 2, failed: 1 }, 'Records will be saved without it. 2 waiting deliveries will not be sent. 1 failed delivery cannot be retried any more.'],
    [{ pending: 0, failed: 4 }, 'Records will be saved without it. 4 failed deliveries cannot be retried any more.'],
  ])('count what is left from the time before the kind was switched: %j', async (counts, question) => {
    routes[`GET ${FLOWS}`] = () => [200, { flows: [before({ counts })] }];
    open();
    await screen.findByRole('link', { name: 'Discounts' });
    expect([...screen.getAllByRole('row')[1]!.querySelectorAll('td')].slice(4, 6).map((cell) => cell.textContent)).toEqual([String(counts.pending), String(counts.failed)]);
    click('Delete Discounts…');
    screen.getByText(question);
  });

  it('may be none', async () => {
    routes[`GET ${FLOWS}`] = () => [200, { flows: [] }];
    open();
    await screen.findByRole('link', { name: 'New flow' });
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('are deleted after a warning about waiting deliveries', async () => {
    routes[`DELETE ${FLOWS}/F1`] = () => [204];
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Send to billing…' }));
    screen.getByText('3 waiting deliveries will not be sent.');
    expect(document.activeElement?.textContent).toBe('Keep it');
    click('Keep it');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete Send to billing…' }));
    expect(requests('DELETE', `${FLOWS}/F1`)).toEqual([]);
    click('Delete Send to billing…');
    click('Delete Send to billing');
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Send to billing' })).toBeNull());
    expect(requests('DELETE', `${FLOWS}/F1`)).toHaveLength(1);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Flows' }));
  });

  it('stops offering a new one at the limit', async () => {
    routes[`GET ${FLOWS}`] = () => [200, { flows: Array.from({ length: 20 }, (_, i) => flow({ id: `F${i}`, label: `Flow ${i}` })) }];
    open();
    await screen.findByText('An object can have up to 20 flows.');
    expect(screen.queryByRole('link', { name: 'New flow' })).toBeNull();
  });
});

describe('a flow', () => {
  it('is created with everything the server needs', async () => {
    routes[`POST ${FLOWS}`] = () => [201, flow({ id: 'F9', label: 'Billing' })];
    routes[`GET ${FLOWS}/F9/deliveries`] = () => [200, { total: 0, rows: [] }];
    routes['GET /api/records/app_user'] = () => [200, { records: [{ id: 'U7', name: 'Robot' }], total: 1, limit: 8, offset: 0 }];
    const router = open('new');
    await screen.findByLabelText('Name');
    // Доставок у несохранённой ещё нет.
    expect(screen.queryByRole('region', { name: 'Deliveries' })).toBeNull();
    type('Name', ' Billing ');
    click('Save');
    // Чего не хватает — у полей, фокус — в первом из них; серверу ничего не ушло.
    screen.getByText('Choose at least one event.');
    screen.getByText('Enter the webhook address of the flow.');
    screen.getByText('Enter or generate the signing secret.');
    expect(document.activeElement).toBe(input('Created'));
    expect(requests('POST', FLOWS)).toEqual([]);

    fireEvent.click(input('Changed'));
    expect(screen.queryByText('Choose at least one event.')).toBeNull();
    fireEvent.click(input('Created'));
    fireEvent.click(group('Changed fields to watch').getByLabelText('Stage'));
    fireEvent.click(group('Record fields to send').getByLabelText('Last Modified Date'));
    fireEvent.click(group('Record fields to send').getByLabelText('Number'));
    fireEvent.focus(input('Ignore changes made by'));
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Robot' }));
    type('Webhook URL', 'https://flows.example.com/webhook/abc');
    type('Signing secret', 'short');
    click('Save');
    screen.getByText('The secret must be 16 to 200 characters long.');
    type('Signing secret', SECRET);
    click('Save');
    await waitFor(() => expect(router.state.location.pathname).toBe('/setup/invoice/flows/F9'));
    expect(requests('POST', FLOWS).map((r) => r.body)).toEqual([
      {
        label: 'Billing',
        is_active: true,
        events: ['created', 'changed'],
        watched_fields: ['stage'],
        sent_fields: ['name', 'last_modified_date'],
        ignored_user_id: 'U7',
        url: 'https://flows.example.com/webhook/abc',
        secret: SECRET,
      },
    ]);
  });

  it('keeps the saved address and secret unless new ones are typed', async () => {
    routes[`PUT ${FLOWS}/F1`] = (body) => [200, flow({ label: (body as { label: string }).label, host: 'other.example.com' })];
    open('F1');
    await screen.findByLabelText('Name');
    expect([input('Webhook URL').value, input('Signing secret').value]).toEqual(['', '']);
    screen.getByText('An address on flows.example.com is saved; leave blank to keep.');
    screen.getByText('Saved; leave blank to keep.');
    expect([input('Signing secret').type, input('Signing secret').autocomplete]).toEqual(['password', 'new-password']);
    type('Name', 'Renamed');
    click('Save');
    await screen.findByText('Saved.');
    expect(requests('PUT', `${FLOWS}/F1`)[0]!.body).toEqual({
      label: 'Renamed',
      is_active: true,
      events: ['created', 'changed'],
      watched_fields: ['amount'],
      sent_fields: ['name', 'amount'],
      ignored_user_id: 'U7',
    });
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Renamed' }));

    type('Webhook URL', 'http://other.example.com/webhook/x');
    type('Signing secret', SECRET);
    click('Save');
    await waitFor(() => expect(requests('PUT', `${FLOWS}/F1`)).toHaveLength(2));
    expect(requests('PUT', `${FLOWS}/F1`)[1]!.body).toMatchObject({ url: 'http://other.example.com/webhook/x', secret: SECRET });
    // Сохранённое со страницы уходит.
    await waitFor(() => expect([input('Webhook URL').value, input('Signing secret').value]).toEqual(['', '']));
    screen.getByText('An address on other.example.com is saved; leave blank to keep.');
  });

  it('watches fields only for the changed event', async () => {
    routes[`PUT ${FLOWS}/F1`] = () => [200, flow({ events: ['created'], watched_fields: [] })];
    open('F1');
    await screen.findByLabelText('Name');
    // Формул нет ни здесь, ни там; за «кто и когда изменил» не следят, но отправить его можно.
    expect(names('Changed fields to watch')).toEqual(['Number', 'Amount', 'Stage']);
    expect(names('Record fields to send')).toEqual(['Number', 'Amount', 'Stage', 'Last Modified Date']);
    screen.getByText('Other changes do not start the flow.');
    fireEvent.click(group('Changed fields to watch').getByLabelText('Amount'));
    screen.getByText('None chosen: any change starts the flow.');
    fireEvent.click(group('Changed fields to watch').getByLabelText('Amount'));
    fireEvent.click(input('Changed'));
    expect(screen.queryByRole('group', { name: 'Changed fields to watch' })).toBeNull();
    click('Save');
    await screen.findByText('Saved.');
    expect(requests('PUT', `${FLOWS}/F1`)[0]!.body).toMatchObject({ events: ['created'], watched_fields: [] });
  });

  it('shows a refusal at its field, and one about no field above the form', async () => {
    routes[`PUT ${FLOWS}/F1`] = () => refused(422, 'validation_failed', 'the address must end with /webhook/<id>', 'url');
    open('F1');
    await screen.findByLabelText('Name');
    type('Webhook URL', 'https://flows.example.com/');
    click('Save');
    const message = await screen.findByText('the address must end with /webhook/<id>');
    const url = input('Webhook URL');
    expect([url.getAttribute('aria-invalid'), url.getAttribute('aria-describedby')]).toEqual(['true', message.id]);
    expect(document.activeElement).toBe(url);
    expect(screen.queryByRole('alert')).toBeNull();
    // Набранное осталось; исправляют — ошибка уходит.
    expect(url.value).toBe('https://flows.example.com/');
    type('Webhook URL', 'https://flows.example.com/webhook/a');
    expect(screen.queryByText('the address must end with /webhook/<id>')).toBeNull();

    routes[`PUT ${FLOWS}/F1`] = () => refused(409, 'conflict', 'someone else is saving it');
    click('Save');
    expect((await screen.findByRole('alert')).textContent).toBe('someone else is saving it');
  });

  it('generates a secret, shows it until it is saved and never puts it into the YAML', async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal('navigator', Object.create(navigator, { clipboard: { value: { writeText } } }));
    routes[`PUT ${FLOWS}/F1`] = () => [200, flow()];
    open('F1');
    await screen.findByLabelText('Name');
    click('Generate');
    const secret = screen.getByLabelText('Generated secret').textContent!;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(input('Signing secret').value).toBe(secret);
    click('Copy secret');
    await screen.findByText('Copied.');
    expect(writeText).toHaveBeenLastCalledWith(secret);
    click('Copy YAML');
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText).toHaveBeenLastCalledWith(
      'schedule:\n  webhook:\n    respond: accepted\n    dedupe:\n      key: ".payload.id"\n    hmac:\n      credential: crm-invoice\n',
    );
    click('Save');
    await screen.findByText('Saved.');
    expect(requests('PUT', `${FLOWS}/F1`)[0]!.body).toMatchObject({ secret });
    expect(screen.queryByLabelText('Generated secret')).toBeNull();
  });

  it('asks before leaving a draft', async () => {
    const router = open('F1');
    await screen.findByLabelText('Name');
    expect(closingWarns()).toBe(false);
    type('Signing secret', SECRET);
    expect(closingWarns()).toBe(true);
    fireEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));
    await screen.findByRole('alertdialog');
    click('Keep editing');
    expect(router.state.location.pathname).toBe('/setup/invoice/flows/F1');
    expect(input('Signing secret').value).toBe(SECRET);
    fireEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));
    await screen.findByRole('alertdialog');
    click('Leave');
    await screen.findByText('Another page');
  });

  it('does not call back someone who left before it was created', async () => {
    let answer!: (created: Answer) => void;
    routes[`POST ${FLOWS}`] = () => new Promise<Answer>((resolve) => (answer = resolve));
    const router = open('new');
    await screen.findByLabelText('Name');
    type('Name', 'Billing');
    fireEvent.click(input('Created'));
    type('Webhook URL', 'https://flows.example.com/webhook/abc');
    type('Signing secret', SECRET);
    click('Save');
    await waitFor(() => expect(requests('POST', FLOWS)).toHaveLength(1));
    fireEvent.click(screen.getByRole('link', { name: 'Elsewhere' }));
    await screen.findByRole('alertdialog');
    click('Leave');
    await screen.findByText('Another page');
    answer([201, flow({ id: 'F9' })]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(router.state.location.pathname).toBe('/elsewhere');
  });

  it('is a button for chosen roles, without events', async () => {
    routes[`POST ${FLOWS}`] = () => [201, flow({ id: 'F9' })];
    routes[`GET ${FLOWS}/F9/deliveries`] = () => [200, { total: 0, rows: [] }];
    routes['GET /api/records/role'] = () => [200, { records: [{ id: 'R1', name: 'Sales' }, { id: 'R2', name: 'Support' }], total: 2, limit: 8, offset: 0 }];
    const router = open('new');
    await screen.findByLabelText('Name');
    // Выбранное для событий в кнопку не уходит.
    fireEvent.click(input('Changed'));
    fireEvent.click(group('Changed fields to watch').getByLabelText('Stage'));
    fireEvent.click(input('When a button is pressed'));
    expect(screen.queryByRole('group', { name: 'Events' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Changed fields to watch' })).toBeNull();
    expect(screen.queryByLabelText('Ignore changes made by')).toBeNull();
    screen.getByText(/even if the user who pressed the button cannot see them/);
    screen.getByText(/An inactive button is not shown/);
    type('Name', 'Send to billing');
    type('Webhook URL', 'https://flows.example.com/webhook/abc');
    type('Signing secret', SECRET);
    click('Save');
    screen.getByText('Choose at least one role.');
    expect(document.activeElement).toBe(input('Roles that see the button'));
    for (const name of ['Sales', 'Support']) {
      fireEvent.focus(input('Roles that see the button'));
      fireEvent.mouseDown(await screen.findByRole('option', { name }));
    }
    expect(screen.queryByText('Choose at least one role.')).toBeNull();
    screen.getByRole('button', { name: 'Remove role Sales' }).focus();
    click('Remove role Sales');
    expect(document.activeElement).toBe(input('Roles that see the button'));
    click('Save');
    await waitFor(() => expect(router.state.location.pathname).toBe('/setup/invoice/flows/F9'));
    expect(requests('POST', FLOWS).map((r) => r.body)).toEqual([
      { kind: 'button', roles: ['R2'], label: 'Send to billing', is_active: true, events: [], watched_fields: [], sent_fields: [], ignored_user_id: null, url: 'https://flows.example.com/webhook/abc', secret: SECRET },
    ]);
  });

  it('shows the saved button, and what to paste so that Flowman reports the end', async () => {
    const button = flow({ kind: 'button', events: [], watched_fields: [], ignored_user: null, roles: [{ id: 'R1', name: 'Sales' }] });
    routes[`GET ${FLOWS}`] = () => [200, { flows: [button] }];
    routes[`PUT ${FLOWS}/F1`] = () => refused(400, 'validation_failed', 'role "R1" not found', 'roles');
    open('F1');
    await screen.findByLabelText('Name');
    expect([input('When a button is pressed').checked, input('After the record is saved').checked]).toEqual([true, false]);
    // eslint-disable-next-line no-template-curly-in-string -- подстановку делает Flowman
    expect(screen.getByLabelText('Report of the end').textContent).toBe('onEnd:\n  endpoint: "cred://api/flow-runs/${ .payload.id }"\n  credentials: mycrm\n');
    type('Name', 'Renamed');
    click('Save');
    await screen.findByText('role "R1" not found');
    expect(input('Roles that see the button').getAttribute('aria-invalid')).toBe('true');
    // Отказ о том, чего у этого вида нет, — над формой.
    fireEvent.click(input('After the record is saved'));
    fireEvent.click(input('Created'));
    click('Save');
    expect((await screen.findByRole('alert')).textContent).toBe('role "R1" not found');
  });

  it('may not exist', async () => {
    open('F404');
    await screen.findByText('Flow not found.');
  });
});

describe('the moment, the flow and the records', () => {
  const renamed = async () => {
    type('Name', 'Renamed');
    click('Save');
    await screen.findByText('Saved.');
  };

  it.each([
    ['before a save', before(), { kind: 'before', on_failure: 'skip', flow_id: 7, flow_name: 'Check the discount', condition: before().condition }],
    ['after a save', before({ kind: 'events', on_failure: null, events: ['changed', 'restored'] }), { flow_id: 7, flow_name: 'Check the discount', condition: before().condition, events: ['changed', 'restored'] }],
    ['after a save, by address', flow({ condition: before().condition }), { condition: before().condition }],
    ['with an expression', before({ condition: { conditions: [...before().condition!.conditions], expression: 'NOT 1 OR 2' } }), { kind: 'before', on_failure: 'skip', flow_id: 7, flow_name: 'Check the discount', condition: { conditions: before().condition!.conditions, expression: 'NOT 1 OR 2' } }],
  ])('are sent back as they were: %s', async (_name, one, own) => {
    connect();
    await openSaved(one);
    await renamed();
    expect(saved()).toEqual([
      { label: 'Renamed', is_active: true, events: ['created', 'changed'], watched_fields: ['amount'], sent_fields: ['name', 'amount'], ignored_user_id: 'U7', ...own },
    ]);
  });

  it('are sent back as they were: a button with a chosen flow', async () => {
    connect();
    await openSaved(flow({ kind: 'button', events: [], watched_fields: [], ignored_user: null, roles: [{ id: 'R1', name: 'Sales' }], flow_id: 8, flow_name: 'Send to billing' }));
    await renamed();
    expect(saved()).toEqual([
      { kind: 'button', roles: ['R1'], label: 'Renamed', is_active: true, events: [], watched_fields: [], sent_fields: ['name', 'amount'], ignored_user_id: null, flow_id: 8, flow_name: 'Send to billing' },
    ]);
  });

  it('start a new flow with the list of the connected Flowman', async () => {
    connect();
    routes[`POST ${FLOWS}`] = () => [201, flow({ id: 'F9' })];
    routes[`GET ${FLOWS}/F9/deliveries`] = () => [200, { total: 0, rows: [] }];
    const router = open('new');
    // Описание — у самого выбора.
    await screen.findByRole('radio', { name: 'Check the discount', description: 'Refuses more than 30%' });
    expect(screen.queryByLabelText('Webhook URL')).toBeNull();
    type('Name', 'Discounts');
    fireEvent.click(input('Created'));
    click('Save');
    const problem = screen.getByText('Choose a flow.');
    expect(screen.getByRole('radiogroup', { name: 'Flows of Flowman' }).getAttribute('aria-describedby')).toBe(problem.id);
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Find a flow by name' }));

    const search = (value: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value } });
    search('nothing');
    screen.getByText('No flow has this name.');
    search(' BILL ');
    screen.getByText('1 flow found');
    expect(screen.queryByRole('radio', { name: 'Check the discount' })).toBeNull();
    // Enter в поиске форму не отправляет.
    expect(fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })).toBe(false);
    search('');
    fireEvent.click(await screen.findByRole('radio', { name: 'Check the discount' }));
    expect(screen.queryByText('Choose a flow.')).toBeNull();
    screen.getByText('Chosen flow: Check the discount');
    click('Save');
    await waitFor(() => expect(router.state.location.pathname).toBe('/setup/invoice/flows/F9'));
    expect(requests('POST', FLOWS).map((r) => r.body)).toEqual([
      { label: 'Discounts', is_active: true, events: ['created'], watched_fields: [], sent_fields: [], ignored_user_id: null, flow_id: 7, flow_name: 'Check the discount' },
    ]);
  });

  it('keep what was typed for another moment and source, and send only what the chosen one has', async () => {
    connect();
    routes['GET /api/records/role'] = () => [200, { records: [{ id: 'R1', name: 'Sales' }], total: 1, limit: 8, offset: 0 }];
    await openSaved(before({ kind: 'events', on_failure: null, events: ['changed', 'restored'] }));
    await screen.findByRole('radio', { name: 'Send to billing' });
    fireEvent.click(input('Webhook address'));
    type('Webhook URL', 'https://flows.example.com/webhook/abc');
    type('Signing secret', SECRET);

    // До сохранения адреса и возврата из корзины не бывает.
    fireEvent.click(input('Before the record is saved'));
    expect([screen.queryByLabelText('Webhook URL'), screen.queryByLabelText('Restored'), screen.queryByLabelText('Webhook address')]).toEqual([null, null, null]);
    expect(input('Do not save the record').checked).toBe(true);
    fireEvent.click(input('Save without it'));
    fireEvent.click(input('Created'));
    click('Save');
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]).toEqual({
      kind: 'before', on_failure: 'skip', label: 'Discounts', is_active: true, events: ['created', 'changed'], watched_fields: ['amount'], sent_fields: ['name', 'amount'], ignored_user_id: 'U7',
      condition: before().condition, flow_id: 7, flow_name: 'Check the discount',
    });
  });

  it('come back when the moment is switched there and back', async () => {
    connect();
    await openSaved(before({ kind: 'events', on_failure: null, events: ['changed', 'restored'] }));
    fireEvent.click(input('Webhook address'));
    type('Webhook URL', 'https://flows.example.com/webhook/abc');
    type('Signing secret', SECRET);
    fireEvent.click(input('Before the record is saved'));
    fireEvent.click(input('Deleted'));
    fireEvent.click(input('When a button is pressed'));
    expect(screen.queryByRole('radiogroup', { name: 'Which records' })).toBeNull();
    fireEvent.click(input('After the record is saved'));
    expect([input('Restored').checked, input('Deleted').checked]).toEqual([true, true]);
    expect([input('Webhook URL').value, input('Signing secret').value]).toEqual(['https://flows.example.com/webhook/abc', SECRET]);
    // Условие — и то, что в редакторе, и то, что уйдёт.
    fireEvent.click(input('All records'));
    expect(screen.queryByRole('group', { name: 'Condition 1' })).toBeNull();
    fireEvent.click(input('Only records that meet conditions'));
    expect(within(screen.getByRole('group', { name: 'Condition 1' })).getByRole<HTMLInputElement>('textbox', { name: 'Value' }).value).toBe('100');
    click('Save');
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]).toEqual({
      label: 'Discounts', is_active: true, events: ['changed', 'deleted', 'restored'], watched_fields: ['amount'], sent_fields: ['name', 'amount'], ignored_user_id: 'U7',
      condition: before().condition, url: 'https://flows.example.com/webhook/abc', secret: SECRET,
    });
  });

  it('are sent back as they were when only another condition is touched', async () => {
    connect();
    routes['GET /api/objects/invoice'] = () => [
      200,
      testInvoice([
        testField('id', 'id', { system: true, label: 'Record ID' }), testField('name', 'text', { system: true, label: 'Number' }), testField('amount', 'decimal', { label: 'Amount' }),
        testField('owner_id', 'lookup', { label: 'Owner', references: 'app_user' }), testField('account_id', 'lookup', { label: 'Account', references: 'account' }),
        testField('due', 'date', { label: 'Due' }), testField('paid', 'checkbox', { label: 'Paid' }),
      ]),
    ];
    routes['POST /api/names'] = (body) => [200, { names: Object.fromEntries((body as { ids: string[] }).ids.filter((id) => id !== 'A2').map((id) => [id, { name: `Name of ${id}`, object: 'account' }])) }];
    const condition: Flow['condition'] = {
      conditions: [
        { field: 'account_id', op: 'in', value: ['A1', 'A2'] },
        { field: 'id', op: 'not_in', value: ['a01000001', 'a01000002'] },
        { field: 'owner_id', op: 'me' },
        { field: 'due', op: 'gte', value: 'last_n_days:30' },
        { field: 'paid', op: 'eq', value: false },
      ],
    };
    await openSaved(before({ is_active: false, condition }));
    const row = (number: number) => screen.getByRole('group', { name: `Condition ${number}` });
    const chosen = (number: number) => within(row(number)).getByRole<HTMLSelectElement>('combobox', { name: 'Operator' }).selectedOptions[0]!.textContent;
    expect([chosen(1), chosen(2), chosen(3)]).toEqual(['is any of', 'is none of', 'is me']);
    within(row(1)).getByText('Name of A1, A2');
    within(row(2)).getByText('a01000001, a01000002');
    expect(within(row(5)).getByRole<HTMLSelectElement>('combobox', { name: 'Value' }).selectedOptions[0]!.textContent).toBe('No');
    click('Add condition');
    click('Remove condition 6');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
    await renamed();
    expect(saved()).toEqual([
      {
        kind: 'before', on_failure: 'skip', label: 'Renamed', is_active: false, events: ['created', 'changed'], watched_fields: ['amount'], sent_fields: ['name', 'amount'], ignored_user_id: 'U7',
        flow_id: 7, flow_name: 'Check the discount', condition,
      },
    ]);
  });

  it('are created once, however many times they are sent', async () => {
    connect();
    let answer!: (created: Answer) => void;
    routes[`POST ${FLOWS}`] = () => new Promise<Answer>((resolve) => (answer = resolve));
    routes[`GET ${FLOWS}/F9/deliveries`] = () => [200, { total: 0, rows: [] }];
    const router = open('new');
    fireEvent.click(await screen.findByRole('radio', { name: 'Send to billing' }));
    type('Name', 'Billing');
    fireEvent.click(input('Created'));
    const form = input('Name').closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(requests('POST', FLOWS)).toHaveLength(1));
    fireEvent.submit(form);
    routes[`GET ${FLOWS}`] = () => [200, { flows: [flow({ id: 'F9' })] }];
    answer([201, flow({ id: 'F9' })]);
    await waitFor(() => expect(router.state.location.pathname).toBe('/setup/invoice/flows/F9'));
    expect(requests('POST', FLOWS)).toHaveLength(1);
  });

  it('take the reader to what has to be finished', async () => {
    connect();
    await openSaved(before({ condition: null }));
    fireEvent.click(input('Only records that meet conditions'));
    click('Save');
    const row = within(screen.getByRole('group', { name: 'Condition 1' }));
    expect(document.activeElement).toBe(row.getByRole('combobox', { name: 'Field' }));
    fireEvent.change(row.getByRole('combobox', { name: 'Field' }), { target: { value: 'amount' } });
    click('Save');
    expect(document.activeElement).toBe(row.getByRole('textbox', { name: 'Value' }));
    fireEvent.change(row.getByRole('textbox', { name: 'Value' }), { target: { value: '5' } });
    // Отказ о дописанном условии — на выбранном переключателе: пробел на другом снял бы условие.
    routes[`PUT ${FLOWS}/F1`] = () => refused(400, 'invalid_filter', 'filter by "amount": not a number', 'amount');
    click('Save');
    await screen.findByText('filter by "amount": not a number');
    expect(document.activeElement).toBe(input('Only records that meet conditions'));
  });

  it('take the reader to an unfinished condition, not to an empty row above it', async () => {
    connect();
    await openSaved(before({ condition: null }));
    fireEvent.click(input('Only records that meet conditions'));
    click('Add condition');
    const second = within(screen.getByRole('group', { name: 'Condition 2' }));
    fireEvent.change(second.getByRole('combobox', { name: 'Field' }), { target: { value: 'amount' } });
    click('Save');
    screen.getByText('Condition 2 has no usable value: finish it or remove it.');
    expect(document.activeElement).toBe(second.getByRole('textbox', { name: 'Value' }));
  });

  it('say that a flow before a save sees only the chosen fields', async () => {
    connect();
    await openSaved(before({ sent_fields: [] }));
    const NOTHING = /^No fields are chosen: the flow does not see any values/;
    screen.getByText(NOTHING);
    screen.getByText(/^Replace the fields of the example with your own/);
    fireEvent.click(group('Record fields to send').getByLabelText('Amount'));
    expect(screen.queryByText(NOTHING)).toBeNull();
    fireEvent.click(group('Record fields to send').getByLabelText('Amount'));
    // После сохранения хватает и номера записи.
    fireEvent.click(input('After the record is saved'));
    expect(screen.queryByText(NOTHING)).toBeNull();
  });

  it('leave the conditions and the events behind when a button starts the flow', async () => {
    connect();
    routes['GET /api/records/role'] = () => [200, { records: [{ id: 'R1', name: 'Sales' }], total: 1, limit: 8, offset: 0 }];
    await openSaved(before({ roles: [{ id: 'R1', name: 'Sales' }] }));
    fireEvent.click(input('When a button is pressed'));
    click('Save');
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]).toEqual({
      kind: 'button', roles: ['R1'], label: 'Discounts', is_active: true, events: [], watched_fields: [], sent_fields: ['name', 'amount'], ignored_user_id: null,
      flow_id: 7, flow_name: 'Check the discount',
    });
  });

  it('need an address of their own when the list is left', async () => {
    connect();
    await openSaved(before({ kind: 'events', on_failure: null }));
    fireEvent.click(input('Webhook address'));
    expect(screen.queryByText(/is saved; leave blank to keep/)).toBeNull();
    click('Save');
    screen.getByText('Enter the webhook address of the flow.');
    screen.getByText('Enter or generate the signing secret.');
    expect(saved()).toEqual([]);
  });

  it('drop the conditions only when every record is chosen', async () => {
    connect();
    await openSaved(before());
    fireEvent.click(input('All records'));
    click('Save');
    await screen.findByText('Saved.');
    expect(saved()[0]).not.toHaveProperty('condition');
  });

  it('are not saved with conditions left unfinished', async () => {
    connect();
    await openSaved(before({ condition: null }));
    fireEvent.click(input('Only records that meet conditions'));
    click('Save');
    screen.getByText('Add at least one condition.', { selector: '.field-error' });
    const row = within(screen.getByRole('group', { name: 'Condition 1' }));
    fireEvent.change(row.getByRole('combobox', { name: 'Field' }), { target: { value: 'amount' } });
    click('Save');
    screen.getByText('Condition 1 has no usable value: finish it or remove it.');
    expect(saved()).toEqual([]);
    fireEvent.change(row.getByRole('combobox', { name: 'Operator' }), { target: { value: 'changed' } });
    click('Save');
    await screen.findByText('Saved.');
    expect(saved()[0]!.condition).toEqual({ conditions: [{ field: 'amount', op: 'changed' }] });
  });

  it('ask about the fields of related records too, but not what only validation rules know', async () => {
    connect();
    app.objects = [{ name: 'account', label: 'Account' } as ObjectInfo];
    routes['GET /api/objects/invoice'] = () => [
      200,
      { ...testInvoice([testField('name', 'text', { system: true, label: 'Number' }), testField('account_id', 'lookup', { label: 'Account', references: 'account' })]), name: 'sales_order', approvals: true },
    ];
    routes['GET /api/objects/account'] = () => [200, { ...testInvoice([testField('parent_id', 'lookup', { label: 'Parent', references: 'account' })]), name: 'account', label: 'Account' }];
    routes['POST /api/names'] = (body) => [200, { names: Object.fromEntries((body as { ids: string[] }).ids.map((id) => [id, { name: `Name of ${id}`, object: 'account' }])) }];
    await openSaved(before({ condition: { conditions: [{ field: 'account_id.parent_id', op: 'eq', value: 'A1' }] } }));
    const row = within(screen.getByRole('group', { name: 'Condition 1' }));
    row.getByText('Name of A1');
    fireEvent.change(row.getByRole('combobox', { name: 'Field' }), { target: { value: '$record' } });
    expect(within(row.getByRole('combobox', { name: 'Operator' })).getAllByRole('option').map((o) => o.textContent)).toEqual(['is being created', 'is being edited', 'is being deleted', 'is being restored']);
  });

  it('show a refusal of the conditions, of the flow and of the choice where they are', async () => {
    connect();
    await openSaved(before());
    const refuse = async (answer: Answer, label: string) => {
      routes[`PUT ${FLOWS}/F1`] = () => answer;
      type('Name', label);
      click('Save');
    };
    await refuse(refused(400, 'invalid_filter', 'filter by "amount": not a number', 'amount'), 'One');
    const about = await screen.findByText('filter by "amount": not a number');
    expect(screen.getByRole('radiogroup', { name: 'Which records' }).getAttribute('aria-describedby')).toBe(about.id);
    expect(screen.queryByRole('alert')).toBeNull();
    await refuse(refused(400, 'validation_failed', 'the name of the flow is too long', 'flow_name'), 'Two');
    const name = await screen.findByText('the name of the flow is too long');
    expect(screen.getByRole('radiogroup', { name: 'Flows of Flowman' }).getAttribute('aria-describedby')).toBe(name.id);
    await refuse(refused(400, 'validation_failed', 'no such choice', 'on_failure'), 'Three');
    const choice = await screen.findByText('no such choice');
    expect(screen.getByRole('radiogroup', { name: 'If the flow does not answer' }).getAttribute('aria-describedby')).toBe(choice.id);
    // О том, чего на странице нет, — над формой.
    fireEvent.click(input('All records'));
    await refuse(refused(400, 'invalid_filter', 'filter by "amount": not a number', 'amount'), 'Four');
    expect((await screen.findByRole('alert')).textContent).toBe('filter by "amount": not a number');
  });

  it('can be saved while Flowman does not answer', async () => {
    connect();
    routes['GET /api/flowman/flows'] = () => refused(502, 'flowman_unavailable', 'Flowman did not answer');
    await openSaved(before());
    expect((await screen.findByRole('alert')).textContent).toBe('Flowman did not answer');
    screen.getByText('Chosen flow: Check the discount');
    expect(screen.getByRole('link', { name: 'Flowman connection' }).getAttribute('href')).toBe('/flowman-connection');
    await renamed();
    expect(saved()[0]).toMatchObject({ flow_id: 7, flow_name: 'Check the discount' });
    routes['GET /api/flowman/flows'] = () => [200, { flows: LISTED, is_own: false }];
    click('Try again');
    expect((await screen.findByRole<HTMLInputElement>('radio', { name: 'Check the discount' })).checked).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('warn that the chosen flow is no longer in the list, and keep it', async () => {
    connect([LISTED[1]]);
    await openSaved(before());
    await screen.findByText(/^This flow is no longer in the list of Flowman/);
    await renamed();
    expect(saved()[0]).toMatchObject({ flow_id: 7, flow_name: 'Check the discount' });
  });

  it('do not take another flow with the same number for the chosen one', async () => {
    connect([{ id: 7, name: 'Delete old deals', description: null }]);
    await openSaved(before());
    await screen.findByText(/is now called “Delete old deals”/);
    const other = screen.getByRole<HTMLInputElement>('radio', { name: 'Delete old deals' });
    expect(other.checked).toBe(false);
    fireEvent.click(other);
    expect(other.checked).toBe(true);
    expect(screen.queryByText(/is now called/)).toBeNull();
    click('Save');
    await screen.findByText('Saved.');
    expect(saved()[0]).toMatchObject({ flow_id: 7, flow_name: 'Delete old deals' });
  });

  it('lead to the connection when there is none', async () => {
    open('new');
    await screen.findByLabelText('Webhook URL');
    fireEvent.click(input('Before the record is saved'));
    expect(screen.getByRole('link', { name: 'Connect Flowman' }).getAttribute('href')).toBe('/flowman-connection');
    expect(requests('GET', '/api/flowman/flows')).toEqual([]);
    type('Name', 'Discounts');
    fireEvent.click(input('Created'));
    click('Save');
    screen.getByText('Choose a flow.');
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Connect Flowman' }));
  });

  it('remind of the user the flow writes as, and what a flow before a save may do', async () => {
    connect();
    const LOOP = /starts itself again and again/;
    const LOCKED = /must not write the same record with a step/;
    await openSaved(before({ kind: 'events', on_failure: null, ignored_user: null }));
    const hint = screen.getByText(LOOP);
    expect(document.getElementById(input('Ignore changes made by').getAttribute('aria-describedby')!)!.contains(hint)).toBe(true);
    expect(screen.queryByText(LOCKED)).toBeNull();
    fireEvent.click(input('Changed'));
    expect(screen.queryByText(LOOP)).toBeNull();
    fireEvent.click(input('Changed'));
    fireEvent.click(input('Before the record is saved'));
    expect(screen.queryByText(LOOP)).toBeNull();
    screen.getByText(LOCKED);
    expect(screen.getByLabelText('Flow trigger').textContent).toBe('schedule:\n  mycrm: {}\n');
    expect(screen.getByLabelText('Example of an answer').textContent).toContain('${ {changes: [');
  });

  it('look for the runs of a flow before a save in Flowman, not among deliveries', async () => {
    connect();
    await openSaved(before());
    expect(screen.getByRole('link', { name: 'Open Executions in Flowman' }).getAttribute('href')).toBe('https://flows.example.com/executions');
    expect(screen.queryByRole('region', { name: 'Deliveries' })).toBeNull();
    // Стал флоу после сохранения — появились и доставки.
    routes[`PUT ${FLOWS}/F1`] = () => [200, before({ kind: 'events', on_failure: null })];
    fireEvent.click(input('After the record is saved'));
    click('Save');
    await screen.findByRole('region', { name: 'Deliveries' });
    expect(screen.queryByRole('link', { name: 'Open Executions in Flowman' })).toBeNull();
  });
});

describe('deliveries of a flow', () => {
  it('stay in sight while some are left after the switch to before a save', async () => {
    connect();
    routes[`GET ${FLOWS}/F1/deliveries`] = () => [200, { total: 1, rows: [delivery()] }];
    await openSaved(before({ kind: 'events', on_failure: null, counts: { pending: 0, failed: 1 } }));
    routes[`PUT ${FLOWS}/F1`] = () => [200, before({ counts: { pending: 0, failed: 1 } })];
    fireEvent.click(input('Before the record is saved'));
    click('Save');
    await screen.findByText(/The deliveries below are left from the time/);
    screen.getByRole('link', { name: 'Open Executions in Flowman' });
    await screen.findByRole('button', { name: 'Retry Changed of INV-7' });
  });

  const DELIVERIES = `${FLOWS}/F1/deliveries`;
  const cells = () => screen.getAllByRole('row').slice(1).map((row) => [...row.querySelectorAll('td')].map((cell) => cell.textContent));

  it('say what happened to each event', async () => {
    const rows = [
      delivery(),
      delivery({ id: 'D2', event: 'deleted', record_id: 'a01000002', record_name: null, status: 'pending', attempts: 1, next_try_at: '2027-03-04T08:00:00Z', error: 'no connection', finished_date: null }),
      delivery({ id: 'D3', event: 'created', status: 'done', attempts: 1, error: null, run_id: '481' }),
      // Доставлено, но флоу настроен не так: предупреждение видно и здесь.
      delivery({ id: 'D4', event: 'created', status: 'done', attempts: 1, error: 'the flow answers with its output: set respond: accepted', run_id: null }),
    ];
    routes[`GET ${DELIVERIES}`] = () => [200, { total: 4, rows }];
    open('F1');
    expect((await screen.findAllByRole('link', { name: 'INV-7' }))[0]!.getAttribute('href')).toBe('/o/invoice/a01000001');
    const [failed, waiting, done, warned] = cells();
    expect(failed!.slice(0, 7)).toEqual(['Failed', 'Changed', 'INV-7', '4', '–', 'answered 404', '–']);
    expect(waiting!.slice(0, 4)).toEqual(['Waiting', 'Deleted', 'a01000002', '1']);
    expect(waiting![4]).toContain('2027');
    expect(waiting![8]).toBe('–');
    // Карточки нет — нет и ссылки.
    expect(screen.queryByRole('link', { name: 'a01000002' })).toBeNull();
    expect(done!.slice(0, 7)).toEqual(['Delivered', 'Created', 'INV-7', '1', '–', '', '481']);
    expect(warned!.slice(0, 7)).toEqual(['Delivered', 'Created', 'INV-7', '1', '–', 'the flow answers with its output: set respond: accepted', '–']);
    expect(screen.getAllByRole('button', { name: /^Retry (?!all)/ })).toHaveLength(1);
  });

  it('say which records went in one call, and that Retry sends them all', async () => {
    const [ONE, TWO] = ['0b6c1111-0000-4000-8000-000000000001', '9f3a2222-0000-4000-8000-000000000002'];
    const rows = [delivery({ call_id: ONE }), delivery({ id: 'D2', record_name: 'INV-8', call_id: ONE }), delivery({ id: 'D3', record_name: 'INV-9', call_id: TWO }), delivery({ id: 'D4', record_name: 'INV-10', status: 'pending' })];
    routes[`GET ${DELIVERIES}`] = () => [200, { total: 4, rows }];
    open('F1');
    const retry = await screen.findByRole('button', { name: 'Retry Changed of INV-8' });
    expect(cells().map((row) => row[9])).toEqual(['0b6c1111', '0b6c1111', '9f3a2222', '–']);
    expect(document.getElementById(retry.getAttribute('aria-describedby')!)!.textContent).toMatch(/Retry sends the whole call again/);
  });

  it('say how the run ended', async () => {
    const rows = [
      delivery({ id: 'D1', event: 'requested', status: 'done', error: null, run_id: 41, run_status: 'failed', run_error: 'Communication error: 502', run_ended_at: '2027-03-04T08:00:00Z' }),
      delivery({ id: 'D2', status: 'done', error: null, run_id: 40, run_status: 'started' }),
      delivery({ id: 'D3', status: 'done', error: null, run_id: 39, run_status: 'cancelled', run_ended_at: '2027-03-04T08:00:00Z' }),
    ];
    routes[`GET ${DELIVERIES}`] = () => [200, { total: 3, rows }];
    open('F1');
    await screen.findAllByRole('link', { name: 'INV-7' });
    const [failed, started, cancelled] = cells();
    expect([failed![1], failed![5]]).toEqual(['Button pressed', 'Communication error: 502']);
    expect(failed![6]).toMatch(/^41Failed .*2027/);
    expect([started![5], started![6]!.trim()]).toEqual(['', '40Started']);
    expect(cancelled![6]).toMatch(/^39Cancelled .*2027/);
  });

  it('are retried one by one, and a refusal is explained', async () => {
    let row = delivery();
    routes[`GET ${DELIVERIES}`] = () => [200, { total: 1, rows: [row] }];
    routes[`POST ${DELIVERIES}/D1/retry`] = () => refused(409, 'too_old', 'too old');
    open('F1');
    const button = await screen.findByRole('button', { name: 'Retry Changed of INV-7' });
    fireEvent.click(button);
    await screen.findByText(/^This delivery is more than six days old/);

    routes[`POST ${DELIVERIES}/D1/retry`] = () => {
      row = delivery({ status: 'pending' });
      return [204];
    };
    await waitFor(() => expect(requests('GET', DELIVERIES)).toHaveLength(2));
    screen.getByRole('button', { name: 'Retry Changed of INV-7' }).focus();
    click('Retry Changed of INV-7');
    await screen.findByText('The delivery is waiting to be sent again.');
    await screen.findByRole('cell', { name: 'Waiting' });
    expect(screen.queryByText(/six days old/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry Changed of INV-7' })).toBeNull();
    // Кнопки больше нет: фокус — у заголовка, а не потерян.
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Deliveries' }));
  });

  it('say so when someone else has already retried one', async () => {
    let row = delivery();
    routes[`GET ${DELIVERIES}`] = () => [200, { total: 1, rows: [row] }];
    routes[`POST ${DELIVERIES}/D1/retry`] = () => {
      row = delivery({ status: 'done' });
      return refused(409, 'not_failed', 'not failed');
    };
    open('F1');
    fireEvent.click(await screen.findByRole('button', { name: 'Retry Changed of INV-7' }));
    await screen.findByText('This delivery is no longer failed: it has already been retried.');
    await screen.findByRole('cell', { name: 'Delivered' });
  });

  it('are all retried at once', async () => {
    routes[`GET ${DELIVERIES}`] = () => [200, { total: 1, rows: [delivery()] }];
    routes[`POST ${FLOWS}/F1/retry-failed`] = () => [200, { retried: 2 }];
    open('F1');
    await screen.findByRole('cell', { name: 'Failed' });
    click('Retry all failed');
    await screen.findByText('2 deliveries are waiting to be sent again.');
    await waitFor(() => expect(requests('GET', DELIVERIES)).toHaveLength(2));
  });

  it('are shown by status and by page', async () => {
    let total = 120;
    routes[`GET ${DELIVERIES}`] = (_body, url) => {
      const offset = Number(url.searchParams.get('offset'));
      const count = Math.max(0, Math.min(Number(url.searchParams.get('limit')), total - offset));
      return [200, { total, rows: Array.from({ length: count }, (_, i) => delivery({ id: `D${offset + i}` })) }];
    };
    open('F1');
    await screen.findByText('1–50 of 120');
    click('Next');
    await screen.findByText('51–100 of 120');
    click('Next');
    await screen.findByText('101–120 of 120');
    click('Next');
    // Строк стало меньше — открывается последняя страница, а не пустая.
    total = 60;
    click('Refresh');
    await screen.findByText('51–60 of 60');
    type('Status', 'failed');
    await screen.findByText('1–50 of 60');
    expect(requests('GET', DELIVERIES).map((r) => r.path.split('?')[1])).toEqual([
      'offset=0&limit=50',
      'offset=50&limit=50',
      'offset=100&limit=50',
      'offset=100&limit=50',
      'offset=50&limit=50',
      'offset=0&limit=50&status=failed',
    ]);
  });

  it('may be none', async () => {
    open('F1');
    await screen.findByText('Nothing has been sent yet.');
    type('Status', 'failed');
    await screen.findByText('No deliveries with this status.');
  });
});

describe('flows of the CRM itself', () => {
  const own = (flows: unknown[] = LISTED) => {
    app.me = { flows: true };
    routes['GET /api/flowman/flows'] = () => [200, { flows, is_own: true }];
  };

  it('offers them without a connection and says whose flow is chosen', async () => {
    own();
    routes[`POST ${FLOWS}`] = () => [201, flow({ id: 'F2' })];
    open('new');
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Billing' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Created' }));
    fireEvent.click(await screen.findByRole('radio', { name: /Send to billing/ }));
    expect(screen.queryByText(/Flowman is not connected/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(requests('POST', FLOWS)).toHaveLength(1));
    expect(requests('POST', FLOWS)[0]?.body).toMatchObject({ is_own: true, flow_id: 8, flow_name: 'Send to billing' });
  });

  it('does not ask for a credential or for a user to ignore', async () => {
    own();
    await openSaved(flow({ is_own: true, flow_id: 8, flow_name: 'Send to billing', host: null, ignored_user: null }));
    expect(await screen.findByText(/mycrm: \{\}/)).toBeTruthy();
    expect(screen.queryByText(/is a credential of the type/)).toBeNull();
    expect(screen.queryByText(/starts itself again and again/)).toBeNull();
    expect(screen.getByText(/The changes a flow makes do not start it again/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the flows' }).getAttribute('href')).toBe('/flowman/');
  });

  it('leads from a flow before the save to its runs', async () => {
    own();
    await openSaved(before({ is_own: true, host: null }));
    expect(screen.getByRole('link', { name: 'Open Executions in Flowman' }).getAttribute('href')).toBe('/flowman/executions');
    expect(screen.getByText(/are a part of this save/)).toBeTruthy();
  });

  it('does not take a flow of another Flowman for its own with the same number', async () => {
    own();
    await openSaved(before({ is_own: false }));
    expect(await screen.findByText(/This flow is in the connected Flowman/)).toBeTruthy();
    const same = screen.getByRole<HTMLInputElement>('radio', { name: /Check the discount/ });
    expect(same.checked).toBe(false);
    fireEvent.click(same);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(saved()).toHaveLength(1));
    expect(saved()[0]).toMatchObject({ is_own: true, flow_id: 7 });
  });

  it('says so when its own flows do not work and the list is of another Flowman', async () => {
    connect();
    await openSaved(before({ is_own: true, host: null }));
    expect(await screen.findByText(/its own flows do not work now/)).toBeTruthy();
    expect(screen.queryByText(/no longer in the list/)).toBeNull();
  });
});
