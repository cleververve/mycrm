// @vitest-environment jsdom
// Доска списка целиком: страница, запросы к серверу (он подменён) и настоящий компонент доски.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ApiError, type Board, type FieldMeta, type ListQuery, type ListView, type ObjectDescribe, type RecordData } from '../api';
import { NO_FILTER } from '../lib/filters';
import { installDomStubs, restoreDomStubs } from '../test/dom';
import { RecordList } from './RecordList';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(), listViews: vi.fn(), listRecords: vi.fn(), names: vi.fn(), countColumns: vi.fn(), listColumn: vi.fn(), updateRecord: vi.fn(), replaceView: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const ME = { id: 'u1', name: 'Ann', username: 'ann', is_admin: true };
const OBJECTS = [{ name: 'app_user', label: 'User' }];
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: ME, reload: () => {} }) }));

const field = (name: string, label: string, type: string, extra: object = {}) =>
  ({ name, label, type, required: false, read_only: false, system: false, references: null, controlling_field: null, dependencies: null, picklist_values: null, ...extra }) as unknown as FieldMeta;
const picklist = (...names: string[]) => names.map((value) => ({ value, label: value, active: true, default: false }));
const TASK = {
  name: 'task', label: 'Task', closing: { flag: 'is_closed', date: 'completed_at' }, child_relationships: [],
  permissions: { read: true, create: true, edit: true, delete: true, view_all: false, modify_all: false },
  fields: [
    field('id', 'Id', 'id', { system: true, read_only: true }), field('name', 'Subject', 'text', { required: true }),
    field('status', 'Status', 'picklist', { required: true, picklist_values: picklist('Open', 'Doing', 'Done') }),
    field('priority', 'Priority', 'picklist', { picklist_values: picklist('High', 'Low') }),
    field('number', 'Number', 'text', { read_only: true }), field('due_date', 'Due Date', 'date'),
    field('owner_id', 'Assigned To', 'lookup', { required: true, references: 'app_user' }),
  ],
} as unknown as ObjectDescribe;

const card = (id: string, status: string, extra: object = {}): RecordData =>
  ({ id, name: `Task ${id}`, number: `T-00000${id}`, status, priority: 'High', due_date: '2020-01-02', owner_id: 'u2', is_closed: status === 'Done', _access: { read: true, edit: true, delete: true }, ...extra }) as RecordData;
const BOARD: Board = { column: 'status', lane: null, fields: ['number', 'priority', 'due_date', 'owner_id'], closed_days: 14 };
const view = (board: Board | null): ListView => ({ id: 'v1', label: 'Work', shared: true, default: true, editable: true, filter: NO_FILTER, sort: '-due_date', columns: null, filter_mode: 'row', board });

let server: RecordData[];
let older = 0;

beforeEach(() => {
  installDomStubs();
  // jsdom окон не показывает.
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  older = 0;
  server = [card('1', 'Open'), card('2', 'Open', { owner_id: 'u1', _access: { read: true, edit: false, delete: false } }), card('3', 'Doing', { priority: 'Low', owner_id: 'u3' }),
    ...Array.from({ length: 60 }, (_, i) => card(`d${i}`, 'Done'))];
  const grouped = (by: string) => [...new Set(server.map((c) => c[by] as string))].map((value) => ({ value, total: server.filter((c) => c[by] === value).length }));
  mocks.describe.mockImplementation(async (name: string) => (name === 'task' ? TASK : { ...TASK, name, fields: [] }));
  mocks.listViews.mockResolvedValue([view(BOARD)]);
  mocks.listRecords.mockResolvedValue({ records: [], total: 0, limit: 50, offset: 0 });
  mocks.names.mockImplementation(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { name: { u1: 'Ann', u2: 'Zoe', u3: 'Bob' }[id] ?? id, object: 'app_user' }])));
  mocks.countColumns.mockImplementation(async (_object: string, board: Board) => ({
    columns: grouped('status').map((c) => ({ ...c, older: c.value === 'Done' ? older : 0 })), ...(board.lane ? { lanes: grouped(board.lane) } : {}),
  }));
  mocks.listColumn.mockImplementation(async (_object: string, column: { value: string }, _days: number, { limit = 50, offset = 0 }: ListQuery) => {
    const all = server.filter((c) => c.status === column.value);
    return { records: all.slice(offset, offset + limit), total: all.length, limit, offset };
  });
  mocks.updateRecord.mockImplementation(async (_object: string, id: string, { _seen: _, ...body }: Record<string, unknown>) => {
    server = server.map((c) => (c.id === id ? { ...c, ...body } : c));
    return server.find((c) => c.id === id)!;
  });
});
afterEach(() => {
  cleanup();
  restoreDomStubs();
  vi.resetAllMocks();
});

const QUOTE = {
  ...TASK, name: 'quote', label: 'Quote', closing: null,
  fields: TASK.fields.map((f) => (f.name === 'status' ? { ...f, picklist_values: [...picklist('Open', 'Doing'), { value: 'Done', label: 'Done', active: true, default: false, accepted: true }] } : f)),
} as unknown as ObjectDescribe;

const show = async (address = '/o/task') => {
  const router = createMemoryRouter([{ path: '/o/:object', element: <RecordList /> }, { path: '*', element: <p>Elsewhere</p> }], { initialEntries: [address] });
  render(<RouterProvider router={router} />);
  return router;
};
const opened = async () => {
  const router = await show();
  await screen.findByText('Task 1');
  return router;
};
const item = (name: string) => screen.getByText(name).closest<HTMLElement>('[role="listitem"]')!;
const cellOf = (name: string) => item(name).closest<HTMLElement>('.dg-kanbanCell')!;
const header = (label: string) => [...document.querySelectorAll<HTMLElement>('.dg-kanbanColumnHeader')].find((h) => h.textContent?.startsWith(label))!;
const laneNames = () => [...document.querySelectorAll<HTMLElement>('.dg-kanbanLaneHeader')].map((h) => h.textContent);
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const choose = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = async (name: string, ...keys: string[]) => {
  act(() => item(name).focus());
  for (const key of keys) await act(async () => void fireEvent.keyDown(item(name), { key }));
};

it('показывает представление доской: колонки с числами сервера, карточки с номером, сроком и владельцем', async () => {
  older = 12;
  await opened();
  expect(mocks.listRecords).not.toHaveBeenCalled();
  expect(mocks.countColumns).toHaveBeenCalledWith('task', { column: 'status', lane: null, closed_days: 14 }, { view: 'v1', sort: '-due_date', q: '', filter: NO_FILTER, include: [] }, expect.anything());
  expect(header('Done').textContent).toContain('50 of 60');
  const text = item('Task 1').textContent;
  expect(text).toContain('T-000001');
  expect(text).toContain('Assigned ToZoe');
  expect(text).toMatch(/Due Date.*\(overdue\)/);
  expect(within(item('Task 1')).getByRole('img', { name: 'Priority: High' })).toBeTruthy();
  expect(item('Task d0').textContent).not.toContain('overdue');
  expect(screen.getByText('12 records completed more than 14 days ago are hidden.')).toBeTruthy();
  expect(screen.queryByText('Modified')).toBeNull();
});

it('перенос сохраняет одно поле и то, каким его видели; чужую карточку не взять', async () => {
  await opened();
  await press('Task 1', ' ', 'ArrowRight', 'Enter');
  expect(mocks.updateRecord).toHaveBeenCalledExactlyOnceWith('task', '1', { status: 'Doing', _seen: { status: 'Open' } });
  await waitFor(() => expect(cellOf('Task 1')).toBe(cellOf('Task 3')));
  expect(header('Open').textContent).toContain('1');
  expect(header('Doing').textContent).toContain('2');
  expect(item('Task 2').className).toContain('dg-kanbanCard--locked');
  expect(within(item('Task 2')).queryByRole('button')).toBeNull();
});

it('отказ: карточка возвращается, причина — над доской; запись уже поменяли — доска перечитывается', async () => {
  await opened();
  mocks.updateRecord.mockRejectedValueOnce(new ApiError(400, 'validation_failed', 'Fill in the result first', null));
  await press('Task 1', ' ', 'ArrowRight', 'Enter');
  expect((await screen.findByRole('alert')).textContent).toBe('Fill in the result first');
  expect(cellOf('Task 1')).toBe(cellOf('Task 2'));
  expect(mocks.countColumns).toHaveBeenCalledTimes(1);
  server = server.map((c) => (c.id === '1' ? { ...c, status: 'Done' } : c));
  mocks.updateRecord.mockRejectedValueOnce(new ApiError(409, 'record_changed', 'Someone has changed it', 'status'));
  await press('Task 1', ' ', 'ArrowRight', 'Enter');
  await waitFor(() => expect(cellOf('Task 1')).toBe(cellOf('Task d0')));
  // Перечитывание не стирает причину: иначе карточка прыгнула бы без объяснения.
  expect(screen.getByRole('alert').textContent).toContain('Someone has changed it');
  click('Refresh');
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

it('флоу до сохранения заняты: карточка возвращается, ничего не записано, доска не перечитывается', async () => {
  await opened();
  const text = 'too many saves are waiting for flows: try again in a few seconds';
  mocks.updateRecord.mockRejectedValueOnce(new ApiError(503, 'flows_busy', text, null));
  await press('Task 1', ' ', 'ArrowRight', 'Enter');
  expect((await screen.findByRole('alert')).textContent).toBe(text);
  expect(cellOf('Task 1')).toBe(cellOf('Task 2'));
  expect(mocks.countColumns).toHaveBeenCalledTimes(1);
});

it('дорожки людей: сначала моя, перенос меняет владельца, меню «Move to…» — оба поля сразу', async () => {
  const router = await opened();
  choose('Lanes', 'owner_id');
  await waitFor(() => expect(laneNames()).toHaveLength(3));
  expect(laneNames().map((t) => t?.replace(/^▾|\d.*$/g, ''))).toEqual(['Ann (me)', 'Bob', 'Zoe']);
  expect(screen.getByText('Modified')).toBeTruthy();
  // Владелец уже назван дорожкой.
  expect(item('Task 1').textContent).not.toContain('Assigned To');
  expect(JSON.parse(new URLSearchParams(router.state.location.search).get('board')!)).toMatchObject({ lane: 'owner_id' });
  await press('Task 1', ' ', 'ArrowUp', 'Enter');
  expect(mocks.updateRecord).toHaveBeenLastCalledWith('task', '1', { owner_id: 'u3', _seen: { owner_id: 'u2' } });

  click('Move “Task 1” to…');
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Move' }).disabled).toBe(true);
  fireEvent.change(within(dialog).getByLabelText('Status'), { target: { value: 'value:Done' } });
  fireEvent.change(within(dialog).getByLabelText('Assigned To'), { target: { value: 'value:u1' } });
  await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: 'Move' })));
  expect(mocks.updateRecord).toHaveBeenLastCalledWith('task', '1', { status: 'Done', owner_id: 'u1', _seen: { status: 'Open', owner_id: 'u3' } });
  expect(screen.queryByRole('dialog')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(item('Task 1')));
});

it('дорожку человека без записей добавляют поиском; она живёт до ухода со страницы и настройки доски не меняет', async () => {
  mocks.listRecords.mockImplementation(async (object: string, { q, filter }: ListQuery) => {
    expect([object, filter]).toEqual(['app_user', { conditions: [{ field: 'is_active', op: 'eq', value: true }] }]);
    const records = [{ id: 'u4', name: 'Carol' }, { id: 'u2', name: 'Zoe' }].filter((p) => p.name.toLowerCase().includes((q ?? '').toLowerCase()));
    return { records, total: records.length, limit: 8, offset: 0 };
  });
  const router = await opened();
  // Дорожек людей нет — и добавлять некуда.
  expect(screen.queryByRole('button', { name: /Add a person/ })).toBeNull();
  choose('Lanes', 'priority');
  expect(screen.queryByRole('button', { name: /Add a person/ })).toBeNull();
  choose('Lanes', 'owner_id');
  await waitFor(() => expect(laneNames()).toHaveLength(3));
  const address = router.state.location.search;
  const add = async (text: string) => {
    const button = screen.getByRole('button', { name: 'Add a person’s lane…' });
    fireEvent.click(button);
    const input = screen.getByRole('combobox', { name: 'Whose lane to add' });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: text } });
    await screen.findByRole('option', { name: new RegExp(text, 'i') });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByRole('combobox', { name: 'Whose lane to add' })).toBeNull();
    expect(document.activeElement).toBe(button);
  };
  await add('zoe');
  expect(screen.getByText('Zoe already has a lane.').getAttribute('role')).toBe('status');
  expect(laneNames()).toHaveLength(3);
  await add('car');
  expect(screen.getByText('Carol has a lane now. It stays until you leave this page.').getAttribute('role')).toBe('status');
  const names = () => laneNames().map((text) => text?.replace(/^▾|\d.*$/g, ''));
  expect(names()).toEqual(['Ann (me)', 'Carol', 'Bob', 'Zoe']);
  expect(router.state.location.search).toBe(address);

  // С клавиатуры: вверх от Zoe — Bob, за ним Carol.
  await press('Task 1', ' ', 'ArrowUp', 'ArrowUp', 'Enter');
  expect(mocks.updateRecord).toHaveBeenLastCalledWith('task', '1', { owner_id: 'u4', _seen: { owner_id: 'u2' } });
  await waitFor(() => expect(item('Task 1').textContent).not.toContain('Assigned To'));
  // И из меню, другую карточку.
  click('Move “Task 3” to…');
  const dialog = screen.getByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Assigned To'), { target: { value: 'value:u4' } });
  await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name: 'Move' })));
  expect(mocks.updateRecord).toHaveBeenLastCalledWith('task', '3', { owner_id: 'u4', _seen: { owner_id: 'u3' } });
  // Обе карточки у неё, у Bob больше нет; после пересчёта и другой колонки дорожка на месте.
  await waitFor(() => expect(names()).toEqual(['Ann (me)', 'Carol', 'Zoe']));
  click('Refresh');
  choose('Columns', 'priority');
  await waitFor(() => expect(names()).toEqual(['Ann (me)', 'Carol', 'Zoe']));

  // Escape закрывает поиск и возвращает фокус.
  const button = screen.getByRole('button', { name: 'Add a person’s lane…' });
  fireEvent.click(button);
  const input = screen.getByRole('combobox', { name: 'Whose lane to add' });
  fireEvent.keyDown(input, { key: 'Escape' });
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.queryByRole('combobox', { name: 'Whose lane to add' })).toBeNull();
  expect(document.activeElement).toBe(button);
});

it('добавленная дорожка переживает другое представление и вид таблицей, а другой список — нет; об отборе по людям сказано', async () => {
  mocks.listRecords.mockResolvedValue({ records: [{ id: 'u4', name: 'Carol' }], total: 1, limit: 8, offset: 0 });
  const people = view({ ...BOARD, lane: 'owner_id' });
  const others = { ...people, id: 'v2', label: 'Others', default: false, filter: { conditions: [{ field: 'owner_id', op: 'neq' as const, value: 'u3' }] } };
  mocks.listViews.mockResolvedValue([people, others]);
  const router = await opened();
  const add = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Add a person’s lane…' }));
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Carol' }));
  };
  await add();
  expect(screen.getByText('Carol has a lane now. It stays until you leave this page.')).toBeTruthy();
  const go = async (to: string) => {
    await act(async () => void (await router.navigate(to)));
    await screen.findByText('Task 1');
    return laneNames().some((text) => text?.includes('Carol'));
  };
  expect(await go('/o/task?view=v2')).toBe(true);
  // Условие на поле дорожек — из представления.
  await add();
  expect(screen.getByText(/^Carol already has a lane\. This list is filtered by Assigned To: /)).toBeTruthy();
  click('List settings');
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Table' }));
  await waitFor(() => expect(laneNames()).toHaveLength(0));
  expect(await go('/o/task?view=v1')).toBe(true);
  await act(async () => void (await router.navigate('/o/account')));
  expect(await go('/o/task')).toBe(false);
});

it('дорожку не добавить тому, кто не вправе менять владельца; пустая добавленная пропадает вместе со страницей', async () => {
  mocks.listRecords.mockResolvedValue({ records: [{ id: 'u4', name: 'Carol' }], total: 1, limit: 8, offset: 0 });
  mocks.listViews.mockResolvedValue([view({ ...BOARD, lane: 'owner_id' })]);
  await opened();
  fireEvent.click(screen.getByRole('button', { name: 'Add a person’s lane…' }));
  fireEvent.mouseDown(await screen.findByRole('option', { name: 'Carol' }));
  await waitFor(() => expect(laneNames()).toHaveLength(4));
  cleanup();
  await opened();
  expect(laneNames()).toHaveLength(3);
  cleanup();
  const fields = TASK.fields.map((f) => (f.name === 'owner_id' ? { ...f, read_only: true } : f));
  mocks.describe.mockImplementation(async (name: string) => (name === 'task' ? { ...TASK, fields } : { ...TASK, name, fields: [] }));
  await opened();
  await waitFor(() => expect(laneNames()).toHaveLength(3));
  expect(screen.queryByRole('button', { name: /Add a person/ })).toBeNull();
});

it('запись отдана и больше не видна: карточка уходит с доски с пояснением', async () => {
  await opened();
  mocks.updateRecord.mockResolvedValueOnce(card('1', 'Doing', { _access: { read: false, edit: false, delete: false } }));
  await press('Task 1', ' ', 'ArrowRight', 'Enter');
  expect(await screen.findByText(/no longer have access/)).toBeTruthy();
  expect(screen.queryByText('Task 1')).toBeNull();
});

it('догружает колонку, поиск и срок уходят в запрос, порядок — в адрес', async () => {
  const router = await opened();
  await act(async () => click(/load more/i));
  await screen.findByText('Task d55');
  expect(mocks.listColumn).toHaveBeenLastCalledWith('task', { field: 'status', value: 'Done' }, 14, expect.objectContaining({ offset: 50, access: true }), expect.anything());
  fireEvent.change(screen.getByLabelText('Search by name'), { target: { value: 'x' } });
  await waitFor(() => expect(mocks.countColumns).toHaveBeenLastCalledWith('task', expect.anything(), expect.objectContaining({ q: 'x' }), expect.anything()));
  choose('Completed', '');
  await waitFor(() => expect(mocks.countColumns).toHaveBeenLastCalledWith('task', expect.objectContaining({ closed_days: null }), expect.objectContaining({ q: 'x' }), expect.anything()));
  click('List settings');
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Table' }));
  await waitFor(() => expect(mocks.listRecords).toHaveBeenCalled());
  expect(new URLSearchParams(router.state.location.search).get('board')).toBe('off');
  expect(screen.getByLabelText<HTMLInputElement>('Search by name').value).toBe('x');
});

it('поля карточки выбирают на доске и сохраняют в представлении', async () => {
  await opened();
  click('Card fields (4)');
  fireEvent.click(screen.getByLabelText('Due Date'));
  await waitFor(() => expect(item('Task 1').textContent).not.toContain('Due Date'));
  mocks.replaceView.mockImplementation(async (_object: string, id: string, body: object) => ({ ...view(null), id, ...body }));
  mocks.listViews.mockResolvedValue([view({ ...BOARD, fields: ['number', 'priority', 'owner_id'] })]);
  await act(async () => click('Save'));
  expect(mocks.replaceView).toHaveBeenCalledWith('task', 'v1', expect.objectContaining({ board: { ...BOARD, fields: ['number', 'priority', 'owner_id'] } }));
  await waitFor(() => expect(screen.queryByText('Modified')).toBeNull());
});

it('условия ставят редактором, снимают плашкой', async () => {
  await opened();
  click('Filters');
  const editor = () => screen.getByRole('region', { name: 'Filter' });
  fireEvent.change(within(editor()).getByLabelText('Field'), { target: { value: 'number' } });
  fireEvent.change(within(editor()).getByLabelText('Operator'), { target: { value: 'not_empty' } });
  await waitFor(() => expect(mocks.countColumns).toHaveBeenLastCalledWith('task', expect.anything(), expect.objectContaining({ filter: expect.objectContaining({ conditions: [{ field: 'number', op: 'not_empty' }] }) }), expect.anything()));
  click(/^Remove filter/);
  await waitFor(() => expect(within(editor()).getByLabelText<HTMLSelectElement>('Field').value).toBe(''));
});

it('из таблицы доска открывается по статусу', async () => {
  mocks.listViews.mockResolvedValue([view(null)]);
  await show();
  fireEvent.click(await screen.findByRole('button', { name: 'List settings' }));
  expect(screen.getByRole('menuitemradio', { name: 'Table' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'Board' }));
  await screen.findByText('Task 1');
  expect(mocks.countColumns).toHaveBeenCalledWith('task', { column: 'status', lane: null, closed_days: 14 }, expect.anything(), expect.anything());
});

it('догрузка после переноса не пропускает записи', async () => {
  // В колонке 60, получено 50; перенесённая карточка у сервера встаёт в конец.
  await opened();
  mocks.updateRecord.mockImplementationOnce(async (_object: string, id: string) => {
    const moved = { ...server.find((c) => c.id === id)!, status: 'Done' };
    server = [...server.filter((c) => c.id !== id), moved];
    return moved;
  });
  click('Move “Task 1” to…');
  fireEvent.change(within(screen.getByRole('dialog')).getByLabelText('Status'), { target: { value: 'value:Done' } });
  await act(async () => click('Move'));
  await waitFor(() => expect(header('Done').textContent).toContain('51 of 61'));
  await act(async () => click(/load more/i));
  await waitFor(() => expect(header('Done').textContent).toContain('61 cards'));
  expect(screen.getByText('Task d50')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /load more/i })).toBeNull();
});

it('ушедшая карточка сдвигает догрузку назад', async () => {
  await opened();
  click('Move “Task d0” to…');
  fireEvent.change(within(screen.getByRole('dialog')).getByLabelText('Status'), { target: { value: 'value:Open' } });
  await act(async () => click('Move'));
  await waitFor(() => expect(header('Done').textContent).toContain('49 of 59'));
  await act(async () => click(/load more/i));
  await waitFor(() => expect(header('Done').textContent).toContain('59 cards'));
});

it('поздняя догрузка прежнего отбора на доску не попадает', async () => {
  await opened();
  let answer = (_: unknown) => {};
  mocks.listColumn.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  click(/load more/i);
  server = server.filter((c) => c.status !== 'Done').concat(card('new', 'Done'));
  fireEvent.change(screen.getByLabelText('Search by name'), { target: { value: 'x' } });
  await screen.findByText('Task new');
  await act(async () => answer({ records: [card('late', 'Done')], total: 60, limit: 50, offset: 50 }));
  expect(screen.queryByText('Task late')).toBeNull();
  expect(header('Done').textContent).toContain('1 card');
});

it('отказ во время загрузки остаётся на экране', async () => {
  await opened();
  let refuse = (_: Error) => {};
  mocks.updateRecord.mockImplementationOnce(() => new Promise((_, reject) => (refuse = reject)));
  await press('Task 1', ' ', 'ArrowRight', 'Enter');
  let go = () => {};
  mocks.countColumns.mockImplementationOnce(() => new Promise((resolve) => (go = () => resolve({ columns: [{ value: 'Open', total: 2, older: 0 }] }))));
  click('Refresh');
  await act(async () => refuse(new ApiError(400, 'validation_failed', 'Not now', null)));
  await act(async () => go());
  await waitFor(() => expect(screen.queryByText('Task d0')).toBeNull());
  expect(screen.getByRole('alert').textContent).toBe('Not now');
});

it('смена полей карточки не перечитывает доску', async () => {
  await opened();
  await act(async () => click(/load more/i));
  await screen.findByText('Task d55');
  click('Card fields (4)');
  fireEvent.click(screen.getByLabelText('Assigned To', { selector: 'input' }));
  await waitFor(() => expect(item('Task 1').textContent).not.toContain('Assigned To'));
  expect(mocks.countColumns).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Task d55')).toBeTruthy();
});

it('принять квоту — только после вопроса: фокус на Cancel, затем снова на карточке', async () => {
  mocks.describe.mockImplementation(async (name: string) => (name === 'quote' ? QUOTE : { ...TASK, name, fields: [] }));
  server = [card('1', 'Doing', { accepted_date: null, is_primary: true, valid_until: '2020-01-01' })];
  await show('/o/quote');
  await screen.findByText('Task 1');
  await press('Task 1', ' ', 'ArrowRight', 'Enter');
  const dialog = await screen.findByRole('dialog', { name: 'Accept the quote' });
  expect(dialog.textContent).toMatch(/valid until 1\/1\/2020 and has expired/);
  expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
  await act(async () => click('Cancel'));
  expect(mocks.updateRecord).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(item('Task 1')));
  await press('Task 1', ' ', 'ArrowRight', 'Enter');
  await act(async () => click('Accept'));
  expect(mocks.updateRecord).toHaveBeenCalledExactlyOnceWith('quote', '1', { status: 'Done', _seen: { status: 'Doing' } });
});

it('после «Accept» фокус не отбирают у того, что человек уже делает', async () => {
  mocks.describe.mockImplementation(async (name: string) => (name === 'quote' ? QUOTE : { ...TASK, name, fields: [] }));
  server = [card('1', 'Doing', { accepted_date: null, is_primary: true })];
  await show('/o/quote');
  await screen.findByText('Task 1');
  let answer = () => {};
  mocks.updateRecord.mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve(card('1', 'Done', { accepted_date: '2026-12-25', is_primary: true })))));
  await press('Task 1', ' ', 'ArrowRight', 'Enter');
  await act(async () => click('Accept'));
  const search = screen.getByLabelText('Search by name');
  act(() => search.focus());
  await act(async () => answer());
  await waitFor(() => expect(header('Done').textContent).toContain('1 card'));
  expect(document.activeElement).toBe(search);
});

it('карточку перенёс другой человек: догрузка ставит её на новое место и не крутится', async () => {
  await opened();
  server = [...server.filter((c) => c.id !== '1'), card('1', 'Done')];
  await act(async () => click(/load more/i));
  await waitFor(() => expect(cellOf('Task 1')).toBe(cellOf('Task d0')));
  expect(header('Open').textContent).toContain('1 card');
  expect(header('Done').textContent).toContain('61 cards');
  expect(screen.queryByRole('button', { name: /load more/i })).toBeNull();
});

it('перечитать не удалось: догрузка начинает заново, а не дописывает к прежнему отбору', async () => {
  await opened();
  mocks.countColumns.mockRejectedValueOnce(new Error('No connection'));
  click('Refresh');
  await screen.findByRole('alert');
  await act(async () => click(/load more/i));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(mocks.listColumn.mock.calls.every(([, , , query]) => query.offset === 0)).toBe(true);
});

it('«Move to…»: выбор дорожки закрыл выбранную колонку — видно и отправится прежняя', async () => {
  const dependent = { ...TASK, fields: TASK.fields.map((f) => (f.name === 'status' ? { ...f, controlling_field: 'priority', dependencies: { High: ['Open', 'Doing', 'Done'], Low: ['Open', 'Doing'] } } : f)) };
  mocks.describe.mockImplementation(async (name: string) => (name === 'task' ? dependent : { ...TASK, name, fields: [] }));
  mocks.listViews.mockResolvedValue([view({ ...BOARD, lane: 'priority' })]);
  await opened();
  click('Move “Task 1” to…');
  const dialog = within(screen.getByRole('dialog'));
  fireEvent.change(dialog.getByLabelText('Status'), { target: { value: 'value:Done' } });
  fireEvent.change(dialog.getByLabelText('Priority'), { target: { value: 'value:Low' } });
  expect(dialog.getByLabelText<HTMLSelectElement>('Status').value).toBe('value:Open');
  await act(async () => click('Move'));
  expect(mocks.updateRecord).toHaveBeenCalledExactlyOnceWith('task', '1', { priority: 'Low', _seen: { priority: 'High' } });
});

it('галочка — только у выполненной задачи', async () => {
  const typed = { ...TASK, fields: [...TASK.fields, field('type', 'Type', 'picklist', { picklist_values: picklist('Task', 'Call') })] };
  mocks.describe.mockImplementation(async (name: string) => (name === 'task' ? typed : { ...TASK, name, fields: [] }));
  mocks.listViews.mockResolvedValue([view({ ...BOARD, fields: ['type'] })]);
  server = [card('1', 'Open', { type: 'Task' }), card('2', 'Done', { type: 'Task' }), card('3', 'Done', { type: 'Call' })];
  await opened();
  const icon = (name: string, label: string) => within(item(name)).getByRole('img', { name: label }).firstElementChild!.className;
  expect(icon('Task 1', 'Type: Task')).toContain('activity-icon-todo');
  expect(icon('Task 2', 'Type: Task, completed')).toContain('activity-icon-task');
  expect(icon('Task 3', 'Type: Call, completed')).toContain('activity-icon-call');
});

it('дорожка «Other» называет значение поля на карточке: дорожки для него нет', async () => {
  mocks.listViews.mockResolvedValue([view({ ...BOARD, lane: 'owner_id' })]);
  mocks.countColumns.mockImplementation(async () => ({ columns: [{ value: 'Open', total: 2, older: 0 }], lanes: [{ value: 'u1', total: 1 }] }));
  await opened();
  expect(item('Task 1').textContent).toContain('Assigned ToZoe');
  expect(item('Task 2').textContent).not.toContain('Assigned To');
});

it('«назад» из карточки возвращает доску с прежним поиском', async () => {
  const router = await opened();
  fireEvent.change(screen.getByLabelText('Search by name'), { target: { value: 'Task 1' } });
  await waitFor(() => expect(router.state.location.search).toBe('?q=Task+1'));
  await act(() => router.navigate('/elsewhere'));
  mocks.countColumns.mockClear();
  await act(() => router.navigate(-1));
  await screen.findByText('Task 1');
  expect(screen.getByLabelText<HTMLInputElement>('Search by name').value).toBe('Task 1');
  expect(mocks.countColumns.mock.calls.map((call) => (call[2] as ListQuery).q)).toEqual(['Task 1']);
});

it('«назад» спрашивает доску сразу с прежним фильтром', async () => {
  const router = await opened();
  const filter = JSON.stringify({ conditions: [{ field: 'name', op: 'contains', value: 'Task' }] });
  await act(() => router.navigate(`/o/task?${new URLSearchParams({ q: 'Task 1', filter })}`));
  await act(() => router.navigate('/o/task'));
  await waitFor(() => expect(mocks.countColumns).toHaveBeenLastCalledWith('task', expect.anything(), expect.objectContaining({ q: '', filter: NO_FILTER }), expect.anything()));
  mocks.countColumns.mockClear();
  await act(() => router.navigate(-1));
  await act(() => new Promise((resolve) => setTimeout(resolve, 300)));
  expect(mocks.countColumns.mock.calls.map((call) => [(call[2] as ListQuery).q, (call[2] as ListQuery).filter?.conditions.length])).toEqual([['Task 1', 1]]);
});
