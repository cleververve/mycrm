// @vitest-environment jsdom
// Проводка панелей дополнительных ролей (docs/user-roles.md): «Roles» на карточке пользователя и
// «Users» на карточке роли. После Add фокус встаёт на Remove новой строки, после Remove — на соседний
// Remove (с последней строки — в поиск), `404` на Remove перечитывает перечень, поиск не предлагает
// того, что добавить нельзя, удержанная клавиша кнопку второй раз не нажимает (lib/assignments.ts,
// lib/useAssignmentList.ts). Сервер подменён на уровне модуля `../api`.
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
  role_deleted: false,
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

/** Страница пользователей роли; `total` — сколько их всего. */
const page = (rows: RoleAssignment[], total = rows.length) => ({ rows, total });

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
    mocks.listRoleUsers.mockResolvedValue(page([main(assignment(ANNA, SALES))]));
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
    mocks.listRoleUsers.mockResolvedValue(page([assignment(ANNA, SALES), main(assignment(DANA, SALES)), assignment(MIKE, SALES)]));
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
    ['role', () => renderRolePanel(), mocks.listRoleUsers, page([assignment(MIKE, SALES)]), 'Remove Mike'],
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
    mocks.listRoleUsers.mockResolvedValue(page([main(assignment(ANNA, SALES)), assignment(DANA, SALES)]));
    mocks.listRecords.mockResolvedValue(found(ANNA, DANA, MIKE, { id: SYSTEM, name: 'System' }));
    renderRolePanel();
    await screen.findByRole('button', { name: 'Remove Dana' });

    expect(await suggestions('User to add')).toEqual(['Mike']);
    expect(mocks.listRecords).toHaveBeenLastCalledWith('app_user', { q: '', limit: 11 }, expect.anything());
  });
});

describe('RoleAssignments: roles in the recycle bin', () => {
  it('marks an assigned role without a link, and still lets it be removed', async () => {
    mocks.listUserRoles.mockResolvedValue([{ ...assignment(DANA, ANALYST), role_deleted: true }, assignment(DANA, MANAGER)]);
    renderUserPanel();
    const row = (await screen.findByText('Analyst')).closest('tr')!;
    expect(row.textContent).toContain('in recycle bin');
    expect(screen.queryByRole('link', { name: 'Analyst' })).toBeNull();
    expect(button('Remove Analyst')).toBeTruthy();
    const other = screen.getByRole('link', { name: 'Manager' });
    expect(other.closest('tr')!.textContent).not.toContain('in recycle bin');
  });

  it('marks the main role whose name the card could not load', async () => {
    mocks.listUserRoles.mockResolvedValue([]);
    render(
      <MemoryRouter>
        <RoleAssignments panel="user" recordId={DANA.id} mainRole={{ id: ADMIN.id, name: undefined }} />
      </MemoryRouter>,
    );
    expect(await screen.findByText(`${ADMIN.id} in recycle bin`)).toBeTruthy();
  });
});

describe('RoleAssignments: telling the card about a change', () => {
  const ONCHANGE = vi.fn();
  const show = () =>
    render(
      <MemoryRouter>
        <RoleAssignments panel="user" recordId={DANA.id} mainRole={null} onChange={ONCHANGE} />
      </MemoryRouter>,
    );

  it('reports an added, a removed and an already gone role, but not a refusal', async () => {
    mocks.listUserRoles.mockResolvedValue([assignment(DANA, ANALYST), assignment(DANA, SALES)]);
    mocks.listRecords.mockResolvedValue(found(MANAGER));
    mocks.assignRole.mockResolvedValue(assignment(DANA, MANAGER));
    show();
    await screen.findByRole('button', { name: 'Remove Analyst' });
    await choose('Role to add', 'Manager');
    fireEvent.click(button('Add'));
    await screen.findByRole('button', { name: 'Remove Manager' });
    expect(ONCHANGE).toHaveBeenCalledTimes(1);

    mocks.unassignRole.mockResolvedValueOnce(undefined);
    fireEvent.click(button('Remove Manager'));
    await waitFor(() => expect(ONCHANGE).toHaveBeenCalledTimes(2));

    mocks.unassignRole.mockRejectedValueOnce(new ApiError(403, 'forbidden', 'No', null));
    fireEvent.click(button('Remove Analyst'));
    await screen.findByRole('alert');
    expect(ONCHANGE).toHaveBeenCalledTimes(2);

    mocks.unassignRole.mockRejectedValueOnce(new ApiError(404, 'not_found', 'gone', null));
    fireEvent.click(button('Remove Analyst'));
    await waitFor(() => expect(ONCHANGE).toHaveBeenCalledTimes(3));
  });
});

describe('RoleAssignments: pages of the users of a role', () => {
  const ZED = { id: '005000000000009AAA', name: 'Zed' };

  it('loads the next page, moves the focus to its first row and hides the button on the last page', async () => {
    mocks.listRoleUsers.mockResolvedValueOnce(page([main(assignment(ANNA, SALES))], 3));
    renderRolePanel();
    expect(await screen.findByText(/Showing 1 of 3/)).toBeTruthy();
    expect(mocks.listRoleUsers).toHaveBeenLastCalledWith(SALES.id, { offset: 0, limit: 50 }, expect.anything());
    mocks.listRoleUsers.mockResolvedValueOnce(page([main(assignment(DANA, SALES)), assignment(ZED, SALES)], 3));
    button('Show more').focus();
    fireEvent.click(button('Show more'));

    const dana = await screen.findByRole('link', { name: 'Dana' });
    expect(mocks.listRoleUsers).toHaveBeenLastCalledWith(SALES.id, { offset: 1, limit: 50 }, expect.anything());
    await waitFor(() => expect(document.activeElement).toBe(dana));
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    expect(screen.getAllByRole('link').map((a) => a.textContent)).toEqual(['Anna', 'Dana', 'Zed']);
  });

  it('does not let a held Enter press Show more again or open the row the focus moved to', async () => {
    mocks.listRoleUsers.mockResolvedValueOnce(page([assignment(ANNA, SALES)], 3));
    renderRolePanel();
    const more = await screen.findByRole('button', { name: 'Show more' });
    expect(fireEvent.keyDown(more, { key: 'Enter', repeat: true })).toBe(false);
    mocks.listRoleUsers.mockResolvedValueOnce(page([assignment(DANA, SALES)], 3));
    fireEvent.click(more);
    const dana = await screen.findByRole('link', { name: 'Dana' });
    expect(fireEvent.keyDown(dana, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(dana, { key: 'Enter', repeat: false })).toBe(true);
  });

  it('leaves the focus where the user moved it while the page was loading', async () => {
    mocks.listRoleUsers.mockResolvedValueOnce(page([assignment(ANNA, SALES)], 2));
    renderRolePanel();
    const more = await screen.findByRole('button', { name: 'Show more' });
    let answer!: (value: ReturnType<typeof page>) => void;
    mocks.listRoleUsers.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(more);
    const remove = button('Remove Anna');
    remove.focus();
    answer(page([assignment(DANA, SALES)], 2));
    await screen.findByRole('link', { name: 'Dana' });
    expect(document.activeElement).toBe(remove);
  });

  it('says that the list was changed elsewhere between the pages', async () => {
    const hint = /The list has changed since it was opened/;
    mocks.listRoleUsers.mockResolvedValueOnce(page([assignment(ANNA, SALES)], 3));
    renderRolePanel();
    const more = await screen.findByRole('button', { name: 'Show more' });
    expect(screen.queryByText(hint)).toBeNull();
    mocks.listRoleUsers.mockResolvedValueOnce(page([assignment(ZED, SALES)], 2));
    fireEvent.click(more);
    expect(await screen.findByText(hint)).toBeTruthy();
  });

  it('keeps the rows and offers to try again when the next page fails', async () => {
    mocks.listRoleUsers.mockResolvedValueOnce(page([assignment(ANNA, SALES)], 2));
    renderRolePanel();
    await screen.findByText(/Showing 1 of 2/);
    mocks.listRoleUsers.mockRejectedValueOnce(new Error('Network down'));
    fireEvent.click(button('Show more'));
    expect((await screen.findByRole('alert')).textContent).toContain('Network down');
    expect(button('Remove Anna')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(button('Show more')));
  });

  it('does not skip a row after another one was removed', async () => {
    mocks.listRoleUsers.mockResolvedValueOnce(page([assignment(ANNA, SALES), assignment(DANA, SALES)], 3));
    mocks.unassignRole.mockResolvedValue(undefined);
    renderRolePanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Anna' }));
    expect(await screen.findByText(/Showing 1 of 2/)).toBeTruthy();
    mocks.listRoleUsers.mockResolvedValueOnce(page([assignment(ZED, SALES)], 2));
    fireEvent.click(button('Show more'));
    await screen.findByRole('link', { name: 'Zed' });
    expect(mocks.listRoleUsers).toHaveBeenLastCalledWith(SALES.id, { offset: 1, limit: 50 }, expect.anything());
  });
});

describe('RoleAssignments: a held key', () => {
  /** `fireEvent` возвращает `false`, если обработчик отменил действие клавиши по умолчанию. */
  const press = (el: HTMLElement, key: string, repeat: boolean) => fireEvent.keyDown(el, { key, repeat });

  it.each([
    ['user', () => renderUserPanel(), mocks.listUserRoles, [assignment(DANA, ANALYST)], 'Remove Analyst'],
    ['role', () => renderRolePanel(), mocks.listRoleUsers, page([assignment(MIKE, SALES)]), 'Remove Mike'],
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
    mocks.listRoleUsers.mockResolvedValue(page([main(assignment(ANNA, SALES))]));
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
