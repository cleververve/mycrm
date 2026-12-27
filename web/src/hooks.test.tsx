// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, expect, it } from 'vitest';

import { useFocusAfter } from './hooks';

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
