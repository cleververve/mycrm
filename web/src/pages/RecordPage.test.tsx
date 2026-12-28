// @vitest-environment jsdom
// Проводка вариантов зависимого пиклиста на карточке записи: управляющее поле, которого пользователь
// не меняет, ограничивает варианты своим значением из записи (`withFixedControlling` в lib/fields.ts).
// И панели «Sharing»: карточка передаёт ей настройку доступа объекта и его подпись (MC-18).
// И обзора «Shared records»: только администратору, на карточке пользователя в просмотре (MC-18).
// И уведомления о сохранённой записи, которая пользователю больше не доступна (MC-18).
// Сервер подменён на уровне модуля `../api`.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { ApiError } from '../api';
import type { FieldMeta, FieldType, ObjectDescribe, ObjectInfo, RecordData, Sharing } from '../api';
import { RecordPage } from './RecordPage';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  getLayout: vi.fn(),
  getRecord: vi.fn(),
  names: vi.fn(),
  listShares: vi.fn(),
  listUserRoles: vi.fn(),
  listTokens: vi.fn(),
  listUserShares: vi.fn(),
  listRoleShares: vi.fn(),
  listGroupShares: vi.fn(),
  listGroupMembers: vi.fn(),
  assignRole: vi.fn(),
  unassignRole: vi.fn(),
  userRights: vi.fn(),
  listRoleUsers: vi.fn(),
  rolePermissions: vi.fn(),
  listRecords: vi.fn(),
  createRecord: vi.fn(),
  updateRecord: vi.fn(),
  subscriptionChanges: vi.fn(),
  timelineInfo: vi.fn(),
  timeline: vi.fn(),
  listQuoteTemplates: vi.fn(),
  recordFlows: vi.fn(),
}));

// Только то, что карточка зовёт; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    describe: mocks.describe,
    getLayout: mocks.getLayout,
    getRecord: mocks.getRecord,
    names: mocks.names,
    listShares: mocks.listShares,
    listUserRoles: mocks.listUserRoles,
    listTokens: mocks.listTokens,
    listUserShares: mocks.listUserShares,
    listRoleShares: mocks.listRoleShares,
    listGroupShares: mocks.listGroupShares,
    listGroupMembers: mocks.listGroupMembers,
    assignRole: mocks.assignRole,
    unassignRole: mocks.unassignRole,
    userRights: mocks.userRights,
    listRoleUsers: mocks.listRoleUsers,
    rolePermissions: mocks.rolePermissions,
    listRecords: mocks.listRecords,
    createRecord: mocks.createRecord,
    updateRecord: mocks.updateRecord,
    subscriptionChanges: mocks.subscriptionChanges,
    timelineInfo: mocks.timelineInfo,
    timeline: mocks.timeline,
    listQuoteTemplates: mocks.listQuoteTemplates,
    recordFlows: mocks.recordFlows,
  },
}));

const OBJECTS: ObjectInfo[] = [];
const ME = { id: 'U1', name: 'Ann', username: 'ann', is_admin: false };
/** Пользователь сеанса; `null` — ещё не загружен. */
const SESSION: { me: typeof ME | null } = { me: ME };
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: SESSION.me, reload: () => {} }) }));

function field(name: string, type: FieldType, extra: Partial<FieldMeta> = {}): FieldMeta {
  return {
    name,
    label: name,
    type,
    required: false,
    read_only: false,
    system: false,
    custom: false,
    length: null,
    precision: null,
    scale: null,
    references: null,
    controlling_field: null,
    picklist_values: null,
    dependencies: null,
    rollup: null,
    formula: null,
    default_checked: null,
    track_history: false,
    searchable: false,
    external_id: false,
    money: false,
    text_format: null,
    ...extra,
  };
}

const value = (v: string) => ({ value: v, label: v.toUpperCase(), active: true, default: false });

/** Объект с зависимым пиклистом City: его варианты задаёт Country. */
function item(countryReadOnly: boolean): ObjectDescribe {
  return {
    name: 'item',
    label: 'Items',
    key_prefix: 'a00',
    name_format: null,
    custom: true,
    sharing: 'read_write',
    permissions: { read: true, create: true, edit: true, delete: true, view_all: false, modify_all: false },
    fields: [
      field('id', 'id', { system: true, read_only: true }),
      field('name', 'text', { label: 'Name', required: true }),
      field('country', 'picklist', {
        label: 'Country',
        // Только для чтения — по правам роли на поле (docs/field-permissions.md).
        read_only: countryReadOnly,
        picklist_values: [value('ua'), value('pl')],
      }),
      field('city', 'picklist', {
        label: 'City',
        controlling_field: 'country',
        picklist_values: [value('kyiv'), value('lviv'), value('krakow')],
        dependencies: { ua: ['kyiv', 'lviv'], pl: ['krakow'] },
      }),
    ],
    child_relationships: [],
  };
}

const RECORD: RecordData = {
  id: 'R1',
  name: 'Warehouse',
  country: 'pl',
  city: null,
  _access: { read: true, edit: true, delete: false },
};

async function editRecord(describe: ObjectDescribe, record: RecordData) {
  mocks.describe.mockResolvedValue(describe);
  mocks.getLayout.mockResolvedValue(null);
  mocks.getRecord.mockResolvedValue(record);
  const router = createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], {
    initialEntries: [`/o/item/${record.id}`],
  });
  render(<RouterProvider router={router} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
}

/** Варианты выпадающего списка поля формы, без пустого «— None —». */
function choices(label: string): string[] {
  return within(screen.getByLabelText(label))
    .getAllByRole<HTMLOptionElement>('option')
    .map((o) => o.value)
    .filter((v) => v !== '');
}

beforeEach(() => {
  mocks.names.mockResolvedValue({});
  mocks.listQuoteTemplates.mockResolvedValue([]);
  mocks.userRights.mockResolvedValue({ is_admin: false, roles: [], objects: {} });
  mocks.listTokens.mockResolvedValue([]);
  mocks.recordFlows.mockResolvedValue({ buttons: [], runs: [] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  ME.is_admin = false;
});

describe('RecordPage: choices of a dependent picklist', () => {
  it('follow the saved value of a controlling field the user cannot change', async () => {
    await editRecord(item(true), RECORD);
    await screen.findByLabelText('City');
    // Country на форме правки нет: пользователь его не меняет.
    expect(screen.queryByLabelText('Country')).toBeNull();
    expect(choices('City')).toEqual(['krakow']);
  });

  it('follow the form value of a controlling field the user changes', async () => {
    await editRecord(item(false), { ...RECORD, country: 'ua' });
    await screen.findByLabelText('City');
    expect(choices('City')).toEqual(['kyiv', 'lviv']);
    fireEvent.change(screen.getByLabelText('Country'), { target: { value: 'pl' } });
    expect(choices('City')).toEqual(['krakow']);
  });
});

describe('RecordPage: what is typed is not lost', () => {
  const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  const question = () => screen.queryByRole('alertdialog', { name: 'Unsaved changes' });
  /** Закрытие вкладки переспрашивает? */
  const warns = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

  async function open(path: string, extra: Partial<ObjectDescribe> = {}) {
    mocks.describe.mockImplementation(async (name: string) => ({ ...item(false), ...extra, name }));
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue(RECORD);
    const router = createMemoryRouter(
      [{ path: '/o/:object/new', element: <RecordPage /> }, { path: '/o/:object/:id', element: <RecordPage /> }, { path: '*', element: <p>Elsewhere</p> }],
      { initialEntries: [path] },
    );
    render(<RouterProvider router={router} />);
    return router;
  }

  it('asks before leaving an edited record, and not when nothing is changed', async () => {
    const router = await open('/o/item/R1');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(warns()).toBe(false);
    change('Name *', 'Depot');
    expect(warns()).toBe(true);
    await act(() => router.navigate('/o/item'));
    expect([question() !== null, router.state.location.pathname]).toEqual([true, '/o/item/R1']);
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(question()).toBeNull();
    expect(screen.getByLabelText<HTMLInputElement>('Name *').value).toBe('Depot');
    // Вкладка формы — та же страница.
    await act(() => router.navigate('/o/item/R1?tab=details'));
    expect(question()).toBeNull();
    // Вернули как было — терять нечего.
    change('Name *', 'Warehouse');
    expect(warns()).toBe(false);
    change('Name *', 'Depot');
    await act(() => router.navigate('/o/item'));
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    expect(await screen.findByText('Elsewhere')).toBeTruthy();
  });

  it('does not ask after Save and Cancel, also while the question is open', async () => {
    const router = await open('/o/item/R1');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    change('Name *', 'Depot');
    await act(() => router.navigate('/o/item'));
    mocks.updateRecord.mockResolvedValue({ ...RECORD, name: 'Depot' });
    // Названия связанных записей не пришли, а запись сохранена: правка закончена.
    mocks.names.mockRejectedValue(new Error('no network'));
    save();
    await screen.findByRole('heading', { name: 'Depot' });
    expect([question(), warns(), screen.queryByRole('alert')]).toEqual([null, false, null]);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    change('Name *', 'Shed');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(warns()).toBe(false);
    await act(() => router.navigate('/o/item'));
    expect(await screen.findByText('Elsewhere')).toBeTruthy();
  });

  it('opens a created record at once, without asking for names', async () => {
    const router = await open('/o/item/new');
    await screen.findByLabelText('Name *');
    change('Name *', 'Depot');
    await act(() => router.navigate('/o/item'));
    expect(question()).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    mocks.createRecord.mockResolvedValue(RECORD);
    const asked = mocks.names.mock.calls.length;
    mocks.getRecord.mockReturnValue(new Promise(() => {}));
    save();
    await waitFor(() => expect(router.state.location.pathname).toBe('/o/item/R1'));
    expect([mocks.createRecord.mock.calls.length, mocks.names.mock.calls.length]).toEqual([1, asked]);
    cleanup();
    const other = await open('/o/item/new');
    await screen.findByLabelText('Name *');
    change('Name *', 'Depot');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(other.state.location.pathname).toBe('/o/item'));
  });

  it('keeps the focus when Edit, Save, Cancel and Delete give way to other buttons', async () => {
    await open('/o/item/R1');
    mocks.getRecord.mockResolvedValue({ ...RECORD, _access: { read: true, edit: true, delete: true } });
    cleanup();
    render(<RouterProvider router={createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], { initialEntries: ['/o/item/R1'] })} />);
    await screen.findByRole('button', { name: 'Edit' });
    const press = (name: string) => {
      screen.getByRole('button', { name }).focus();
      fireEvent.click(screen.getByRole('button', { name }));
    };
    const focused = () => document.activeElement?.textContent;
    expect(document.activeElement).toBe(document.body);
    press('Edit');
    expect(document.activeElement).toBe(screen.getByLabelText('Name *'));
    press('Cancel');
    expect(focused()).toBe('Edit');
    press('Edit');
    change('Name *', 'Depot');
    mocks.updateRecord.mockResolvedValue({ ...RECORD, name: 'Depot', _access: { read: true, edit: true, delete: true } });
    press('Save');
    await screen.findByRole('heading', { name: 'Depot' });
    await waitFor(() => expect(focused()).toBe('Edit'));
    // В вопросе — на безопасной кнопке, а после отказа — там, откуда спросили.
    press('Delete');
    expect(focused()).toBe('Cancel');
    press('Cancel');
    expect(focused()).toBe('Delete');
  });

  it('takes the focus to the field that did not let it save', async () => {
    await open('/o/item/R1');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    change('Name *', 'Depot');
    mocks.updateRecord.mockRejectedValue(
      new ApiError(400, 'validation_failed', 'No', null, [{ field: 'city', message: 'Pick a city' }, { field: 'country', message: 'Wrong country' }]),
    );
    save();
    expect((await screen.findByRole('alert')).textContent).toBe('2 fields need attention');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Country')));
    expect(document.getElementById(document.activeElement!.getAttribute('aria-describedby')!)!.textContent).toBe('Wrong country');
    change('Country', 'ua');
    expect(screen.getByRole('alert').textContent).toBe('1 field needs attention');
    mocks.updateRecord.mockRejectedValue(new ApiError(400, 'required_field', 'No', 'name'));
    change('Name *', '');
    save();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Name *')));
    expect(screen.getByText('This field is required')).toBeTruthy();
  });

  it('does not overwrite silently what another user has saved meanwhile', async () => {
    await open('/o/item/R1');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    change('Name *', 'Mine');
    const text = 'Name has changed since you opened it and is now "Theirs": save again to replace it, or cancel';
    mocks.updateRecord.mockRejectedValue(new ApiError(409, 'record_changed', text, 'name', [{ field: 'name', message: text }]));
    mocks.getRecord.mockResolvedValue({ ...RECORD, name: 'Theirs', country: 'de' });
    save();
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Name *').value).toBe('Mine');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toHaveProperty('disabled', false));
    save();
    await waitFor(() => expect(mocks.updateRecord).toHaveBeenCalledTimes(2));
    expect(mocks.updateRecord.mock.calls.map((c) => c[2])).toEqual([
      { name: 'Mine', _seen: { name: 'Warehouse' } },
      { name: 'Mine', _seen: { name: 'Theirs' } },
    ]);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveProperty('disabled', false));
    // Вернуть прежнее — тоже правка; о стране, которую тоже поменяли, человеку не сказали: сверяется с тем, что он видел.
    change('Name *', 'Warehouse');
    change('Country', 'ua');
    save();
    await waitFor(() => expect(mocks.updateRecord).toHaveBeenCalledTimes(3));
    expect(mocks.updateRecord.mock.calls[2]![2]).toMatchObject({ name: 'Warehouse', country: 'ua', _seen: { name: 'Theirs', country: 'pl' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveProperty('disabled', false));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('heading', { name: 'Theirs' })).toBeTruthy();
  });

  it('does not save while a lookup has text and no record', async () => {
    await open('/o/item/R1', { fields: [...item(false).fields, field('account_id', 'lookup', { label: 'Account', references: 'account' })] });
    mocks.listRecords.mockResolvedValue({ records: [{ id: 'A1', name: 'Acme' }], total: 1 });
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    change('Name *', 'Depot');
    change('Account', 'Acme');
    fireEvent.blur(screen.getByLabelText('Account'));
    const complaint = 'Choose a record from the list, or clear this field';
    expect(screen.getByText(complaint)).toBeTruthy();
    save();
    expect(document.activeElement).toBe(screen.getByLabelText('Account'));
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Acme' }));
    expect(screen.queryByText(complaint)).toBeNull();
    mocks.updateRecord.mockResolvedValue({ ...RECORD, account_id: 'A1' });
    save();
    await waitFor(() => expect(mocks.updateRecord).toHaveBeenCalledWith('item', 'R1', { name: 'Depot', account_id: 'A1', _seen: { name: 'Warehouse' } }));
    expect(mocks.updateRecord).toHaveBeenCalledTimes(1);
  });

  it('keeps an open activity form: asks before leaving, and Edit waits', async () => {
    const kind = { key: 'task', label: 'Task', icon: 'task', object: 'task', date_field: 'd', end_field: null, done_field: null, done_date_field: null, link_field: null, create: true, defaults: {}, completion: null };
    mocks.timelineInfo.mockResolvedValue({ kinds: [kind], rollup: [], default_rollup: [], filter: null });
    mocks.timeline.mockResolvedValue({ rows: [], next: null });
    const router = await open('/o/lead/R1', { activities: ['task'] } as Partial<ObjectDescribe>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Activity' }));
    fireEvent.click(await screen.findByRole('button', { name: /New Task/ }));
    const edit = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Edit' }).disabled;
    expect([warns(), edit()]).toEqual([false, false]);
    fireEvent.change(document.querySelector('.activity-form input')!, { target: { value: 'Call' } });
    expect([warns(), edit()]).toEqual([true, true]);
    await act(() => router.navigate('/o/lead'));
    expect(question()!.textContent).toContain('Leave without saving? Not saved yet: the activity.');
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    // Лента на закрытой вкладке: вопрос всё равно виден.
    fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
    expect(document.querySelector('.activity-form')!.closest('[hidden]')).not.toBeNull();
    await act(() => router.navigate('/o/lead'));
    expect(question()!.closest('[hidden]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Activity' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect([warns(), edit()]).toEqual([false, false]);
  });
});

describe('RecordPage: the activity timeline', () => {
  it('has its own tab, and its filter outlives an edit of the card', async () => {
    const kind = { key: 'task', label: 'Task', icon: 'task', object: 'task', date_field: 'd', end_field: null, done_field: null, done_date_field: null, link_field: null, create: false, defaults: {}, completion: null };
    mocks.timelineInfo.mockResolvedValue({ kinds: [kind], rollup: [], default_rollup: [], filter: null });
    mocks.timeline.mockResolvedValue({ rows: [], next: null });
    mocks.describe.mockResolvedValue({ ...item(false), name: 'lead', activities: ['task'] });
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue(RECORD);
    const router = createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], { initialEntries: ['/o/lead/R1'] });
    render(<RouterProvider router={router} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Activity' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Timeline filters' }));
    fireEvent.click(screen.getByLabelText('My activities'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(document.querySelector('[data-timeline]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    if (!document.querySelector('[data-timeline]')) fireEvent.click(screen.getByRole('tab', { name: 'Activity' }));
    expect(await screen.findByText('Filters: All time • My activities • All types')).toBeTruthy();
    expect(mocks.timeline.mock.lastCall?.[2].filter.mine).toBe(true);
  });
});

describe('RecordPage: the way to the subscriptions', () => {
  const known = (name: string, create = true) => ({ name, label: name, permissions: { create } }) as ObjectInfo;
  afterEach(() => void OBJECTS.splice(0));

  async function open(object: string, record: Partial<RecordData>, objects: ObjectInfo[]) {
    OBJECTS.splice(0, OBJECTS.length, ...objects);
    mocks.describe.mockResolvedValue({ ...item(false), name: object });
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue({ ...RECORD, ...record });
    mocks.subscriptionChanges.mockResolvedValue([]);
    const router = createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], { initialEntries: [`/o/${object}/R1`] });
    render(<RouterProvider router={router} />);
    await screen.findByRole('button', { name: 'Edit' });
    const link = screen.queryByRole('link', { name: /^(Subscriptions|Change or renew)$/ });
    const found = link && `${link.textContent}: ${link.getAttribute('href')}`;
    cleanup();
    return found;
  }

  it('is on an account and on an active subscription of those who can make quotes', async () => {
    const both = [known('quote'), known('subscription')];
    const active = { status: 'Active', account_id: 'A1' };
    expect(await open('account', {}, both)).toBe('Subscriptions: /o/account/R1/subscriptions');
    expect(await open('subscription', active, both)).toBe('Change or renew: /o/account/A1/subscriptions?subscription=R1');
    expect(await open('subscription', { ...active, status: 'Cancelled' }, both)).toBeNull();
    expect(await open('account', {}, [known('quote', false), known('subscription')])).toBeNull();
    expect(await open('account', {}, [known('quote')])).toBeNull();
  });
});

describe('RecordPage: the Sharing panel', () => {
  /** Карточку открыл тот, кто вправе вести перечень; панель открыта кнопкой Sharing. */
  async function openSharing(sharing: Sharing) {
    mocks.describe.mockResolvedValue({ ...item(false), label: 'Item', sharing });
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue({ ...RECORD, _access: { read: true, edit: true, delete: false, share: true } });
    mocks.listShares.mockResolvedValue([]);
    const router = createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], {
      initialEntries: [`/o/item/${RECORD.id}`],
    });
    render(<RouterProvider router={router} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sharing' }));
    await screen.findByText('This record is not shared with anyone.');
  }

  it('gets the sharing of the object and its label', async () => {
    await openSharing('read');
    expect(
      screen.getByText('Everyone can already read Item records: “Read” access adds nothing while that is so.'),
    ).toBeTruthy();
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Access for the new user' }).value).toBe('edit');
  });

  it('says nothing about reading on a private object', async () => {
    await openSharing('private');
    expect(screen.queryByText(/Everyone can already read/)).toBeNull();
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Access for the new user' }).value).toBe('read');
  });
});

describe('RecordPage: the Shared records overview', () => {
  const USER_ID = '005000000000009AAA';

  /** Карточка записи `id` объекта `object` (у пользователя — `app_user`), открытая на просмотр. */
  async function open(object: string, id: string, more: Partial<RecordData> = {}) {
    mocks.describe.mockResolvedValue({ ...item(false), name: object, label: object === 'app_user' ? 'User' : 'Item' });
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue({ ...RECORD, id, name: 'Eve', ...more });
    mocks.listUserRoles.mockResolvedValue([]);
    mocks.listUserShares.mockResolvedValue({ shares: [], total: 0 });
    const router = createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], {
      initialEntries: [`/o/${object}/${id}`],
    });
    render(<RouterProvider router={router} />);
    await screen.findByRole('button', { name: 'Edit' });
  }

  it('is shown to an administrator on a user record', async () => {
    ME.is_admin = true;
    await open('app_user', USER_ID);
    const section = (await screen.findByRole('heading', { name: 'Shared records' })).closest('section')!;
    expect(section.classList.contains('user-shares')).toBe(true);
    expect(await within(section).findByText('No records are shared with this user.')).toBeTruthy();
    expect(mocks.listUserShares).toHaveBeenCalledWith(USER_ID, { offset: 0, limit: 50 }, expect.any(AbortSignal));
    // Сразу после панели «Roles» и обзора прав, которые эти роли дают.
    const roles = screen.getByRole('heading', { name: 'Roles' }).closest('section')!;
    const rights = screen.getByRole('heading', { name: 'Effective permissions' }).closest('section')!;
    expect(roles.nextElementSibling).toBe(rights);
    expect(rights.nextElementSibling).toBe(section);
  });

  it('is shown to an administrator on a role record, after its permissions', async () => {
    ME.is_admin = true;
    mocks.listRoleUsers.mockResolvedValue({ rows: [], total: 0 });
    mocks.rolePermissions.mockResolvedValue({ permissions: {}, fields: {} });
    mocks.listRoleShares.mockResolvedValue({ shares: [], total: 0 });
    await open('role', 'R5');
    expect(await screen.findByText('No records are shared with this role.')).toBeTruthy();
    expect(mocks.listRoleShares).toHaveBeenCalledWith('R5', { offset: 0, limit: 50 }, expect.any(AbortSignal));
    const section = screen.getByRole('heading', { name: 'Shared records' }).closest('section')!;
    expect(section.previousElementSibling?.classList.contains('role-permissions')).toBe(true);
  });

  it('is shown to an administrator on a group record, after its members', async () => {
    ME.is_admin = true;
    mocks.listGroupMembers.mockResolvedValue({ rows: [], total: 0 });
    mocks.listGroupShares.mockResolvedValue({ shares: [], total: 0 });
    await open('user_group', 'G5');
    expect(await screen.findByText('No records are shared with this group.')).toBeTruthy();
    expect(await screen.findByText('This group has no members.')).toBeTruthy();
    expect(mocks.listGroupMembers).toHaveBeenCalledWith('G5', { offset: 0, limit: 50 }, expect.any(AbortSignal));
    expect(mocks.listGroupShares).toHaveBeenCalledWith('G5', { offset: 0, limit: 50 }, expect.any(AbortSignal));
    const section = screen.getByRole('heading', { name: 'Shared records' }).closest('section')!;
    expect(section.previousElementSibling?.classList.contains('group-members')).toBe(true);
  });

  it('is not shown on a group record to a user who is not an administrator', async () => {
    await open('user_group', 'G5');
    expect(screen.queryByRole('heading', { name: 'Members' })).toBeNull();
    expect(mocks.listGroupMembers).not.toHaveBeenCalled();
    expect(mocks.listGroupShares).not.toHaveBeenCalled();
  });

  it('is followed by the API tokens of the user', async () => {
    ME.is_admin = true;
    await open('app_user', USER_ID);
    const section = (await screen.findByRole('heading', { name: 'API tokens' })).closest('section')!;
    expect(section.previousElementSibling?.classList.contains('user-shares')).toBe(true);
    expect(mocks.listTokens).toHaveBeenCalledWith(USER_ID, expect.any(AbortSignal));
    // У этой записи нет признака `is_active`: новых токенов ей не заводят.
    expect(await within(section).findByText(/^This user is not active/)).toBeTruthy();
    cleanup();

    await open('app_user', USER_ID, { is_active: true });
    expect(await screen.findByRole('button', { name: 'Create token' })).toBeTruthy();
  });

  it('is not shown to a user who is not an administrator', async () => {
    await open('app_user', USER_ID);
    expect(screen.queryByRole('heading', { name: 'API tokens' })).toBeNull();
    expect(mocks.listTokens).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Eve' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Shared records' })).toBeNull();
    expect(mocks.listUserShares).not.toHaveBeenCalled();
    expect(mocks.userRights).not.toHaveBeenCalled();
  });

  it('is not shown on a role record to a user who is not an administrator', async () => {
    await open('role', 'R5');
    expect(screen.queryByRole('heading', { name: 'Shared records' })).toBeNull();
    expect(mocks.listRoleShares).not.toHaveBeenCalled();
  });

  it('is not shown on a record of another object', async () => {
    ME.is_admin = true;
    await open('item', RECORD.id);
    expect(screen.getByRole('heading', { name: 'Eve' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Shared records' })).toBeNull();
    expect(mocks.listUserShares).not.toHaveBeenCalled();
  });

  it('is not shown while the user record is edited', async () => {
    ME.is_admin = true;
    await open('app_user', USER_ID);
    await screen.findByRole('heading', { name: 'Shared records' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(await screen.findByRole('button', { name: 'Save' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Shared records' })).toBeNull();
  });
});

describe('RecordPage: a saved record the user can no longer see', () => {
  const GONE = { read: false, edit: false, delete: false, share: false };
  const OTHER_OWNER = 'It now belongs to another user and is no longer visible to you.';
  const NO_LONGER = 'It is no longer available to you.';

  /** Список, куда карточка уводит после сохранения: показывает переданное уведомление. */
  function ListProbe() {
    const state = useLocation().state as { notice?: string } | null;
    return <p data-testid="notice">{state?.notice ?? ''}</p>;
  }

  /** Сохраняет запись `record` (`null` — новую) под именем `name`; сервер отвечает `saved`. */
  async function saveAs(record: RecordData | null, name: string, saved: RecordData): Promise<string> {
    mocks.describe.mockResolvedValue(item(false));
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue(record);
    mocks.createRecord.mockResolvedValue(saved);
    mocks.updateRecord.mockResolvedValue(saved);
    const router = createMemoryRouter(
      [
        { path: '/o/:object/new', element: <RecordPage /> },
        { path: '/o/:object/:id', element: <RecordPage /> },
        { path: '/o/:object', element: <ListProbe /> },
      ],
      { initialEntries: [record ? `/o/item/${record.id}` : '/o/item/new'] },
    );
    render(<RouterProvider router={router} />);
    if (record) fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(await screen.findByLabelText(/^Name/), { target: { value: name } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    return (await screen.findByTestId('notice')).textContent ?? '';
  }

  it('says nothing about a new owner when the owner stayed the same', async () => {
    // Ручной доступ сняли, пока правка ждала: владелец прежний.
    const record = { ...RECORD, owner_id: 'U2' };
    const notice = await saveAs(record, 'Depot', { ...record, name: 'Depot', _access: GONE });
    expect(notice).toBe(`Depot was saved. ${NO_LONGER}`);
    expect(mocks.updateRecord).toHaveBeenCalledWith('item', 'R1', { name: 'Depot', _seen: { name: 'Warehouse' } });
  });

  it('tells about another owner when the saved record has one', async () => {
    const record = { ...RECORD, owner_id: 'U1' };
    const notice = await saveAs(record, 'Depot', { ...record, name: 'Depot', owner_id: 'U2', _access: GONE });
    expect(notice).toBe(`Depot was saved. ${OTHER_OWNER}`);
  });

  it('tells about another owner of a new record that is not the user', async () => {
    const notice = await saveAs(null, 'Depot', { id: 'R2', name: 'Depot', owner_id: 'U2', _access: GONE });
    expect(notice).toBe(`Depot was saved. ${OTHER_OWNER}`);
  });

  it('says nothing about a new owner of a new record the user still owns', async () => {
    const notice = await saveAs(null, 'Depot', { id: 'R2', name: 'Depot', owner_id: ME.id, _access: GONE });
    expect(notice).toBe(`Depot was saved. ${NO_LONGER}`);
  });

  it('says nothing about the owner of a new record while the user is not known yet', async () => {
    SESSION.me = null;
    try {
      const notice = await saveAs(null, 'Depot', { id: 'R2', name: 'Depot', owner_id: ME.id, _access: GONE });
      expect(notice).toBe(`Depot was saved. ${NO_LONGER}`);
    } finally {
      SESSION.me = ME;
    }
  });

  it('says nothing about an owner when the object has none', async () => {
    // Дочерняя запись, главная которой пользователю больше не видна: ключа `owner_id` в ответе нет.
    const notice = await saveAs(null, 'Depot', { id: 'R2', name: 'Depot', _access: GONE });
    expect(notice).toBe(`Depot was saved. ${NO_LONGER}`);
  });
});

describe('RecordPage: fields the roles open in new or in existing records only', () => {
  function limited(): ObjectDescribe {
    const described = item(false);
    return {
      ...described,
      fields: [
        ...described.fields,
        field('code', 'text', { label: 'Code', read_only_on: 'edit' }),
        field('note', 'text', { label: 'Note', read_only_on: 'create' }),
      ],
    };
  }

  it('offers in an edit form only what can be changed in an existing record', async () => {
    await editRecord(limited(), { ...RECORD, code: 'c1', note: 'n1' });
    expect(await screen.findByLabelText('Note')).toBeTruthy();
    expect(screen.queryByLabelText('Code')).toBeNull();
  });

  it('offers in a new form only what can be set in a new record', async () => {
    mocks.describe.mockResolvedValue(limited());
    mocks.getLayout.mockResolvedValue(null);
    const router = createMemoryRouter([{ path: '/o/:object/new', element: <RecordPage /> }], { initialEntries: ['/o/item/new'] });
    render(<RouterProvider router={router} />);
    expect(await screen.findByLabelText('Code')).toBeTruthy();
    expect(screen.queryByLabelText('Note')).toBeNull();
  });
});

describe('RecordPage: roles', () => {
  const named = (name: string, label: string, extra: Partial<ObjectDescribe> = {}): ObjectDescribe => ({
    ...item(false),
    name,
    label,
    fields: [field('id', 'id', { system: true, read_only: true }), field('name', 'text', { label: 'Name' })],
    ...extra,
  });
  function openCard(object: ObjectDescribe, record: RecordData) {
    mocks.describe.mockImplementation(async (name: string) => (name === object.name ? object : named(name, 'User')));
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue(record);
    const router = createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], {
      initialEntries: [`/o/${object.name}/${record.id}?tab=related`],
    });
    render(<RouterProvider router={router} />);
  }

  it('reads the effective permissions again after a role was removed on the card', async () => {
    ME.is_admin = true;
    mocks.listUserShares.mockResolvedValue({ shares: [], total: 0 });
    mocks.listRecords.mockResolvedValue({ records: [], total: 0, limit: 8, offset: 0 });
    mocks.listUserRoles.mockResolvedValue([
      { user_id: 'U2', user_name: 'Bob', role_id: 'R7', role_name: 'Sales', role_deleted: false, main: false, created_by_id: null, created_by_name: null, created_date: null },
    ]);
    mocks.unassignRole.mockResolvedValue(undefined);
    openCard(named('app_user', 'User'), { ...RECORD, id: 'U2' });
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Sales' }));
    await waitFor(() => expect(mocks.userRights).toHaveBeenCalledTimes(2));
    expect(mocks.userRights).toHaveBeenLastCalledWith('U2', expect.anything());
  });

  const ROLE = named('role', 'Role', { child_relationships: [{ object: 'app_user', field: 'role_id', type: 'lookup' }] });

  it('shows the users of a role once to an administrator, and as a related list to others', async () => {
    mocks.listRoleUsers.mockResolvedValue({ rows: [], total: 0 });
    mocks.rolePermissions.mockResolvedValue({ permissions: {}, fields: {} });
    mocks.listRecords.mockResolvedValue({ records: [], total: 0, limit: 10, offset: 0 });
    ME.is_admin = true;
    openCard(ROLE, { ...RECORD, id: 'R7' });
    expect(await screen.findByRole('heading', { name: 'Users' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: 'Related' })).toBeNull();
    cleanup();

    ME.is_admin = false;
    openCard(ROLE, { ...RECORD, id: 'R7' });
    expect(await screen.findByRole('tab', { name: 'Related' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Users' })).toBeNull();
  });

  it.each([
    [undefined, true],
    ['edit', true],
    ['create', false],
  ] as const)('offers New in a related list only when the link can be set in a new record (%s)', async (read_only_on, offered) => {
    const parent = named('team', 'Team', { child_relationships: [{ object: 'item', field: 'team_id', type: 'lookup' }] });
    const child = { ...item(false), fields: [...item(false).fields, field('team_id', 'lookup', { references: 'team', read_only_on })] };
    mocks.listRecords.mockResolvedValue({ records: [], total: 0, limit: 10, offset: 0 });
    openCard(parent, { ...RECORD, id: 'T1' });
    mocks.describe.mockImplementation(async (name: string) => (name === 'team' ? parent : child));
    await screen.findByText('No records.');
    expect(screen.queryByRole('link', { name: 'New' }) !== null).toBe(offered);
  });

  it('goes back to the parent record when a new related record is cancelled', async () => {
    const parent = named('team', 'Team', { child_relationships: [{ object: 'item', field: 'team_id', type: 'lookup' }] });
    const child = { ...item(false), fields: [...item(false).fields, field('team_id', 'lookup', { label: 'Team', references: 'team' })] };
    mocks.listRecords.mockResolvedValue({ records: [], total: 0, limit: 10, offset: 0 });
    mocks.describe.mockImplementation(async (name: string) => (name === 'team' ? parent : child));
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue({ ...RECORD, id: 'T1' });
    const router = createMemoryRouter(
      [{ path: '/o/:object/new', element: <RecordPage /> }, { path: '/o/:object/:id', element: <RecordPage /> }],
      { initialEntries: ['/o/team/T1?tab=related'] },
    );
    render(<RouterProvider router={router} />);
    fireEvent.click(await screen.findByRole('link', { name: 'New' }));
    await screen.findByLabelText('Name *');
    // Вкладка формы меняет адрес, а откуда пришли — помнится.
    await act(() => router.navigate('/o/item/new?team_id=T1&tab=details', { replace: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(router.state.location.pathname + router.state.location.search).toBe('/o/team/T1?tab=related'));
  });
});

describe('RecordPage: a held Enter on Close of the Sharing panel', () => {
  it('does not open the panel again', async () => {
    mocks.listShares.mockResolvedValue([]);
    mocks.describe.mockResolvedValue({ ...item(false), sharing: 'private' });
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue({ ...RECORD, owner_id: 'U1', _access: { read: true, edit: true, delete: false, share: true } });
    const router = createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], { initialEntries: ['/o/item/R1'] });
    render(<RouterProvider router={router} />);
    const open = await screen.findByRole('button', { name: 'Sharing' });
    fireEvent.click(open);
    const close = await screen.findByRole('button', { name: 'Close sharing' });
    expect(fireEvent.keyDown(close, { key: 'Enter', repeat: true })).toBe(false);
    fireEvent.click(close);
    expect(document.activeElement).toBe(open);
    // `fireEvent` возвращает `false`, если обработчик отменил действие клавиши: повтор кнопку не нажмёт.
    expect(fireEvent.keyDown(open, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(open, { key: 'Enter', repeat: false })).toBe(true);
  });
});

describe('RecordPage: tabs', () => {
  const tab = (id: string, name: string) => ({
    id,
    label: id.toUpperCase(),
    visibility: null,
    blocks: [{ type: 'section', label: `Section ${id}`, columns: 1, visibility: null, fields: [{ field: name, visibility: null }] }],
  });
  const LAYOUT = {
    page: {
      template: 'main_side',
      regions: {
        main: [{ type: 'tabs', default: null, tabs: [tab('a', 'country'), tab('b', 'name')] }],
        side: [{ type: 'tabs', default: null, tabs: [tab('c', 'city'), tab('d', 'id')] }],
      },
    },
    last_modified_by: null,
    last_modified_date: '2026-12-01T10:00:00Z',
  };
  const selected = () => screen.getAllByRole('tab', { selected: true }).map((t) => t.textContent);

  async function open(search = '', first = 'country') {
    mocks.describe.mockResolvedValue({ ...item(false), fields: [...item(false).fields, field('account_id', 'lookup', { label: 'Account', references: 'account' })] });
    mocks.getLayout.mockResolvedValue({ ...LAYOUT, page: { ...LAYOUT.page, regions: { ...LAYOUT.page.regions, main: [{ type: 'tabs', default: null, tabs: [tab('a', first), tab('b', 'name')] }] } } });
    mocks.getRecord.mockResolvedValue(RECORD);
    mocks.names.mockResolvedValue({});
    const router = createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], { initialEntries: [`/o/item/R1${search}`] });
    render(<RouterProvider router={router} />);
    await screen.findAllByRole('tablist');
    return router;
  }

  it('opens the tabs named in the address, by click and by keyboard, each set on its own', async () => {
    const router = await open('?tab=b,d');
    expect(selected()).toEqual(['B', 'D']);
    expect(document.querySelector('.record-layout')!.className).toContain('split-wide');
    fireEvent.click(screen.getByRole('tab', { name: 'C' }));
    expect(selected()).toEqual(['B', 'C']);
    expect(decodeURIComponent(router.state.location.search)).toBe('?tab=b,c');
    fireEvent.keyDown(screen.getByRole('tab', { name: 'B' }), { key: 'ArrowLeft' });
    expect(selected()).toEqual(['A', 'C']);
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'A' }));
    // Открытое раньше остаётся на странице, но скрытым; не открытого — нет.
    const panel = (id: string) => document.getElementById(`record-tabpanel-${id}`);
    expect([panel('a')?.hidden, panel('b')?.hidden, panel('c')?.hidden, panel('d')?.hidden]).toEqual([false, true, false, true]);
  });

  it('marks a closed tab with an error in it', async () => {
    await open();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('tab', { name: 'B' }));
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: '' } });
    fireEvent.click(screen.getByRole('tab', { name: 'A' }));
    mocks.updateRecord.mockRejectedValue(new ApiError(400, 'required', 'Name is required', 'name'));
    fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => expect(screen.getByRole('tab', { name: /^B/ }).textContent).toContain('1 error'));
  });

  it('does not forget the text of a lookup on a closed tab', async () => {
    mocks.listRecords.mockResolvedValue({ records: [{ id: 'A1', name: 'Acme' }], total: 1 });
    await open('', 'account_id');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Account'), { target: { value: 'Acme' } });
    fireEvent.click(screen.getByRole('tab', { name: 'B' }));
    expect(screen.queryByLabelText('Account')).toBeNull();
    fireEvent.submit(document.querySelector('form')!);
    const text = 'Choose a record from the list, or clear this field';
    expect(screen.getByRole('alert').textContent).toBe(`Account: ${text}`);
    expect(mocks.updateRecord).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: /^A/ }));
    expect(screen.getByLabelText<HTMLInputElement>('Account').value).toBe('Acme');
    expect(screen.getAllByText(new RegExp(text))).toHaveLength(1);
    fireEvent.focus(screen.getByLabelText('Account'));
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Acme' }));
    expect(screen.queryByText(new RegExp(text))).toBeNull();
    mocks.updateRecord.mockResolvedValue({ ...RECORD, account_id: 'A1' });
    fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => expect(mocks.updateRecord).toHaveBeenCalledWith('item', 'R1', { account_id: 'A1', _seen: expect.anything() }));
  });
});

describe('RecordPage: accepting a quote', () => {
  const status = (value: string, accepted: boolean) => ({ value, label: value, active: true, default: false, accepted });
  const QUOTE: ObjectDescribe = {
    ...item(false),
    name: 'quote',
    fields: [
      field('name', 'text', { label: 'Name', required: true }),
      field('status', 'picklist', { label: 'Status', picklist_values: [status('Draft', false), status('Accepted', true)] }),
      field('is_primary', 'checkbox', { label: 'Primary' }),
      field('accepted_date', 'date', { label: 'Accepted Date', read_only: true }),
    ],
  };
  const quote = (extra = {}): RecordData => ({ id: 'R1', name: 'Q-1', status: 'Draft', is_primary: true, accepted_date: null, _access: { read: true, edit: true, delete: false }, ...extra });
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const pick = (value: string) => fireEvent.change(screen.getByLabelText(/^Status/), { target: { value } });
  const asked = () => screen.queryByText(/^Accept this quote\?/);

  it('asks first, and forgets the question when something is changed', async () => {
    await editRecord(QUOTE, quote());
    pick('Accepted');
    press('Save');
    expect(asked()).not.toBeNull();
    expect(document.activeElement?.textContent).toBe('Keep editing');
    press('Keep editing');
    expect([asked(), mocks.updateRecord.mock.calls.length]).toEqual([null, 0]);
    expect(document.activeElement?.textContent).toBe('Save');
    press('Save');
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Q-2' } });
    expect(asked()).toBeNull();
    press('Save');
    mocks.updateRecord.mockResolvedValue(quote({ name: 'Q-2', status: 'Accepted', accepted_date: '2026-12-24' }));
    press('Accept the quote');
    await screen.findByRole('heading', { name: 'Q-2' });
    expect(mocks.updateRecord.mock.calls).toEqual([['quote', 'R1', { name: 'Q-2', status: 'Accepted', _seen: { name: 'Q-1', status: 'Draft' } }]]);
    expect(screen.queryByText(/not accepted yet/)).toBeNull();
  });

  it('names the day the subscriptions start', async () => {
    const day = field('effective_date', 'date', { label: 'Effective Date' });
    await editRecord({ ...QUOTE, fields: [...QUOTE.fields, day] }, quote({ effective_date: '2099-01-01' }));
    pick('Accepted');
    press('Save');
    expect(asked()?.textContent).toMatch(/starts on 1\/1\/2099\.$/);
    fireEvent.change(screen.getByLabelText('Effective Date'), { target: { value: '2020-01-01' } });
    press('Save');
    expect(asked()?.textContent).toMatch(/1\/1\/2020, which is in the past/);
  });

  it('marks an expired quote and names it in the question', async () => {
    const until = field('valid_until', 'date', { label: 'Valid Until' });
    await editRecord({ ...QUOTE, fields: [...QUOTE.fields, until] }, quote({ valid_until: '2020-01-01' }));
    pick('Accepted');
    press('Save');
    expect(asked()?.textContent).toMatch(/valid until 1\/1\/2020 and has expired/);
    // Срок продлили тут же — о нём больше не говорят.
    fireEvent.change(screen.getByLabelText('Valid Until'), { target: { value: '2099-01-01' } });
    press('Save');
    expect(asked()?.textContent).not.toMatch(/expired/);
    press('Keep editing');
    press('Cancel');
    expect((await screen.findByText(/This quote has expired: it was valid until 1\/1\/2020/)).className).toContain('warning');
  });

  it('says when the status is set and nothing was created', async () => {
    await editRecord(QUOTE, quote({ is_primary: false }));
    pick('Accepted');
    mocks.updateRecord.mockResolvedValue(quote({ is_primary: false, status: 'Accepted' }));
    press('Save');
    expect(await screen.findByText(/not the primary quote of its opportunity/)).toBeTruthy();
    expect(mocks.updateRecord).toHaveBeenCalledTimes(1);
  });
});

describe('RecordPage: subscriptions', () => {
  const show = () => {
    mocks.describe.mockResolvedValue({ ...item(false), name: 'subscription' });
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue({ ...RECORD, status: 'Active', quantity_today: 9, end_date: null });
    render(<RouterProvider router={createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], { initialEntries: ['/o/subscription/R1'] })} />);
  };
  const change = (version: number, changed_on: string, quantity: string) => ({ version, changed_on, quantity, unit_price: null, period_total: null, amount: null, quote_id: null, quote: null });

  it('says above the form what will change, from the history it shows below', async () => {
    mocks.subscriptionChanges.mockReset().mockResolvedValue([change(2, '2099-03-01', '7.00'), change(1, '2020-01-01', '9.00')]);
    show();
    expect((await screen.findByText('Quantity: 9 today, 7 from 3/1/2099.')).className).toBe('notice');
    expect(screen.getByRole('heading', { name: 'Changes' })).toBeTruthy();
    expect(mocks.subscriptionChanges).toHaveBeenCalledTimes(1);
  });

  it('says nothing when the history cannot be read', async () => {
    mocks.subscriptionChanges.mockReset().mockRejectedValue(new Error('no history'));
    show();
    expect(await screen.findByText('no history')).toBeTruthy();
    expect(screen.queryByText(/today/)).toBeNull();
  });
});

describe('RecordPage: flows', () => {
  const card = { buttons: [{ id: 'B1', label: 'Send to billing', busy: false }], runs: [{ id: 1, flow: { id: 'B1', label: 'Send to billing' }, event: 'requested', user: null, created_date: '2026-12-26T08:00:00Z', is_recent: true, status: 'done', run_status: 'completed', run_ended_at: null }] };
  const show = (described: ObjectDescribe) => {
    mocks.describe.mockResolvedValue(described);
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue(RECORD);
    const router = createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], { initialEntries: [`/o/${described.name}/R1`] });
    render(<RouterProvider router={router} />);
  };

  it('are on a saved record of an ordinary object, and not in an edit form', async () => {
    mocks.recordFlows.mockResolvedValue(card);
    show(item(false));
    await screen.findByRole('button', { name: 'Send to billing' });
    expect(mocks.recordFlows.mock.calls.map((call) => call.slice(0, 2))).toEqual([['item', 'R1']]);
    expect(screen.queryByRole('link', { name: 'Send to billing' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.queryByRole('region', { name: 'Flows' })).toBeNull();
  });

  it('lead an administrator to their settings', async () => {
    ME.is_admin = true;
    mocks.recordFlows.mockResolvedValue(card);
    show(item(false));
    expect((await screen.findByRole('link', { name: 'Send to billing' })).getAttribute('href')).toBe('/setup/item/flows/B1');
  });

  it('are not asked about on a user', async () => {
    show({ ...item(false), name: 'app_user' });
    await screen.findByRole('heading', { name: 'Warehouse' });
    expect(mocks.recordFlows).not.toHaveBeenCalled();
  });
});

describe('RecordPage: totals in different currencies', () => {
  it('shows the currency of a total next to it, and why there is no total', async () => {
    SESSION.me = { ...ME, company_currency: 'JPY' } as typeof ME;
    onTestFinished(() => void (SESSION.me = ME));
    const totals = ['total', 'largest', 'hours', 'budget'].map((name) => field(name, 'decimal', { label: name, scale: 2, money: name !== 'hours' }));
    mocks.describe.mockResolvedValue({ ...item(false), fields: [...item(false).fields, ...totals] });
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue({
      ...RECORD,
      total: 2250,
      largest: null,
      hours: 3,
      budget: 1200,
      _totals: {
        total: { currency: 'USD', reason: null, missing: [] },
        largest: { currency: 'USD', reason: 'rates', missing: [{ currency: 'EUR', date: '2025-12-30', records: 1 }] },
      },
    });
    const router = createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], { initialEntries: ['/o/item/R1'] });
    render(<RouterProvider router={router} />);
    const shown = async (label: string) => (await screen.findByText(label)).nextElementSibling?.textContent;
    // Код один, и это валюта итога: у прочих сумм этой записи — валюта компании.
    expect(await shown('total')).toBe('2,250.00 USD');
    expect(await shown('budget')).toBe('1,200 JPY');
    expect(await shown('largest')).toBe('Not calculated: no exchange rate for EUR on 12/30/2025.');
    expect(await shown('hours')).toMatch(/^3/);
    expect(await shown('hours')).not.toMatch(/USD/);
  });
});

describe('RecordPage: what it waits for', () => {
  const TEAM: ObjectDescribe = { ...item(false), name: 'team', label: 'Team', fields: item(false).fields.slice(0, 2), child_relationships: [{ object: 'item', field: 'team_id', type: 'lookup' }] };
  const CHILD: ObjectDescribe = { ...item(false), fields: [...item(false).fields, field('team_id', 'lookup', { label: 'Team', references: 'team' }), field('created_date', 'datetime')] };
  const list = { records: [{ id: 'I1', name: 'Shelf', country: 'pl' }], total: 1, limit: 10, offset: 0 };
  const show = (address: string) => {
    const router = createMemoryRouter([{ path: '/o/:object/:id', element: <RecordPage /> }], { initialEntries: [address] });
    render(<RouterProvider router={router} />);
    return router;
  };
  /** Ответ, который придёт, когда скажут. */
  const later = <T,>(value: T) => {
    let answer = () => {};
    const promise = new Promise<T>((resolve) => (answer = () => resolve(value)));
    return { promise, answer };
  };

  it('asks for the record together with the description, and for the lists together with theirs', async () => {
    const [team, child] = [later(TEAM), later(CHILD)];
    mocks.describe.mockImplementation((name: string) => (name === 'team' ? team : child).promise);
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue({ ...RECORD, id: 'T1' });
    mocks.listRecords.mockResolvedValue(list);
    show('/o/team/T1?tab=related');
    await waitFor(() => expect(mocks.getRecord).toHaveBeenCalledWith('team', 'T1', expect.anything()));
    team.answer();
    await waitFor(() => expect(mocks.listRecords).toHaveBeenCalledWith('item', expect.objectContaining({ sort: 'created_date' }), expect.anything()));
    child.answer();
    expect(await screen.findByRole('link', { name: 'Shelf' })).toBeTruthy();
    expect(mocks.listRecords).toHaveBeenCalledTimes(1);
  });

  it('asks for a list again when its order is no longer allowed', async () => {
    // Поля порядка у объекта уже нет: первый запрос сервер отвергает.
    const block = { type: 'related_list' as const, object: 'item', field: 'team_id', label: null, columns: null, sort: '-gone', rows: 10, visibility: null };
    mocks.describe.mockImplementation(async (name: string) => (name === 'team' ? TEAM : CHILD));
    mocks.getLayout.mockResolvedValue({ page: { template: 'one_column', regions: { main: [block] } } });
    mocks.getRecord.mockResolvedValue({ ...RECORD, id: 'T1' });
    mocks.listRecords.mockImplementation(async (_object: string, query: { sort: string }) => {
      if (query.sort === '-gone') throw new ApiError(400, 'invalid_sort', 'no such field', null);
      return list;
    });
    show('/o/team/T1');
    expect(await screen.findByRole('link', { name: 'Shelf' })).toBeTruthy();
    expect(mocks.listRecords.mock.calls.map((call) => (call[1] as { sort: string }).sort)).toEqual(['-gone', 'created_date']);
    expect(screen.queryByText('no such field')).toBeNull();
  });

  it('takes the fields and the rights as they are now, not as they were on the previous card', async () => {
    const now = item(false);
    mocks.describe.mockImplementation(async () => now);
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockImplementation(async (_object: string, id: string) => ({ ...RECORD, id, name: `Record ${id}` }));
    const router = show('/o/item/R1');
    expect(await screen.findByText('Country')).toBeTruthy();
    // Другой администратор переименовал поле и закрыл этой роли второе.
    mocks.describe.mockImplementation(async () => ({ ...now, fields: now.fields.filter((f) => f.name !== 'city').map((f) => (f.name === 'country' ? { ...f, label: 'Land' } : f)) }));
    await act(() => router.navigate('/o/item/R2'));
    expect(await screen.findByRole('heading', { name: 'Record R2' })).toBeTruthy();
    expect(screen.getByText('Land')).toBeTruthy();
    expect([screen.queryByText('Country'), screen.queryByText('City')]).toEqual([null, null]);
  });
});
