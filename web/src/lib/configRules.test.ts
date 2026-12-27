import { describe, expect, it } from 'vitest';

import type { ConfigAction, ConfigRule } from '../api';
import { describeAction, isConfigRuleChanged, newAction, newConfigRule, tableKeys, toConfigRows, toTableRows, withScope, withTableKeys } from './configRules';

const said = (action: ConfigAction, row_count = 0) => describeAction({ action, row_count, names: { P1: 'Dock', C1: 'Cables' } } as Pick<ConfigRule, 'action' | 'names' | 'row_count'>);

describe('configuration rules', () => {
  it('are described in words', () => {
    const need = { ...newAction('require'), product_id: 'P1', quantity: '2' } as Extract<ConfigAction, { kind: 'require' }>;
    expect(said(need)).toBe('Adds 2 × Dock');
    expect(said({ ...need, quantity: '1200.50' })).toBe('Adds 1,200.5 × Dock');
    expect(said({ ...need, per: 'unit', add: false })).toBe('Suggests 2 × Dock for each unit');
    expect(said({ ...need, place: 'bundle', add: false, must: true })).toBe('Requires 2 × Dock to the bundle');
    expect(said(newAction('forbid'))).toBe('Forbids the line');
    expect(said({ kind: 'forbid', products: ['P1'], classes: ['C1'], remove: true })).toBe('Removes Dock, Cables');
    expect(said({ kind: 'allow', keys: ['attr.a'] }, 1)).toBe('Allowed combinations: table of 1 row');
    expect(said({ kind: 'set', field: 'attr.region', value: { kind: 'path', path: 'quote_id.region' }, suggest: true })).toBe('Suggests attr.region: quote_id.region');
  });

  it('about the whole quote keep only what a quote can have', () => {
    const rule = {
      ...newConfigRule(),
      condition: { conditions: [{ field: 'quantity', op: 'gt' as const, value: 1 }] },
      counts: [{ within: 'bundle' as const, condition: { conditions: [] }, sum: 'quantity', op: 'lt' as const, value: { field: 'quantity' } }],
      action: { ...newAction('require'), product_id: 'P1', per: 'unit' } as ConfigAction,
    };
    expect(withScope(rule, 'quote')).toMatchObject({
      condition: { conditions: [] },
      counts: [{ within: 'quote', sum: 'quantity', value: '1' }],
      action: { product_id: 'P1', per: 'quote' },
    });
    expect(withScope({ ...rule, action: newAction('hide') }, 'quote').action.kind).toBe('require');
  });

  it('are changed by what is saved', () => {
    const rule = newConfigRule();
    expect(isConfigRuleChanged({ ...rule, label: ' ', message: '' }, rule)).toBe(false);
    expect(isConfigRuleChanged({ ...rule, message: 'x' }, rule)).toBe(true);
    const sum = (field: string): ConfigAction => ({ kind: 'set', field: 'quantity', suggest: false, value: { kind: 'sum', within: 'parts', condition: { conditions: [] }, field } });
    expect(isConfigRuleChanged({ ...rule, action: sum('quantity') }, { ...rule, action: sum('') })).toBe(true);
    const need = newAction('require');
    expect(isConfigRuleChanged({ ...rule, action: Object.fromEntries(Object.entries(need).reverse()) as ConfigAction }, rule)).toBe(false);
  });

  it('have a table only where the action reads one', () => {
    const set: ConfigAction = { kind: 'set', field: 'quantity', value: { kind: 'table', keys: ['a'] }, suggest: false };
    expect(tableKeys(withTableKeys(set, ['a', 'b']))).toEqual(['a', 'b']);
    expect(tableKeys(newAction('set'))).toBeNull();
    const rows = toTableRows([{ keys: ['Red'], value: null }, { keys: [''], value: null }]);
    expect(toConfigRows(rows, false)).toEqual([{ keys: ['Red'], value: null }]);
  });
});
