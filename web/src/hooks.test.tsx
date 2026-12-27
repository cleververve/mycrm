// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, expect, it } from 'vitest';

import { useAsync, useFocusAfter } from './hooks';

afterEach(cleanup);

function Form({ editing }: { editing: boolean }) {
  const edit = useRef<HTMLButtonElement>(null);
  useFocusAfter(editing, () => edit.current);
  return (
    <>
      <input aria-label="Search" />
      <div tabIndex={-1} data-testid="page">
        <button ref={edit}>Edit</button>
      </div>
    </>
  );
}

it('takes the focus only from the page around the control', () => {
  const { rerender } = render(<Form editing />);
  expect(document.activeElement).toBe(document.body);
  screen.getByLabelText('Search').focus();
  rerender(<Form editing={false} />);
  expect(document.activeElement).toBe(screen.getByLabelText('Search'));
  screen.getByTestId('page').focus();
  rerender(<Form editing />);
  expect(document.activeElement).toBe(screen.getByRole('button'));
});

it('a list that is being read again says so at once', async () => {
  const seen: boolean[] = [];
  const { result } = renderHook(() => {
    const state = useAsync(async () => 'list', []);
    seen.push(state.loading);
    return state;
  });
  await waitFor(() => expect(result.current.loading).toBe(false));
  seen.length = 0;
  await act(async () => result.current.reload());
  // Первая же отрисовка: по прежним данным нажать уже нечего.
  expect([seen[0], seen.at(-1)]).toEqual([true, false]);
});
