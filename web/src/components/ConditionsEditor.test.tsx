// @vitest-environment jsdom
// Логика по номерам и порядок строк (MC-27): что уходит наружу после каждой правки.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { FieldMeta, ListFilter } from '../api';
import { ConditionsEditor } from './ConditionsEditor';

const field = (name: string, type: FieldMeta['type'] = 'text') => ({ name, label: name, type }) as FieldMeta;
const FIELDS = [field('a'), field('b'), field('c'), field('n', 'integer')];
const is = (name: string, value = name) => ({ field: name, op: 'eq' as const, value });
const ABC = [is('a'), is('b'), is('c')];

function open(value: ListFilter | null) {
  const onChange = vi.fn<(filter: ListFilter | null) => void>();
  render(<ConditionsEditor id="x" fields={FIELDS} value={value} names={{}} onNames={() => {}} onChange={onChange} />);
  return () => onChange.mock.lastCall?.[0];
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const combine = () => screen.getByLabelText<HTMLSelectElement>('How the conditions combine');
const logic = () => screen.getByLabelText<HTMLInputElement>('Condition logic');
const order = () => screen.getAllByLabelText<HTMLSelectElement>('Field').map((s) => s.value).join('');

afterEach(cleanup);

describe('ConditionsEditor', () => {
  it('turns "any" into an expression and back', () => {
    const sent = open({ logic: 'or', conditions: ABC });
    fireEvent.change(combine(), { target: { value: 'custom' } });
    expect(logic().value).toBe('1 OR 2 OR 3');
    fireEvent.change(logic(), { target: { value: '1 AND (2 OR 3)' } });
    expect(sent()).toEqual({ conditions: ABC, expression: '1 AND (2 OR 3)' });
    fireEvent.change(combine(), { target: { value: 'or' } });
    expect(sent()).toEqual({ logic: 'or', conditions: ABC });
    expect(screen.queryByLabelText('Condition logic')).toBeNull();
  });

  it('renumbers the expression when rows move or go', () => {
    const sent = open({ conditions: ABC, expression: '1 AND (2 OR 3)' });
    click('Move condition 1 down');
    expect(order()).toBe('bac');
    expect(sent()).toEqual({ conditions: [is('b'), is('a'), is('c')], expression: '2 AND (1 OR 3)' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move condition 2 down' }));
    click('Move condition 2 down');
    // Ниже некуда — фокус на соседней кнопке той же строки.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Move condition 3 up' }));
    expect(logic().value).toBe('3 AND (1 OR 2)');
    click('Remove condition 1');
    expect(sent()).toEqual({ conditions: [is('c'), is('a')], expression: '2 AND 1' });
    click('Remove condition 1');
    expect(sent()).toEqual({ conditions: [is('a')] });
    click('Remove condition 1');
    expect(sent()).toBeNull();
    expect(screen.queryByLabelText('Condition logic')).toBeNull();
  });

  it('moves rows without an expression', () => {
    const sent = open({ logic: 'or', conditions: ABC });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Move condition 1 up' }).disabled).toBe(true);
    click('Move condition 3 up');
    expect(sent()).toEqual({ logic: 'or', conditions: [is('a'), is('c'), is('b')] });
  });

  it('leaves an unfinished row out of the expression until it is finished', () => {
    const sent = open({ conditions: ABC, expression: '1 OR 2 OR 3' });
    click('Add condition');
    expect(logic().value).toBe('(1 OR 2 OR 3) AND 4');
    expect(sent()).toEqual({ conditions: ABC, expression: '1 OR 2 OR 3' });
    // Недописанная строка в середине: номера уходящих условий идут подряд.
    click('Move condition 4 up');
    expect(sent()).toEqual({ conditions: ABC, expression: '1 OR 2 OR 3' });
    fireEvent.change(screen.getAllByLabelText('Field')[2]!, { target: { value: 'n' } });
    fireEvent.change(screen.getAllByLabelText('Value')[2]!, { target: { value: '5' } });
    expect(sent()).toEqual({
      conditions: [is('a'), is('b'), is('n', '5'), is('c')],
      expression: '(1 OR 2 OR 4) AND 3',
    });
  });

  it('does not ask to mention an unfinished row', () => {
    const sent = open({ conditions: ABC, expression: '1 OR 2 OR 3' });
    fireEvent.change(screen.getAllByLabelText('Value')[1]!, { target: { value: '' } });
    fireEvent.change(logic(), { target: { value: '1 OR 3' } });
    expect(logic().getAttribute('aria-invalid')).toBe('false');
    expect(sent()).toEqual({ conditions: [is('a'), is('c')], expression: '1 OR 2' });
    // Строки добавляются и уходят, не спотыкаясь о неупомянутый черновик.
    click('Add condition');
    expect(logic().value).toBe('(1 OR 3) AND 4');
    click('Remove condition 4');
    expect(logic().value).toBe('1 OR 3');
    // Дописана — упомянуть её уже нужно.
    fireEvent.change(screen.getAllByLabelText('Value')[1]!, { target: { value: 'b' } });
    expect(screen.getByText(/condition 2 is not used/)).toBeTruthy();
  });

  it('goes back to "all" when only unmentioned drafts are left', () => {
    const sent = open({ conditions: ABC.slice(0, 2), expression: 'NOT 1 OR 2' });
    click('Remove condition 2');
    fireEvent.change(combine(), { target: { value: 'custom' } });
    click('Add condition');
    fireEvent.change(logic(), { target: { value: 'NOT 1' } });
    click('Remove condition 1');
    expect(screen.queryByLabelText('Condition logic')).toBeNull();
    expect(sent()).toBeNull();
  });

  it('drops even a broken expression with the last row', () => {
    const sent = open({ conditions: ABC.slice(0, 1), expression: 'NOT 1' });
    fireEvent.change(logic(), { target: { value: '1 AND' } });
    click('Remove condition 1');
    expect(screen.queryByLabelText('Condition logic')).toBeNull();
    expect(sent()).toBeNull();
  });

  it('shows a condition it does not offer, and keeps it until another operation is chosen', () => {
    const saved: ListFilter = { conditions: [{ field: 'c', op: 'matches' as never, value: 'x.*' }, { field: 'gone', op: 'in', value: ['1', '2'] }, is('a')] };
    const sent = open(saved);
    const [first, second] = screen.getAllByLabelText<HTMLSelectElement>('Operator');
    expect([first!.selectedOptions[0]!.textContent, second!.selectedOptions[0]!.textContent]).toEqual(['matches', 'is any of']);
    screen.getByText('x.*');
    screen.getByText('1, 2');
    // Правка соседней строки их не трогает.
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'b' } });
    expect(sent()).toEqual({ conditions: [saved.conditions[0], saved.conditions[1], is('a', 'b')] });
    fireEvent.change(first!, { target: { value: 'eq' } });
    expect(screen.queryByText('x.*')).toBeNull();
    expect([...first!.options].map((o) => o.value)).not.toContain('matches');
  });

  it('names the error and never sends a broken expression as a good one', () => {
    const sent = open({ conditions: ABC, expression: '1 AND (2 OR 3)' });
    fireEvent.change(logic(), { target: { value: '1 AND 2 OR 3' } });
    expect(logic().getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText(/put parentheses around/)).toBeTruthy();
    expect(sent()?.expression).toBe('1 AND 2 OR 3');
    // Первая строка недописана, третья не упомянута: «1 OR 2» относилось бы уже к другим условиям.
    fireEvent.change(logic(), { target: { value: '1 OR 2' } });
    fireEvent.change(screen.getAllByLabelText('Value')[0]!, { target: { value: '' } });
    expect(sent()).toEqual({ conditions: [is('b'), is('c')], expression: '0 OR 1' });
  });
});
