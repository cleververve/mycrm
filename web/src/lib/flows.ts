// Подписки «событие записи → флоу во Flowman» (docs/flows.md). Без React и без сети.

import { ApiError, type DeliveryStatus, type FieldMeta, type Flow, type FlowEvent, type FlowInput, type ObjectDescribe } from '../api';
import { availableListFields, detailFields } from './fields';

/** Id в адресе страницы новой подписки. */
export const NEW_FLOW = 'new';
export const MAX_FLOWS = 20;
export const MAX_SENT_FIELDS = 100;
const SECRET_LENGTH = { min: 16, max: 200 };
export const DELIVERIES_PAGE = 50;

export const FLOW_EVENTS: { value: FlowEvent; label: string }[] = [
  { value: 'created', label: 'Created' },
  { value: 'changed', label: 'Changed' },
  { value: 'deleted', label: 'Deleted' },
  { value: 'restored', label: 'Restored' },
];
export const eventLabel = (event: FlowEvent) => FLOW_EVENTS.find((e) => e.value === event)?.label ?? event;

export const DELIVERY_STATUSES: { value: DeliveryStatus; label: string }[] = [
  { value: 'pending', label: 'Waiting' },
  { value: 'sending', label: 'Sending' },
  { value: 'done', label: 'Delivered' },
  { value: 'failed', label: 'Failed' },
];
export const statusLabel = (status: DeliveryStatus) => DELIVERY_STATUSES.find((s) => s.value === status)?.label ?? status;

/** Черновик страницы. Адрес и секрет сохранённой подписки сервер не показывает: пустые — прежние. */
export interface FlowDraft {
  label: string;
  is_active: boolean;
  events: FlowEvent[];
  watched_fields: string[];
  sent_fields: string[];
  ignored_user: Flow['ignored_user'];
  url: string;
  secret: string;
}

export function flowDraft(flow: Flow | null): FlowDraft {
  return {
    label: flow?.label ?? '',
    is_active: flow?.is_active ?? true,
    events: flow?.events ?? [],
    watched_fields: flow?.watched_fields ?? [],
    sent_fields: flow?.sent_fields ?? [],
    ignored_user: flow?.ignored_user ?? null,
    url: '',
    secret: '',
  };
}

/** Тело запроса: пустые адрес и секрет не шлются, а поля, за которыми следить не для чего, — пустым набором. */
export function flowInput(draft: FlowDraft): FlowInput {
  const { ignored_user, url, secret, ...rest } = draft;
  return {
    ...rest,
    label: draft.label.trim(),
    watched_fields: draft.events.includes('changed') ? draft.watched_fields : [],
    ignored_user_id: ignored_user?.id ?? null,
    ...(url.trim() !== '' && { url: url.trim() }),
    ...(secret !== '' && { secret }),
  };
}

/** Поля формы, у которых страница показывает ошибку. */
export type FlowField = keyof FlowInput;
export type FlowProblems = Partial<Record<FlowField, string>>;

/** Чего не хватает, чтобы сохранить. */
export function flowProblems(draft: FlowDraft, isNew: boolean): FlowProblems {
  const problems: FlowProblems = {};
  if (draft.label.trim() === '') problems.label = 'Give it a name.';
  if (draft.events.length === 0) problems.events = 'Choose at least one event.';
  if (isNew && draft.url.trim() === '') problems.url = 'Enter the webhook address of the flow.';
  if (draft.secret === '') {
    if (isNew) problems.secret = 'Enter or generate the signing secret.';
  } else if (draft.secret.length < SECRET_LENGTH.min || draft.secret.length > SECRET_LENGTH.max) {
    problems.secret = `The secret must be ${SECRET_LENGTH.min} to ${SECRET_LENGTH.max} characters long.`;
  }
  return problems;
}

const FLOW_FIELDS: readonly string[] = ['label', 'is_active', 'events', 'watched_fields', 'sent_fields', 'ignored_user_id', 'url', 'secret'] satisfies FlowField[];

/** Отказ сервера — у поля, если оно сейчас на странице; иначе `null`, и сообщение встаёт над формой. */
export function refusedField(error: unknown, draft: FlowDraft): FlowProblems | null {
  if (!(error instanceof ApiError) || error.field === null) return null;
  // Элемент набора — `sent_fields.3`.
  const name = error.field.split('.')[0]!;
  if (!FLOW_FIELDS.includes(name)) return null;
  if (name === 'watched_fields' && !draft.events.includes('changed')) return null;
  return { [name]: error.message };
}

/** У формулы нет хранимого значения: на миг события его нет. */
const stored = (field: FieldMeta) => field.formula === null;

/** Поля, которые можно отправить; Id отправляется всегда. */
export const sendableFields = (describe: ObjectDescribe) => availableListFields(describe).filter(stored);

/** Поля, за которыми можно следить: «кто и когда» меняется при каждом сохранении либо никогда. */
export const watchableFields = (describe: ObjectDescribe) => detailFields(describe).filter(stored);

/** Новый секрет подписи: 32 случайных байта. */
export function generateSecret(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Как назвать во Flowman запись credentials, в `api_key` которой лежит секрет. */
export const credentialName = (object: string) => `crm-${object}`;

/**
 * Запуск флоу для вставки в его описание. Секрета здесь нет: Flowman берёт его из своих credentials по имени
 * (`hmac.credential`), а `hmac` без имени не сохраняет.
 */
export function webhookYaml(object: string): string {
  return `schedule:
  webhook:
    respond: accepted
    dedupe:
      key: ".payload.id"
    hmac:
      credential: ${credentialName(object)}
`;
}

/** Почему доставку не вернули в очередь. */
export function retryProblem(error: unknown): string {
  if (error instanceof ApiError && error.code === 'not_failed') return 'This delivery is no longer failed: it has already been retried.';
  if (error instanceof ApiError && error.code === 'too_old') {
    return 'This delivery is more than six days old and cannot be retried: Flowman may no longer remember it and would run the flow twice.';
  }
  return error instanceof Error ? error.message : String(error);
}

export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
