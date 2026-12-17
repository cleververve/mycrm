// @vitest-environment jsdom
// Хук перечня панелей (lib/useAssignmentList.ts): ответ чтения, обогнанный действием, не применяется
// (перечень перечитывается), размонтирование отменяет чтение.
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
