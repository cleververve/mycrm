// @vitest-environment jsdom
// Обзор итоговых прав пользователя (docs/user-roles.md, MC-19): какая роль дала право, поля объекта по
// раскрытию, перечитывание после смены ролей. Сервер подменён на уровне модуля `../api`.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ObjectInfo, Permissions, UserFieldRights, UserRights as Rights } from '../api';
import { UserRights } from './UserRights';

const mocks = vi.hoisted(() => ({ userRights: vi.fn(), userFieldRights: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: { userRights: mocks.userRights, userFieldRights: mocks.userFieldRights },
}));

const FULL: Permissions = { read: true, create: true, edit: true, delete: true, view_all: true, modify_all: true };
const object = (name: string, label: string, sharing: ObjectInfo['sharing']): ObjectInfo => ({
  name,
  label,
  key_prefix: '001',
  name_format: null,
  custom: false,
  sharing,
  permissions: FULL,
});
const OBJECTS = [object('account', 'Accounts', 'private'), object('lead', 'Leads', 'private'), object('line', 'Lines', 'master')];
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: null, reload: () => {} }) }));

const given = (extra: Partial<Record<keyof Permissions, string[]>>) => ({
  read: [],
  create: [],
  edit: [],
  delete: [],
  view_all: [],
  modify_all: [],
  ...extra,
});
const RIGHTS: Rights = {
  is_admin: false,
  roles: [
    { id: 'R1', name: 'Sales', main: true },
    { id: 'R2', name: 'Editor', main: false },
  ],
  objects: {
    account: given({ read: ['R1', 'R2'], create: ['R1'], edit: ['R2'], view_all: ['R2'] }),
    line: given({ read: ['R1'], view_all: ['R1'] }),
  },
};
const FIELDS: UserFieldRights[] = [
  { name: 'fax', label: 'Fax', read_only: false, read: ['R1', 'R2'], create: ['R1'], edit: [] },
  { name: 'total', label: 'Total', read_only: true, read: ['R2'], create: [], edit: [] },
];

/** Тексты ячеек строки таблицы с названием `name` в первой ячейке. */
const cells = (name: RegExp) => {
  const row = screen.getAllByRole('row').find((r) => name.test(r.firstElementChild?.textContent ?? ''));
  return within(row!)
    .getAllByRole('cell')
    .slice(1)
    .map((c) => c.textContent);
};

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('UserRights', () => {
  it('names the roles behind every right and leaves out closed objects', async () => {
    mocks.userRights.mockResolvedValue(RIGHTS);
    render(<UserRights userId="U1" version={0} />);
    await screen.findByText('Accounts');
    expect(cells(/^Accounts/)).toEqual(['Sales, Editor', 'Sales', 'Editor', '—No', 'Editor', '—No']);
    // У дочернего объекта «все записи» ничего не значит.
    expect(cells(/^Lines/)).toEqual(['Sales', '—No', '—No', '—No', '', '']);
    expect(screen.queryByText('Leads')).toBeNull();
    expect(mocks.userRights).toHaveBeenCalledWith('U1', expect.anything());
    expect(mocks.userFieldRights).not.toHaveBeenCalled();
  });

  it('loads the fields of an object when its row is opened', async () => {
    mocks.userRights.mockResolvedValue(RIGHTS);
    mocks.userFieldRights.mockResolvedValue(FIELDS);
    render(<UserRights userId="U1" version={0} />);
    const toggle = await screen.findByRole('button', { name: 'Accounts fields' });
    fireEvent.click(toggle);
    await screen.findByText('Fax');
    expect(mocks.userFieldRights).toHaveBeenCalledWith('U1', 'account', expect.anything());
    expect(cells(/^Fax$/)).toEqual(['Sales, Editor', 'Sales', '—No']);
    expect(cells(/^Total$/)).toEqual(['Editor', 'read-only for everyone', 'read-only for everyone']);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    expect(screen.queryByText('Fax')).toBeNull();
  });

  it('reads the rights and the open fields again when the roles change', async () => {
    mocks.userRights.mockResolvedValue(RIGHTS);
    mocks.userFieldRights.mockResolvedValue(FIELDS);
    const { rerender } = render(<UserRights userId="U1" version={0} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Accounts fields' }));
    await screen.findByText('Fax');
    mocks.userRights.mockResolvedValue({ ...RIGHTS, objects: { ...RIGHTS.objects, lead: given({ read: ['R2'] }) } });
    mocks.userFieldRights.mockResolvedValue([{ ...FIELDS[0]!, edit: ['R2'] }]);
    rerender(<UserRights userId="U1" version={1} />);
    await screen.findByText('Leads');
    await waitFor(() => expect(cells(/^Fax$/)).toEqual(['Sales, Editor', 'Sales', 'Editor']));
  });

  it.each([
    [{ ...RIGHTS, is_admin: true }, /This user is an administrator/],
    [{ is_admin: false, roles: [], objects: {} }, /has no active roles/],
    [{ ...RIGHTS, objects: {} }, /give no access to objects/],
  ])('explains itself when there is no table', async (rights, text) => {
    mocks.userRights.mockResolvedValue(rights);
    render(<UserRights userId="U1" version={0} />);
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('shows a failure', async () => {
    mocks.userRights.mockRejectedValue(new Error('Network down'));
    render(<UserRights userId="U1" version={0} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Network down');
    expect(screen.queryByText('Loading…')).toBeNull();
  });
});
