// @vitest-environment jsdom
// Проводка корзины (MC-17): запись, которой при окончательном удалении уже нет в корзине пользователя
// (`404 not_found`), называется своим текстом («no longer in the recycle bin»), а не «deleted permanently»,
// и учитывается при возврате на предыдущую страницу (`goneText`, `listAfterRun` в lib/recycleBin.ts).
// Сервер подменён на уровне модуля `../api`, таблица — настоящая.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type BinList, type BinQuery, type BinRecord, type ObjectInfo } from '../api';
import { installDomStubs, restoreDomStubs } from '../test/dom';
import { RecycleBin } from './RecycleBin';

const mocks = vi.hoisted(() => ({
  listRecycleBin: vi.fn(),
  recycleBinDeletedBy: vi.fn(),
  purgeRecord: vi.fn(),
}));

// Только то, что страница корзины зовёт; вызов другого метода упадёт — сети в тесте нет.
vi.mock('../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api')>()),
  api: {
    listRecycleBin: mocks.listRecycleBin,
    recycleBinDeletedBy: mocks.recycleBinDeletedBy,
    purgeRecord: mocks.purgeRecord,
  },
}));

// Один и тот же массив на каждый рендер.
const OBJECTS: ObjectInfo[] = [];
const ME = { id: 'U1', name: 'Ann', username: 'ann', is_admin: false };
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: ME, reload: () => {} }) }));

function binned(name: string): BinRecord {
  return {
    id: `ID-${name}`,
    name,
    object: 'account',
    deleted_by: { id: 'U1', name: 'Ann' },
    deleted_date: '2026-12-11T10:00:00+00:00',
    details: 0,
  };
}

/** Запросы корзины, которые ушли на сервер. */
const queries = (): BinQuery[] => mocks.listRecycleBin.mock.calls.map((call) => call[0] as BinQuery);

beforeEach(() => {
  installDomStubs();
  mocks.recycleBinDeletedBy.mockResolvedValue({ users: [{ id: 'U1', name: 'Ann' }] });
  // 51 запись при странице в 50: на второй странице — одна, последняя.
  mocks.listRecycleBin.mockImplementation(async (query: BinQuery): Promise<BinList> => {
    const first = (query.offset ?? 0) === 0;
    return { records: first ? [binned('first')] : [binned('last')], total: 51, limit: 50, offset: query.offset ?? 0 };
  });
});

afterEach(() => {
  cleanup();
  restoreDomStubs();
  vi.resetAllMocks();
});

describe('RecycleBin: records that are no longer in the bin', () => {
  it('names them as gone, not as deleted, and goes back from the emptied last page', async () => {
    mocks.purgeRecord.mockRejectedValue(new ApiError(404, 'not_found', 'no such record', null));
    render(<RecycleBin />);
    await screen.findByText('first');
    fireEvent.click(screen.getByRole('button', { name: /next page/i }));
    await screen.findByText('last');
    expect(queries().map((q) => q.offset)).toEqual([0, 50]);

    fireEvent.click(screen.getAllByRole('checkbox', { name: /select row/i })[0]!);
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    await screen.findByText('“last” was no longer in the recycle bin.');
    expect(screen.queryByText(/deleted permanently\./)).toBeNull();
    expect(mocks.purgeRecord).toHaveBeenCalledWith('account', 'ID-last');
    // Страница опустела: открылась предыдущая.
    await waitFor(() => expect(queries().map((q) => q.offset)).toEqual([0, 50, 0]));
  });
});
