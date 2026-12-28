// @vitest-environment jsdom
// Проводка запроса списка: страница списка называет выбранное сохранённое представление (`view`)
// и в запросе страницы, и в выгрузке CSV (`listQuery` в lib/views.ts). Сервер подменён на уровне
// модуля `../api`, таблица — настоящая. И предупреждение администратору у общего представления
// (`warnings`, `viewWarnings` в lib/views.ts).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ApiError,
  type FieldMeta,
  type FieldType,
  type ListQuery,
  type ListView,
  type ObjectDescribe,
  type ObjectInfo,
  type RecordList as RecordListData,
} from '../api';
import { ALL_VIEW } from '../lib/views';
import { installDomStubs, restoreDomStubs } from '../test/dom';
import { RecordList } from './RecordList';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  listViews: vi.fn(),
  listRecords: vi.fn(),
  names: vi.fn(),
  downloadCsv: vi.fn(),
  replaceView: vi.fn(),
  saveRecords: vi.fn(),
  getRecord: vi.fn(),
}));

// Только то, что страница списка зовёт; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    describe: mocks.describe,
    listViews: mocks.listViews,
    listRecords: mocks.listRecords,
    names: mocks.names,
    replaceView: mocks.replaceView,
    saveRecords: mocks.saveRecords,
    getRecord: mocks.getRecord,
  },
}));

// Скачивание файла в jsdom не нужно: тесту важен запрос, а не файл.
vi.mock('../lib/csv', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/csv')>()),
  downloadCsv: mocks.downloadCsv,
}));

// Один и тот же массив на каждый рендер: от него зависит загрузка описания.
// Account читается: за ссылкой `account_id` списка контактов у него есть поля (их подписи — «Account › …»).
const OBJECTS: ObjectInfo[] = [
  {
    name: 'account',
    label: 'Accounts',
    key_prefix: '001',
    name_format: null,
    custom: false,
    sharing: 'read_write',
    permissions: { read: true, create: true, edit: true, delete: true, view_all: false, modify_all: false },
  },
];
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

const CONTACT: ObjectDescribe = {
  name: 'contact',
  label: 'Contacts',
  key_prefix: '003',
  name_format: null,
  custom: false,
  sharing: 'read_write',
  permissions: { read: true, create: true, edit: true, delete: true, view_all: false, modify_all: false },
  fields: [
    field('id', 'id', { system: true, read_only: true }),
    field('name', 'text', { required: true }),
    field('phone', 'text'),
    field('account_id', 'lookup', { label: 'Account', references: 'account' }),
    // Объекта Secret среди читаемых пользователем нет: сортировка по этой ссылке ему закрыта.
    field('secret_id', 'lookup', { label: 'Secret', references: 'secret' }),
  ],
  child_relationships: [],
};

const ACCOUNT: ObjectDescribe = {
  ...CONTACT,
  name: 'account',
  label: 'Accounts',
  key_prefix: '001',
  fields: [
    field('id', 'id', { system: true, read_only: true }),
    field('name', 'text', { required: true }),
    field('industry', 'text', { label: 'Industry' }),
  ],
};

function savedView(id: string, extra: Partial<ListView> = {}): ListView {
  return { ...ALL_VIEW, id, label: `View ${id}`, editable: false, ...extra };
}

const RECORDS: RecordListData = {
  records: [{ id: 'C1', name: 'Bob', phone: '555', _access: { read: true, edit: true, delete: true } }],
  total: 1,
  limit: 50,
  offset: 0,
};

/** Запросы списка, которые ушли на сервер. */
const queries = (): ListQuery[] => mocks.listRecords.mock.calls.map((call) => call[1] as ListQuery);
/** Запрос страницы на экране: размер страницы таблицы. */
const pageQueries = () => queries().filter((q) => q.limit === 50);
/** Запрос выгрузки CSV: страницы по 500 (`PAGE` в lib/csvExport.ts). */
const exportQueries = () => queries().filter((q) => q.limit === 500);

function open(path: string, views: ListView[]) {
  mocks.describe.mockImplementation(async (name: string) => (name === 'account' ? ACCOUNT : CONTACT));
  mocks.listViews.mockResolvedValue(views);
  const router = createMemoryRouter([{ path: '/o/:object', element: <RecordList /> }, { path: '*', element: null }], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

/** Страница отрисовала записи, полученные запросом. */
async function listShown() {
  await screen.findByText('Bob');
  await waitFor(() => expect(pageQueries()).not.toHaveLength(0));
}

async function exportCsv() {
  fireEvent.click(screen.getByRole('button', { name: 'Export and import' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Export' }));
  await waitFor(() => expect(mocks.downloadCsv).toHaveBeenCalledTimes(1));
}

beforeEach(() => {
  installDomStubs();
  mocks.listRecords.mockResolvedValue(RECORDS);
  mocks.names.mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  restoreDomStubs();
  vi.clearAllMocks();
  ME.is_admin = false;
});

describe('RecordList: the saved view is named in list requests', () => {
  const views = [savedView('V1'), savedView('V2', { shared: true, default: true })];

  it('asks the page of the view chosen in the address', async () => {
    open('/o/contact?view=V1', views);
    await listShown();
    expect(pageQueries()).toEqual([expect.objectContaining({ view: 'V1', limit: 50, offset: 0 })]);
  });

  it('asks the page of the default view when the address names none', async () => {
    open('/o/contact', views);
    await listShown();
    expect(pageQueries()).toEqual([expect.objectContaining({ view: 'V2' })]);
  });

  it('keeps the menu closed while an export runs', async () => {
    let finish = (_: RecordListData) => {};
    const router = open('/o/contact', []);
    await listShown();
    mocks.listRecords.mockReturnValueOnce(new Promise<RecordListData>((resolve) => (finish = resolve)));
    const button = screen.getByRole('button', { name: 'Export and import' });
    fireEvent.click(button);
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Export' }));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Import' }));
    expect(document.activeElement!.getAttribute('href')).toBe('/o/contact/import');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Export' }));
    expect(button.textContent).toMatch(/^Exporting/);
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(screen.queryByRole('menu')).toBeNull();
    finish(RECORDS);
    await screen.findByRole('button', { name: 'Export and import' });
    // Пробел открывает и ссылку.
    fireEvent.click(button);
    fireEvent.keyDown(screen.getByRole('menuitem', { name: 'Import' }), { key: ' ' });
    await waitFor(() => expect(router.state.location.pathname).toBe('/o/contact/import'));
  });

  it('exports the view chosen in the address', async () => {
    open('/o/contact?view=V1', views);
    await listShown();
    await exportCsv();
    expect(exportQueries()).toEqual([expect.objectContaining({ view: 'V1', offset: 0 })]);
  });

  it('names no view when the list shows all records', async () => {
    // Сохранённых представлений нет, по умолчанию — встроенное «All records».
    open('/o/contact', [savedView('V1')]);
    await listShown();
    await exportCsv();
    expect(pageQueries()).toHaveLength(1);
    expect(exportQueries()).toHaveLength(1);
    for (const query of queries()) expect(query).not.toHaveProperty('view');
  });

  it('names no view when «All records» is chosen in the address over a default view', async () => {
    open(`/o/contact?view=${ALL_VIEW.id}`, views);
    await listShown();
    await exportCsv();
    expect(queries()).toHaveLength(2);
    for (const query of queries()) expect(query).not.toHaveProperty('view');
  });
});

describe('RecordList: the administrator is warned about roles that cannot open a shared view', () => {
  const warning = { object: 'account', label: 'Account', conditions: ['account_id.industry'], display: ['account_id.name'],
    roles: [
      { id: 'R1', name: 'Sales' },
      { id: 'R2', name: 'Support' },
    ],
    users: 1 };
  const TEXT =
    'Roles that do not read Account cannot open this list view (it filters by Account › Industry): Sales, Support. ' +
    '1 active user is affected, all their roles considered.';
  const warned = savedView('V1', { shared: true, editable: true, warnings: [warning] });

  beforeEach(() => {
    ME.is_admin = true;
  });

  it('shows the warning of the chosen shared view', async () => {
    open('/o/contact?view=V1', [warned]);
    await listShown();
    expect(screen.getByText(TEXT)).toBeTruthy();
  });

  it('shows nothing for a view without warnings or with none', async () => {
    open('/o/contact?view=V1', [savedView('V1', { shared: true }), savedView('V2', { shared: true, warnings: [] })]);
    await listShown();
    expect(screen.queryByText(/Roles that do not read/)).toBeNull();
    cleanup();
    open('/o/contact?view=V2', [savedView('V1', { shared: true }), savedView('V2', { shared: true, warnings: [] })]);
    await listShown();
    expect(screen.queryByText(/Roles that do not read/)).toBeNull();
  });

  it('shows nothing when another view is chosen', async () => {
    open('/o/contact?view=V2', [warned, savedView('V2', { shared: true })]);
    await listShown();
    expect(screen.queryByText(/Roles that do not read/)).toBeNull();
  });

  it('takes fresh warnings after the view is saved', async () => {
    open('/o/contact?view=V1', [warned]);
    await listShown();
    // Предупреждение показано до сохранения: иначе тест проходит и без вывода предупреждения.
    expect(screen.getByText(TEXT)).toBeTruthy();
    const fresh = { ...warned, warnings: [] };
    mocks.replaceView.mockResolvedValue(fresh);
    mocks.listViews.mockResolvedValue([fresh]);
    fireEvent.click(screen.getByRole('button', { name: 'Edit view…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByText(TEXT)).toBeNull());
    expect(mocks.replaceView).toHaveBeenCalledTimes(1);
  });
});

describe('RecordList: a sort through an object the user cannot read is replaced by Name', () => {
  // Сортировка по ссылке на объект, которого пользователь не читает, и колонка с его полем.
  const closed = savedView('V1', { sort: 'secret_id', columns: ['name', 'secret_id.name'] });

  it('replaces the sort of the view in the page request and in the export', async () => {
    open('/o/contact?view=V1', [closed]);
    await listShown();
    await exportCsv();
    expect(pageQueries()).toEqual([expect.objectContaining({ view: 'V1', sort: 'name', include: [] })]);
    expect(exportQueries()).toEqual([expect.objectContaining({ view: 'V1', sort: 'name', include: [] })]);
    // Замена порядка — не правка пользователя: представление не считается изменённым.
    expect(screen.queryByRole('button', { name: 'Reset' })).toBeNull();
  });

  it('still counts a sort the user chose as a change of the view', async () => {
    open('/o/contact?view=V1&sort=-name', [closed]);
    await listShown();
    expect(screen.getByRole('button', { name: 'Reset' })).toBeTruthy();
  });

  it('replaces the sort that came with the address', async () => {
    // Порядок из ссылки коллеги: у самого представления порядок обычный.
    open('/o/contact?view=V1&sort=-secret_id.name', [savedView('V1', { sort: 'name' })]);
    await listShown();
    await exportCsv();
    expect(pageQueries()).toEqual([expect.objectContaining({ sort: 'name' })]);
    expect(exportQueries()).toEqual([expect.objectContaining({ sort: 'name' })]);
  });
});

describe('RecordList: cells of fields the roles open in new or in existing records only', () => {
  it('edits only what can be changed in an existing record', async () => {
    mocks.describe.mockImplementation(async (name: string) =>
      name === 'account'
        ? ACCOUNT
        : {
            ...CONTACT,
            fields: CONTACT.fields.map((f) =>
              f.name === 'phone' ? { ...f, read_only_on: 'edit' } : f.name === 'account_id' ? { ...f, read_only_on: 'create' } : f,
            ),
          },
    );
    mocks.listViews.mockResolvedValue([]);
    const router = createMemoryRouter([{ path: '/o/:object', element: <RecordList /> }], { initialEntries: ['/o/contact'] });
    render(<RouterProvider router={router} />);
    await listShown();
    expect(screen.getByRole('button', { name: 'Edit Account' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit phone' })).toBeNull();
  });
});

describe('RecordList: accepting quotes', () => {
  it('asks how many quotes the changes accept, and tells which were not accepted', async () => {
    const status = (value: string, accepted: boolean) => ({ value, label: value, active: true, default: false, accepted });
    const fields = [
      field('id', 'id', { system: true, read_only: true }),
      field('name', 'text', { required: true }),
      field('status', 'picklist', { label: 'Status', picklist_values: [status('Draft', false), status('Accepted', true)] }),
      field('is_primary', 'checkbox'),
      field('accepted_date', 'date', { read_only: true }),
    ];
    const record = (extra = {}) => ({ id: 'Q1', name: 'Bob', status: 'Draft', is_primary: true, accepted_date: null, valid_until: '2020-01-01', _access: { read: true, edit: true, delete: true }, ...extra });
    mocks.describe.mockResolvedValue({ ...CONTACT, name: 'quote', fields });
    mocks.listViews.mockResolvedValue([]);
    mocks.listRecords.mockResolvedValue({ ...RECORDS, records: [record()] });
    const router = createMemoryRouter([{ path: '/o/:object', element: <RecordList /> }], { initialEntries: ['/o/quote'] });
    render(<RouterProvider router={router} />);
    await listShown();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Status' }));
    fireEvent.change(await screen.findByRole('combobox', { name: /Status/ }), { target: { value: 'Accepted' } });
    fireEvent.keyDown(screen.getByRole('combobox', { name: /Status/ }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/^Accept this quote\?.*valid until 1\/1\/2020 and has expired/)).toBeTruthy();
    // Второе нажатие на том же месте ничего не принимает и не выбрасывает.
    expect(document.activeElement?.textContent).toBe('Keep editing');
    expect([...document.querySelectorAll('.edit-panel-actions button')].map((b) => b.textContent)).toEqual(['Accept', 'Keep editing']);
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(mocks.saveRecords).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    // У квоты не было строк: статус сохранён, а принятия не случилось — и на странице её больше нет.
    mocks.saveRecords.mockResolvedValue([{ id: 'Q1', action: 'updated' }]);
    mocks.listRecords.mockResolvedValue({ ...RECORDS, records: [], total: 0 });
    mocks.getRecord.mockResolvedValue(record({ status: 'Accepted' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    expect(await screen.findByText('Saved 1 record. 1 quote is not accepted: it is not primary or has no lines')).toBeTruthy();
    expect(mocks.saveRecords.mock.calls).toEqual([['quote', { all_or_none: false, records: [{ id: 'Q1', status: 'Accepted', _seen: { status: 'Draft' } }] }]]);
  });

  it('puts the changes over what another user has saved, so that the next Save replaces it', async () => {
    const fields = [field('id', 'id', { system: true, read_only: true }), field('name', 'text', { required: true })];
    const record = (name: string) => ({ id: 'Q1', name, _access: { read: true, edit: true, delete: true } });
    mocks.describe.mockResolvedValue({ ...CONTACT, fields });
    mocks.listViews.mockResolvedValue([]);
    mocks.listRecords.mockResolvedValue({ ...RECORDS, records: [record('Bob')] });
    render(<RouterProvider router={createMemoryRouter([{ path: '/o/:object', element: <RecordList /> }], { initialEntries: ['/o/contact'] })} />);
    await listShown();
    fireEvent.click(screen.getByRole('button', { name: 'Edit name' }));
    const box = await screen.findByDisplayValue('Bob');
    fireEvent.change(box, { target: { value: 'Mine' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    const text = 'Name has changed since you opened it';
    mocks.saveRecords.mockResolvedValue([{ error: { code: 'record_changed', message: text, field: 'name', errors: [{ field: 'name', message: text }] } }]);
    // Со страницы запись ушла: её перечитывают отдельно.
    mocks.listRecords.mockResolvedValue({ ...RECORDS, records: [], total: 0 });
    mocks.getRecord.mockResolvedValue(record('Theirs'));
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.getRecord).toHaveBeenCalledWith('contact', 'Q1'));
    await screen.findByText(/1 has errors/);
    mocks.saveRecords.mockResolvedValue([{ id: 'Q1', action: 'updated' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveRecords).toHaveBeenCalledTimes(2));
    expect(mocks.saveRecords.mock.calls.map((c) => c[1].records[0])).toEqual([
      { id: 'Q1', name: 'Mine', _seen: { name: 'Bob' } },
      { id: 'Q1', name: 'Mine', _seen: { name: 'Theirs' } },
    ]);
  });

  it('keeps the changes when the flows before a save are busy', async () => {
    const fields = [field('id', 'id', { system: true, read_only: true }), field('name', 'text', { required: true })];
    mocks.describe.mockResolvedValue({ ...CONTACT, fields });
    mocks.listViews.mockResolvedValue([]);
    mocks.listRecords.mockResolvedValue({ ...RECORDS, records: [{ id: 'Q1', name: 'Bob', _access: { read: true, edit: true, delete: true } }] });
    render(<RouterProvider router={createMemoryRouter([{ path: '/o/:object', element: <RecordList /> }], { initialEntries: ['/o/contact'] })} />);
    await listShown();
    fireEvent.click(screen.getByRole('button', { name: 'Edit name' }));
    const box = await screen.findByDisplayValue('Bob');
    fireEvent.change(box, { target: { value: 'Mine' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    const text = 'too many saves are waiting for flows: try again in a few seconds';
    mocks.saveRecords.mockRejectedValueOnce(new ApiError(503, 'flows_busy', text, null)).mockResolvedValue([{ id: 'Q1', action: 'updated' }]);
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await screen.findByText(text);
    screen.getByText('Mine');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.saveRecords).toHaveBeenCalledTimes(2));
    expect(mocks.saveRecords.mock.calls[1]![1].records).toEqual([{ id: 'Q1', name: 'Mine', _seen: { name: 'Bob' } }]);
  });
});

describe('RecordList: Back returns the same list', () => {
  /** 130 записей; с «acme» в названии — каждая вторая. */
  const ALL = Array.from({ length: 130 }, (_, n) => ({ id: `C${n}`, name: `${n % 2 ? 'Acme' : 'Globex'} ${n}`, phone: null, _access: { read: true, edit: true, delete: true } }));
  let server = ALL;
  beforeEach(() => {
    server = ALL;
    mocks.listRecords.mockImplementation(async (_object: string, { q = '', limit = 50, offset = 0 }: ListQuery) => {
      const found = server.filter((r) => r.name.toLowerCase().includes(q));
      return { records: found.slice(offset, offset + limit), total: found.length, limit, offset };
    });
  });
  const search = () => screen.getByLabelText<HTMLInputElement>('Search by name');
  const at = (router: ReturnType<typeof open>) => router.state.location.pathname + router.state.location.search;
  const asked = () => pageQueries().map(({ q, offset, sort }) => ({ q, offset, sort }));
  const go = (router: ReturnType<typeof open>, to: string | number) => act(() => (typeof to === 'number' ? router.navigate(to) : router.navigate(to)));

  it('with its search and page, and the address changes once per word', async () => {
    const router = open('/o/contact', []);
    await screen.findByText('Globex 0');
    const changes: string[] = [];
    const stop = router.subscribe(({ historyAction, location }) => changes.push(`${historyAction} ${location.search}`));
    for (const text of ['a', 'ac', 'acm', 'acme']) fireEvent.change(search(), { target: { value: text } });
    await waitFor(() => expect(screen.queryByText('Globex 0')).toBeNull());
    stop();
    expect(new Set(changes)).toEqual(new Set(['REPLACE ?q=acme']));
    fireEvent.click(screen.getByRole('button', { name: 'Go to next page' }));
    await screen.findByText('Acme 101');
    expect(at(router)).toBe('/o/contact?q=acme&page=2');

    await go(router, '/o/contact/C101');
    mocks.listRecords.mockClear();
    await go(router, -1);
    await screen.findByText('Acme 101');
    expect(search().value).toBe('acme');
    // Сразу та же страница: ни первой, ни списка без поиска не спрашивали.
    expect(asked()).toEqual([{ q: 'acme', offset: 50, sort: 'name' }]);
    expect(at(router)).toBe('/o/contact?q=acme&page=2');
  });

  it('with its scroll and the focus on the record that was opened', async () => {
    const scroller = () => document.querySelector<HTMLElement>('.dg-virtualScroller')!;
    const router = open('/o/contact?page=2', []);
    const cell = (await screen.findByText('Globex 60')).closest<HTMLElement>('[role="gridcell"]')!;
    act(() => cell.focus());
    fireEvent.click(cell);
    scroller().scrollTop = 120;
    fireEvent.scroll(scroller());
    await go(router, '/o/contact/C60');
    await go(router, -1);
    await screen.findByText('Globex 60');
    await waitFor(() => expect(scroller().scrollTop).toBe(120));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText('Globex 60').closest('[role="gridcell"]')));
    // Открытый заново по ссылке список фокуса не берёт.
    await go(router, '/elsewhere');
    await go(router, '/o/contact?page=2');
    await screen.findByText('Globex 60');
    expect([document.activeElement, scroller().scrollTop]).toEqual([document.body, 0]);
  });

  it('and does not touch what is typed when the address takes it', async () => {
    const router = open('/o/contact', []);
    await screen.findByText('Globex 0');
    fireEvent.change(search(), { target: { value: 'acme ' } });
    await waitFor(() => expect(screen.queryByText('Globex 0')).toBeNull());
    expect([at(router), search().value]).toEqual(['/o/contact?q=acme', 'acme ']);
  });

  it('while a link opens it clean, and then Back brings the search again', async () => {
    const router = open('/o/contact?q=acme&page=2', []);
    await screen.findByText('Acme 101');
    await go(router, '/o/contact');
    await screen.findByText('Globex 0');
    expect(search().value).toBe('');
    // Прежний поиск не дописывается в чистый адрес, когда истечёт ожидание набора.
    await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
    expect(at(router)).toBe('/o/contact');
    await go(router, -1);
    await screen.findByText('Acme 101');
    expect(search().value).toBe('acme');
    expect(at(router)).toBe('/o/contact?q=acme&page=2');
  });

  it('also over a shorter list: its number of records does not cut the page', async () => {
    const router = open('/o/contact?page=3', []);
    await screen.findByText('Globex 100');
    await go(router, '/o/contact?q=acme+101');
    await screen.findByText('Acme 101');
    await waitFor(() => expect(screen.queryByText('Globex 100')).toBeNull());
    await go(router, -1);
    await screen.findByText('Globex 100');
    expect(at(router)).toBe('/o/contact?page=3');
  });

  it('from the first page after another order or search, and from the last one when there are fewer records', async () => {
    const router = open('/o/contact?page=3', []);
    await screen.findByText('Globex 100');
    fireEvent.click(screen.getByText('phone'));
    await waitFor(() => expect(asked().at(-1)).toEqual({ q: '', offset: 0, sort: 'phone' }));
    expect(at(router)).toBe('/o/contact?sort=phone');
    await go(router, '/o/contact?page=3');
    await screen.findByText('Globex 100');
    fireEvent.change(search(), { target: { value: 'acme' } });
    await waitFor(() => expect(at(router)).toBe('/o/contact?q=acme'));

    const filter = JSON.stringify({ conditions: [{ field: 'phone', op: 'is_empty' }] });
    await go(router, `/o/contact?${new URLSearchParams({ filter, page: '3' })}`);
    fireEvent.click(await screen.findByRole('button', { name: /^Remove filter/ }));
    await waitFor(() => expect(at(router)).toBe('/o/contact'));

    server = ALL.slice(0, 60);
    await go(router, '/o/contact/C1');
    await go(router, '/o/contact?page=3');
    await waitFor(() => expect(at(router)).toBe('/o/contact?page=2'));
    expect(await screen.findByText('Globex 58')).toBeTruthy();
  });

  it('from its last page when the records became fewer under another order', async () => {
    const router = open('/o/contact?page=3', []);
    await screen.findByText('Globex 100');
    await go(router, '/o/contact?page=3&sort=phone');
    await waitFor(() => expect(asked().at(-1)).toEqual({ q: '', offset: 100, sort: 'phone' }));
    server = ALL.slice(0, 60);
    await go(router, -1);
    await waitFor(() => expect(at(router)).toBe('/o/contact?page=2'));
    expect(await screen.findByText('Globex 58')).toBeTruthy();
  });

  it('and asks once for the first page when the filter is removed', async () => {
    const filter = JSON.stringify({ conditions: [{ field: 'phone', op: 'is_empty' }] });
    open(`/o/contact?${new URLSearchParams({ filter, page: '3' })}`, []);
    await screen.findByText('Globex 100');
    mocks.listRecords.mockClear();
    fireEvent.click(await screen.findByRole('button', { name: /^Remove filter/ }));
    await screen.findByText('Globex 0');
    expect(pageQueries().map(({ offset, filter }) => [offset, filter?.conditions.length])).toEqual([[0, 0]]);
  });

  it('but asks before it leaves a page with edits, and Keep editing keeps both', async () => {
    const router = open('/o/contact', []);
    await screen.findByText('Globex 0');
    await go(router, '/o/contact?page=2');
    await screen.findByText('Globex 50');
    fireEvent.click(within(screen.getByText('Globex 50').closest<HTMLElement>('[role="row"]')!).getByRole('button', { name: 'Edit name' }));
    const box = await screen.findByDisplayValue('Globex 50');
    fireEvent.change(box, { target: { value: 'Mine' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await screen.findByText('Mine');
    await go(router, -1);
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect([at(router), screen.queryByText('Mine') !== null]).toEqual(['/o/contact?page=2', true]);
    await go(router, -1);
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: /^Discard/ }));
    await screen.findByText('Globex 0');
    expect(at(router)).toBe('/o/contact');
  });

  it('reads the page and its size from the address, and wrong ones as the usual', async () => {
    for (const [address, limit, offset] of [['page=2&size=25', 25, 25], ['page=0', 50, 0], ['page=abc', 50, 0], ['page=2.5', 50, 0], ['size=30&page=2', 50, 50]] as const) {
      mocks.listRecords.mockClear();
      open(`/o/contact?${address}`, []);
      await screen.findByText(`Globex ${offset + (offset % 2)}`);
      expect(queries().map((q) => [q.limit, q.offset])).toEqual([[limit, offset]]);
      cleanup();
    }
  });

  it('from the first page after Reset and after «Clear and switch»', async () => {
    const or = JSON.stringify({ logic: '1 OR 2', conditions: [{ field: 'phone', op: 'is_empty' }, { field: 'phone', op: 'eq', value: '5' }] });
    let router = open(`/o/contact?${new URLSearchParams({ sort: 'phone', page: '3' })}`, []);
    await screen.findByText('Globex 100');
    fireEvent.click(screen.getByRole('button', { name: /^Reset/ }));
    await waitFor(() => expect(at(router)).toBe('/o/contact'));
    cleanup();
    router = open(`/o/contact?${new URLSearchParams({ filters: 'panel', filter: or, page: '3' })}`, []);
    await screen.findByText('Globex 100');
    fireEvent.click(screen.getByRole('button', { name: 'List settings' }));
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /row/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Clear and switch' }));
    await screen.findByText('Globex 0');
    expect(router.state.location.search).not.toContain('page');
  });

  it('without asking about the edits when the page itself is gone after Save', async () => {
    server = ALL.slice(0, 52);
    const router = open('/o/contact?page=2', []);
    await screen.findByText('Globex 50');
    for (const [was, now] of [['Globex 50', 'Mine'], ['Acme 51', '']] as const) {
      fireEvent.click(within(screen.getByText(was).closest<HTMLElement>('[role="row"]')!).getByRole('button', { name: 'Edit name' }));
      const box = await screen.findByDisplayValue(was);
      fireEvent.change(box, { target: { value: now } });
      fireEvent.keyDown(box, { key: 'Enter' });
    }
    // Первая сохранилась, у второй ошибка, а записей стало 40: второй страницы больше нет.
    server = ALL.slice(0, 40);
    mocks.saveRecords.mockResolvedValue([{ id: 'C50', action: 'updated' }]);
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));
    await waitFor(() => expect(at(router)).toBe('/o/contact'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByText('1 record changed')).toBeTruthy();
  });
});
