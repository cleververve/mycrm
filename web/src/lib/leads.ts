// Конвертация Lead: чистая логика формы, без React и без сети.

import type { ConvertLeadRequest, LeadConversion, ObjectDescribe, ObjectInfo, RecordData } from '../api';
import { t } from './i18n';

export const LEAD_OBJECT = 'lead';

/** Поля, которые заполняет конвертация; на стандартной форме видны только у конвертированного лида. */
export const CONVERSION_FIELDS = new Set([
  'is_converted',
  'converted_date',
  'converted_account_id',
  'converted_contact_id',
  'converted_opportunity_id',
]);

/** Конвертированный лид: его нельзя ни править, ни конвертировать повторно. */
export function isConvertedLead(object: string, record: RecordData | null): boolean {
  return object === LEAD_OBJECT && record?.is_converted === true;
}

export interface ConvertForm {
  accountMode: 'new' | 'existing';
  accountId: string;
  contactMode: 'new' | 'existing';
  contactId: string;
  createOpportunity: boolean;
  opportunityName: string;
  status: string;
}

/** Статусы, которые можно поставить лиду при конвертации: активные значения пиклиста. */
export function convertedStatusOptions(describe: ObjectDescribe): { value: string; label: string }[] {
  const values = describe.fields.find((f) => f.name === 'status')?.picklist_values ?? [];
  return values.filter((v) => v.active).map((v) => ({ value: v.value, label: v.label }));
}

/** Какие записи пользователь вправе создать при конвертации; остальные — только выбрать. */
export interface ConvertRights {
  account: boolean;
  contact: boolean;
  opportunity: boolean;
}

export function convertRights(objects: ObjectInfo[]): ConvertRights {
  const creatable = (name: string) => objects.some((o) => o.name === name && o.permissions.create);
  return { account: creatable('account'), contact: creatable('contact'), opportunity: creatable('opportunity') };
}

const DEFAULT_CONVERTED_STATUS = 'Closed - Converted';

/** Начальное состояние формы: создать всё, что можно; сделка названа по компании, как сделал бы сервер. */
export function initialConvertForm(lead: RecordData, describe: ObjectDescribe, can: ConvertRights): ConvertForm {
  const statuses = convertedStatusOptions(describe).map((s) => s.value);
  const company = typeof lead.company === 'string' ? lead.company : '';
  return {
    accountMode: can.account ? 'new' : 'existing',
    accountId: '',
    contactMode: can.contact ? 'new' : 'existing',
    contactId: '',
    createOpportunity: can.opportunity,
    opportunityName: `${company}-`,
    // Привычный статус, если он есть в списке; иначе пользователь выбирает сам.
    status: statuses.includes(DEFAULT_CONVERTED_STATUS) ? DEFAULT_CONVERTED_STATUS : '',
  };
}

/** Заполненные поля лида, которые при таком выборе в новые записи не перейдут: их имена. */
export function staysOnLead(conversion: LeadConversion, form: ConvertForm): string[] {
  const made = [...(form.accountMode === 'new' ? ['account'] : []), ...(form.contactMode === 'new' ? ['contact'] : []), ...(form.createOpportunity ? ['opportunity'] : [])];
  return conversion.fields.filter((f) => !f.to.some((object) => made.includes(object))).map((f) => f.name);
}

/** Что мешает отправить форму: поле и сообщение, либо `null`. */
export function validateConvert(form: ConvertForm): { field: string; message: string } | null {
  if (form.accountMode === 'existing' && form.accountId === '') {
    return { field: 'account', message: t('Choose an account or create a new one') };
  }
  if (form.contactMode === 'existing' && form.contactId === '') {
    return { field: 'contact', message: t('Choose a contact or create a new one') };
  }
  if (form.status === '') return { field: 'status', message: t('Choose the converted status') };
  return null;
}

/** Тело запроса: выбранные записи — только в режиме «существующая», название — только если сделка создаётся. */
export function convertRequest(form: ConvertForm): ConvertLeadRequest {
  const request: ConvertLeadRequest = { create_opportunity: form.createOpportunity, status: form.status };
  if (form.accountMode === 'existing') request.account_id = form.accountId;
  if (form.contactMode === 'existing') request.contact_id = form.contactId;
  const name = form.opportunityName.trim();
  if (form.createOpportunity && name !== '') request.opportunity_name = name;
  return request;
}
