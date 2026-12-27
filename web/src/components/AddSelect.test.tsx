// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { AddSelect } from './AddSelect';

afterEach(cleanup);

const list = (names: string[], onAdd: (value: string) => void) => (
  <AddSelect label="Add a tab" onAdd={onAdd}>
    <option value="">Choose…</option>
    {names.map((name) => (
      <option key={name}>{name}</option>
    ))}
  </AddSelect>
);

it('adds with the button: the arrow keys only change the choice', () => {
  const onAdd = vi.fn();
  const { rerender } = render(list(['Lead', 'Account'], onAdd));
  const select = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Add a tab' });
  const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Add: Add a tab' });
  expect(button.disabled).toBe(true);
  fireEvent.change(select, { target: { value: 'Lead' } });
  fireEvent.change(select, { target: { value: 'Account' } });
  expect(onAdd).not.toHaveBeenCalled();
  button.focus();
  fireEvent.click(button);
  expect(onAdd.mock.calls).toEqual([['Account']]);
  // Можно выбирать следующее: фокус в списке, а не потерян вместе с кнопкой.
  expect([select.value, button.disabled, document.activeElement === select]).toEqual(['', true, true]);

  // Выбранное тем временем добавили иначе.
  fireEvent.change(select, { target: { value: 'Lead' } });
  rerender(list(['Account'], onAdd));
  fireEvent.click(button);
  expect(onAdd).toHaveBeenCalledTimes(1);
});
