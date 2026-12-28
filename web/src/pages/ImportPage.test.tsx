// @vitest-environment jsdom
// Проводка текстов мастера импорта (MC-17): вариант «Create and update» и подсказка под «Match by»
// различают ключ, который роль только читает (`upsertLabel`, `keyHint` в lib/csvImport.ts). Файл для
// этого не нужен: оба текста есть и до загрузки. Сервер подменён на уровне модуля `../api`.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type FieldMeta, type FieldType, type ObjectDescribe } from '../api';
import { ImportPage } from './ImportPage';

const mocks = vi.hoisted(() => ({ describe: vi.fn(), importRecords: vi.fn() }));

// Только то, что мастер зовёт; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: { describe: mocks.describe, importRecords: mocks.importRecords },
}));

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

/** Контакты с ключом, который роль только читает (закрыт для правки правами на поля). */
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
    field('external_id', 'text', { label: 'Ext Id', external_id: true, read_only: true }),
  ],
  child_relationships: [],
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('ImportPage: a key the role can only read', () => {
  it('says what a row with an empty key does and that an unmatched row is an error', async () => {
    mocks.describe.mockResolvedValue(CONTACT);
    const router = createMemoryRouter([{ path: '/o/:object/import', element: <ImportPage /> }], {
      initialEntries: ['/o/contact/import'],
    });
    render(<RouterProvider router={router} />);
    fireEvent.click(await screen.findByLabelText(/^Create and update records:/));
    // Ключ не выбран: поиск по Id.
    screen.getByText('Create and update records: a row with an Id updates that record, a row without one creates a new record');
    fireEvent.change(screen.getByLabelText('Match by'), { target: { value: 'external_id' } });

    screen.getByText(
      'Create and update records: a row with a matching Ext Id updates that record, ' +
        'a row with an empty Ext Id creates a new record',
    );
    expect(screen.getByText(/Your roles cannot set Ext Id, so a row whose Ext Id matches no record you can edit creates nothing/)).toBeTruthy();
    expect(screen.getByText(/a row with an empty Ext Id creates a new record\.$/)).toBeTruthy();
  });
});

/** Страница мастера открыта. */
async function openWizard(describe = CONTACT) {
  mocks.describe.mockResolvedValue(describe);
  const router = createMemoryRouter([{ path: '/o/:object/import', element: <ImportPage /> }], {
    initialEntries: [`/o/${describe.name}/import`],
  });
  render(<RouterProvider router={router} />);
  await screen.findByLabelText(/^Create and update records:/);
}

/** Выбор файла, как его делает пользователь; страница читает его через `arrayBuffer()`. */
async function chooseCsv(text: string) {
  const file = new File([text], 'a.csv', { type: 'text/csv' });
  // jsdom не всегда умеет `Blob.arrayBuffer()`: подставляем то, что отдал бы браузер.
  if (typeof file.arrayBuffer !== 'function') {
    Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode(text).buffer });
  }
  fireEvent.change(screen.getByLabelText('CSV file'), { target: { files: [file] } });
  await screen.findByRole('heading', { name: 'Columns' });
}

const column = (header: string) => screen.getByLabelText(`Field for column ${header}`) as HTMLSelectElement;
const offered = (header: string) => within(column(header)).queryByRole('option', { name: 'Ext Id' });
const matchBy = (value: string) => fireEvent.change(screen.getByLabelText('Match by'), { target: { value } });
const mode = (name: RegExp) => fireEvent.click(screen.getByLabelText(name));
const CSV = 'Name,Ext Id\nAnn,K-1\n';
const UPSERT = /^Create and update records:/;
const INSERT = /^Create new records/;

describe('ImportPage: a key the role can only read, with a file', () => {
  it('maps the key column only while the key is the search, and sends the key with the import', async () => {
    await openWizard();
    await chooseCsv(CSV);
    // Создание: поля-ключа среди целей нет, колонка не сопоставлена.
    expect(column('Name').value).toBe('name');
    expect(column('Ext Id').value).toBe('');
    expect(offered('Ext Id')).toBeNull();

    // Поиск по ключу: ключ среди целей, колонка сопоставилась сама.
    mode(UPSERT);
    matchBy('external_id');
    expect(column('Ext Id').value).toBe('external_id');
    expect(offered('Ext Id')).not.toBeNull();
    expect(screen.queryByText(/^Map a column to Ext Id/)).toBeNull();

    // Обратно на Id: ключа нет ни среди целей, ни в сопоставлении.
    matchBy('');
    expect(column('Ext Id').value).toBe('');
    expect(offered('Ext Id')).toBeNull();

    // Ключ запомнен: режим создания снимает колонку, возврат в «Create and update» возвращает её.
    matchBy('external_id');
    mode(INSERT);
    expect(column('Ext Id').value).toBe('');
    mode(UPSERT);
    expect(column('Ext Id').value).toBe('external_id');

    // Колонка ключа снята вручную: сказано, что нужно сопоставить, запуска нет.
    fireEvent.change(column('Ext Id'), { target: { value: '' } });
    expect(screen.getByText('Map a column to Ext Id to match records by it')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Import' })).toHaveProperty('disabled', true);
    fireEvent.change(column('Ext Id'), { target: { value: 'external_id' } });
    expect(screen.queryByText(/^Map a column to Ext Id/)).toBeNull();

    mocks.importRecords.mockResolvedValue({ results: [{ id: 'C1', action: 'updated' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    await waitFor(() => expect(mocks.importRecords).toHaveBeenCalledTimes(1));
    expect(mocks.importRecords).toHaveBeenCalledWith(
      'contact',
      expect.objectContaining({ mode: 'upsert', key: 'external_id', rows: [{ name: 'Ann', external_id: 'K-1' }] }),
    );
  });

  it('maps the key column of a file chosen after the key', async () => {
    await openWizard();
    mode(UPSERT);
    matchBy('external_id');
    await chooseCsv(CSV);
    expect(column('Ext Id').value).toBe('external_id');
  });
});

describe('ImportPage: a batch that collides with another save', () => {
  const collision = () => new ApiError(409, 'conflict', 'the save collided with another one; try again', null);
  /** Две пачки: в пачке 200 строк. */
  const rows = Array.from({ length: 201 }, (_, n) => `N${n}`);
  const saved = (body: { rows: unknown[] }) => Promise.resolve({ results: body.rows.map((_, n) => ({ id: `C${n}`, action: 'created' })) });

  it('is sent again, and refused alone when it keeps colliding', async () => {
    await openWizard();
    await chooseCsv(`Name\n${rows.join('\n')}\n`);
    // Первая столкнулась раз и прошла.
    mocks.importRecords.mockReset().mockRejectedValueOnce(collision()).mockImplementation((_, body) => saved(body));
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    await waitFor(() => expect(mocks.importRecords).toHaveBeenCalledTimes(3), { timeout: 4000 });
    expect(mocks.importRecords.mock.calls.map(([, body]) => body.rows.length)).toEqual([200, 200, 1]);
    cleanup();

    await openWizard();
    await chooseCsv(`Name\n${rows.join('\n')}\n`);
    mocks.importRecords.mockReset().mockImplementation((_, body) => (body.rows.length === 200 ? Promise.reject(collision()) : saved(body)));
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    expect((await screen.findAllByText(/^Not imported: the save collided/, {}, { timeout: 4000 })).length).toBeGreaterThan(1);
    // Три попытки — и дальше по файлу; импорт не остановлен.
    await waitFor(() => expect(mocks.importRecords.mock.calls.map(([, body]) => body.rows.length)).toEqual([200, 200, 200, 1]));
    expect(screen.queryByText(/The import stopped/)).toBeNull();
  }, 15_000);
});

describe('ImportPage: a batch that finds the flows busy', () => {
  const busy = () => new ApiError(503, 'flows_busy', 'too many saves are waiting for flows: try again in a few seconds', null);
  const rows = Array.from({ length: 201 }, (_, n) => `N${n}`);
  const saved = (body: { rows: unknown[] }) => Promise.resolve({ results: body.rows.map((_, n) => ({ id: `C${n}`, action: 'created' })) });
  const sizes = () => mocks.importRecords.mock.calls.map(([, body]) => body.rows.length);
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const begin = async () => {
    await openWizard();
    await chooseCsv(`Name\n${rows.join('\n')}\n`);
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));
    await pass(0);
  };
  afterEach(() => vi.useRealTimers());

  it('is sent again after a few seconds', async () => {
    mocks.importRecords.mockReset().mockRejectedValueOnce(busy()).mockImplementation((_, body) => saved(body));
    await begin();
    await pass(2000);
    expect(sizes()).toEqual([200]);
    await pass(1500);
    expect(sizes()).toEqual([200, 200, 1]);
    screen.getByText(/201 created/);
  });

  it('is refused alone when they stay busy: nothing of it is saved', async () => {
    mocks.importRecords.mockReset().mockImplementation((_, body) => (body.rows.length === 200 ? Promise.reject(busy()) : saved(body)));
    await begin();
    await pass(20_000);
    expect(sizes()).toEqual([200, 200, 200, 200, 200, 1]);
    expect(screen.getAllByText(/^Not imported: too many saves are waiting for flows/).length).toBeGreaterThan(1);
    expect(screen.queryByText(/The import stopped/)).toBeNull();
  });

  it('is not sent again once the import is stopped', async () => {
    mocks.importRecords.mockReset().mockRejectedValue(busy());
    await begin();
    fireEvent.click(screen.getByRole('button', { name: /stop/i }));
    await pass(20_000);
    expect(sizes()).toEqual([200]);
    screen.getByText(/You stopped the import/);
  });
});

describe('ImportPage: a batch that fails', () => {
  it('is unknown only without an answer', async () => {
    for (const [error, said] of [
      [new ApiError(403, 'forbidden', 'your roles changed', null), 'Not imported: your roles changed'],
      [new ApiError(503, 'unavailable', 'try again in a minute', null), 'Not imported: try again in a minute'],
      [new ApiError(503, 'connection_lost', 'the connection broke off', null), 'Unknown: no answer for this row; check the list before importing it again'],
      [new TypeError('Failed to fetch'), 'Unknown: no answer for this row; check the list before importing it again'],
    ] as const) {
      await openWizard();
      await chooseCsv(`Name\n${Array.from({ length: 201 }, (_, n) => `N${n}`).join('\n')}\n`);
      mocks.importRecords.mockReset().mockRejectedValue(error);
      fireEvent.click(screen.getByRole('button', { name: 'Import' }));
      expect((await screen.findAllByText(said)).length).toBe(200);
      expect(mocks.importRecords.mock.lastCall![1]).not.toHaveProperty('decimal_comma');
      cleanup();
    }
  }, 30_000);
});

describe('ImportPage: a field the roles open in existing records only', () => {
  it('maps its column when the mode changes to updating, and keeps the choice not to import it', async () => {
    mocks.describe.mockResolvedValue({ ...CONTACT, fields: [...CONTACT.fields, field('industry', 'text', { label: 'Industry', read_only_on: 'create' })] });
    const router = createMemoryRouter([{ path: '/o/:object/import', element: <ImportPage /> }], { initialEntries: ['/o/contact/import'] });
    render(<RouterProvider router={router} />);
    await screen.findByLabelText(UPSERT);
    await chooseCsv('Name,Ext Id,Industry\nAnn,K-1,Banking\n');
    expect(column('Industry').value).toBe('');
    mode(UPSERT);
    expect(column('Industry').value).toBe('industry');
    fireEvent.change(column('Industry'), { target: { value: '' } });
    matchBy('external_id');
    expect(column('Industry').value).toBe('');
    mode(INSERT);
    expect(within(column('Industry')).queryByRole('option', { name: /^Industry/ })).toBeNull();
  });
});

describe('ImportPage: a file that accepts quotes', () => {
  const QUOTE: ObjectDescribe = { ...CONTACT, name: 'quote', label: 'Quotes', fields: [...CONTACT.fields.slice(0, 2), field('status', 'text')] };
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
  const sent = () => mocks.importRecords.mock.calls.map(([, body]) => (body.preview ? 'preview' : body.ask ? 'ask' : 'save'));
  type Body = { preview?: true; ask?: true; rows: Record<string, string>[] };
  const saved = (body: Body) => ({ results: body.rows.map((r) => ({ id: r.id, action: 'updated' })) });

  it('asks first, and imports only after the answer', async () => {
    await openWizard(QUOTE);
    mode(UPSERT);
    await chooseCsv(`Id,status\n${Array.from({ length: 401 }, (_, n) => `Q${n},Accepted`).join('\n')}\n`);
    // Q0 — в каждой пачке: считается один раз.
    mocks.importRecords.mockImplementation((_, body: Body) =>
      Promise.resolve({ ...saved(body), ...(body.preview && { accepts: ['Q0', body.rows[0]!.id].map((id) => ({ id, effective_date: '2020-01-01', valid_until: '2020-02-01' })) }) }),
    );
    press('Import');
    expect((await screen.findByRole('alert')).textContent).toMatch(/^This also accepts 3 quotes.*3 of them have expired.*The Effective Date of 3 of them is in the past/);
    expect([sent(), document.activeElement?.textContent]).toEqual([['preview', 'preview', 'preview'], 'Go back']);
    press('Go back');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    press('Import');
    await screen.findByRole('alert');
    press('Import and accept');
    await screen.findByText(/401 updated/);
    expect(sent().slice(6)).toEqual(['save', 'save', 'save']);
  });

  it('imports nothing when the check fails', async () => {
    await openWizard(QUOTE);
    mode(UPSERT);
    await chooseCsv('Id,status\nQ1,Sent\n');
    mocks.importRecords.mockRejectedValueOnce(new ApiError(500, 'internal_error', 'no luck', null));
    press('Import');
    await screen.findByText('Nothing is imported: no luck');
    mocks.importRecords.mockImplementation((_, body: Body) => Promise.resolve({ ...saved(body), ...(body.preview && { accepts: [] }) }));
    press('Import');
    await screen.findByText(/1 updated/);
    expect(sent()).toEqual(['preview', 'preview', 'ask']);
  });

  // Квоту принимает триггер: заранее об этом не узнать.
  it.each([['Import and accept', /401 updated, 0 failed/, ['ask', 'ask', 'save', 'save']], ['Stop the import', /200 updated, 201 failed/, ['ask', 'ask']]])(
    'asks when a batch turns out to accept a quote: %s',
    async (button, report, calls) => {
      await openWizard();
      mode(UPSERT);
      await chooseCsv(`Id,Name\n${Array.from({ length: 401 }, (_, n) => `C${n},N`).join('\n')}\n`);
      mocks.importRecords.mockImplementation((_, body: Body) =>
        Promise.resolve(body.ask && body.rows[0]!.id !== 'C0' ? { accepts: [{ id: 'Q1', effective_date: '2020-01-01' }] } : saved(body)),
      );
      press('Import');
      expect((await screen.findByRole('alert')).textContent).toMatch(/^200 rows are processed already\. This also accepts a quote.*Your answer covers the rest of the file\.$/);
      expect(document.activeElement?.textContent).toBe('Stop the import');
      press(button);
      await screen.findByText(report);
      expect(sent()).toEqual(calls);
    },
  );
});
