// Подписки «сохранение записи или кнопка → флоу во Flowman» (docs/flows.md). Без React и без сети.

import {
  ApiError,
  type DeliveryStatus,
  type FieldMeta,
  type Flow,
  type FlowDelivery,
  type FlowEvent,
  type FlowInput,
  type FlowKind,
  type FlowOnFailure,
  type FlowRun,
  type FlowRunStatus,
  type ListFilter,
  type ObjectDescribe,
} from '../api';
import { availableListFields, detailFields } from './fields';
import { NO_FILTER, conditionsKey } from './filters';
import { t } from './i18n';

/** Страница подключения отдельного Flowman. */
export const FLOWMAN_PATH = '/flowman-connection';
/** Редактор встроенных флоу — другая страница того же сервера, а не часть этой (docs/embedded-flows.md). */
export const FLOWS_PATH = '/flowman/';
/** Запуски встроенных флоу — там же. */
export const RUNS_PATH = `${FLOWS_PATH}executions`;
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

export const FLOW_KINDS: { value: FlowKind; label: string; hint: string }[] = [
  {
    value: 'before',
    label: t('Before the record is saved'),
    hint: t('The flow can change the fields of the record or refuse the save. The person waits for it, so it has to answer within a few seconds.'),
  },
  {
    value: 'events',
    label: t('After the record is saved'),
    hint: t('For everything else: messages, other systems, other records. Nobody waits, and CRM tries again until Flowman accepts the event.'),
  },
  { value: 'button', label: t('When a button is pressed'), hint: t('A button on the page of the record, for the roles you choose.') },
];

/** Какие события бывают у вида: у возврата из корзины нет этапа «до сохранения». */
export const eventsOf = (kind: FlowKind) => (kind === 'before' ? FLOW_EVENTS.filter((e) => e.value !== 'restored') : FLOW_EVENTS);

export const ON_FAILURE: { value: FlowOnFailure; label: string }[] = [
  { value: 'refuse', label: t('Do not save the record') },
  { value: 'skip', label: t('Save without it') },
];

/** Откуда флоу: из списка Flowman, встроенного или подключённого, или по адресу webhook. */
export type FlowSource = 'list' | 'address';
export const FLOW_SOURCES: { value: FlowSource; label: string }[] = [
  { value: 'list', label: t('Choose from the list of Flowman') },
  { value: 'address', label: t('Webhook address') },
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

/** Flowman эту доставку ещё не принял. */
const isOnItsWay = (run: FlowRun) => run.status === 'pending' || run.status === 'sending';

/** Ждать ли на карточке конца этого запуска. Старше часа — нет: флоу без `onEnd` остаётся начатым навсегда. */
export const isAwaited = (run: FlowRun) => run.is_recent && (isOnItsWay(run) || run.run_status === 'started');

/** Отправляют давно, и сама карточка об этом больше не спрашивает: Flowman, наверное, выключен. */
export const isStuck = (run: FlowRun) => !run.is_recent && isOnItsWay(run);

/**
 * Через сколько спросить снова, если уже спрашивали `asked` раз: от двух секунд до минуты. `null` — хватит, прошло около
 * четверти часа: флоу долгий или о конце не сообщает.
 */
export const nextLook = (asked: number): number | null => (asked >= 20 ? null : Math.min(60_000, 2000 * 1.5 ** asked));

/**
 * Черновик страницы: и то, чего у выбранного сейчас вида нет, — переключили туда и обратно, а набранное на месте. Адрес и
 * секрет сохранённой подписки сервер не показывает: пустые — прежние.
 */
export interface FlowDraft {
  kind: FlowKind;
  roles: Flow['roles'];
  label: string;
  is_active: boolean;
  events: FlowEvent[];
  watched_fields: string[];
  /** Флоу нужен не всем записям, а тем, которым подходит `condition`. */
  is_filtered: boolean;
  condition: ListFilter | null;
  /** Номер недописанного условия: без него флоу получал бы больше записей, чем хотели. */
  unfinished: number | null;
  on_failure: FlowOnFailure;
  sent_fields: string[];
  ignored_user: Flow['ignored_user'];
  source: FlowSource;
  /** `is_own` — флоу встроенного Flowman, а не подключённого. */
  chosen: { id: number; name: string; is_own: boolean } | null;
  url: string;
  secret: string;
}

export function flowDraft(flow: Flow | null, hasList: boolean): FlowDraft {
  const isListed = flow === null ? hasList : flow.flow_id !== null;
  return {
    kind: flow?.kind ?? 'events',
    roles: flow?.roles ?? [],
    label: flow?.label ?? '',
    is_active: flow?.is_active ?? true,
    events: flow?.events ?? [],
    watched_fields: flow?.watched_fields ?? [],
    is_filtered: flow !== null && flow.condition !== null,
    condition: flow?.condition ?? null,
    unfinished: null,
    on_failure: flow?.on_failure ?? 'refuse',
    sent_fields: flow?.sent_fields ?? [],
    ignored_user: flow?.ignored_user ?? null,
    source: isListed ? 'list' : 'address',
    chosen: flow === null || flow.flow_id === null ? null : { id: flow.flow_id, name: flow.flow_name ?? '', is_own: flow.is_own },
    url: '',
    secret: '',
  };
}

/** Для сравнения черновиков: порядок ключей условия у базы и у страницы разный. */
export const draftKey = (draft: FlowDraft) => JSON.stringify({ ...draft, condition: conditionsKey(draft.condition ?? NO_FILTER) });

/** Флоу до сохранения бывает только из списка: webhook решения не ждёт. */
export const flowSource = (draft: FlowDraft): FlowSource => (draft.kind === 'before' ? 'list' : draft.source);

/** События, которые у выбранного вида бывают. */
export const draftEvents = (draft: FlowDraft): FlowEvent[] =>
  draft.kind === 'button' ? [] : draft.events.filter((event) => eventsOf(draft.kind).some((e) => e.value === event));

/** Показаны ли на странице поля, за которыми следить. */
export const watchesFields = (draft: FlowDraft) => draftEvents(draft).includes('changed');

/** Есть ли у подписки сохранённый адрес: пустые поля тогда значат «прежний». */
export const hasAddress = (flow: Flow | null) => flow !== null && flow.flow_id === null;

/** Есть ли у подписки журнал: у флоу до сохранения — лишь пока не разошлись доставки прежнего вида. */
export const hasDeliveries = (flow: Flow) => flow.kind !== 'before' || flow.counts.pending + flow.counts.failed > 0;

/** Тело запроса: только то, что бывает у выбранного вида и источника; пустые адрес и секрет не шлются. */
export function flowInput(draft: FlowDraft): FlowInput {
  const { kind, chosen, url, secret } = draft;
  const isButton = kind === 'button';
  return {
    ...(kind !== 'events' && { kind }),
    label: draft.label.trim(),
    is_active: draft.is_active,
    ...(isButton && { roles: draft.roles.map((role) => role.id) }),
    events: draftEvents(draft),
    watched_fields: watchesFields(draft) ? draft.watched_fields : [],
    sent_fields: draft.sent_fields,
    ignored_user_id: isButton ? null : (draft.ignored_user?.id ?? null),
    ...(!isButton && draft.is_filtered && draft.condition !== null && { condition: draft.condition }),
    ...(kind === 'before' && { on_failure: draft.on_failure }),
    ...(flowSource(draft) === 'list'
      ? chosen !== null && { flow_id: chosen.id, flow_name: chosen.name, ...(chosen.is_own && { is_own: true }) }
      : { ...(url.trim() !== '' && { url: url.trim() }), ...(secret !== '' && { secret }) }),
  };
}

/** Поля формы, у которых страница показывает ошибку. */
export type FlowField = Exclude<keyof FlowInput, 'flow_name'>;
export type FlowProblems = Partial<Record<FlowField, string>>;

/** Чего не хватает, чтобы сохранить; `keepsAddress` — прежний адрес уже есть. */
export function flowProblems(draft: FlowDraft, keepsAddress: boolean): FlowProblems {
  const problems: FlowProblems = {};
  const isButton = draft.kind === 'button';
  if (draft.label.trim() === '') problems.label = t('Give it a name.');
  if (isButton && draft.roles.length === 0) problems.roles = t('Choose at least one role.');
  if (!isButton && draftEvents(draft).length === 0) problems.events = t('Choose at least one event.');
  if (!isButton && draft.is_filtered) {
    if (draft.unfinished !== null) problems.condition = t('Condition {number} has no usable value: finish it or remove it.', { number: draft.unfinished });
    else if (draft.condition === null) problems.condition = t('Add at least one condition.');
  }
  if (flowSource(draft) === 'list') {
    if (draft.chosen === null) problems.flow_id = t('Choose a flow.');
    return problems;
  }
  if (!keepsAddress && draft.url.trim() === '') problems.url = t('Enter the webhook address of the flow.');
  if (draft.secret === '') {
    if (!keepsAddress) problems.secret = t('Enter or generate the signing secret.');
  } else if (draft.secret.length < SECRET_LENGTH.min || draft.secret.length > SECRET_LENGTH.max) {
    problems.secret = t('The secret must be {min} to {max} characters long.', SECRET_LENGTH);
  }
  return problems;
}

/** Поля, которые сейчас на странице. */
function shownFields(draft: FlowDraft): FlowField[] {
  const own: Record<FlowKind, FlowField[]> = {
    events: ['events', 'ignored_user_id'],
    before: ['events', 'ignored_user_id', 'on_failure'],
    button: ['roles'],
  };
  return [
    'label',
    'is_active',
    'kind',
    'sent_fields',
    ...own[draft.kind],
    ...(watchesFields(draft) ? (['watched_fields'] as const) : []),
    ...(draft.kind !== 'button' && draft.is_filtered ? (['condition'] as const) : []),
    ...(flowSource(draft) === 'list' ? (['flow_id'] as const) : (['url', 'secret'] as const)),
  ];
}

/** Отказ сервера — у поля, если оно сейчас на странице; иначе `null`, и сообщение встаёт над формой. */
export function refusedField(error: unknown, draft: FlowDraft): FlowProblems | null {
  if (!(error instanceof ApiError)) return null;
  // Отказ об условии называет поле записи, а не подписки.
  const isAboutCondition = error.code === 'invalid_filter' || error.code === 'unknown_field';
  // Элемент набора — `sent_fields.3`.
  const named = isAboutCondition ? 'condition' : error.field?.split('.')[0];
  const field = shownFields(draft).find((shown) => shown === (named === 'flow_name' ? 'flow_id' : named));
  return field === undefined ? null : { [field]: error.message };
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

/**
 * Запуск флоу из списка, тоже для описания. `credentials` — чтобы Flowman сообщал, чем кончился запуск: о встроенном CRM знает и
 * так, а решения ждёт.
 */
export const recordsYaml = (kind: FlowKind, isOwn: boolean) => `schedule:
  mycrm: ${isOwn || kind === 'before' ? '{}' : '{credentials: mycrm}'}
`;

/** Пример ответа флоу до сохранения: вместо полей и порога подставят свои. */
export const ANSWER_YAML = `do:
  - decide:
      set: |-
        \${ {changes: [.payload.records[]
          | if .record.discount > 30 then {index, reject: "Discount is over 30%"}
            elif .record.stage == "Won" then {index, set: {probability: 100}}
            else empty end]} }
`;

/** Почему доставку не вернули в очередь. */
export function retryProblem(error: unknown): string {
  if (error instanceof ApiError && error.code === 'not_failed') return t('This delivery is no longer failed: it has already been retried.');
  if (error instanceof ApiError && error.code === 'too_old') {
    return t('This delivery is more than six days old and cannot be retried: Flowman may no longer remember it and would run the flow twice.');
  }
  return error instanceof Error ? error.message : String(error);
}
