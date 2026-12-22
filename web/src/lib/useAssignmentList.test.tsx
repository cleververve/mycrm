// @vitest-environment jsdom
// Хук перечня панелей (lib/useAssignmentList.ts): ответ чтения, обогнанный действием, не применяется
// (перечень перечитывается), размонтирование отменяет чтение.
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api';
import { NEW_ROW, useAssignmentList } from './useAssignmentList';

afterEach(cleanup);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('useAssignmentList', () => {
  it('does not apply a read that an answered action has outrun, and reads again', async () => {
    const first = deferred<string[]>();
    const load = vi
      .fn<(signal: AbortSignal) => Promise<string[]>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(['fresh']);
    const { result } = renderHook(() => useAssignmentList('card', load));

    // Пока шло чтение, действие ответило успехом.
    await act(async () => {
      await result.current.run('add', NEW_ROW, async () => (current) => [...current, 'added']);
    });
    await act(async () => first.resolve(['stale']));

    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.list).toEqual(['fresh']));
    expect(result.current.list).not.toContain('stale');
  });

  it('aborts the read when the panel unmounts', () => {
    let signal: AbortSignal | undefined;
    const load = vi.fn((s: AbortSignal) => {
      signal = s;
      return new Promise<string[]>(() => {});
    });
    const { unmount } = renderHook(() => useAssignmentList('card', load));
    expect(signal?.aborted).toBe(false);
    unmount();
    expect(signal?.aborted).toBe(true);
  });
});

describe('useAssignmentList: pages', () => {
  const page = (rows: string, total: number) => ({ rows: [...rows], total });
  type Loader = (signal: AbortSignal, page: { offset: number; limit: number }) => Promise<{ rows: string[]; total: number }>;

  /** Перечень с загруженной первой страницей; следующие ответы — `load.mock…` вызывающего. */
  async function opened(rows: string, total: number) {
    const load = vi.fn<Loader>().mockResolvedValueOnce(page(rows, total));
    const hook = renderHook(() => useAssignmentList('card', load));
    await waitFor(() => expect(hook.result.current.list).toEqual([...rows]));
    return { load, ...hook };
  }
  const without = (gone: string) => async () => (current: string[]) => current.filter((r) => r !== gone);
  const offsets = (load: { mock: { calls: Parameters<Loader>[] } }) => load.mock.calls.map((c) => c[1].offset);

  it('asks again from the shifted place when a removal answers together with the page', async () => {
    const { load, result } = await opened('ab', 5);
    const stale = deferred<{ rows: string[]; total: number }>();
    const removal = deferred<void>();
    load.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(page('cde', 4));
    act(() => {
      result.current.showMore();
      void result.current.run('remove', 'a', async () => {
        await removal.promise;
        return (current) => current.filter((r) => r !== 'a');
      });
    });
    // Оба ответа приходят до перерисовки.
    await act(async () => {
      removal.resolve();
      stale.resolve(page('de', 4));
    });
    await waitFor(() => expect(result.current.list).toEqual(['b', 'c', 'd', 'e']));
    expect(offsets(load)).toEqual([0, 2, 1]);
    expect(result.current.hasMore).toBe(false);
    expect(result.current.changed).toBe(false);
  });

  it('waits for an action in flight before it asks for the page', async () => {
    const { load, result } = await opened('ab', 5);
    const removal = deferred<void>();
    load.mockResolvedValueOnce(page('cde', 4));
    act(() => {
      void result.current.run('remove', 'a', async () => {
        await removal.promise;
        return (current) => current.filter((r) => r !== 'a');
      });
    });
    await act(async () => result.current.showMore());
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => removal.resolve());
    await waitFor(() => expect(result.current.list).toEqual(['b', 'c', 'd', 'e']));
    expect(offsets(load)).toEqual([0, 1]);
  });

  it('asks again when the page answered during an action, also after its refusal', async () => {
    const { load, result } = await opened('ab', 3);
    const answer = deferred<{ rows: string[]; total: number }>();
    let refuse!: (e: Error) => void;
    load.mockReturnValueOnce(answer.promise).mockResolvedValueOnce(page('c', 3));
    act(() => {
      result.current.showMore();
      void result.current.run('remove', 'a', () => new Promise((_, reject) => (refuse = reject)));
    });
    await act(async () => answer.resolve(page('c', 3)));
    expect(result.current.list).toEqual(['a', 'b']);
    await act(async () => refuse(new Error('no')));
    await waitFor(() => expect(result.current.list).toEqual(['a', 'b', 'c']));
    expect(offsets(load)).toEqual([0, 2, 2]);
  });

  it('does not count a row added past the loaded part in the place of the next page', async () => {
    const { load, result } = await opened('ab', 4);
    await act(async () => void (await result.current.run('add', NEW_ROW, async () => (current) => [...current, 'y'])));
    load.mockResolvedValueOnce(page('cd', 5));
    await act(async () => result.current.showMore());
    expect(offsets(load)).toEqual([0, 2]);
    expect(result.current.list).toEqual(['a', 'b', 'c', 'd', 'y']);
  });

  it('starts one request for a repeated Show more', async () => {
    const { load, result } = await opened('ab', 4);
    load.mockResolvedValue(page('cd', 4));
    await act(async () => {
      result.current.showMore();
      result.current.showMore();
    });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('drops the page in flight when the list is read again, as many rows as were shown', async () => {
    const many = Array.from({ length: 60 }, (_, i) => `r${i}`);
    const load = vi.fn<Loader>().mockResolvedValueOnce({ rows: many, total: 90 });
    const { result } = renderHook(() => useAssignmentList('card', load));
    await waitFor(() => expect(result.current.list).toHaveLength(60));
    const late = deferred<{ rows: string[]; total: number }>();
    load.mockReturnValueOnce(late.promise).mockResolvedValueOnce({ rows: ['fresh'], total: 1 });
    act(() => result.current.showMore());
    expect(result.current.more.busy).toBe(true);
    // Строку уже сняли в другом месте — перечень перечитывается.
    await act(async () => {
      await result.current.run('remove', 'r1', () => Promise.reject(new ApiError(404, 'not_found', 'gone', null)));
    });
    await waitFor(() => expect(result.current.list).toEqual(['fresh']));
    expect(load.mock.calls[1]![0].aborted).toBe(true);
    expect(load.mock.calls[2]![1]).toEqual({ offset: 0, limit: 60 });
    expect(result.current.more.busy).toBe(false);
    await act(async () => late.resolve({ rows: ['late'], total: 90 }));
    expect(result.current.list).toEqual(['fresh']);
  });

  it('notices a change made elsewhere between the pages, until the list is read again', async () => {
    const { load, result } = await opened('ab', 5);
    load.mockResolvedValueOnce(page('de', 4));
    await act(async () => result.current.showMore());
    expect(result.current.changed).toBe(true);
    load.mockResolvedValueOnce(page('bcde', 4));
    await act(async () => {
      await result.current.run('remove', 'a', () => Promise.reject(new ApiError(404, 'not_found', 'gone', null)));
    });
    await waitFor(() => expect(result.current.list).toEqual(['b', 'c', 'd', 'e']));
    expect(result.current.changed).toBe(false);
  });

  it('does not take its own actions for a change made elsewhere', async () => {
    const { load, result } = await opened('ab', 6);
    await act(async () => void (await result.current.run('remove', 'a', without('a'))));
    // «Y» в перечне уже был, на незагруженной странице: сервер ничего не добавил.
    await act(async () => void (await result.current.run('add', NEW_ROW, async () => (current) => [...current, 'y'])));
    load.mockResolvedValueOnce(page('cd', 5));
    await act(async () => result.current.showMore());
    expect(result.current.changed).toBe(false);
    expect(result.current.total).toBe(5);
  });
});
