// @vitest-environment jsdom
// Проводка панели «Sharing» (docs/record-sharing.md, MC-18): получатель — пользователь, роль или группа,
// поиск не предлагает тех, кому открыть нельзя, у объекта `read` строка добавления предлагает
// «Read and edit», после смены уровня фокус возвращается на выбор уровня, `404` на Remove
// перечитывает перечень, удержанная клавиша кнопку второй раз не нажимает. Сервер подменён на
// уровне модуля `../api`.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type RecordData, type RecordList, type RecordShare, type ShareAccess, type Sharing } from '../api';
import { RecordSharing } from './RecordSharing';

const mocks = vi.hoisted(() => ({
  listShares: vi.fn(),
  setShare: vi.fn(),
  removeShare: vi.fn(),
  listRecords: vi.fn(),
}));

// Только то, что панель зовёт; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    listShares: mocks.listShares,
    setShare: mocks.setShare,
    removeShare: mocks.removeShare,
    listRecords: mocks.listRecords,
  },
}));

const SYSTEM = { id: '005000000000000SYS', name: 'System' };
const OLGA = { id: '005000000000001AAA', name: 'Olga' };
const ME = { id: OLGA.id, name: OLGA.name, username: 'olga', is_admin: false, system_user_id: SYSTEM.id };
vi.mock('../App', () => ({ useObjects: () => ({ objects: [], me: ME, reload: () => {} }) }));

// Пользователи и роли; Id не совпадают с названиями.
const OWNER = { id: '005000000000002AAA', name: 'Oscar' };
const EVE = { id: '005000000000003AAA', name: 'Eve' };
const MIKE = { id: '005000000000004AAA', name: 'Mike' };
const ZED = { id: '005000000000005AAA', name: 'Zed' };
const BUYERS = { id: '00E000000000001AAA', name: 'Buyers' };
const SALES = { id: '00E000000000002AAA', name: 'Sales' };
const TEMPS = { id: '00E000000000003AAA', name: 'Temps' };

const TEAM = { id: '00g000000000001AAA', name: 'Team' };

const RECORD_ID = '001000000000001AAA';

/** Строка перечня, как её отдаёт сервер: ровно одна пара `user_*` / `role_*` / `group_*` не `null`. */
function userShare(user: { id: string; name: string }, access: ShareAccess = 'read', deleted = false): RecordShare {
  return {
    user_id: user.id,
    user_name: user.name,
    role_id: null,
    role_name: null,
    group_id: null,
    group_name: null,
    deleted,
    access,
    created_by_id: OLGA.id,
    created_by_name: OLGA.name,
    created_date: '2026-12-16T10:00:00Z',
  };
}
function roleShare(role: { id: string; name: string }, access: ShareAccess = 'read', deleted = false): RecordShare {
  return { ...userShare(OLGA, access, deleted), user_id: null, user_name: null, role_id: role.id, role_name: role.name };
}

function groupShare(group: { id: string; name: string }, access: ShareAccess = 'read', deleted = false): RecordShare {
  return { ...userShare(OLGA, access, deleted), user_id: null, user_name: null, group_id: group.id, group_name: group.name };
}

/** Ответ поиска: записи пользователей или ролей, как их отдаёт `GET /api/records/{object}`. */
const found = (...records: { id: string; name: string }[]): RecordList => ({
  records: records.map((r): RecordData => ({ ...r, created_date: '2026-12-01T10:00:00Z' })),
  total: records.length,
  limit: 8,
  offset: 0,
});

function show(sharing: Sharing = 'private') {
  render(
    <MemoryRouter>
      <RecordSharing
        object="account"
        recordId={RECORD_ID}
        owner={OWNER}
        sharing={sharing}
        objectLabel="Account"
        onClose={() => {}}
      />
    </MemoryRouter>,
  );
}

/** Подсказки поиска строки добавления, когда ответ на открытие пришёл. */
async function openSearch(label: string): Promise<string[]> {
  fireEvent.focus(screen.getByRole('combobox', { name: label }));
  await waitFor(() => expect(mocks.listRecords).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByText('Searching…')).toBeNull());
  return within(screen.getByRole('listbox')).queryAllByRole('option').map((o) => o.textContent ?? '');
}

const button = (name: string) => screen.getByRole('button', { name });
const select = (name: string) => screen.getByRole<HTMLSelectElement>('combobox', { name });

/** Обещание, которое тест выполняет сам: запрос «идёт», пока его не выполнили. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Фокус — нигде (на `body`), как у браузера после блокировки элемента в фокусе. */
function loseFocus() {
  const outside = document.createElement('button');
  document.body.append(outside);
  outside.focus();
  outside.remove();
}

beforeEach(() => {
  // Фокус, ушедший в поиск, открывает его список: поиск что-то отвечает всегда.
  mocks.listRecords.mockResolvedValue(found());
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('RecordSharing: users and roles in the list', () => {
  it('links users and roles, marks roles and recipients in the recycle bin', async () => {
    mocks.listShares.mockResolvedValue([
      roleShare(BUYERS, 'edit', true),
      userShare(EVE),
      roleShare(SALES),
      userShare(ZED, 'read', true),
    ]);
    show();
    await screen.findByRole('button', { name: 'Remove Eve' });
    expect(screen.getByRole('columnheader', { name: 'Shared with' })).toBeTruthy();

    const cell = (name: string) => screen.getByRole('button', { name: `Remove ${name}` }).closest('tr')!.cells[0]!;
    expect(within(cell('Eve')).getByRole('link', { name: 'Eve' }).getAttribute('href')).toBe(`/o/app_user/${EVE.id}`);
    expect(cell('Eve').textContent).toBe('Eve');
    expect(within(cell('Sales (role)')).getByRole('link', { name: 'Sales' }).getAttribute('href')).toBe(`/o/role/${SALES.id}`);
    expect(cell('Sales (role)').textContent).toBe('Sales Role');
    // В корзине — название без ссылки и пометка.
    expect(within(cell('Zed')).queryByRole('link')).toBeNull();
    expect(cell('Zed').textContent).toBe('Zed in recycle bin');
    expect(within(cell('Buyers (role)')).queryByRole('link')).toBeNull();
    expect(cell('Buyers (role)').textContent).toBe('Buyers Role in recycle bin');
    // Уровень и Remove названы по получателю.
    expect(select('Access for Buyers (role)').value).toBe('edit');
    expect(select('Access for Sales (role)').value).toBe('read');
  });

  it('shares the record with a role and moves the focus to the Remove of its row', async () => {
    mocks.listShares.mockResolvedValue([userShare(EVE)]);
    mocks.listRecords.mockResolvedValue(found(BUYERS, SALES));
    mocks.setShare.mockResolvedValue(roleShare(SALES));
    show();
    await screen.findByRole('button', { name: 'Remove Eve' });
    expect(select('Share with').value).toBe('user');
    fireEvent.change(select('Share with'), { target: { value: 'role' } });
    expect(await openSearch('Role to share with')).toEqual(['Buyers', 'Sales']);
    expect(mocks.listRecords).toHaveBeenCalledWith('role', expect.anything(), expect.anything());
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Sales' }));
    fireEvent.click(button('Share'));

    const removeNew = await screen.findByRole('button', { name: 'Remove Sales (role)' });
    expect(mocks.setShare).toHaveBeenCalledWith('account', RECORD_ID, SALES.id, 'read');
    await waitFor(() => expect(document.activeElement).toBe(removeNew));
    expect(removeNew.closest('tr')!.cells[0]!.textContent).toBe('Sales Role');
  });

  it('shares the record with a group', async () => {
    mocks.listShares.mockResolvedValue([]);
    mocks.listRecords.mockResolvedValue(found(TEAM));
    mocks.setShare.mockResolvedValue(groupShare(TEAM));
    show();
    await screen.findByText('This record is not shared with anyone.');
    fireEvent.change(select('Share with'), { target: { value: 'group' } });
    expect(await openSearch('Group to share with')).toEqual(['Team']);
    expect(mocks.listRecords).toHaveBeenLastCalledWith('user_group', expect.anything(), expect.anything());
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Team' }));
    fireEvent.click(button('Share'));

    const cell = (await screen.findByRole('button', { name: 'Remove Team (group)' })).closest('tr')!.cells[0]!;
    expect(mocks.setShare).toHaveBeenCalledWith('account', RECORD_ID, TEAM.id, 'read');
    expect(cell.textContent).toBe('Team Group');
    expect(within(cell).getByRole('link').getAttribute('href')).toBe(`/o/user_group/${TEAM.id}`);
  });

  it('forgets the chosen recipient when the kind changes', async () => {
    mocks.listShares.mockResolvedValue([]);
    mocks.listRecords.mockResolvedValue(found(MIKE));
    show();
    await screen.findByText('This record is not shared with anyone.');
    await openSearch('User to share with');
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Mike' }));
    expect(button('Share').matches(':disabled')).toBe(false);
    fireEvent.change(select('Share with'), { target: { value: 'role' } });
    expect(screen.getByRole('combobox', { name: 'Role to share with' })).toBeTruthy();
    expect(button('Share').matches(':disabled')).toBe(true);
  });
});

describe('RecordSharing: the search offers only those who can be added', () => {
  it('leaves out the owner, the system user and the users already in the list', async () => {
    mocks.listShares.mockResolvedValue([userShare(EVE), roleShare(SALES)]);
    mocks.listRecords.mockResolvedValue(found(SYSTEM, EVE, MIKE, OWNER));
    show();
    await screen.findByRole('button', { name: 'Remove Eve' });

    expect(await openSearch('User to share with')).toEqual(['Mike']);
    // Владелец, служебный пользователь и Eve: на каждого — строка запаса.
    expect(mocks.listRecords).toHaveBeenLastCalledWith('app_user', { q: '', limit: 11 }, expect.anything());
  });

  it('leaves out the roles already in the list', async () => {
    mocks.listShares.mockResolvedValue([userShare(EVE), roleShare(SALES)]);
    show();
    await screen.findByRole('button', { name: 'Remove Eve' });
    fireEvent.change(select('Share with'), { target: { value: 'role' } });
    mocks.listRecords.mockResolvedValue(found(BUYERS, SALES, TEMPS));

    expect(await openSearch('Role to share with')).toEqual(['Buyers', 'Temps']);
    expect(mocks.listRecords).toHaveBeenLastCalledWith('role', { q: '', limit: 9 }, expect.anything());
  });
});

describe('RecordSharing: objects everyone already reads', () => {
  it('suggests Read and edit and explains why', async () => {
    mocks.listShares.mockResolvedValue([userShare(EVE)]);
    show('read');
    await screen.findByRole('button', { name: 'Remove Eve' });
    expect(
      screen.getByText('Everyone can already read Account records: “Read” access adds nothing while that is so.'),
    ).toBeTruthy();
    expect(select('Access for the new user').value).toBe('edit');
    // Оба уровня остаются: перечень переживает возврат объекта к `private`.
    expect(within(select('Access for the new user')).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Read',
      'Read and edit',
    ]);
  });

  it('suggests Read and says nothing on a private object', async () => {
    mocks.listShares.mockResolvedValue([userShare(EVE)]);
    show('private');
    await screen.findByRole('button', { name: 'Remove Eve' });
    expect(screen.queryByText(/Everyone can already read/)).toBeNull();
    expect(select('Access for the new user').value).toBe('read');
  });
});

describe('RecordSharing: changing the access level', () => {
  it.each([
    ['saved', (d: ReturnType<typeof deferred<RecordShare>>) => d.resolve(userShare(EVE, 'edit'))],
    ['refused', (d: ReturnType<typeof deferred<RecordShare>>) => d.reject(new ApiError(403, 'forbidden', 'no', null))],
  ])('returns the focus to the level when it is %s', async (_, answer) => {
    mocks.listShares.mockResolvedValue([userShare(EVE), userShare(MIKE)]);
    const request = deferred<RecordShare>();
    mocks.setShare.mockReturnValue(request.promise);
    show();
    const level = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Access for Eve' });
    level.focus();
    fireEvent.change(level, { target: { value: 'edit' } });

    expect(mocks.setShare).toHaveBeenCalledWith('account', RECORD_ID, EVE.id, 'edit');
    await waitFor(() => expect(level.matches(':disabled')).toBe(true));
    // Браузер снимает фокус с заблокированного элемента; jsdom — нет, и не даёт его снять blur().
    loseFocus();
    expect(document.activeElement).toBe(document.body);
    answer(request);

    await waitFor(() => expect(level.matches(':disabled')).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(level));
  });

  it('leaves the focus where the user moved it during the request', async () => {
    mocks.listShares.mockResolvedValue([userShare(EVE), userShare(MIKE)]);
    const request = deferred<RecordShare>();
    mocks.setShare.mockReturnValue(request.promise);
    show();
    const level = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Access for Eve' });
    fireEvent.change(level, { target: { value: 'edit' } });
    await waitFor(() => expect(level.matches(':disabled')).toBe(true));
    const elsewhere = button('Remove Mike');
    elsewhere.focus();
    request.resolve(userShare(EVE, 'edit'));

    await waitFor(() => expect(level.matches(':disabled')).toBe(false));
    expect(level.value).toBe('edit');
    expect(document.activeElement).toBe(elsewhere);
  });
});

describe('RecordSharing: access removed elsewhere', () => {
  it('reloads the list on 404 without an error', async () => {
    mocks.listShares.mockResolvedValueOnce([userShare(EVE), roleShare(SALES)]).mockResolvedValueOnce([userShare(EVE)]);
    mocks.removeShare.mockRejectedValue(new ApiError(404, 'not_found', 'not found', null));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Sales (role)' }));

    await waitFor(() => expect(mocks.listShares).toHaveBeenCalledTimes(2));
    expect(mocks.removeShare).toHaveBeenCalledWith('account', RECORD_ID, SALES.id);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove Sales (role)' })).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(button('Remove Eve')).toBeTruthy();
  });
});

describe('RecordSharing: a held key', () => {
  /** `fireEvent` возвращает `false`, если обработчик отменил действие клавиши по умолчанию. */
  const press = (el: HTMLElement, key: string, repeat: boolean) => fireEvent.keyDown(el, { key, repeat });

  it('does not press Share and Remove again', async () => {
    mocks.listShares.mockResolvedValue([roleShare(SALES)]);
    show();
    const remove = await screen.findByRole('button', { name: 'Remove Sales (role)' });
    for (const el of [remove, button('Share')]) {
      expect(press(el, 'Enter', true)).toBe(false);
      expect(press(el, ' ', true)).toBe(false);
      // Первое нажатие и удержанный Tab проходят.
      expect(press(el, 'Enter', false)).toBe(true);
      expect(press(el, 'Tab', true)).toBe(true);
    }
  });
});

describe('RecordSharing: a refused Remove', () => {
  it('shows an alert for a refusal other than 404 and keeps the row', async () => {
    mocks.listShares.mockResolvedValue([userShare(EVE)]);
    mocks.removeShare.mockRejectedValue(new ApiError(403, 'forbidden', 'You cannot change this record', null));
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Eve' }));

    expect((await screen.findByRole('alert')).textContent).toContain('You cannot change this record');
    expect(mocks.listShares).toHaveBeenCalledTimes(1);
    expect(button('Remove Eve')).toBeTruthy();
  });

  it('blocks Remove while its request is running', async () => {
    mocks.listShares.mockResolvedValue([userShare(EVE), userShare(MIKE)]);
    const request = deferred<void>();
    mocks.removeShare.mockReturnValue(request.promise);
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Eve' }));

    await waitFor(() => expect(button('Remove Eve').matches(':disabled')).toBe(true));
    // Другая строка свободна.
    expect(button('Remove Mike').matches(':disabled')).toBe(false);
    request.resolve();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove Eve' })).toBeNull());
  });
});

describe('RecordSharing: wiring of the rows', () => {
  it('names the rows of a role and of a user with the same title apart', async () => {
    mocks.listShares.mockResolvedValue([roleShare(SALES), userShare({ id: '005000000000009AAA', name: 'Sales' })]);
    show();
    await screen.findByRole('button', { name: 'Remove Sales (role)' });
    expect(button('Remove Sales')).toBeTruthy();
    expect(select('Access for Sales (role)')).toBeTruthy();
    expect(select('Access for Sales')).toBeTruthy();
  });

  it('sends the Id of the role when the level of a role row is changed', async () => {
    mocks.listShares.mockResolvedValue([roleShare(SALES)]);
    mocks.setShare.mockResolvedValue(roleShare(SALES, 'edit'));
    show();
    fireEvent.change(await screen.findByRole('combobox', { name: 'Access for Sales (role)' }), {
      target: { value: 'edit' },
    });

    await waitFor(() => expect(mocks.setShare).toHaveBeenCalledWith('account', RECORD_ID, SALES.id, 'edit'));
    await waitFor(() => expect(select('Access for Sales (role)').value).toBe('edit'));
  });

  it('keeps the level of the add row at edit after an add on a read object', async () => {
    mocks.listShares.mockResolvedValue([]);
    mocks.listRecords.mockResolvedValue(found(MIKE));
    mocks.setShare.mockResolvedValue(userShare(MIKE, 'edit'));
    show('read');
    await screen.findByText('This record is not shared with anyone.');
    await openSearch('User to share with');
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Mike' }));
    fireEvent.click(button('Share'));

    await screen.findByRole('button', { name: 'Remove Mike' });
    expect(mocks.setShare).toHaveBeenCalledWith('account', RECORD_ID, MIKE.id, 'edit');
    expect(select('Access for the new user').value).toBe('edit');
  });

  it('links the field to the reason it cannot be shared', async () => {
    // Mike выбран, а потом оказался в перечне (его открыли в другом месте): перечитанный перечень
    // отдаёт причину.
    mocks.listShares.mockResolvedValueOnce([userShare(EVE)]).mockResolvedValueOnce([userShare(MIKE)]);
    mocks.listRecords.mockResolvedValue(found(MIKE));
    mocks.removeShare.mockRejectedValue(new ApiError(404, 'not_found', 'not found', null));
    show();
    await screen.findByRole('button', { name: 'Remove Eve' });
    expect(document.querySelector('[aria-describedby]')).toBeNull();
    await openSearch('User to share with');
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Mike' }));
    fireEvent.click(button('Remove Eve'));

    const reason = await screen.findByText('This user already has access: change it in the table above.');
    const field = screen.getByRole('group', { name: 'User to share with' });
    expect(reason.id).not.toBe('');
    expect(field.getAttribute('aria-describedby')).toBe(reason.id);
    expect(button('Share').getAttribute('aria-describedby')).toBe(reason.id);
  });

  it('drops the previous error when a new attempt starts', async () => {
    mocks.listShares.mockResolvedValue([userShare(EVE)]);
    const retry = deferred<RecordShare>();
    mocks.setShare.mockRejectedValueOnce(new ApiError(403, 'forbidden', 'First refusal', null)).mockReturnValueOnce(retry.promise);
    show();
    const level = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Access for Eve' });
    fireEvent.change(level, { target: { value: 'edit' } });
    expect((await screen.findByRole('alert')).textContent).toContain('First refusal');

    fireEvent.change(level, { target: { value: 'edit' } });
    await waitFor(() => expect(mocks.setShare).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('alert')).toBeNull();
    retry.resolve(userShare(EVE, 'edit'));
    await waitFor(() => expect(level.matches(':disabled')).toBe(false));
  });
});

describe('RecordSharing: the search follows the list and the kind', () => {
  it('stops offering a user after the user was added', async () => {
    mocks.listShares.mockResolvedValue([]);
    mocks.listRecords.mockResolvedValue(found(MIKE, EVE));
    mocks.setShare.mockResolvedValue(userShare(MIKE));
    show();
    await screen.findByText('This record is not shared with anyone.');
    await openSearch('User to share with');
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Mike' }));
    fireEvent.click(button('Share'));
    await screen.findByRole('button', { name: 'Remove Mike' });

    expect(await openSearch('User to share with')).toEqual(['Eve']);
  });

  it('stops offering a role after the role was added', async () => {
    mocks.listShares.mockResolvedValue([]);
    mocks.listRecords.mockResolvedValue(found(BUYERS, SALES));
    mocks.setShare.mockResolvedValue(roleShare(SALES));
    show();
    await screen.findByText('This record is not shared with anyone.');
    fireEvent.change(select('Share with'), { target: { value: 'role' } });
    await openSearch('Role to share with');
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Sales' }));
    fireEvent.click(button('Share'));
    await screen.findByRole('button', { name: 'Remove Sales (role)' });

    expect(await openSearch('Role to share with')).toEqual(['Buyers']);
  });

  it('does not offer the users found before the kind was changed to role', async () => {
    mocks.listShares.mockResolvedValue([]);
    mocks.listRecords.mockResolvedValue(found(MIKE));
    show();
    await screen.findByText('This record is not shared with anyone.');
    expect(await openSearch('User to share with')).toEqual(['Mike']);
    fireEvent.blur(screen.getByRole('combobox', { name: 'User to share with' }));

    const pending = deferred<RecordList>();
    mocks.listRecords.mockReturnValue(pending.promise);
    fireEvent.change(select('Share with'), { target: { value: 'role' } });
    const search = screen.getByRole('combobox', { name: 'Role to share with' });
    fireEvent.focus(search);
    expect(screen.queryByRole('option', { name: 'Mike' })).toBeNull();
    expect(within(screen.getByRole('listbox')).getByText('Searching…')).toBeTruthy();
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(screen.queryByRole('group', { name: 'Role to share with' })).toBeNull();
    expect(button('Share').matches(':disabled')).toBe(true);

    pending.resolve(found(SALES));
    expect(await screen.findByRole('option', { name: 'Sales' })).toBeTruthy();
  });
});
