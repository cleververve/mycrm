// @vitest-environment jsdom
// Проводка панели «Members» карточки группы (docs/user-groups.md, MC-23): участник — пользователь,
// роль или другая группа, поиск не предлагает саму группу, служебного пользователя и участников,
// отказ сервера (круг вложений) показан, фокус после Add и Remove не теряется, «Show more» догружает
// состав. Общее поведение перечня — RoleAssignments.test.tsx. Сервер подменён на уровне `../api`.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type GroupMember, type RecordData, type RecordList } from '../api';
import { memberOf, memberProblem } from '../lib/groups';
import type { RecipientKind } from '../lib/sharing';
import { GroupMembers } from './GroupMembers';

const mocks = vi.hoisted(() => ({
  listGroupMembers: vi.fn(),
  addGroupMember: vi.fn(),
  removeGroupMember: vi.fn(),
  listRecords: vi.fn(),
}));

// Только то, что панель зовёт; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    listGroupMembers: mocks.listGroupMembers,
    addGroupMember: mocks.addGroupMember,
    removeGroupMember: mocks.removeGroupMember,
    listRecords: mocks.listRecords,
  },
}));

const SYSTEM = { id: '005000000000000SYS', name: 'System' };
const ME = { id: '005000000000001AAA', name: 'Olga', username: 'olga', is_admin: true, system_user_id: SYSTEM.id };
vi.mock('../App', () => ({ useObjects: () => ({ objects: [], me: ME, reload: () => {} }) }));

const TEAM = { id: '00g000000000001AAA', name: 'Team' };
const INNER = { id: '00g000000000002AAA', name: 'Inner' };
const OUTER = { id: '00g000000000003AAA', name: 'Outer' };
const ANNA = { id: '005000000000002AAA', name: 'Anna' };
const MIKE = { id: '005000000000003AAA', name: 'Mike' };
const SALES = { id: '00e000000000001AAA', name: 'Sales' };

/** Строка состава, как её отдаёт сервер: ровно одна пара не `null`. */
function member(kind: RecipientKind, who: { id: string; name: string }, deleted = false): GroupMember {
  const pair = (wanted: RecipientKind) => (kind === wanted ? who : { id: null, name: null });
  return {
    group_id: TEAM.id,
    group_name: TEAM.name,
    user_id: pair('user').id,
    user_name: pair('user').name,
    role_id: pair('role').id,
    role_name: pair('role').name,
    member_group_id: pair('group').id,
    member_group_name: pair('group').name,
    deleted,
    created_by_id: ME.id,
    created_by_name: ME.name,
    created_date: '2026-12-22T10:00:00Z',
  };
}

const page = (rows: GroupMember[], total = rows.length) => ({ rows, total });
const found = (...records: { id: string; name: string }[]): RecordList => ({
  records: records.map((r): RecordData => ({ ...r, created_date: '2026-12-01T10:00:00Z' })),
  total: records.length,
  limit: 8,
  offset: 0,
});

const show = () =>
  render(
    <MemoryRouter>
      <GroupMembers groupId={TEAM.id} />
    </MemoryRouter>,
  );

async function openSearch(label: string): Promise<string[]> {
  fireEvent.focus(screen.getByRole('combobox', { name: label }));
  await waitFor(() => expect(mocks.listRecords).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByText('Searching…')).toBeNull());
  return within(screen.getByRole('listbox')).queryAllByRole('option').map((o) => o.textContent ?? '');
}

const button = (name: string) => screen.getByRole('button', { name });
const chooseKind = (kind: RecipientKind) =>
  fireEvent.change(screen.getByRole('combobox', { name: 'Kind of member' }), { target: { value: kind } });

beforeEach(() => {
  mocks.listRecords.mockResolvedValue(found());
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('GroupMembers', () => {
  it('lists users, roles and groups with links to their cards', async () => {
    mocks.listGroupMembers.mockResolvedValue(
      page([member('user', ANNA), member('group', INNER), member('user', MIKE, true), member('role', SALES)]),
    );
    show();
    const cell = async (name: string) => (await screen.findByRole('button', { name: `Remove ${name}` })).closest('tr')!.cells[0]!;
    expect(mocks.listGroupMembers).toHaveBeenCalledWith(TEAM.id, { offset: 0, limit: 50 }, expect.any(AbortSignal));
    expect((await cell('Anna')).textContent).toBe('Anna');
    expect(within(await cell('Anna')).getByRole('link').getAttribute('href')).toBe(`/o/app_user/${ANNA.id}`);
    expect((await cell('Inner (group)')).textContent).toBe('Inner Group');
    expect(within(await cell('Inner (group)')).getByRole('link').getAttribute('href')).toBe(`/o/user_group/${INNER.id}`);
    expect(within(await cell('Sales (role)')).getByRole('link').getAttribute('href')).toBe(`/o/role/${SALES.id}`);
    expect((await cell('Mike')).textContent).toBe('Mike in recycle bin');
    expect(within(await cell('Mike')).queryByRole('link')).toBeNull();
  });

  it.each([
    ['user', 'User to add', MIKE, 'app_user', 'Remove Mike'],
    ['role', 'Role to add', SALES, 'role', 'Remove Sales (role)'],
    ['group', 'Group to add', INNER, 'user_group', 'Remove Inner (group)'],
  ] as const)('adds a %s and moves the focus to the Remove of the new row', async (kind, label, who, object, removeName) => {
    mocks.listGroupMembers.mockResolvedValue(page([member('user', ANNA)]));
    // Саму группу, служебного пользователя и участника поиск не предлагает.
    mocks.listRecords.mockResolvedValue(found(TEAM, SYSTEM, ANNA, who));
    mocks.addGroupMember.mockResolvedValue(member(kind, who));
    show();
    await screen.findByRole('button', { name: 'Remove Anna' });
    chooseKind(kind);
    expect(await openSearch(label)).toEqual([who.name]);
    expect(mocks.listRecords).toHaveBeenLastCalledWith(object, expect.anything(), expect.anything());
    fireEvent.mouseDown(screen.getByRole('option', { name: who.name }));
    fireEvent.click(button('Add'));

    const removeNew = await screen.findByRole('button', { name: removeName });
    expect(mocks.addGroupMember).toHaveBeenCalledWith(TEAM.id, who.id);
    await waitFor(() => expect(document.activeElement).toBe(removeNew));
    // Поле освободилось для следующего.
    expect(button('Add').matches(':disabled')).toBe(true);
    expect(screen.getByRole('combobox', { name: label })).toBeTruthy();
    expect(screen.queryByText(/is already in the group/)).toBeNull();
  });

  it('shows why the server refused a group that contains this one', async () => {
    mocks.listGroupMembers.mockResolvedValue(page([]));
    mocks.listRecords.mockResolvedValue(found(OUTER));
    mocks.addGroupMember.mockRejectedValue(new ApiError(400, 'group_cycle', 'a group cannot contain itself', 'member_group'));
    show();
    await screen.findByText('This group has no members.');
    chooseKind('group');
    await openSearch('Group to add');
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Outer' }));
    fireEvent.click(button('Add'));
    expect((await screen.findByRole('alert')).textContent).toContain('a group cannot contain itself');
    expect(screen.getByText('This group has no members.')).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(button('Add')));
  });

  it('forgets the chosen member when the kind changes', async () => {
    mocks.listGroupMembers.mockResolvedValue(page([]));
    mocks.listRecords.mockResolvedValue(found(MIKE));
    show();
    await screen.findByText('This group has no members.');
    await openSearch('User to add');
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Mike' }));
    expect(button('Add').matches(':disabled')).toBe(false);
    chooseKind('role');
    expect(button('Add').matches(':disabled')).toBe(true);
  });

  it('removes a member and moves the focus to the next row', async () => {
    mocks.listGroupMembers.mockResolvedValue(page([member('user', ANNA), member('role', SALES)]));
    mocks.removeGroupMember.mockResolvedValue(undefined);
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Anna' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove Anna' })).toBeNull());
    expect(mocks.removeGroupMember).toHaveBeenCalledWith(TEAM.id, ANNA.id);
    await waitFor(() => expect(document.activeElement).toBe(button('Remove Sales (role)')));
  });

  it('loads the next members and focuses the first of them, even one in the recycle bin', async () => {
    mocks.listGroupMembers.mockResolvedValueOnce(page([member('user', ANNA)], 2));
    show();
    await screen.findByRole('button', { name: 'Remove Anna' });
    mocks.listGroupMembers.mockResolvedValueOnce(page([member('user', MIKE, true)], 2));
    fireEvent.click(button('Show more'));
    await screen.findByRole('button', { name: 'Remove Mike' });
    expect(mocks.listGroupMembers).toHaveBeenLastCalledWith(TEAM.id, { offset: 1, limit: 50 }, expect.any(AbortSignal));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText('Mike')));
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });
});

describe('memberOf', () => {
  it('falls back to the Id when the name is missing', () => {
    expect(memberOf({ ...member('group', INNER), member_group_name: null })).toEqual({ kind: 'group', id: INNER.id, name: INNER.id });
  });
});

describe('memberProblem', () => {
  it('refuses only the one who is already in the list', () => {
    const list = [member('user', ANNA), member('group', INNER)];
    expect(memberProblem('user', ANNA.id, list)).toBe('This user is already in the group.');
    expect(memberProblem('group', INNER.id, list)).toBe('This group is already in the group.');
    expect(memberProblem('user', MIKE.id, list)).toBeNull();
    expect(memberProblem('user', '', list)).toBeNull();
  });
});
