// @vitest-environment jsdom
// Проводка вариантов зависимого пиклиста на карточке записи: управляющее поле, которого пользователь
// не меняет, ограничивает варианты своим значением из записи (`withFixedControlling` в lib/fields.ts).
// И панели «Sharing»: карточка передаёт ей настройку доступа объекта и его подпись (MC-18).
// И обзора «Shared records»: только администратору, на карточке пользователя в просмотре (MC-18).
// И уведомления о сохранённой записи, которая пользователю больше не доступна (MC-18).
// Сервер подменён на уровне модуля `../api`.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FieldMeta, FieldType, ObjectDescribe, ObjectInfo, RecordData, Sharing } from '../api';
import { RecordPage } from './RecordPage';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  getLayout: vi.fn(),
  getRecord: vi.fn(),
  names: vi.fn(),
  listShares: vi.fn(),
  listUserRoles: vi.fn(),
  listUserShares: vi.fn(),
  createRecord: vi.fn(),
  updateRecord: vi.fn(),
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
    listUserShares: mocks.listUserShares,
    createRecord: mocks.createRecord,
    updateRecord: mocks.updateRecord,
  },
}));

const OBJECTS: ObjectInfo[] = [];
const ME = { id: 'U1', name: 'Ann', username: 'ann', is_admin: false };
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: ME, reload: () => {} }) }));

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
    default_checked: null,
    track_history: false,
    searchable: false,
    external_id: false,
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
  async function open(object: string, id: string) {
    mocks.describe.mockResolvedValue({ ...item(false), name: object, label: object === 'app_user' ? 'User' : 'Item' });
    mocks.getLayout.mockResolvedValue(null);
    mocks.getRecord.mockResolvedValue({ ...RECORD, id, name: 'Eve' });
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
    // Сразу после панели «Roles».
    const roles = screen.getByRole('heading', { name: 'Roles' }).closest('section')!;
    expect(roles.nextElementSibling).toBe(section);
  });

  it('is not shown to a user who is not an administrator', async () => {
    await open('app_user', USER_ID);
    expect(screen.getByRole('heading', { name: 'Eve' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Shared records' })).toBeNull();
    expect(mocks.listUserShares).not.toHaveBeenCalled();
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
    expect(mocks.updateRecord).toHaveBeenCalledWith('item', 'R1', { name: 'Depot' });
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
});
