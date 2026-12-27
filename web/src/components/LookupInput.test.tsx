// @vitest-environment jsdom
// Поиск записи в поле-ссылке: без `exclude` запрос прежний, с `exclude` — с запасом строк, а
// исключённых среди подсказок нет (lib/lookup.ts). Сервер подменён на уровне модуля `../api`.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RecordData, RecordList } from '../api';
import { LookupInput } from './LookupInput';

const mocks = vi.hoisted(() => ({ listRecords: vi.fn() }));

// Только то, что поиск зовёт; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: { listRecords: mocks.listRecords },
}));

/** Пользователь, как его отдаёт `GET /api/records/app_user`; Id не совпадает с именем. */
const user = (n: number): RecordData => ({
  id: `0050000000000${String(n).padStart(2, '0')}AAA`,
  name: `User ${n}`,
  username: `user${n}`,
  created_date: '2026-12-01T10:00:00Z',
});
const list = (records: RecordData[]): RecordList => ({ records, total: 40, limit: records.length, offset: 0 });

function show(exclude?: readonly string[]) {
  render(
    <LookupInput
      id="search"
      object="app_user"
      value=""
      displayName={undefined}
      invalid={false}
      label="User"
      exclude={exclude}
      onChange={() => {}}
    />,
  );
}

/** Подсказки, когда ответ на открытие пришёл. */
async function suggestions(): Promise<string[]> {
  fireEvent.focus(screen.getByRole('combobox', { name: 'User' }));
  await waitFor(() => expect(screen.queryByText('Searching…')).toBeNull());
  return within(screen.getByRole('listbox'))
    .queryAllByRole('option')
    .map((o) => o.textContent ?? '');
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('LookupInput: text without a record', () => {
  const text = 'Choose a record from the list, or clear this field';
  it('says so, but not in the middle of a click', async () => {
    mocks.listRecords.mockResolvedValue(list([]));
    render(<LookupInput id="search" object="app_user" value="" displayName={undefined} invalid={false} onChange={() => {}} />);
    const input = screen.getByRole('combobox');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'Bob' } });
    // Уходят щелчком: сообщение сдвинуло бы кнопку, на которую нажали.
    fireEvent.pointerDown(document.body);
    fireEvent.blur(input);
    expect(screen.queryByText(text)).toBeNull();
    fireEvent.pointerUp(document.body);
    expect(await screen.findByText(text)).toBeTruthy();
    // Уходят клавишей — сразу.
    fireEvent.change(input, { target: { value: 'Bo' } });
    expect(screen.queryByText(text)).toBeNull();
    fireEvent.blur(input);
    expect(screen.getByText(text)).toBeTruthy();
    fireEvent.change(input, { target: { value: ' ' } });
    fireEvent.blur(input);
    expect(screen.queryByText(text)).toBeNull();
  });
});

describe('LookupInput: with a screen reader', () => {
  it('says which record Enter will choose, and what is going on', async () => {
    mocks.listRecords.mockResolvedValue(list([1, 2].map(user)));
    const scrolled = vi.fn();
    HTMLElement.prototype.scrollIntoView = function () { scrolled(this.textContent); };
    show();
    const input = screen.getByRole('combobox');
    const pointed = () => document.getElementById(input.getAttribute('aria-activedescendant') ?? '')?.textContent;
    expect(screen.getByRole('status').textContent).toBe('');
    fireEvent.focus(input);
    expect([screen.getByRole('status').textContent, pointed()]).toEqual(['Searching…', undefined]);
    await suggestions();
    expect([screen.getByRole('status').textContent, pointed()]).toEqual(['', 'User 1']);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect([pointed(), scrolled.mock.calls]).toEqual(['User 2', [['User 2']]]);
    // Мышь по списку его не прокручивает.
    fireEvent.mouseMove(screen.getByRole('option', { name: 'User 1' }));
    expect([pointed(), scrolled.mock.calls.length]).toEqual(['User 1', 1]);
    mocks.listRecords.mockResolvedValue(list([]));
    fireEvent.change(input, { target: { value: 'zz' } });
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('No matches'));
    expect(pointed()).toBeUndefined();
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
  });

  it('names the chosen record and its button after the field', () => {
    render(
      <>
        <label htmlFor="owner">Owner</label>
        <LookupInput id="owner" object="app_user" value="U1" displayName="Ann" fieldLabel="Owner" invalid={false} onChange={() => {}} />
      </>,
    );
    expect(screen.getByRole('group', { name: 'Owner' }).id).toBe('owner');
    expect(screen.getByRole('button', { name: 'Clear Owner' })).toBeTruthy();
  });
});

describe('LookupInput: excluded records', () => {
  it('asks for the usual number of rows without exclude', async () => {
    mocks.listRecords.mockResolvedValue(list([1, 2, 3].map(user)));
    show();
    expect(await suggestions()).toEqual(['User 1', 'User 2', 'User 3']);
    expect(mocks.listRecords).toHaveBeenCalledWith('app_user', { q: '', limit: 8 }, expect.anything());
  });

  it('asks for more rows, leaves out the excluded ones and shows at most eight', async () => {
    // Сервер отдал столько, сколько попросили: 8 + 3.
    const records = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(user);
    mocks.listRecords.mockResolvedValue(list(records));
    show([user(1).id, user(4).id, user(20).id]);

    expect(await suggestions()).toEqual(['User 2', 'User 3', 'User 5', 'User 6', 'User 7', 'User 8', 'User 9', 'User 10']);
    expect(mocks.listRecords).toHaveBeenCalledWith('app_user', { q: '', limit: 11 }, expect.anything());
  });
});

describe('LookupInput: nothing left to suggest', () => {
  const excluded = Array.from({ length: 60 }, (_, i) => user(i + 1));

  it('asks to narrow the search when a full answer is all excluded', async () => {
    mocks.listRecords.mockResolvedValue(list(excluded.slice(0, 50)));
    show(excluded.map((u) => u.id));
    fireEvent.focus(screen.getByRole('combobox'));
    expect(await within(screen.getByRole('listbox')).findByText('Keep typing to narrow the search')).toBeTruthy();
    expect(screen.queryByText('No matches')).toBeNull();
  });

  it('says there are no matches when the answer is not full', async () => {
    mocks.listRecords.mockResolvedValue(list(excluded.slice(0, 49)));
    show(excluded.map((u) => u.id));
    fireEvent.focus(screen.getByRole('combobox'));
    expect(await within(screen.getByRole('listbox')).findByText('No matches')).toBeTruthy();
  });
});

describe('LookupInput: a held Enter', () => {
  it('selects nothing on an auto-repeated Enter and selects on a plain one', async () => {
    mocks.listRecords.mockResolvedValue(list([1, 2].map(user)));
    const onChange = vi.fn();
    render(
      <LookupInput id="search" object="app_user" value="" displayName={undefined} invalid={false} label="User" onChange={onChange} />,
    );
    await suggestions();
    const input = screen.getByRole('combobox', { name: 'User' });

    // Автоповтор: действие клавиши отменено, запись не выбрана.
    expect(fireEvent.keyDown(input, { key: 'Enter', repeat: true })).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(user(1).id, 'User 1');
  });
});

describe('LookupInput: the object changes under the field', () => {
  const role = (n: number): RecordData => ({ id: `00E0000000000${n}AAA`, name: `Role ${n}`, created_date: '2026-12-01T10:00:00Z' });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  function mount(object: string, onChange = vi.fn()) {
    const props = { id: 'search', value: '', displayName: undefined, invalid: false, label: 'Recipient', onChange };
    const view = render(<LookupInput {...props} object={object} />);
    return { onChange, change: (next: string) => view.rerender(<LookupInput {...props} object={next} />) };
  }

  it('does not show or select the suggestions of the previous object', async () => {
    mocks.listRecords.mockResolvedValueOnce(list([user(1)]));
    const { onChange, change } = mount('app_user');
    const input = screen.getByRole('combobox', { name: 'Recipient' });
    fireEvent.focus(input);
    await screen.findByRole('option', { name: 'User 1' });

    const pending = deferred<RecordList>();
    mocks.listRecords.mockReturnValue(pending.promise);
    change('role');

    expect(screen.queryByRole('option', { name: 'User 1' })).toBeNull();
    expect(within(screen.getByRole('listbox')).getByText('Searching…')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();

    await act(async () => pending.resolve(list([role(1)])));
    expect(await screen.findByRole('option', { name: 'Role 1' })).toBeTruthy();
    expect(mocks.listRecords).toHaveBeenLastCalledWith('role', { q: '', limit: 8 }, expect.anything());
  });

  it('drops the typed text with the object', async () => {
    mocks.listRecords.mockResolvedValue(list([]));
    const { change } = mount('app_user');
    const input = screen.getByRole<HTMLInputElement>('combobox', { name: 'Recipient' });
    fireEvent.change(input, { target: { value: 'ann' } });
    expect(input.value).toBe('ann');
    change('role');
    expect(input.value).toBe('');
  });

  it('ignores an answer about the previous object that arrives after the change', async () => {
    const first = deferred<RecordList>();
    const second = deferred<RecordList>();
    mocks.listRecords.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { change } = mount('app_user');
    fireEvent.focus(screen.getByRole('combobox', { name: 'Recipient' }));
    change('role');

    await act(async () => first.resolve(list([user(1)])));
    expect(screen.queryByRole('option', { name: 'User 1' })).toBeNull();
    expect(within(screen.getByRole('listbox')).getByText('Searching…')).toBeTruthy();
    await act(async () => second.resolve(list([role(1)])));
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent)).toEqual(['Role 1']);
  });

  it('ignores the answer of a cancelled request of the same object and text that arrives after the new one', async () => {
    const first = deferred<RecordList>();
    const second = deferred<RecordList>();
    mocks.listRecords.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    mount('app_user');
    const input = screen.getByRole('combobox', { name: 'Recipient' });
    // Поле закрыли и открыли снова: первый запрос отменён, второй — того же объекта и текста.
    fireEvent.focus(input);
    const cancelled = mocks.listRecords.mock.calls[0]![2] as AbortSignal;
    fireEvent.blur(input);
    fireEvent.focus(input);
    expect(cancelled.aborted).toBe(true);
    // Подменённый сервер на отмену не смотрит и отвечает на оба — сначала на новый, потом на старый.
    await act(async () => second.resolve(list([user(2)])));
    await act(async () => first.resolve(list([user(1)])));
    expect(within(screen.getByRole('listbox')).getAllByRole('option').map((o) => o.textContent)).toEqual(['User 2']);
  });
});
