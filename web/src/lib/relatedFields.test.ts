import { describe as group, expect, it } from 'vitest';

import type { FieldMeta, FieldType, ObjectDescribe, ObjectInfo } from '../api';
import { describeCondition, filterOperators, filterRecordIds, toFilter } from './filters';
import { allListFields, canSort, fieldGroups, relatedFields, relatedObjects, usableSort } from './relatedFields';

const field = (name: string, type: FieldType, label: string, references: string | null = null) =>
  ({ name, type, label, references, system: false, picklist_values: null }) as FieldMeta;
const object = (name: string, fields: FieldMeta[]) => ({ name, label: name, fields }) as ObjectDescribe;

const contact = object('contact', [
  field('id', 'id', 'Id'),
  field('name', 'text', 'Name'),
  field('account_id', 'lookup', 'Account', 'account'),
  field('owner_id', 'lookup', 'Contact Owner', 'app_user'),
  field('reports_to_id', 'lookup', 'Reports To', 'contact'),
  field('backup_id', 'masterdetail', 'Backup', 'account'),
  field('created_by_id', 'lookup', 'Created By', 'app_user'),
]);
const account = object('account', [
  field('id', 'id', 'Id'),
  field('name', 'text', 'Name'),
  field('active', 'checkbox', 'Active'),
  field('owner_id', 'lookup', 'Account Owner', 'app_user'),
  field('created_date', 'datetime', 'Created Date'),
]);
const objects = ['contact', 'account', 'app_user'].map((name) => ({ name }) as ObjectInfo);
const withoutAccounts = objects.filter((o) => o.name !== 'account');

group('fields of related records', () => {
  it('needs each readable object once', () => {
    expect(relatedObjects(contact, objects)).toEqual(['account', 'app_user', 'contact']);
    expect(relatedObjects(contact, withoutAccounts)).toEqual(['app_user', 'contact']);
    // Кто создал и изменил запись, в счёт не идёт.
    expect(relatedObjects(object('x', [field('created_by_id', 'lookup', 'Created By', 'app_user')]), objects)).toEqual([]);
  });

  it('names fields by their reference', () => {
    const fields = relatedFields(contact, objects, [account]);
    expect(fields.map((f) => f.name)).toEqual(
      ['account_id', 'backup_id'].flatMap((link) =>
        ['name', 'active', 'owner_id', 'created_date'].map((name) => `${link}.${name}`),
      ),
    );
    expect(fields[0]?.label).toBe('Account › Name');
    expect(relatedFields(contact, withoutAccounts, [account])).toEqual([]);
  });

  it('offers product attributes as fields, also through a link', () => {
    const ram = field('attr.ram', 'text', 'RAM');
    const line = { ...object('quote_line', [field('name', 'text', 'Name')]), attributes: [ram] };
    const deal = object('deal', [field('quote_line_id', 'lookup', 'Quote Line', 'quote_line')]);
    const all = [...objects, { name: 'quote_line' } as ObjectInfo];
    expect(relatedFields(line, all, []).map((f) => [f.name, f.label])).toEqual([['attr.ram', 'Attributes › RAM']]);
    expect(relatedFields(deal, all, [line]).map((f) => f.name)).toEqual(['quote_line_id.name', 'quote_line_id.attr.ram']);
    expect(fieldGroups(line, allListFields(line, all, []).available).map((g) => g.label)).toEqual(['quote_line', 'Attributes']);
  });

  it('works in conditions like a field of the record', () => {
    const fields = relatedFields(contact, objects, [account]);
    const filter = toFilter(
      {
        items: [
          { field: 'account_id.active', operator: 'eq', value: 'false' },
          { field: 'account_id.owner_id', operator: 'eq', value: '005A' },
        ],
      },
      fields,
    );
    expect(filter.conditions[0]).toEqual({ field: 'account_id.active', op: 'eq', value: false });
    expect(filterRecordIds(filter, fields)).toEqual(['005A']);
    const names = { '005A': { name: 'Dana', object: 'app_user' } };
    expect(filter.conditions.map((c) => describeCondition(c, fields, names))).toEqual([
      'Account › Active is No',
      'Account › Account Owner is Dana',
    ]);
    const owner = fields.find((f) => f.name === 'account_id.owner_id')!;
    expect(filterOperators(owner).map((o) => o.op)).toContain('me');
  });
});

group('columns', () => {
  const { available, standard } = allListFields(contact, objects, [account]);

  it('are offered by the record they belong to', () => {
    expect(fieldGroups(contact, available)).toEqual([
      { link: '', label: 'contact', fields: ['name', 'account_id', 'owner_id', 'reports_to_id', 'backup_id', 'created_by_id'] },
      { link: 'account_id', label: 'Account', fields: ['name', 'active', 'owner_id', 'created_date'].map((f) => `account_id.${f}`) },
      { link: 'backup_id', label: 'Backup', fields: ['name', 'active', 'owner_id', 'created_date'].map((f) => `backup_id.${f}`) },
    ]);
  });

  it('do not include related fields by default', () => {
    expect(standard).toEqual(['name', 'account_id', 'owner_id', 'reports_to_id', 'backup_id']);
  });
});

group('order', () => {
  const fieldsFor = (list: ObjectInfo[]) => allListFields(contact, list, [account]).available;

  it('is offered for a reference only when its records are readable', () => {
    const reference = field('account_id', 'lookup', 'Account', 'account');
    expect(canSort(reference, objects)).toBe(true);
    expect(canSort(reference, withoutAccounts)).toBe(false);
    expect(canSort(field('tags', 'multipicklist', 'Tags'), objects)).toBe(false);
    expect(canSort(field('name', 'text', 'Name'), objects)).toBe(true);
  });

  it('falls back to the name when the records behind it are closed', () => {
    for (const sort of ['account_id', '-account_id', '-account_id.active', 'account_id.owner_id']) {
      expect(usableSort(sort, fieldsFor(objects), objects)).toBe(sort);
      expect(usableSort(sort, fieldsFor(withoutAccounts), withoutAccounts)).toBe('name');
    }
    const withoutUsers = objects.filter((o) => o.name !== 'app_user');
    expect(usableSort('account_id.owner_id', fieldsFor(withoutUsers), withoutUsers)).toBe('name');
    expect(usableSort('-owner_id.name', fieldsFor(withoutAccounts), withoutAccounts)).toBe('-owner_id.name');
    // Незнакомое поле разберёт сервер.
    expect(usableSort('-system_modstamp', fieldsFor(objects), objects)).toBe('-system_modstamp');
  });
});
