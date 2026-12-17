// @vitest-environment jsdom
// Проводка обзора «Manual sharing» в настройке объекта (MC-18): он есть у объекта с полем владельца,
// не дочернего, и получает имя, подпись и настройку доступа объекта. Сервер подменён на уровне
// модуля `../api`.
import { cleanup, render, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FieldMeta, FieldType, ObjectDescribe, Sharing } from '../api';
import { SetupObject } from './SetupObject';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  getLayout: vi.fn(),
  listTriggers: vi.fn(),
  listRules: vi.fn(),
  listObjectShares: vi.fn(),
}));

// Только то, что страница зовёт; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    describe: mocks.describe,
    getLayout: mocks.getLayout,
    listTriggers: mocks.listTriggers,
    listRules: mocks.listRules,
    listObjectShares: mocks.listObjectShares,
  },
}));

const ME = { id: 'U1', name: 'Ann', username: 'ann', is_admin: true };
vi.mock('../App', () => ({ useObjects: () => ({ objects: [], me: ME, reload: () => {} }) }));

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

/** Объект `invoice` (подпись — Invoice); поле владельца — по `withOwner`. */
function invoice(sharing: Sharing | 'master', withOwner = true): ObjectDescribe {
  return {
    name: 'invoice',
    label: 'Invoice',
    key_prefix: 'a01',
    name_format: null,
    custom: true,
    sharing,
    permissions: { read: true, create: true, edit: true, delete: true, view_all: true, modify_all: true },
    fields: [
      field('id', 'id', { system: true, read_only: true }),
      field('name', 'text', { label: 'Name', required: true }),
      ...(withOwner ? [field('owner_id', 'lookup', { label: 'Owner', references: 'app_user' })] : []),
    ],
    child_relationships: [],
  };
}

async function open(describe: ObjectDescribe) {
  mocks.describe.mockResolvedValue(describe);
  mocks.getLayout.mockResolvedValue(null);
  mocks.listTriggers.mockResolvedValue([]);
  mocks.listRules.mockResolvedValue([]);
  mocks.listObjectShares.mockResolvedValue({ shares: [], total: 0 });
  const router = createMemoryRouter([{ path: '/setup/:object', element: <SetupObject /> }], {
    initialEntries: [`/setup/${describe.name}`],
  });
  render(<RouterProvider router={router} />);
  // Раздел настройки доступа — рядом с ним обзор.
  await screen.findByRole('heading', { name: 'Records of other users' });
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('SetupObject: the Manual sharing overview', () => {
  it('is shown for an object with an owner and gets its name, label and sharing', async () => {
    await open(invoice('read_write'));
    const section = (await screen.findByRole('heading', { name: 'Manual sharing' })).closest('section')!;
    expect(section.classList.contains('object-shares')).toBe(true);
    expect(await within(section).findByText('No Invoice records are shared manually.')).toBeTruthy();
    expect(
      within(section).getByText('Manual sharing has no effect while every user can edit all Invoice records.'),
    ).toBeTruthy();
    expect(mocks.listObjectShares).toHaveBeenCalledWith('invoice', { offset: 0, limit: 50 }, expect.any(AbortSignal));
    // Рядом с настройкой доступа.
    const sharing = screen.getByRole('heading', { name: 'Records of other users' }).closest('section')!;
    expect(sharing.nextElementSibling).toBe(section);
  });

  it('is not shown for a detail object', async () => {
    await open(invoice('master'));
    expect(screen.getByText(/Invoice is a detail object/)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Manual sharing' })).toBeNull();
    expect(mocks.listObjectShares).not.toHaveBeenCalled();
  });

  it('is not shown for an object without an owner field', async () => {
    await open(invoice('read', false));
    expect(screen.getByText(/Invoice records have no owner/)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Manual sharing' })).toBeNull();
    expect(mocks.listObjectShares).not.toHaveBeenCalled();
  });
});
