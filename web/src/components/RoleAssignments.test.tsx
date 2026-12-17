// @vitest-environment jsdom
// Проводка панелей дополнительных ролей (docs/user-roles.md): «Roles» на карточке пользователя и
// «Users» на карточке роли. После Add фокус встаёт на Remove новой строки, после Remove — на соседний
// Remove (с последней строки — в поиск), `404` на Remove перечитывает перечень, поиск не предлагает
// того, что добавить нельзя, удержанная клавиша кнопку второй раз не нажимает (lib/assignments.ts,
// lib/useAssignmentList.ts). Сервер подменён на
// уровне модуля `../api`.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type RecordData, type RecordList, type RoleAssignment } from '../api';
import { RoleAssignments } from './RoleAssignments';

const mocks = vi.hoisted(() => ({
  listUserRoles: vi.fn(),
  listRoleUsers: vi.fn(),
  assignRole: vi.fn(),
  unassignRole: vi.fn(),
  listRecords: vi.fn(),
}));

// Только то, что панели зовут; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    listUserRoles: mocks.listUserRoles,
    listRoleUsers: mocks.listRoleUsers,
    assignRole: mocks.assignRole,
    unassignRole: mocks.unassignRole,
    listRecords: mocks.listRecords,
  },
}));

const SYSTEM = '005000000000000SYS';
const ME = { id: '005000000000001AAA', name: 'Olga', username: 'olga', is_admin: true, system_user_id: SYSTEM };
vi.mock('../App', () => ({ useObjects: () => ({ objects: [], me: ME, reload: () => {} }) }));

// Пользователи и роли; Id не совпадают с названиями.
const ANNA = { id: '005000000000002AAA', name: 'Anna' };
const DANA = { id: '005000000000003AAA', name: 'Dana' };
const MIKE = { id: '005000000000004AAA', name: 'Mike' };
const ADMIN = { id: '00E000000000001AAA', name: 'Admin' };
const ANALYST = { id: '00E000000000002AAA', name: 'Analyst' };
const MANAGER = { id: '00E000000000003AAA', name: 'Manager' };
const SALES = { id: '00E000000000004AAA', name: 'Sales Rep' };

/** Дополнительная роль, как её отдаёт сервер. */
const assignment = (user: { id: string; name: string }, role: { id: string; name: string }): RoleAssignment => ({
  user_id: user.id,
  user_name: user.name,
  role_id: role.id,
  role_name: role.name,
  main: false,
  created_by_id: ME.id,
  created_by_name: ME.name,
  created_date: '2026-12-16T10:00:00Z',
});
/** Основная роль: автора и даты нет. */
const main = (a: RoleAssignment): RoleAssignment => ({
  ...a,
  main: true,
  created_by_id: null,
  created_by_name: null,
  created_date: null,
});

/** Ответ поиска: записи пользователей или ролей, как их отдаёт `GET /api/records/{object}`. */
const found = (...records: { id: string; name: string }[]): RecordList => ({
  records: records.map((r): RecordData => ({ ...r, created_date: '2026-12-01T10:00:00Z' })),
  total: records.length,
  limit: 8,
  offset: 0,
});

function renderUserPanel(mainRole: { id: string; name: string } | null = null) {
  render(
    <MemoryRouter>
      <RoleAssignments panel="user" recordId={DANA.id} mainRole={mainRole} />
    </MemoryRouter>,
  );
}

function renderRolePanel() {
  render(
    <MemoryRouter>
      <RoleAssignments panel="role" recordId={SALES.id} />
    </MemoryRouter>,
  );
}

/** Выбрать запись в поиске строки добавления. */
async function choose(searchLabel: string, name: string) {
  fireEvent.focus(screen.getByRole('combobox', { name: searchLabel }));
  fireEvent.mouseDown(await screen.findByRole('option', { name }));
}

const button = (name: string) => screen.getByRole('button', { name });

beforeEach(() => {
  // Фокус, ушедший в поиск, открывает его список: поиск что-то отвечает всегда.
  mocks.listRecords.mockResolvedValue(found());
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('RoleAssignments: focus after an action', () => {
  it('moves the focus to the Remove of the added role on the user card', async () => {
    mocks.listUserRoles.mockResolvedValue([assignment(DANA, ANALYST)]);
    mocks.listRecords.mockResolvedValue(found(MANAGER));
    mocks.assignRole.mockResolvedValue(assignment(DANA, MANAGER));
    renderUserPanel();
    await screen.findByRole('button', { name: 'Remove Analyst' });
    await choose('Role to add', 'Manager');
    fireEvent.click(button('Add'));

    const removeNew = await screen.findByRole('button', { name: 'Remove Manager' });
    expect(mocks.assignRole).toHaveBeenCalledWith(DANA.id, MANAGER.id);
    await waitFor(() => expect(document.activeElement).toBe(removeNew));
  });

  it('moves the focus to the Remove of the added user on the role card', async () => {
    mocks.listRoleUsers.mockResolvedValue([main(assignment(ANNA, SALES))]);
    mocks.listRecords.mockResolvedValue(found(MIKE));
    mocks.assignRole.mockResolvedValue(assignment(MIKE, SALES));
    renderRolePanel();
    await screen.findByText('Anna');
    await choose('User to add', 'Mike');
    fireEvent.click(button('Add'));

    const removeNew = await screen.findByRole('button', { name: 'Remove Mike' });
    expect(mocks.assignRole).toHaveBeenCalledWith(MIKE.id, SALES.id);
    await waitFor(() => expect(document.activeElement).toBe(removeNew));
  });

  it('moves the focus to the next Remove, and from the last row to the search', async () => {
    mocks.listUserRoles.mockResolvedValue([assignment(DANA, ANALYST), assignment(DANA, MANAGER)]);
    mocks.unassignRole.mockResolvedValue(undefined);
    renderUserPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Analyst' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove Analyst' })).toBeNull());
    expect(mocks.unassignRole).toHaveBeenCalledWith(DANA.id, ANALYST.id);
    await waitFor(() => expect(document.activeElement).toBe(button('Remove Manager')));

    fireEvent.click(button('Remove Manager'));
    await screen.findByText('No additional roles.');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Role to add' })));
  });

  it('skips the main role when moving the focus after Remove on the role card', async () => {
    mocks.listRoleUsers.mockResolvedValue([assignment(ANNA, SALES), main(assignment(DANA, SALES)), assignment(MIKE, SALES)]);
    mocks.unassignRole.mockResolvedValue(undefined);
    renderRolePanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Anna' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove Anna' })).toBeNull());
    expect(mocks.unassignRole).toHaveBeenCalledWith(ANNA.id, SALES.id);
    await waitFor(() => expect(document.activeElement).toBe(button('Remove Mike')));
  });
});

describe('RoleAssignments: an assignment removed elsewhere', () => {
  it.each([
    ['user', () => renderUserPanel(), mocks.listUserRoles, [assignment(DANA, ANALYST)], 'Remove Analyst'],
    ['role', () => renderRolePanel(), mocks.listRoleUsers, [assignment(MIKE, SALES)], 'Remove Mike'],
  ] as const)('reloads the list on 404 without an error (%s card)', async (_, show, list, rows, removeName) => {
    list.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
    mocks.unassignRole.mockRejectedValue(new ApiError(404, 'not_found', 'not found', null));
    show();
    fireEvent.click(await screen.findByRole('button', { name: removeName }));

    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('button', { name: removeName })).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows other refusals of Remove and keeps the row', async () => {
    mocks.listUserRoles.mockResolvedValue([assignment(DANA, ANALYST)]);
    mocks.unassignRole.mockRejectedValue(new ApiError(403, 'forbidden', 'Only an administrator can do this', null));
    renderUserPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Analyst' }));

    expect((await screen.findByRole('alert')).textContent).toContain('Only an administrator can do this');
    expect(mocks.listUserRoles).toHaveBeenCalledTimes(1);
    expect(button('Remove Analyst')).toBeTruthy();
  });
});

describe('RoleAssignments: the search offers only what can be added', () => {
  /** Подсказки поиска, когда ответ на открытие пришёл. */
  async function suggestions(searchLabel: string): Promise<string[]> {
    fireEvent.focus(screen.getByRole('combobox', { name: searchLabel }));
    await waitFor(() => expect(mocks.listRecords).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText('Searching…')).toBeNull());
    return within(screen.getByRole('listbox'))
      .queryAllByRole('option')
      .map((o) => o.textContent ?? '');
  }

  it('leaves out the main role and the roles of the user on the user card', async () => {
    mocks.listUserRoles.mockResolvedValue([assignment(DANA, ANALYST)]);
    mocks.listRecords.mockResolvedValue(found(ADMIN, ANALYST, MANAGER));
    renderUserPanel(ADMIN);
    await screen.findByRole('button', { name: 'Remove Analyst' });

    expect(await suggestions('Role to add')).toEqual(['Manager']);
    expect(mocks.listRecords).toHaveBeenLastCalledWith('role', { q: '', limit: 10 }, expect.anything());
  });

  it('leaves out the system user and the users of the role on the role card', async () => {
    mocks.listRoleUsers.mockResolvedValue([main(assignment(ANNA, SALES)), assignment(DANA, SALES)]);
    mocks.listRecords.mockResolvedValue(found(ANNA, DANA, MIKE, { id: SYSTEM, name: 'System' }));
    renderRolePanel();
    await screen.findByRole('button', { name: 'Remove Dana' });

    expect(await suggestions('User to add')).toEqual(['Mike']);
    expect(mocks.listRecords).toHaveBeenLastCalledWith('app_user', { q: '', limit: 11 }, expect.anything());
  });
});

describe('RoleAssignments: a held key', () => {
  /** `fireEvent` возвращает `false`, если обработчик отменил действие клавиши по умолчанию. */
  const press = (el: HTMLElement, key: string, repeat: boolean) => fireEvent.keyDown(el, { key, repeat });

  it.each([
    ['user', () => renderUserPanel(), mocks.listUserRoles, [assignment(DANA, ANALYST)], 'Remove Analyst'],
    ['role', () => renderRolePanel(), mocks.listRoleUsers, [assignment(MIKE, SALES)], 'Remove Mike'],
  ] as const)('does not press Add and Remove again (%s card)', async (_, show, list, rows, removeName) => {
    list.mockResolvedValue(rows);
    show();
    const remove = await screen.findByRole('button', { name: removeName });
    const add = button('Add');
    for (const el of [remove, add]) {
      expect(press(el, 'Enter', true)).toBe(false);
      expect(press(el, ' ', true)).toBe(false);
      // Первое нажатие и удержанный Tab проходят.
      expect(press(el, 'Enter', false)).toBe(true);
      expect(press(el, 'Tab', true)).toBe(true);
    }
  });
});

describe('RoleAssignments: the search follows the list', () => {
  it('stops offering a role after it was added on the user card', async () => {
    mocks.listUserRoles.mockResolvedValue([]);
    mocks.listRecords.mockResolvedValue(found(ANALYST, MANAGER));
    mocks.assignRole.mockResolvedValue(assignment(DANA, MANAGER));
    renderUserPanel();
    await screen.findByText('No additional roles.');
    await choose('Role to add', 'Manager');
    fireEvent.click(button('Add'));
    await screen.findByRole('button', { name: 'Remove Manager' });

    fireEvent.focus(screen.getByRole('combobox', { name: 'Role to add' }));
    await waitFor(() => expect(screen.queryByText('Searching…')).toBeNull());
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Analyst']);
  });

  it('stops offering a user after the user was added on the role card', async () => {
    mocks.listRoleUsers.mockResolvedValue([main(assignment(ANNA, SALES))]);
    mocks.listRecords.mockResolvedValue(found(MIKE, DANA));
    mocks.assignRole.mockResolvedValue(assignment(MIKE, SALES));
    renderRolePanel();
    await screen.findByText('Anna');
    await choose('User to add', 'Mike');
    fireEvent.click(button('Add'));
    await screen.findByRole('button', { name: 'Remove Mike' });

    fireEvent.focus(screen.getByRole('combobox', { name: 'User to add' }));
    await waitFor(() => expect(screen.queryByText('Searching…')).toBeNull());
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Dana']);
  });
});
