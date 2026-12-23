import { describe, expect, it } from 'vitest';

import type { PriceProcedure } from '../api';
import { copyOf, describeStep, procedureInput, procedureKey, toProcedureDraft, withKind, withSource } from './priceProcedures';

const some = { conditions: [{ field: 'quantity', op: 'gt' as const, value: 5 }] };
const standard: PriceProcedure = {
  id: 'S',
  label: 'Standard',
  active: true,
  standard: true,
  locked: false,
  condition: { conditions: [] },
  steps: [{ kind: 'price', from: ['contracted', 'list'] }, { kind: 'rules' }, { kind: 'term' }],
  last_modified_by: null,
  last_modified_date: '2026-12-01T10:00:00Z',
};

describe('price procedures', () => {
  it('copies a procedure turned off, with the same steps', () => {
    const copy = copyOf(standard);
    expect(procedureInput(copy)).toEqual({ label: 'Standard copy', active: false, condition: { conditions: [] }, steps: standard.steps });
    expect(copyOf({ ...standard, label: 'x'.repeat(80) }).label).toHaveLength(80);
  });

  it('sends a trimmed set and refuses a condition that was opened and left empty', () => {
    const draft = toProcedureDraft(standard);
    const rules = { ...draft.steps[1]!, step: { kind: 'rules' as const, set: ' Indexation ', condition: some } };
    // Условие открыто и заполнено.
    expect(procedureInput({ ...draft, steps: [{ ...rules, conditional: true }] }).steps).toEqual([{ kind: 'rules', set: 'Indexation', condition: some }]);
    expect(() => procedureInput({ ...draft, steps: [draft.steps[0]!, { ...draft.steps[1]!, conditional: true }] })).toThrow('Step 2 has no condition');
    expect(procedureInput({ ...draft, steps: [{ ...rules, step: { kind: 'rules', set: ' ' } }] }).steps).toEqual([{ kind: 'rules' }]);
  });

  it('notices a change of any setting and of the order', () => {
    const draft = toProcedureDraft(standard);
    const [price, rules, term] = draft.steps as [(typeof draft.steps)[0], (typeof draft.steps)[0], (typeof draft.steps)[0]];
    const changed = [
      { ...draft, label: 'Other' },
      { ...draft, active: false },
      { ...draft, condition: some },
      { ...draft, steps: [rules, price, term] },
      { ...draft, steps: [{ ...price, step: { ...price.step, from: ['list' as const] } }, rules, term] },
      { ...draft, steps: [price, { ...rules, conditional: true }, term] },
      { ...draft, steps: [price, rules, { ...term, step: { ...term.step, whole_periods: true } }] },
    ];
    expect(new Set([draft, ...changed].map(procedureKey)).size).toBe(changed.length + 1);
    // Значение по умолчанию, названное явно, — не правка.
    expect(procedureKey({ ...draft, steps: [price, rules, { ...term, step: { kind: 'term', whole_periods: false } }] })).toBe(procedureKey(draft));
  });

  it('keeps the condition when the kind of a step changes', () => {
    expect(withKind({ kind: 'rules', set: 'A', condition: some }, 'amendment')).toEqual({ kind: 'amendment', condition: some, mode: 'replace' });
    expect(withKind({ kind: 'term', whole_periods: true }, 'price')).toEqual({ kind: 'price', from: ['list'] });
  });

  it('adds, replaces and removes a source of the price', () => {
    expect([withSource(['list'], 1, 'subscription'), withSource(['contracted', 'list'], 0, ''), withSource(['list'], 0, 'contracted')]).toEqual([['list', 'subscription'], ['list'], ['contracted']]);
  });

  it('describes a step in words', () => {
    expect(describeStep({ kind: 'price', from: ['subscription', 'list'] })).toBe('Price: the price of the subscription, then the price book');
    expect(describeStep({ kind: 'rules', set: 'Indexation', condition: some })).toBe('Price rules of the set “Indexation” (some lines)');
  });
});
