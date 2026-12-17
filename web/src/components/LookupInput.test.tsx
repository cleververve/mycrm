// @vitest-environment jsdom
// Поиск записи в поле-ссылке: без `exclude` запрос прежний, с `exclude` — с запасом строк, а
// исключённых среди подсказок нет (lib/lookup.ts). Сервер подменён на уровне модуля `../api`.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
