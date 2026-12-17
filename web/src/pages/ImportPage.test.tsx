// @vitest-environment jsdom
// Проводка текстов мастера импорта (MC-17): вариант «Create and update» и подсказка под «Match by»
// различают ключ, который роль только читает (`upsertLabel`, `keyHint` в lib/csvImport.ts). Файл для
// этого не нужен: оба текста есть и до загрузки. Сервер подменён на уровне модуля `../api`.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FieldMeta, FieldType, ObjectDescribe } from '../api';
import { ImportPage } from './ImportPage';

const mocks = vi.hoisted(() => ({ describe: vi.fn() }));

// Только то, что мастер зовёт до загрузки файла; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: { describe: mocks.describe },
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
    default_checked: null,
    track_history: false,
    searchable: false,
    external_id: false,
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
    expect(screen.getByText(/Your role cannot set Ext Id, so a row whose Ext Id matches no record creates nothing/)).toBeTruthy();
    expect(screen.getByText(/a row with an empty Ext Id creates a new record\.$/)).toBeTruthy();
  });
});
