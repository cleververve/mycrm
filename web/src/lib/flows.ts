// Подписки «событие записи или кнопка → флоу во Flowman» (docs/flows.md). Без React и без сети.

import { ApiError, type DeliveryStatus, type FieldMeta, type Flow, type FlowDelivery, type FlowEvent, type FlowInput, type FlowKind, type FlowRun, type FlowRunStatus, type ObjectDescribe } from '../api';
import { availableListFields, detailFields } from './fields';
import { t } from './i18n';

/** Id в адресе страницы новой подписки. */
export const NEW_FLOW = 'new';
export const MAX_FLOWS = 20;
export const MAX_SENT_FIELDS = 100;
const SECRET_LENGTH = { min: 16, max: 200 };
export const DELIVERIES_PAGE = 50;

export const FLOW_EVENTS: { value: FlowEvent; label: string }[] = [
  { value: 'created', label: t('Created') },
  { value: 'changed', label: t('Changed') },
  { value: 'deleted', label: t('Deleted') },
  { value: 'restored', label: t('Restored') },
];
export const eventLabel = (event: FlowDelivery['event']) => (event === 'requested' ? t('Button pressed') : (FLOW_EVENTS.find((e) => e.value === event)?.label ?? event));

export const FLOW_KINDS: { value: FlowKind; label: string }[] = [
  { value: 'events', label: t('When a record changes') },
  { value: 'button', label: t('With a button on the record') },
];

export const DELIVERY_STATUSES: { value: DeliveryStatus; label: string }[] = [
  { value: 'pending', label: t('Waiting') },
  { value: 'sending', label: t('Sending') },
  { value: 'done', label: t('Delivered') },
  { value: 'failed', label: t('Failed') },
];
export const statusLabel = (status: DeliveryStatus) => DELIVERY_STATUSES.find((s) => s.value === status)?.label ?? status;

const RUN_STATUSES: Record<FlowRunStatus, string> = {
  started: t('Started', {}, 'run'),
  completed: t('Completed', {}, 'run'),
  failed: t('Failed', {}, 'run'),
  cancelled: t('Cancelled', {}, 'run'),
};
export const runStatusLabel = (status: FlowRunStatus) => RUN_STATUSES[status];

/** Что стало с запуском на карточке: что сказал Flowman, а до того — что с отправкой. */
export function runLabel(run: Pick<FlowRun, 'status' | 'run_status'>): string {
  if (run.run_status !== null) return runStatusLabel(run.run_status);
  return run.status === 'failed' ? t('Not delivered', {}, 'run') : t('Waiting to start');
}

/** Состояние запуска ещё переменится: доставка в пути или Flowman не сказал, чем он кончился. */
const isUnfinished = (run: FlowRun) => run.status === 'pending' || run.status === 'sending' || run.run_status === 'started';

const HOUR = 3_600_000;

/**
 * Ждать ли на карточке конца этого запуска: `at` — когда сервер ответил. Старше часа — нет: флоу без `onEnd` остаётся начатым
 * навсегда. Начатый «в будущем» — недавний: часы сервера спешат.
 */
export const isAwaited = (run: FlowRun, at: number) => isUnfinished(run) && at - Date.parse(run.created_date) < HOUR;

/**
 * Через сколько спросить снова, если уже спрашивали `asked` раз: от двух секунд до минуты. `null` — хватит, прошло около
 * четверти часа: флоу долгий или о конце не сообщает.
 */
export const nextLook = (asked: number): number | null => (asked >= 20 ? null : Math.min(60_000, 2000 * 1.5 ** asked));

/** Черновик страницы. Адрес и секрет сохранённой подписки сервер не показывает: пустые — прежние. */
export interface FlowDraft {
  kind: FlowKind;
  roles: Flow['roles'];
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
    kind: flow?.kind ?? 'events',
    roles: flow?.roles ?? [],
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

/** Тело запроса: пустые адрес и секрет не шлются, а то, чего у этого вида нет или за чем следить не для чего, — пустое. */
export function flowInput(draft: FlowDraft): FlowInput {
  const { kind, roles, ignored_user, url, secret, ...rest } = draft;
  const isButton = kind === 'button';
  return {
    ...rest,
    ...(isButton && { kind, roles: roles.map((role) => role.id) }),
    label: draft.label.trim(),
    events: isButton ? [] : draft.events,
    watched_fields: watchesFields(draft) ? draft.watched_fields : [],
    ignored_user_id: isButton ? null : (ignored_user?.id ?? null),
    ...(url.trim() !== '' && { url: url.trim() }),
    ...(secret !== '' && { secret }),
  };
}

/** Показаны ли на странице поля, за которыми следить. */
export const watchesFields = (draft: FlowDraft) => draft.kind === 'events' && draft.events.includes('changed');

/** Поля формы, у которых страница показывает ошибку. */
export type FlowField = keyof FlowInput;
export type FlowProblems = Partial<Record<FlowField, string>>;

/** Чего не хватает, чтобы сохранить. */
export function flowProblems(draft: FlowDraft, isNew: boolean): FlowProblems {
  const problems: FlowProblems = {};
  if (draft.label.trim() === '') problems.label = t('Give it a name.');
  if (draft.kind === 'button' && draft.roles.length === 0) problems.roles = t('Choose at least one role.');
  if (draft.kind === 'events' && draft.events.length === 0) problems.events = t('Choose at least one event.');
  if (isNew && draft.url.trim() === '') problems.url = t('Enter the webhook address of the flow.');
  if (draft.secret === '') {
    if (isNew) problems.secret = t('Enter or generate the signing secret.');
  } else if (draft.secret.length < SECRET_LENGTH.min || draft.secret.length > SECRET_LENGTH.max) {
    problems.secret = t('The secret must be {min} to {max} characters long.', SECRET_LENGTH);
  }
  return problems;
}

const FLOW_FIELDS: readonly string[] = ['label', 'is_active', 'kind', 'sent_fields', 'url', 'secret'] satisfies FlowField[];
/** Чего нет у другого вида подписки. */
const OWN_FIELDS: Record<FlowKind, readonly string[]> = {
  events: ['events', 'watched_fields', 'ignored_user_id'] satisfies FlowField[],
  button: ['roles'] satisfies FlowField[],
};

/** Отказ сервера — у поля, если оно сейчас на странице; иначе `null`, и сообщение встаёт над формой. */
export function refusedField(error: unknown, draft: FlowDraft): FlowProblems | null {
  if (!(error instanceof ApiError) || error.field === null) return null;
  // Элемент набора — `sent_fields.3`.
  const name = error.field.split('.')[0]!;
  if (!FLOW_FIELDS.includes(name) && !OWN_FIELDS[draft.kind].includes(name)) return null;
  if (name === 'watched_fields' && !watchesFields(draft)) return null;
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

/** Чтобы Flowman сообщал, чем кончился запуск: тоже для вставки в описание флоу. */
export const END_YAML = `onEnd:
  endpoint: "cred://api/flow-runs/\${ .payload.id }"
  credentials: mycrm
`;

/** Почему доставку не вернули в очередь. */
export function retryProblem(error: unknown): string {
  if (error instanceof ApiError && error.code === 'not_failed') return t('This delivery is no longer failed: it has already been retried.');
  if (error instanceof ApiError && error.code === 'too_old') {
    return t('This delivery is more than six days old and cannot be retried: Flowman may no longer remember it and would run the flow twice.');
  }
  return error instanceof Error ? error.message : String(error);
}
