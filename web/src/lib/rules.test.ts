import { describe as group, expect, it } from 'vitest';

import { ApiError, type FieldMeta, type FieldType, type ObjectDescribe, type ObjectInfo } from '../api';
import { toCondition, toFilter, withField, withOperator } from './filters';
import {
  RECORD_FIELD,
  errorFields,
  formErrors,
  isRuleChanged,
  newRule,
  ruleFields,
  ruleLocation,
  ruleOperators,
  ruleOperatorsOf,
  withoutFieldError,
} from './rules';

const field = (name: string, type: FieldType, label: string, extra: Partial<FieldMeta> = {}) =>
  ({ name, type, label, references: null, read_only: false, system: false, picklist_values: null, ...extra }) as FieldMeta;
const object = (name: string, fields: FieldMeta[]) => ({ name, label: name, fields }) as ObjectDescribe;

const opportunity = object('opportunity', [
  field('id', 'id', 'Id', { read_only: true }),
  field('name', 'text', 'Name'),
  field('stage', 'picklist', 'Stage'),
  field('amount', 'decimal', 'Amount'),
  field('account_id', 'lookup', 'Account', { references: 'account' }),
  field('created_date', 'datetime', 'Created Date', { read_only: true, system: true }),
]);
const account = object('account', [field('id', 'id', 'Id'), field('type', 'picklist', 'Type')]);
const objects = ['opportunity', 'account'].map((name) => ({ name }) as ObjectInfo);

const ops = (meta: FieldMeta) => ruleOperators(meta).map((o) => o.op);

group('conditions of a validation rule', () => {
  const fields = ruleFields(opportunity, objects, [account]);
  const byName = (name: string) => fields.find((f) => f.name === name)!;

  it('offers the record itself, its fields and fields of related records', () => {
    // Служебных полей (Id, «удалена») среди них нет, как и в фильтре списка.
    expect(fields.map((f) => f.name)).toEqual([
      RECORD_FIELD,
      'name',
      'stage',
      'amount',
      'account_id',
      'created_date',
      'account_id.type',
    ]);
    expect(byName(RECORD_FIELD).label).toBe('Record');
  });

  it('adds “changed” to fields of the record, not to related ones', () => {
    expect(ops(byName(RECORD_FIELD))).toEqual(['new', 'existing', 'deleted', 'restored']);
    expect(ops(byName('stage'))).toEqual(['eq', 'ne', 'in', 'not_in', 'empty', 'not_empty', 'changed', 'unchanged']);
    expect(ops(byName('account_id.type'))).not.toContain('changed');
    // У Id условий нет вовсе: редактор его не предложил бы.
    expect(ops(opportunity.fields[0]!)).toEqual([]);
  });

  it('asks about approval only where records are approved', () => {
    const record = byName(RECORD_FIELD);
    const asked = (describe: ObjectDescribe) => ruleOperatorsOf(describe)(record).map((o) => o.op);
    expect(asked(opportunity)).not.toContain('needs_approval');
    expect(asked({ ...opportunity, approvals: true })).toContain('needs_approval');
    expect(asked(opportunity)).not.toContain('invoiced');
    expect(asked({ ...opportunity, name: 'sales_order' })).toEqual(expect.arrayContaining(['deleted', 'invoiced', 'pack_used']));
    const item = withOperator(withField({ id: 1, field: '', operator: '' }, record, ruleOperatorsOf({ ...opportunity, approvals: true })), record, 'needs_approval', ruleOperatorsOf({ ...opportunity, approvals: true }));
    expect(toCondition(item)).toEqual({ field: RECORD_FIELD, op: 'needs_approval' });
  });

  it('sends “changed” of a checkbox without a value', () => {
    const active = field('active', 'checkbox', 'Active');
    expect(ops(active)).toEqual(['eq', 'changed', 'unchanged']);
    const item = withOperator(withField({ id: 1, field: '', operator: '' }, active, ruleOperators), active, 'changed', ruleOperators);
    expect(toFilter({ items: [item] }, [active])).toEqual({ conditions: [{ field: 'active', op: 'changed' }] });
    const yes = withField({ id: 2, field: '', operator: '' }, active, ruleOperators);
    expect(toFilter({ items: [yes] }, [active])).toEqual({ conditions: [{ field: 'active', op: 'eq', value: true }] });
  });

  it('builds conditions without a value', () => {
    const item = withField({ id: 1, field: '', operator: '' }, byName(RECORD_FIELD), ruleOperators);
    expect(item).toEqual({ id: 1, field: RECORD_FIELD, operator: 'new', value: undefined });
    expect(toCondition(item)).toEqual({ field: RECORD_FIELD, op: 'new' });
    const stage = withOperator({ id: 2, field: 'stage', operator: 'eq', value: 'Won' }, byName('stage'), 'changed', ruleOperators);
    expect(toCondition(stage)).toEqual({ field: 'stage', op: 'changed' });
    expect(toFilter({ items: [item, stage], logicOperator: 'and' }, fields)).toEqual({
      conditions: [
        { field: RECORD_FIELD, op: 'new' },
        { field: 'stage', op: 'changed' },
      ],
    });
  });
});

group('a validation rule', () => {
  it('shows its message at a field the user can change', () => {
    expect(errorFields(opportunity).map((f) => f.name)).toEqual(['name', 'stage', 'amount', 'account_id']);
    expect(ruleLocation({ error_field: 'amount' }, opportunity)).toBe('Amount');
    expect(ruleLocation({ error_field: null }, opportunity)).toBe('Top of the form');
  });

  it('is changed only by what is saved', () => {
    const saved = {
      ...newRule(),
      label: 'Big deals',
      message: 'Too big',
      // Из базы ключи приходят в другом порядке.
      condition: { conditions: [{ op: 'gt', field: 'amount', value: 10 }] },
    } as const;
    const draft = { ...saved, label: ' Big deals ', condition: { conditions: [{ field: 'amount', op: 'gt', value: 10 }] } };
    expect(isRuleChanged(draft as never, saved as never)).toBe(false);
    expect(isRuleChanged({ ...draft, error_field: 'amount' } as never, saved as never)).toBe(true);
    expect(isRuleChanged({ ...draft, description: 'Why' } as never, saved as never)).toBe(true);
    expect(isRuleChanged(newRule(), null)).toBe(false);
    // Порядок условий и выражение по их номерам — тоже правка.
    const two = [{ field: 'a', op: 'empty' }, { field: 'b', op: 'empty' }];
    const rule = (condition: object) => ({ ...newRule(), condition }) as never;
    expect(isRuleChanged(rule({ conditions: two }), rule({ logic: 'and', conditions: two }))).toBe(false);
    expect(isRuleChanged(rule({ conditions: [two[1], two[0]] }), rule({ conditions: two }))).toBe(true);
    expect(isRuleChanged(rule({ conditions: two, expression: 'NOT 1 AND 2' }), rule({ conditions: two }))).toBe(true);
  });
});

group('errors of a save on the form', () => {
  const label = (name: string) => name.toUpperCase();
  const rules = new ApiError(400, 'validation_failed', 'a; b; c; d', 'amount', [
    { message: 'Too big.', field: 'amount' },
    { message: 'Set a reason.', field: null },
    { message: 'Round it.', field: 'amount' },
    { message: 'Pick a stage.', field: 'stage' },
  ]);

  it('puts each rule message at its field, the rest above the form', () => {
    const shown = formErrors(rules, new Set(['amount']), label);
    expect([...shown.byField]).toEqual([['amount', 'Too big. Round it.']]);
    expect(shown.banner).toBe('Set a reason.\nSTAGE: Pick a stage.');
    expect(shown.fields).toEqual(['amount', 'stage']);
    // Не в правке поля не видны: всё над формой.
    expect(formErrors(rules, new Set(), label).byField.size).toBe(0);
  });

  it('keeps a single error as before', () => {
    const required = new ApiError(400, 'required_field', 'field "name" is required', 'name');
    expect([...formErrors(required, new Set(['name']), label).byField]).toEqual([['name', 'This field is required']]);
    expect(formErrors(required, new Set(), label)).toEqual({ byField: new Map(), banner: required, fields: ['name'] });
    const plain = new Error('offline');
    expect(formErrors(plain, new Set(), label)).toEqual({ byField: new Map(), banner: plain, fields: [] });
    expect(formErrors(null, new Set(), label).banner).toBeNull();
  });

  it('forgets the errors of a field being corrected', () => {
    const rest = withoutFieldError(rules, 'amount') as ApiError;
    expect(rest.errors.map((e) => e.message)).toEqual(['Set a reason.', 'Pick a stage.']);
    expect(rest.message).toBe('Set a reason.; Pick a stage.');
    expect(rest.field).toBeNull();
    expect(withoutFieldError(rules, 'name')).toBe(rules);
    const last = new ApiError(400, 'validation_failed', 'x', 'amount', [{ message: 'x', field: 'amount' }]);
    expect(withoutFieldError(last, 'amount')).toBeNull();
    const single = new ApiError(400, 'invalid_value', 'bad', 'amount');
    expect(withoutFieldError(single, 'amount')).toBeNull();
    expect(withoutFieldError(single, 'stage')).toBe(single);
  });
});
