import { describe, expect, it } from 'vitest';

import type { ObjectInfo, FieldMeta, ObjectDescribe, RecordData } from '../api';
import {
  convertRequest,
  convertedStatusOptions,
  convertRights,
  initialConvertForm,
  isConvertedLead,
  staysOnLead,
  validateConvert,
  type ConvertForm,
} from './leads';

function field(name: string, extra: Partial<FieldMeta> = {}): FieldMeta {
  return {
    name,
    label: name,
    type: 'text',
    required: false,
    read_only: false,
    system: false,
    custom: false,
    length: null,
    precision: null,
    scale: null,
    references: null,
    controlling_field: null,
    picklist_values: null,
    dependencies: null,
    rollup: null,
    formula: null,
    default_checked: null,
    track_history: false,
    searchable: false,
    external_id: false,
    money: false,
    text_format: null,
    ...extra,
  };
}

const status = (value: string, active = true) => ({ value, label: value.toUpperCase(), active, default: false });

function leadDescribe(statuses = [status('Open'), status('Closed - Converted'), status('Retired', false)]): ObjectDescribe {
  return {
    name: 'lead',
    label: 'Lead',
    key_prefix: '00Q',
    custom: false,
    name_format: null,
    sharing: 'read_write',
    permissions: { read: true, create: true, edit: true, delete: true, view_all: false, modify_all: false },
    child_relationships: [],
    fields: [
      field('name'),
      field('company'),
      field('status', { type: 'picklist', picklist_values: statuses }),
      field('is_converted', { type: 'checkbox', read_only: true }),
      field('converted_date', { type: 'date', read_only: true }),
      field('converted_account_id', { type: 'lookup', references: 'account', read_only: true }),
      field('converted_contact_id', { type: 'lookup', references: 'contact', read_only: true }),
      field('converted_opportunity_id', { type: 'lookup', references: 'opportunity', read_only: true }),
    ],
  };
}

const lead = (extra: Record<string, unknown> = {}) =>
  ({ id: '00Q000000000001AAA', name: 'Ann Lee', company: 'Globex', is_converted: false, ...extra }) as RecordData;

const ALL = { account: true, contact: true, opportunity: true };

describe('converted leads', () => {
  it('only a lead can be converted', () => {
    expect(isConvertedLead('lead', lead({ is_converted: true }))).toBe(true);
    expect(isConvertedLead('lead', lead())).toBe(false);
    expect(isConvertedLead('lead', null)).toBe(false);
    expect(isConvertedLead('account', lead({ is_converted: true }))).toBe(false);
  });

});

describe('convert form', () => {
  it('starts with everything new, the usual status and the opportunity named after the company', () => {
    expect(initialConvertForm(lead(), leadDescribe(), ALL)).toEqual({
      accountMode: 'new',
      accountId: '',
      contactMode: 'new',
      contactId: '',
      createOpportunity: true,
      opportunityName: 'Globex-',
      status: 'Closed - Converted',
    });
  });

  it('offers to create only what the role allows', () => {
    const object = (name: string, create: boolean) => ({ name, permissions: { create } }) as ObjectInfo;
    // Объекта, который пользователю не виден, в списке нет вовсе.
    const can = convertRights([object('account', false), object('contact', true)]);
    expect(can).toEqual({ account: false, contact: true, opportunity: false });
    expect(initialConvertForm(lead(), leadDescribe(), can)).toMatchObject({
      accountMode: 'existing',
      contactMode: 'new',
      createOpportunity: false,
    });
  });

  it('offers active statuses and makes the user choose when the usual one is gone', () => {
    const custom = leadDescribe([status('Open'), status('Won'), status('Closed - Converted', false)]);
    expect(convertedStatusOptions(custom)).toEqual([
      { value: 'Open', label: 'OPEN' },
      { value: 'Won', label: 'WON' },
    ]);
    const form = initialConvertForm(lead(), custom, ALL);
    expect(form.status).toBe('');
    expect(validateConvert(form)).toEqual({ field: 'status', message: 'Choose the converted status' });
    expect(validateConvert({ ...form, status: 'Won' })).toBeNull();
  });

  const base: ConvertForm = initialConvertForm(lead(), leadDescribe(), ALL);

  it('requires a record when an existing one is asked for', () => {
    expect(validateConvert(base)).toBeNull();
    expect(validateConvert({ ...base, accountMode: 'existing' })?.field).toBe('account');
    expect(validateConvert({ ...base, accountMode: 'existing', accountId: '001A' })).toBeNull();
    expect(validateConvert({ ...base, contactMode: 'existing' })?.field).toBe('contact');
    expect(validateConvert({ ...base, contactMode: 'existing', contactId: '003A' })).toBeNull();
  });

  it('names the fields that stay on the lead for what is chosen', () => {
    const conversion = { fields: [{ name: 'phone', to: ['account', 'contact'] }, { name: 'lead_source', to: ['opportunity'] }, { name: 'rating', to: [] }] };
    expect(staysOnLead(conversion, base)).toEqual(['rating']);
    expect(staysOnLead(conversion, { ...base, createOpportunity: false, accountMode: 'existing' })).toEqual(['lead_source', 'rating']);
    expect(staysOnLead(conversion, { ...base, accountMode: 'existing', contactMode: 'existing' })).toEqual(['phone', 'rating']);
  });

  it('sends only what the chosen options mean', () => {
    expect(convertRequest(base)).toEqual({
      create_opportunity: true,
      opportunity_name: 'Globex-',
      status: 'Closed - Converted',
    });
    // Запись, выбранная до возврата к «создать новую», не отправляется.
    expect(convertRequest({ ...base, accountId: '001A', contactId: '003A' })).not.toHaveProperty('account_id');
    expect(
      convertRequest({
        ...base,
        accountMode: 'existing',
        accountId: '001A',
        contactMode: 'existing',
        contactId: '003A',
        createOpportunity: false,
        opportunityName: 'Ignored',
        status: 'Open',
      }),
    ).toEqual({ account_id: '001A', contact_id: '003A', create_opportunity: false, status: 'Open' });
    // Пустое название — сервер назовёт сделку сам.
    expect(convertRequest({ ...base, opportunityName: '  ' })).not.toHaveProperty('opportunity_name');
    expect(convertRequest({ ...base, opportunityName: ' Renewal ' }).opportunity_name).toBe('Renewal');
  });
});
