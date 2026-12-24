// @vitest-environment jsdom
// Проводка сохранения карточки роли (MC-17): уходят только изменённые права на поля
// (`rolePermissionsInput` в lib/access.ts), а отказ из-за поля, которое после загрузки удалили или
// сделали всегда открытым, перечитывает права роли и переносит на них правки (`rebaseRights`).
// Сервер подменён на уровне модуля `../api`.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type ObjectInfo, type Permissions, type RoleField, type RolePermissions as RoleRights } from '../api';
import { RolePermissions } from './RolePermissions';
import { UnsavedPage } from './UnsavedPage.testing';

const mocks = vi.hoisted(() => ({
  rolePermissions: vi.fn(),
  changeRolePermissions: vi.fn(),
}));

// Только то, что карточка зовёт; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: { rolePermissions: mocks.rolePermissions, changeRolePermissions: mocks.changeRolePermissions },
}));

const FULL: Permissions = { read: true, create: true, edit: true, delete: true, view_all: false, modify_all: false };
const OBJECTS: ObjectInfo[] = [
  { name: 'account', label: 'Accounts', key_prefix: '001', name_format: null, custom: false, sharing: 'read_write', permissions: FULL },
];
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: null, reload: () => {} }) }));

const roleField = (name: string, access: RoleField['access'], read_only = false): RoleField => ({
  name,
  label: name.charAt(0).toUpperCase() + name.slice(1),
  access,
  read_only,
});

/** Права роли, как их отдал сервер при открытии карточки. */
const LOADED: RoleRights = {
  permissions: { account: FULL },
  fields: { account: [roleField('industry', 'edit'), roleField('fax', 'read'), roleField('rating', 'none')] },
};

/** Перечитанные права: rating удалили, появилось tier (с уровнем edit), industry закрыл другой администратор. */
const FRESH: RoleRights = {
  permissions: { account: FULL },
  fields: { account: [roleField('industry', 'none'), roleField('fax', 'read'), roleField('tier', 'edit')] },
};

/** Тела сохранений, которые ушли на сервер. */
const saves = () => mocks.changeRolePermissions.mock.calls.map((call) => call[1]);

const check = (label: string) => fireEvent.click(screen.getByRole('checkbox', { name: label }));

/** Карточка открыта, поля Accounts раскрыты. */
async function open() {
  render(<RolePermissions roleId="R1" />);
  fireEvent.click(await screen.findByRole('button', { name: /^Accounts fields:/ }));
}

const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save permissions' }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('RolePermissions: saving', () => {
  it('asks before the changes are lost', async () => {
    mocks.rolePermissions.mockResolvedValue(LOADED);
    const routes = [{ path: '/role', element: <UnsavedPage><RolePermissions roleId="R1" /></UnsavedPage> }, { path: '*', element: <p>elsewhere</p> }];
    const router = createMemoryRouter(routes, { initialEntries: ['/role'] });
    render(<RouterProvider router={router} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Accounts: Delete' }));
    void router.navigate('/elsewhere');
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    // Вернули как было — беречь нечего.
    check('Accounts: Delete');
    void router.navigate('/elsewhere');
    await screen.findByText('elsewhere');
  });

  it('sends only the fields whose level was changed', async () => {
    mocks.rolePermissions.mockResolvedValue(LOADED);
    mocks.changeRolePermissions.mockResolvedValue(LOADED);
    await open();
    check('Accounts › Fax: Edit');
    save();
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]).toEqual({ fields: { account: { fax: 'edit' } } });
    expect(mocks.changeRolePermissions).toHaveBeenCalledWith('R1', expect.anything());
  });

  it('sends no field permissions when only permissions on objects were changed', async () => {
    mocks.rolePermissions.mockResolvedValue(LOADED);
    mocks.changeRolePermissions.mockResolvedValue(LOADED);
    await open();
    check('Accounts: Delete');
    save();
    await waitFor(() => expect(saves()).toHaveLength(1));
    expect(saves()[0]).toEqual({ permissions: { account: { delete: false } } });
  });

  it.each([
    ['a deleted field', new ApiError(400, 'unknown_field', 'unknown field "rating"', 'rating')],
    ['a field that became always open', new ApiError(400, 'validation_failed', 'account: field "rating" is always open', 'rating')],
  ])('reloads the fields after a refusal over %s and keeps the changes', async (_, refusal) => {
    mocks.rolePermissions.mockResolvedValueOnce(LOADED).mockResolvedValueOnce(FRESH);
    mocks.changeRolePermissions.mockRejectedValueOnce(refusal).mockResolvedValueOnce(FRESH);
    await open();
    check('Accounts › Rating: Read');
    check('Accounts › Fax: Edit');
    save();

    const banner = await screen.findByRole('alert');
    await waitFor(() => expect(banner.textContent).toContain('save again'));
    expect(banner.textContent).toContain(refusal.message);
    expect(mocks.rolePermissions).toHaveBeenCalledTimes(2);
    // Свежий список: rating нет, tier — со своим уровнем, industry — как в свежем; правка fax осталась.
    expect(screen.queryByRole('checkbox', { name: 'Accounts › Rating: Read' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Accounts › Tier: Edit' })).toHaveProperty('checked', true);
    expect(screen.getByRole('checkbox', { name: 'Accounts › Industry: Read' })).toHaveProperty('checked', false);
    expect(screen.getByRole('checkbox', { name: 'Accounts › Fax: Edit' })).toHaveProperty('checked', true);

    // Правки остались: Save и Cancel на месте, фокус не уведён на заголовок.
    expect(screen.getByRole('button', { name: 'Save permissions' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
    expect(document.activeElement).not.toBe(screen.getByRole('heading', { name: 'Object permissions' }));

    save();
    await waitFor(() => expect(saves()).toHaveLength(2));
    expect(saves()[1]).toEqual({ fields: { account: { fax: 'edit' } } });
  });

  it.each([
    ['a deleted object', new ApiError(404, 'not_found', 'object "gone" not found', 'gone')],
    ['a right that needs another one', new ApiError(400, 'validation_failed', 'account: "view_all" needs "read"', 'account')],
  ])('reloads the permissions after a refusal over %s and keeps what others changed', async (_, refusal) => {
    const fresh: RoleRights = { permissions: { account: { ...FULL, create: false } }, fields: LOADED.fields };
    mocks.rolePermissions.mockResolvedValueOnce(LOADED).mockResolvedValueOnce(fresh);
    mocks.changeRolePermissions.mockRejectedValueOnce(refusal).mockResolvedValueOnce(fresh);
    await open();
    check('Accounts: View all');
    save();
    const banner = await screen.findByRole('alert');
    await waitFor(() => expect(banner.textContent).toContain('save again'));
    expect(screen.getByRole('checkbox', { name: 'Accounts: Create' })).toHaveProperty('checked', false);
    expect(screen.getByRole('checkbox', { name: 'Accounts: View all' })).toHaveProperty('checked', true);
    save();
    await waitFor(() => expect(saves()).toHaveLength(2));
    expect(saves()).toEqual([{ permissions: { account: { view_all: true } } }, { permissions: { account: { view_all: true } } }]);
  });

  it('does not reload when the role itself is gone', async () => {
    mocks.rolePermissions.mockResolvedValue(LOADED);
    mocks.changeRolePermissions.mockRejectedValueOnce(new ApiError(404, 'not_found', 'role "R1" not found', null));
    await open();
    check('Accounts: View all');
    save();
    expect((await screen.findByRole('alert')).textContent).toBe('role "R1" not found');
    expect(mocks.rolePermissions).toHaveBeenCalledTimes(1);
  });

  it('closes the changes when none of them is left after the reload', async () => {
    mocks.rolePermissions.mockResolvedValueOnce(LOADED).mockResolvedValueOnce(FRESH);
    mocks.changeRolePermissions.mockRejectedValueOnce(new ApiError(400, 'unknown_field', 'unknown field "rating"', 'rating'));
    await open();
    check('Accounts › Rating: Read');
    save();
    const banner = await screen.findByRole('alert');
    await waitFor(() => expect(banner.textContent).toContain('none of your changes is left'));
    expect(screen.queryByRole('button', { name: 'Save permissions' })).toBeNull();
  });

  it('keeps the changes and does not reload after another refusal', async () => {
    mocks.rolePermissions.mockResolvedValue(LOADED);
    mocks.changeRolePermissions.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'account: "delete" needs "edit"', null));
    await open();
    check('Accounts › Fax: Edit');
    save();
    const banner = await screen.findByRole('alert');
    expect(banner.textContent).toBe('account: "delete" needs "edit"');
    expect(mocks.rolePermissions).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('checkbox', { name: 'Accounts › Fax: Edit' })).toHaveProperty('checked', true);
    expect(screen.getByRole('button', { name: 'Save permissions' })).toHaveProperty('disabled', false);
  });

  it('keeps the refusal, the changes and the Save button when the reload fails', async () => {
    const refusal = new ApiError(400, 'unknown_field', 'unknown field "rating"', 'rating');
    mocks.rolePermissions.mockResolvedValueOnce(LOADED).mockRejectedValueOnce(new Error('network down'));
    mocks.changeRolePermissions.mockRejectedValueOnce(refusal);
    await open();
    check('Accounts › Fax: Edit');
    save();
    const banner = await screen.findByRole('alert');
    await waitFor(() => expect(mocks.rolePermissions).toHaveBeenCalledTimes(2));
    expect(banner.textContent).toBe(refusal.message);
    expect(screen.getByRole('checkbox', { name: 'Accounts › Fax: Edit' })).toHaveProperty('checked', true);
    expect(screen.getByRole('button', { name: 'Save permissions' })).toHaveProperty('disabled', false);
  });

  it('shows Save and Cancel only while something differs from the saved rights', async () => {
    mocks.rolePermissions.mockResolvedValue(LOADED);
    await open();
    expect(screen.queryByRole('button', { name: 'Save permissions' })).toBeNull();
    check('Accounts › Fax: Edit');
    expect(screen.getByRole('button', { name: 'Save permissions' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    // Вернули как было: отправлять нечего.
    check('Accounts › Fax: Edit');
    expect(screen.queryByRole('button', { name: 'Save permissions' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
  });

  it('moves the focus into the card when the Save button goes away after the reload', async () => {
    mocks.rolePermissions.mockResolvedValueOnce(LOADED).mockResolvedValueOnce(FRESH);
    mocks.changeRolePermissions.mockRejectedValueOnce(new ApiError(400, 'unknown_field', 'unknown field "rating"', 'rating'));
    await open();
    check('Accounts › Rating: Read');
    const button = screen.getByRole('button', { name: 'Save permissions' });
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save permissions' })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Object permissions' }));
  });

  it('offers Dismiss instead of Save when a refusal leaves nothing to save, and Dismiss clears the banner', async () => {
    mocks.rolePermissions.mockResolvedValueOnce(LOADED).mockResolvedValueOnce(FRESH);
    mocks.changeRolePermissions.mockRejectedValueOnce(new ApiError(400, 'unknown_field', 'unknown field "rating"', 'rating'));
    await open();
    check('Accounts › Rating: Read');
    save();
    await screen.findByRole('alert');
    const dismiss = await screen.findByRole('button', { name: 'Dismiss' });
    expect(screen.queryByRole('button', { name: 'Save permissions' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    fireEvent.click(dismiss);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
  });

  it('moves the focus into the card after a successful save', async () => {
    mocks.rolePermissions.mockResolvedValue(LOADED);
    mocks.changeRolePermissions.mockResolvedValue(LOADED);
    await open();
    check('Accounts › Fax: Edit');
    const button = screen.getByRole('button', { name: 'Save permissions' });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save permissions' })).toBeNull());
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Object permissions' }));
  });

  it('shows what the server answered after a save and names only the new change in the next one', async () => {
    // Ответ отличается и от загруженного, и от правки: администратор открыл fax на Edit, а industry за это время
    // оставили только на чтение.
    const answer: RoleRights = {
      permissions: LOADED.permissions,
      fields: { account: [roleField('industry', 'read'), roleField('fax', 'edit'), roleField('rating', 'none')] },
    };
    mocks.rolePermissions.mockResolvedValue(LOADED);
    mocks.changeRolePermissions.mockResolvedValueOnce(answer).mockResolvedValueOnce(answer);
    await open();
    check('Accounts › Fax: Edit');
    save();
    await waitFor(() => expect(saves()).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save permissions' })).toBeNull());
    expect(saves()[0]).toEqual({ fields: { account: { fax: 'edit' } } });
    // Показано то, что ответил сервер, а не прежняя загрузка и не прежняя правка.
    expect(screen.getByRole('checkbox', { name: 'Accounts › Industry: Edit' })).toHaveProperty('checked', false);
    expect(screen.getByRole('checkbox', { name: 'Accounts › Fax: Edit' })).toHaveProperty('checked', true);

    check('Accounts › Rating: Read');
    save();
    await waitFor(() => expect(saves()).toHaveLength(2));
    expect(saves()[1]).toEqual({ fields: { account: { rating: 'read' } } });
  });
});

describe('RolePermissions: Edit of a field the role cannot use', () => {
  it('follows the object permissions chosen on the card', async () => {
    mocks.rolePermissions.mockResolvedValue(LOADED);
    await open();
    expect(screen.queryByText(/^Edit (applies|has no effect)/)).toBeNull();
    check('Accounts: Create');
    expect(screen.getByText(/^Edit applies to existing records only/)).toBeTruthy();
    check('Accounts: Edit');
    expect(screen.getByText(/^Edit has no effect/)).toBeTruthy();
    // Подсказка, а не запрет: настройку можно подготовить заранее.
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Accounts › Fax: Edit' }).disabled).toBe(false);
  });
});
