// @vitest-environment jsdom
// Проводка запроса списка: страница списка называет выбранное сохранённое представление (`view`)
// и в запросе страницы, и в выгрузке CSV (`listQuery` в lib/views.ts). Сервер подменён на уровне
// модуля `../api`, таблица — настоящая.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  FieldMeta,
  FieldType,
  ListQuery,
  ListView,
  ObjectDescribe,
  ObjectInfo,
  RecordList as RecordListData,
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
}));

// Только то, что страница списка зовёт; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: { describe: mocks.describe, listViews: mocks.listViews, listRecords: mocks.listRecords, names: mocks.names },
}));

// Скачивание файла в jsdom не нужно: тесту важен запрос, а не файл.
vi.mock('../lib/csv', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/csv')>()),
  downloadCsv: mocks.downloadCsv,
}));

// Один и тот же массив на каждый рендер: от него зависит загрузка описания.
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
  ],
  child_relationships: [],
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
  mocks.describe.mockResolvedValue(CONTACT);
  mocks.listViews.mockResolvedValue(views);
  const router = createMemoryRouter([{ path: '/o/:object', element: <RecordList /> }], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
}

/** Страница отрисовала записи, полученные запросом. */
async function listShown() {
  await screen.findByText('Bob');
  await waitFor(() => expect(pageQueries()).not.toHaveLength(0));
}

async function exportCsv() {
  fireEvent.click(screen.getByRole('button', { name: 'Export' }));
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
