// @vitest-environment jsdom
// Обзор ручного доступа для администратора (docs/record-sharing.md, MC-18): что открыто
// пользователю — ему самому и его ролям, — и перечни всех записей объекта. Только чтение, по 50
// строк, «Show more» догружает следующие. Сервер подменён на уровне модуля `../api`.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ObjectShare, RecordShare, ShareAccess, Sharing, SharesPage, UserShare } from '../api';
import { SharedRecords } from './SharedRecords';

const mocks = vi.hoisted(() => ({
  listUserShares: vi.fn(),
  listRoleShares: vi.fn(),
  listGroupShares: vi.fn(),
  listObjectShares: vi.fn(),
}));

// Только то, что обзор зовёт; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: { listUserShares: mocks.listUserShares, listRoleShares: mocks.listRoleShares, listGroupShares: mocks.listGroupShares, listObjectShares: mocks.listObjectShares },
}));

// Id не совпадают с названиями.
const USER_ID = '005000000000009AAA';
const OLGA = { id: '005000000000001AAA', name: 'Olga' };
const EVE = { id: '005000000000003AAA', name: 'Eve' };
const ZED = { id: '005000000000005AAA', name: 'Zed' };
const SALES = { id: '00E000000000002AAA', name: 'Sales' };
const TEAM = { id: '00g000000000001AAA', name: 'Team' };
const TEMPS = { id: '00E000000000003AAA', name: 'Temps' };

/** Id записи с номером `n`: у каждой записи свой. */
const recordId = (n: number) => `001${String(n).padStart(12, '0')}AAA`;

/** Строка обзора пользователя, как её отдаёт сервер; роль не названа — открыта ему самому. */
function userShare(
  n: number,
  extra: Partial<UserShare> = {},
  role: { id: string; name: string } | null = null,
): UserShare {
  return {
    object: 'account',
    object_label: 'Account',
    record_id: recordId(n),
    record_name: `Acme ${n}`,
    record_deleted: false,
    role_id: role?.id ?? null,
    role_name: role?.name ?? null,
    group_id: null,
    group_name: null,
    access: 'read',
    created_by_id: OLGA.id,
    created_by_name: OLGA.name,
    created_date: '2026-12-16T10:00:00Z',
    ...extra,
  };
}

/** Строка перечня записи `n` в обзоре объекта: ровно одна пара `user_*` / `role_*` / `group_*` не `null`. */
function objectShare(
  n: number,
  recipient: { kind: 'user' | 'role' | 'group'; id: string; name: string },
  access: ShareAccess = 'read',
  deleted = false,
): ObjectShare {
  const share: RecordShare = {
    user_id: recipient.kind === 'user' ? recipient.id : null,
    user_name: recipient.kind === 'user' ? recipient.name : null,
    role_id: recipient.kind === 'role' ? recipient.id : null,
    role_name: recipient.kind === 'role' ? recipient.name : null,
    group_id: recipient.kind === 'group' ? recipient.id : null,
    group_name: recipient.kind === 'group' ? recipient.name : null,
    deleted,
    access,
    created_by_id: OLGA.id,
    created_by_name: OLGA.name,
    created_date: '2026-12-16T10:00:00Z',
  };
  return { ...share, record_id: recordId(n), record_name: `Item ${n}`, record_deleted: false };
}

const page = <T,>(shares: T[], total = shares.length): SharesPage<T> => ({ shares, total });

function showUser(userId = USER_ID) {
  return render(
    <MemoryRouter>
      <SharedRecords panel="user" userId={userId} />
    </MemoryRouter>,
  );
}

function showObject(sharing: Sharing = 'private', object = 'item', objectLabel = 'Item') {
  return render(
    <MemoryRouter>
      <SharedRecords panel="object" object={object} objectLabel={objectLabel} sharing={sharing} />
    </MemoryRouter>,
  );
}

/** Строка таблицы, первая ячейка которой — запись `name` (с пометкой или без). */
function rowOf(name: string): HTMLTableRowElement {
  const rows = screen.getAllByRole<HTMLTableRowElement>('row').filter((r) => {
    const text = r.cells[0]?.textContent ?? '';
    return r.parentElement?.tagName === 'TBODY' && (text === name || text.startsWith(`${name} `));
  });
  expect(rows).toHaveLength(1);
  return rows[0]!;
}
/** Тексты ячеек строки. */
const cells = (row: HTMLTableRowElement) => Array.from(row.cells).map((c) => c.textContent);

/** Обещание, которое тест выполняет сам: запрос «идёт», пока его не выполнили. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('SharedRecords: what is shared with a user', () => {
  it('lists records shared directly and through a role, linking each record and role', async () => {
    mocks.listUserShares.mockResolvedValue(
      page([
        userShare(1, { access: 'edit' }),
        userShare(2, { object: 'opportunity', object_label: 'Opportunity' }, SALES),
        userShare(3, { created_by_id: null, created_by_name: null }),
      ]),
    );
    showUser();
    const section = (await screen.findByRole('heading', { name: 'Shared records' })).closest('section')!;
    expect(section.classList.contains('user-shares')).toBe(true);
    expect(mocks.listUserShares).toHaveBeenCalledWith(USER_ID, { offset: 0, limit: 50 }, expect.any(AbortSignal));
    expect(within(section).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Record',
      'Object',
      'Access',
      'Through',
      'Shared by',
    ]);

    const direct = rowOf('Acme 1');
    expect(within(direct).getByRole('link', { name: 'Acme 1' }).getAttribute('href')).toBe(`/o/account/${recordId(1)}`);
    expect(cells(direct).slice(1, 4)).toEqual(['Account', 'Read and edit', 'Directly']);
    expect(cells(direct)[4]).toMatch(/^Olga \S/);

    // Через роль: ссылка на роль; запись — своего объекта.
    const viaRole = rowOf('Acme 2');
    expect(within(viaRole).getByRole('link', { name: 'Acme 2' }).getAttribute('href')).toBe(
      `/o/opportunity/${recordId(2)}`,
    );
    expect(cells(viaRole).slice(1, 4)).toEqual(['Opportunity', 'Read', 'Sales Role']);
    expect(within(viaRole.cells[3]!).getByRole('link', { name: 'Sales' }).getAttribute('href')).toBe(`/o/role/${SALES.id}`);

    // Того, кто открыл, уже нет — прочерк.
    expect(cells(rowOf('Acme 3'))[4]).toMatch(/^— \S/);
    expect(
      within(section).getByText(
        'Records shared with people who report to this user are open to this user too and are not listed here.',
      ),
    ).toBeTruthy();
    // Обзор только читает: ни выбора уровня, ни кнопок.
    expect(within(section).queryByRole('combobox')).toBeNull();
    expect(within(section).queryByRole('button')).toBeNull();
  });

  it('names a record in the recycle bin without a link and a missing record by its Id', async () => {
    mocks.listUserShares.mockResolvedValue(
      page([userShare(1), userShare(4, { record_deleted: true }), userShare(5, { record_name: null })]),
    );
    showUser();
    await screen.findByRole('link', { name: 'Acme 1' });
    const binned = rowOf('Acme 4');
    expect(within(binned.cells[0]!).queryByRole('link')).toBeNull();
    expect(binned.cells[0]!.textContent).toBe('Acme 4 in recycle bin');
    const missing = rowOf(recordId(5));
    expect(within(missing.cells[0]!).queryByRole('link')).toBeNull();
    expect(missing.cells[0]!.textContent).toBe(recordId(5));
  });

  it('says when nothing is shared with the user', async () => {
    mocks.listUserShares.mockResolvedValue(page([]));
    showUser();
    expect(await screen.findByText('No records are shared with this user.')).toBeTruthy();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByText(/people who report to this user/)).toBeTruthy();
  });

  it('shows Loading… and then an error', async () => {
    const answer = deferred<SharesPage<UserShare>>();
    mocks.listUserShares.mockReturnValue(answer.promise.then(() => Promise.reject(new Error('Forbidden'))));
    showUser();
    expect(screen.getByText('Loading…')).toBeTruthy();
    answer.resolve(page([]));
    expect((await screen.findByRole('alert')).textContent).toBe('Forbidden');
    expect(screen.queryByText('Loading…')).toBeNull();
  });

  it('forgets the rows of the previous user while the next one loads', async () => {
    mocks.listUserShares.mockResolvedValueOnce(page([userShare(1)]));
    const view = showUser();
    await screen.findByRole('link', { name: 'Acme 1' });
    mocks.listUserShares.mockReturnValueOnce(new Promise(() => {}));
    view.rerender(
      <MemoryRouter>
        <SharedRecords panel="user" userId={EVE.id} />
      </MemoryRouter>,
    );
    expect(screen.getByText('Loading…')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Acme 1' })).toBeNull();
  });

  it('cancels the request on unmount and when the user changes', async () => {
    mocks.listUserShares.mockReturnValue(new Promise(() => {}));
    const view = showUser();
    const first = mocks.listUserShares.mock.calls[0]![2] as AbortSignal;
    expect(first.aborted).toBe(false);
    mocks.listUserShares.mockResolvedValue(page([userShare(7)]));
    view.rerender(
      <MemoryRouter>
        <SharedRecords panel="user" userId={EVE.id} />
      </MemoryRouter>,
    );
    expect(first.aborted).toBe(true);
    expect(mocks.listUserShares).toHaveBeenLastCalledWith(EVE.id, { offset: 0, limit: 50 }, expect.any(AbortSignal));
    await screen.findByRole('link', { name: 'Acme 7' });
    const second = mocks.listUserShares.mock.calls[1]![2] as AbortSignal;
    view.unmount();
    expect(second.aborted).toBe(true);
  });
});

describe('SharedRecords: what is shared with a role', () => {
  const showRole = () =>
    render(
      <MemoryRouter>
        <SharedRecords panel="role" id={SALES.id} />
      </MemoryRouter>,
    );

  it('lists the records and tells who gets them and that they go with the role', async () => {
    mocks.listRoleShares.mockResolvedValue(
      page([userShare(1, { access: 'edit' }, SALES), userShare(2, { record_deleted: true }, SALES)], 60),
    );
    showRole();
    const section = (await screen.findByRole('heading', { name: 'Shared records' })).closest('section')!;
    await screen.findByRole('link', { name: 'Acme 1' });
    expect(mocks.listRoleShares).toHaveBeenCalledWith(SALES.id, { offset: 0, limit: 50 }, expect.any(AbortSignal));
    expect(within(section).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Record',
      'Object',
      'Access',
      'Shared by',
    ]);
    expect(cells(rowOf('Acme 1')).slice(0, 3)).toEqual(['Acme 1', 'Account', 'Read and edit']);
    expect(cells(rowOf('Acme 2'))[0]).toBe('Acme 2 in recycle bin');
    expect(within(section).getByText(/Deleting the role permanently removes this access\./)).toBeTruthy();
    mocks.listRoleShares.mockResolvedValue(page([userShare(3, {}, SALES)], 60));
    fireEvent.click(within(section).getByRole('button', { name: 'Show more' }));
    await screen.findByRole('link', { name: 'Acme 3' });
    expect(mocks.listRoleShares).toHaveBeenLastCalledWith(SALES.id, { offset: 2, limit: 50 }, expect.any(AbortSignal));
  });

  it('reads the next role when the card changes', async () => {
    mocks.listRoleShares.mockResolvedValue(page([]));
    const view = showRole();
    await screen.findByText('No records are shared with this role.');
    view.rerender(
      <MemoryRouter>
        <SharedRecords panel="role" id={TEMPS.id} />
      </MemoryRouter>,
    );
    expect(mocks.listRoleShares).toHaveBeenLastCalledWith(TEMPS.id, { offset: 0, limit: 50 }, expect.any(AbortSignal));
    await screen.findByText('No records are shared with this role.');
  });

  it('says when nothing is shared with the role', async () => {
    mocks.listRoleShares.mockResolvedValue(page([]));
    showRole();
    expect(await screen.findByText('No records are shared with this role.')).toBeTruthy();
    expect(screen.queryByText(/Deleting the role/)).toBeNull();
    // Чего в обзоре нет, сказано и при пустом перечне.
    expect(screen.getByText(/shared with groups that contain this role/)).toBeTruthy();
  });
});

describe('SharedRecords: what is shared with a group', () => {
  it('reads the overview of the group and tells who gets the records', async () => {
    mocks.listGroupShares.mockResolvedValue(page([{ ...userShare(1), group_id: TEAM.id, group_name: TEAM.name }]));
    render(
      <MemoryRouter>
        <SharedRecords panel="group" id={TEAM.id} />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: 'Acme 1' });
    expect(mocks.listGroupShares).toHaveBeenCalledWith(TEAM.id, { offset: 0, limit: 50 }, expect.any(AbortSignal));
    expect(screen.getByText(/Deleting the group permanently removes this access\./)).toBeTruthy();
    expect(screen.getByText(/shared with groups that contain this group/)).toBeTruthy();
  });

  it('names the group a record is open through on the user card', async () => {
    mocks.listUserShares.mockResolvedValue(page([{ ...userShare(1), group_id: TEAM.id, group_name: TEAM.name }]));
    showUser();
    await screen.findByRole('link', { name: 'Acme 1' });
    expect(cells(rowOf('Acme 1'))[3]).toBe('Team Group');
    expect(screen.getByRole('link', { name: 'Team' }).getAttribute('href')).toBe(`/o/user_group/${TEAM.id}`);
  });
});

describe('SharedRecords: manual sharing of an object', () => {
  it('lists users, roles and groups, marks their kind and recipients in the recycle bin', async () => {
    mocks.listObjectShares.mockResolvedValue(
      page([
        objectShare(1, { kind: 'user', ...EVE }, 'edit'),
        objectShare(1, { kind: 'role', ...SALES }),
        objectShare(2, { kind: 'user', ...ZED }, 'read', true),
        objectShare(3, { kind: 'role', ...TEMPS }, 'edit', true),
        objectShare(3, { kind: 'group', ...TEAM }),
      ]),
    );
    showObject();
    const section = (await screen.findByRole('heading', { name: 'Manual sharing' })).closest('section')!;
    expect(section.classList.contains('object-shares')).toBe(true);
    expect(mocks.listObjectShares).toHaveBeenCalledWith('item', { offset: 0, limit: 50 }, expect.any(AbortSignal));
    expect(within(section).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Record',
      'Shared with',
      'Access',
      'Shared by',
    ]);
    const rows = within(section).getAllByRole<HTMLTableRowElement>('row').slice(1);
    expect(rows.map((r) => [r.cells[1]!.textContent, r.cells[2]!.textContent])).toEqual([
      ['Eve', 'Read and edit'],
      ['Sales Role', 'Read'],
      ['Zed in recycle bin', 'Read'],
      ['Temps Role in recycle bin', 'Read and edit'],
      ['Team Group', 'Read'],
    ]);
    // Запись — ссылка на карточку объекта обзора.
    expect(within(rows[0]!.cells[0]!).getByRole('link', { name: 'Item 1' }).getAttribute('href')).toBe(
      `/o/item/${recordId(1)}`,
    );
    expect(within(rows[0]!.cells[1]!).getByRole('link', { name: 'Eve' }).getAttribute('href')).toBe(`/o/app_user/${EVE.id}`);
    expect(within(rows[1]!.cells[1]!).getByRole('link', { name: 'Sales' }).getAttribute('href')).toBe(`/o/role/${SALES.id}`);
    // Получатель в корзине — без ссылки.
    expect(within(rows[2]!.cells[1]!).queryByRole('link')).toBeNull();
    expect(within(rows[3]!.cells[1]!).queryByRole('link')).toBeNull();
    expect(rows[0]!.cells[3]!.textContent).toMatch(/^Olga \S/);
    expect(within(section).queryByRole('button')).toBeNull();
  });

  it('names the object when no record is shared manually', async () => {
    mocks.listObjectShares.mockResolvedValue(page([]));
    showObject('private', 'invoice', 'Invoice');
    expect(await screen.findByText('No Invoice records are shared manually.')).toBeTruthy();
    expect(mocks.listObjectShares).toHaveBeenCalledWith('invoice', { offset: 0, limit: 50 }, expect.any(AbortSignal));
  });

  it('says manual sharing has no effect where every user edits every record', async () => {
    mocks.listObjectShares.mockResolvedValue(page([objectShare(1, { kind: 'user', ...EVE })]));
    showObject('read_write', 'invoice', 'Invoice');
    await screen.findByRole('link', { name: 'Eve' });
    expect(screen.getByText('Manual sharing has no effect while every user can edit all Invoice records.')).toBeTruthy();
  });

  it('says nothing of the kind on a private object', async () => {
    mocks.listObjectShares.mockResolvedValue(page([objectShare(1, { kind: 'user', ...EVE })]));
    showObject('private', 'invoice', 'Invoice');
    await screen.findByRole('link', { name: 'Eve' });
    expect(screen.queryByText(/Manual sharing has no effect/)).toBeNull();
  });

  it('cancels the request when the object changes', async () => {
    mocks.listObjectShares.mockReturnValue(new Promise(() => {}));
    const view = showObject('private', 'item', 'Item');
    const first = mocks.listObjectShares.mock.calls[0]![2] as AbortSignal;
    mocks.listObjectShares.mockResolvedValue(page([]));
    view.rerender(
      <MemoryRouter>
        <SharedRecords panel="object" object="invoice" objectLabel="Invoice" sharing="private" />
      </MemoryRouter>,
    );
    expect(first.aborted).toBe(true);
    expect(await screen.findByText('No Invoice records are shared manually.')).toBeTruthy();
  });
});

describe('SharedRecords: Show more', () => {
  /** Строки обзора пользователя с `from` по `to` включительно. */
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => userShare(from + i));
  const more = () => screen.getByRole('button', { name: 'Show more' });

  it('appends the next 50 rows, moves focus to the first of them and disappears at the end', async () => {
    mocks.listUserShares.mockResolvedValueOnce(page(range(1, 50), 120));
    showUser();
    await screen.findByRole('link', { name: 'Acme 50' });
    expect(screen.getAllByRole('row')).toHaveLength(51);
    expect(screen.getByText('Showing 50 of 120.', { exact: false })).toBeTruthy();

    mocks.listUserShares.mockResolvedValueOnce(page(range(51, 100), 120));
    fireEvent.click(more());
    await screen.findByRole('link', { name: 'Acme 100' });
    expect(mocks.listUserShares).toHaveBeenLastCalledWith(USER_ID, { offset: 50, limit: 50 }, expect.any(AbortSignal));
    // Добавились, а не заменили прежние.
    expect(screen.getByRole('link', { name: 'Acme 1' })).toBeTruthy();
    expect(screen.getAllByRole('row')).toHaveLength(101);
    expect(screen.getByText('Showing 100 of 120.', { exact: false })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Acme 51' }));

    // Последняя порция начинается с записи в корзине: фокус — на первую ссылку порции.
    mocks.listUserShares.mockResolvedValueOnce(page([userShare(101, { record_deleted: true }), ...range(102, 120)], 120));
    fireEvent.click(more());
    await screen.findByRole('link', { name: 'Acme 120' });
    expect(mocks.listUserShares).toHaveBeenLastCalledWith(USER_ID, { offset: 100, limit: 50 }, expect.any(AbortSignal));
    expect(screen.getAllByRole('row')).toHaveLength(121);
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    expect(screen.queryByText(/Showing/)).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Acme 102' }));
  });

  it('moves focus to Show more, then to the heading, when a new portion has no links', async () => {
    /** Записи в корзине, открытые пользователю самому: в их строках ссылок нет. */
    const binned = (from: number, to: number) => range(from, to).map((s) => ({ ...s, record_deleted: true }));
    mocks.listUserShares.mockResolvedValueOnce(page(range(1, 50), 110));
    showUser();
    await screen.findByRole('link', { name: 'Acme 50' });
    mocks.listUserShares.mockResolvedValueOnce(page(binned(51, 100), 110));
    fireEvent.click(more());
    await screen.findByText('Showing 100 of 110.', { exact: false });
    expect(document.activeElement).toBe(more());
    mocks.listUserShares.mockResolvedValueOnce(page(binned(101, 110), 110));
    fireEvent.click(more());
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(111));
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Shared records' }));
  });

  it('blocks the button while the request is under way and ignores a held key', async () => {
    mocks.listUserShares.mockResolvedValueOnce(page(range(1, 50), 60));
    showUser();
    await screen.findByRole('link', { name: 'Acme 50' });
    const button = more();
    /** `fireEvent` возвращает `false`, если обработчик отменил действие клавиши по умолчанию. */
    expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(button, { key: ' ', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(button, { key: 'Enter', repeat: false })).toBe(true);

    const answer = deferred<SharesPage<UserShare>>();
    mocks.listUserShares.mockReturnValueOnce(answer.promise);
    fireEvent.click(button);
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(button.textContent).toBe('Loading…');
    fireEvent.click(button);
    expect(mocks.listUserShares).toHaveBeenCalledTimes(2);
    await act(async () => answer.resolve(page(range(51, 60), 60)));
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(61));
    expect(mocks.listUserShares).toHaveBeenCalledTimes(2);
  });

  it('shows an error of Show more and keeps the rows and the button', async () => {
    mocks.listUserShares.mockResolvedValueOnce(page(range(1, 50), 60));
    showUser();
    await screen.findByRole('link', { name: 'Acme 50' });
    mocks.listUserShares.mockRejectedValueOnce(new Error('Server is down'));
    fireEvent.click(more());
    expect((await screen.findByRole('alert')).textContent).toBe('Server is down');
    expect(screen.getAllByRole('row')).toHaveLength(51);
    expect(more().hasAttribute('disabled')).toBe(false);
    expect(screen.getByText('Showing 50 of 60.', { exact: false })).toBeTruthy();
  });

  it('cancels a pending Show more on unmount', async () => {
    mocks.listUserShares.mockResolvedValueOnce(page(range(1, 50), 60));
    const view = showUser();
    await screen.findByRole('link', { name: 'Acme 50' });
    mocks.listUserShares.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(more());
    const signal = mocks.listUserShares.mock.calls[1]![2] as AbortSignal;
    expect(signal.aborted).toBe(false);
    view.unmount();
    expect(signal.aborted).toBe(true);
  });
});

describe('SharedRecords: sections', () => {
  it('are found by role, named by their headings', async () => {
    mocks.listUserShares.mockResolvedValue(page([userShare(1)]));
    const user = showUser();
    const region = await screen.findByRole('region', { name: 'Shared records' });
    expect(region.classList.contains('user-shares')).toBe(true);
    user.unmount();

    mocks.listObjectShares.mockResolvedValue(page([]));
    showObject();
    const manual = await screen.findByRole('region', { name: 'Manual sharing' });
    expect(manual.classList.contains('object-shares')).toBe(true);
  });
});

describe('SharedRecords: Show more at a shifted page boundary', () => {
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => userShare(from + i));
  const more = () => screen.getByRole('button', { name: 'Show more' });
  const bodyRows = () =>
    screen.getAllByRole<HTMLTableRowElement>('row').filter((r) => r.parentElement?.tagName === 'TBODY');

  it('keeps the other recipient of the record that ends the previous page (object view)', async () => {
    const first = Array.from({ length: 50 }, (_, i) => objectShare(i + 1, { kind: 'user', ...EVE }));
    mocks.listObjectShares.mockResolvedValueOnce(page(first, 53));
    showObject();
    await screen.findByText('Showing 50 of 53.', { exact: false });
    // Строку вставили раньше: страница начинается с повтора последней показанной строки.
    mocks.listObjectShares.mockResolvedValueOnce(
      page(
        [
          objectShare(50, { kind: 'user', ...EVE }),
          objectShare(50, { kind: 'role', ...SALES }),
          objectShare(51, { kind: 'user', ...EVE }),
        ],
        53,
      ),
    );
    fireEvent.click(more());
    await waitFor(() => expect(bodyRows()).toHaveLength(52));
    expect(bodyRows().map((r) => r.cells[1]!.textContent).slice(48)).toEqual(['Eve', 'Eve', 'Sales Role', 'Eve']);
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    expect(document.activeElement?.closest('tr')).toBe(bodyRows()[50]);
  });

  it('keeps the record shared both directly and through a role at the boundary (user view)', async () => {
    mocks.listUserShares.mockResolvedValueOnce(page([...range(1, 49), userShare(50)], 53));
    showUser();
    await screen.findByText('Showing 50 of 53.', { exact: false });
    mocks.listUserShares.mockResolvedValueOnce(page([userShare(50), userShare(50, {}, SALES), userShare(51)], 53));
    fireEvent.click(more());
    await waitFor(() => expect(bodyRows()).toHaveLength(52));
    expect(bodyRows().map((r) => r.cells[3]!.textContent).slice(48)).toEqual(['Directly', 'Directly', 'Sales Role', 'Directly']);
  });

  it('counts and requests by the rows received and shows and focuses by the rows shown', async () => {
    mocks.listUserShares.mockResolvedValueOnce(page(range(1, 50), 150));
    showUser();
    await screen.findByRole('link', { name: 'Acme 50' });
    // Вторая страница: повтор Acme 50 и 49 новых — получено 50, показано 99.
    mocks.listUserShares.mockResolvedValueOnce(page([userShare(50), ...range(51, 99)], 150));
    fireEvent.click(more());
    await screen.findByText('Showing 99 of 150.', { exact: false });
    expect(screen.getAllByRole('row')).toHaveLength(100);
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Acme 51' }));

    mocks.listUserShares.mockResolvedValueOnce(page(range(100, 149), 150));
    fireEvent.click(more());
    await screen.findByRole('link', { name: 'Acme 149' });
    expect(mocks.listUserShares).toHaveBeenLastCalledWith(USER_ID, { offset: 100, limit: 50 }, expect.any(AbortSignal));
    expect(screen.getAllByRole('row')).toHaveLength(150);
    // Фокус — на первой строке третьей порции, а не на второй.
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Acme 100' }));
    expect(screen.queryByText(/Showing/)).toBeNull();
  });
});

describe('SharedRecords: Show more while the view changes', () => {
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => userShare(from + i));
  const more = () => screen.getByRole('button', { name: 'Show more' });

  it('does not mix the late answer of the previous user into the next one', async () => {
    mocks.listUserShares.mockResolvedValueOnce(page(range(1, 50), 60));
    const view = showUser();
    await screen.findByText('Showing 50 of 60.', { exact: false });
    const late = deferred<SharesPage<UserShare>>();
    mocks.listUserShares.mockReturnValueOnce(late.promise);
    fireEvent.click(more());
    const oldSignal = mocks.listUserShares.mock.calls[1]![2] as AbortSignal;
    mocks.listUserShares.mockResolvedValueOnce(page(range(101, 150), 70));
    view.rerender(
      <MemoryRouter>
        <SharedRecords panel="user" userId={EVE.id} />
      </MemoryRouter>,
    );
    expect(oldSignal.aborted).toBe(true);
    await screen.findByText('Showing 50 of 70.', { exact: false });
    await act(async () => late.resolve(page([userShare(51)], 60)));
    expect(screen.queryByRole('link', { name: 'Acme 51' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Acme 1' })).toBeNull();
    // Кнопка нового пользователя не осталась в «Loading…» и просит свою страницу со своим Id.
    const button = more();
    expect(button.hasAttribute('disabled')).toBe(false);
    expect(button.textContent).toBe('Show more');
    mocks.listUserShares.mockResolvedValueOnce(page([userShare(151)], 70));
    fireEvent.click(button);
    await screen.findByRole('link', { name: 'Acme 151' });
    expect(mocks.listUserShares).toHaveBeenLastCalledWith(EVE.id, { offset: 50, limit: 50 }, expect.any(AbortSignal));
  });

  it('does the same when the object changes', async () => {
    const items = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => objectShare(from + i, { kind: 'user', ...EVE }));
    mocks.listObjectShares.mockResolvedValueOnce(page(items(1, 50), 60));
    const view = showObject('private', 'item', 'Item');
    await screen.findByText('Showing 50 of 60.', { exact: false });
    const late = deferred<SharesPage<ObjectShare>>();
    mocks.listObjectShares.mockReturnValueOnce(late.promise);
    fireEvent.click(more());
    mocks.listObjectShares.mockResolvedValueOnce(page(items(201, 250), 70));
    view.rerender(
      <MemoryRouter>
        <SharedRecords panel="object" object="invoice" objectLabel="Invoice" sharing="private" />
      </MemoryRouter>,
    );
    await screen.findByText('Showing 50 of 70.', { exact: false });
    await act(async () => late.resolve(page([objectShare(51, { kind: 'user', ...EVE })], 60)));
    expect(screen.queryByRole('link', { name: 'Item 51' })).toBeNull();
    expect(more().hasAttribute('disabled')).toBe(false);
    mocks.listObjectShares.mockResolvedValueOnce(page([objectShare(251, { kind: 'user', ...EVE })], 70));
    fireEvent.click(more());
    await screen.findByRole('link', { name: 'Item 251' });
    expect(mocks.listObjectShares).toHaveBeenLastCalledWith('invoice', { offset: 50, limit: 50 }, expect.any(AbortSignal));
  });
});

describe('SharedRecords: Show more after an error', () => {
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => userShare(from + i));
  const more = () => screen.getByRole('button', { name: 'Show more' });

  it('can be repeated and the error goes away', async () => {
    mocks.listUserShares.mockResolvedValueOnce(page(range(1, 50), 51));
    showUser();
    await screen.findByText('Showing 50 of 51.', { exact: false });
    mocks.listUserShares.mockRejectedValueOnce(new Error('Server is down'));
    fireEvent.click(more());
    await screen.findByRole('alert');
    mocks.listUserShares.mockResolvedValueOnce(page([userShare(51)], 51));
    fireEvent.click(more());
    await screen.findByRole('link', { name: 'Acme 51' });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mocks.listUserShares).toHaveBeenCalledTimes(3);
    expect(mocks.listUserShares).toHaveBeenLastCalledWith(USER_ID, { offset: 50, limit: 50 }, expect.any(AbortSignal));
  });

  it('gives focus back to Show more when it was lost during the request, and only then', async () => {
    mocks.listUserShares.mockResolvedValueOnce(page(range(1, 50), 60));
    showUser();
    await screen.findByText('Showing 50 of 60.', { exact: false });
    const button = more();
    button.focus();
    const failure = deferred<SharesPage<UserShare>>();
    mocks.listUserShares.mockReturnValueOnce(failure.promise.then(() => Promise.reject(new Error('Server is down'))));
    fireEvent.click(button);
    // Заблокированная кнопка фокус теряет: он уходит на `body`.
    const gone = document.createElement('input');
    document.body.append(gone);
    gone.focus();
    gone.remove();
    expect(document.activeElement).toBe(document.body);
    await act(async () => failure.resolve(page([])));
    await screen.findByRole('alert');
    expect(document.activeElement).toBe(more());

    // Пользователь ушёл в другое место, пока шёл запрос, — фокус остаётся там.
    const outside = document.createElement('input');
    document.body.append(outside);
    const second = deferred<SharesPage<UserShare>>();
    mocks.listUserShares.mockReturnValueOnce(second.promise.then(() => Promise.reject(new Error('Still down'))));
    fireEvent.click(more());
    outside.focus();
    await act(async () => second.resolve(page([])));
    await screen.findByText('Still down');
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });
});

describe('SharedRecords: focus after Show more', () => {
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => userShare(from + i));
  const more = () => screen.getByRole('button', { name: 'Show more' });

  it('moves from Show more or from nowhere, but not from where the user went meanwhile', async () => {
    mocks.listUserShares.mockResolvedValueOnce(page(range(1, 50), 200));
    showUser();
    await screen.findByText('Showing 50 of 200.', { exact: false });

    // Фокус остался на нажатой кнопке — переходит на первую строку порции.
    more().focus();
    mocks.listUserShares.mockResolvedValueOnce(page(range(51, 100), 200));
    fireEvent.click(more());
    await screen.findByRole('link', { name: 'Acme 100' });
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Acme 51' }));

    // Пока шёл запрос, пользователь ушёл в другое место — фокус там и остаётся.
    const outside = document.createElement('input');
    document.body.append(outside);
    const answer = deferred<SharesPage<UserShare>>();
    mocks.listUserShares.mockReturnValueOnce(answer.promise);
    fireEvent.click(more());
    outside.focus();
    await act(async () => answer.resolve(page(range(101, 150), 200)));
    await screen.findByRole('link', { name: 'Acme 150' });
    expect(document.activeElement).toBe(outside);

    // Ушёл на ссылку таблицы — то же самое.
    const link = screen.getByRole('link', { name: 'Acme 3' });
    const next = deferred<SharesPage<UserShare>>();
    mocks.listUserShares.mockReturnValueOnce(next.promise);
    fireEvent.click(more());
    link.focus();
    await act(async () => next.resolve(page(range(151, 200), 200)));
    await screen.findByRole('link', { name: 'Acme 200' });
    expect(document.activeElement).toBe(link);
    outside.remove();
  });

  it('does not let a held Enter open the first link of the new portion', async () => {
    mocks.listUserShares.mockResolvedValueOnce(page(range(1, 50), 60));
    showUser();
    await screen.findByText('Showing 50 of 60.', { exact: false });
    mocks.listUserShares.mockResolvedValueOnce(page(range(51, 60), 60));
    fireEvent.click(more());
    const link = await screen.findByRole('link', { name: 'Acme 51' });
    expect(fireEvent.keyDown(link, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(link, { key: 'Enter', repeat: false })).toBe(true);
  });
});

describe('SharedRecords: a list that changes while it is read', () => {
  const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => userShare(from + i));
  const hint = 'The list has changed since it was opened: reload the page to see all of it.';

  it('says so when the total differs between pages, and not otherwise', async () => {
    mocks.listUserShares.mockResolvedValueOnce(page(range(1, 50), 120));
    const view = showUser();
    await screen.findByText('Showing 50 of 120.', { exact: false });
    expect(screen.queryByText(hint)).toBeNull();

    // Тот же `total` — подсказки нет.
    mocks.listUserShares.mockResolvedValueOnce(page(range(51, 100), 120));
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await screen.findByText('Showing 100 of 120.', { exact: false });
    expect(screen.queryByText(hint)).toBeNull();

    // Другой `total` — подсказка, и она остаётся и после следующей страницы с прежним числом.
    mocks.listUserShares.mockResolvedValueOnce(page(range(101, 150), 230));
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await screen.findByText(hint);
    expect(screen.getByText(hint).classList.contains('hint')).toBe(true);
    mocks.listUserShares.mockResolvedValueOnce(page(range(151, 200), 230));
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await screen.findByText('Showing 200 of 230.', { exact: false });
    expect(screen.getByText(hint)).toBeTruthy();

    // Другой пользователь — обзор открыт заново, подсказки нет.
    mocks.listUserShares.mockResolvedValueOnce(page(range(1, 3), 3));
    view.rerender(
      <MemoryRouter>
        <SharedRecords panel="user" userId={EVE.id} />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: 'Acme 3' });
    expect(screen.queryByText(hint)).toBeNull();
  });
});
