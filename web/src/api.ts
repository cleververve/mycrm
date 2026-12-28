// Клиент HTTP API сервера mycrm.
import { withCode } from './lib/errorCode';
import { language as spoken, t } from './lib/i18n';
import { requestLanguage } from './lib/languages';


export type FieldType =
  | 'id'
  | 'autonumber'
  | 'text'
  | 'textarea'
  | 'integer'
  | 'decimal'
  | 'checkbox'
  | 'date'
  | 'datetime'
  | 'picklist'
  | 'multipicklist'
  | 'lookup'
  | 'masterdetail'
  | 'attributes';

/** Ежедневные копии базы (`GET /api/backups`): `last` — секунды с 1970 года. */
export interface BackupState {
  problem: 'failed' | 'late' | null;
  last: number | null;
}

export interface PicklistValue {
  value: string;
  label: string;
  active: boolean;
  default: boolean;
  /** Только у статуса квоты: с ним квота считается принятой. */
  accepted?: boolean;
  /** Только у стадии сделки (docs/sales-forecast.md). */
  stage?: StageOutcome;
}

export type StageType = 'open' | 'won' | 'lost';

/** Что стадия значит для прогноза. У закрытой вероятность и категория следуют из типа. */
export interface StageOutcome {
  type: StageType;
  probability: number;
  category: string;
}

export type RollupFunction = 'count' | 'sum' | 'min' | 'max';

/** Что считает сводное поле: итог по записям дочернего объекта. */
export interface RollupInfo {
  object: string;
  /** Поле дочернего объекта, которое ссылается на этот. */
  relationship: string;
  function: RollupFunction;
  /** Поле, по которому считается итог; у `count` его нет. */
  field: string | null;
}

export interface FieldMeta {
  name: string;
  label: string;
  /** Подпись до перевода, когда показан перевод. */
  source_label?: string;
  type: FieldType;
  required: boolean;
  /** Поле не меняют ни в новых, ни в существующих записях: по природе или по правам ролей. */
  read_only: boolean;
  /**
   * Роли дают поле не везде: `create` — только для чтения в новых записях, `edit` — в
   * существующих. Ключа нет — ограничения нет (или поле `read_only`). Формы читают `read_only`
   * описания, приведённого к виду сохранения, — `describeFor` в `lib/fields.ts`.
   */
  read_only_on?: 'create' | 'edit';
  system: boolean;
  /** Создано в менеджере объектов: можно удалить и менять не только подпись. */
  custom: boolean;
  length: number | null;
  precision: number | null;
  scale: number | null;
  /** Для lookup и master-detail: объект, на запись которого ссылается поле. */
  references: string | null;
  controlling_field: string | null;
  picklist_values: PicklistValue[] | null;
  /** Значение управляющего поля -> доступные значения этого пиклиста. */
  dependencies: Record<string, string[]> | null;
  /** Заполнено у сводного поля (roll-up summary); его `type` — тип результата. */
  rollup: RollupInfo | null;
  /** Текст формулы (`docs/formula-fields.md`); приходит только администратору, `type` — тип значения. */
  formula: string | null;
  /** У флажка: отмечен ли он у новой записи по умолчанию. */
  default_checked: boolean | null;
  /** Изменения поля пишутся в историю записи (`docs/field-history.md`). */
  track_history: boolean;
  /** Поле участвует в глобальном поиске (`docs/global-search.md`); у Name — всегда. */
  searchable: boolean;
  /** Свой ключ записи — External ID (`docs/import-by-key.md`): уникален без учёта регистра и пробелов по краям. */
  external_id: boolean;
  /** Сумма в валюте записи: отчёты пересчитывают её по курсу (`docs/currencies.md`). */
  money: boolean;
  /** Что за текст в поле: `phone` — номер телефона, по нему звонок находит запись (`docs/phone-calls.md`). */
  text_format: 'phone' | null;
}

/** Права на записи объекта: в роли либо у текущего пользователя. */
export interface Permissions {
  read: boolean;
  create: boolean;
  edit: boolean;
  delete: boolean;
  /** Видеть чужие записи независимо от настройки объекта. */
  view_all: boolean;
  /** Менять и удалять чужие записи независимо от настройки объекта. */
  modify_all: boolean;
}

/** Доступ роли к полю (docs/field-permissions.md): нет поля, только чтение, чтение и правка. */
export type FieldAccess = 'none' | 'read' | 'edit';

/** Настраиваемое поле объекта в карточке роли. */
export interface RoleField {
  name: string;
  label: string;
  access: FieldAccess;
  /** Поле по природе только для чтения: `edit` ему не дают. */
  read_only: boolean;
}

/** Права роли: на объекты и на их настраиваемые поля (пользователей, ролей и групп нет ни там, ни там). */
export interface RolePermissions {
  permissions: Record<string, Permissions>;
  /** Поля в порядке описания объекта. */
  fields: Record<string, RoleField[]>;
}

/**
 * Тело сохранения прав роли: меняются только названные права на объекты и на поля (`none`
 * закрывает поле), остальные остаются как были.
 */
export interface RolePermissionsInput {
  permissions?: Record<string, Partial<Permissions>>;
  fields?: Record<string, Record<string, FieldAccess>>;
}

/**
 * Роль пользователя в перечне ролей пользователя или пользователей роли (docs/user-roles.md).
 * У основной роли (`main`, только в перечне пользователей роли) автора и даты нет.
 */
export interface RoleAssignment {
  user_id: string;
  user_name: string;
  role_id: string;
  role_name: string;
  /** Роль лежит в корзине: прав она не даёт, но назначение остаётся. */
  role_deleted: boolean;
  /** Основная роль пользователя (поле «Role»), а не дополнительная. */
  main: boolean;
  /** Кто назначил роль; `null` у основной или если этого пользователя уже нет. */
  created_by_id: string | null;
  created_by_name: string | null;
  /** Когда назначили; `null` у основной. */
  created_date: string | null;
}

/**
 * Участник группы (docs/user-groups.md): пользователь, роль или другая группа — не `null` ровно
 * одна пара, `user_*`, `role_*` или `member_group_*`.
 */
export interface GroupMember {
  group_id: string;
  group_name: string;
  user_id: string | null;
  user_name: string | null;
  role_id: string | null;
  role_name: string | null;
  member_group_id: string | null;
  member_group_name: string | null;
  /** Участник лежит в корзине: доступа он не получает, но в составе остаётся. */
  deleted: boolean;
  /** Кто добавил; `null`, если этого пользователя уже нет. */
  created_by_id: string | null;
  created_by_name: string | null;
  created_date: string;
}

/** Что дают пользователю все его роли вместе и какая роль дала каждое право (Id ролей). */
export interface UserRights {
  /** Администратору открыто всё, что бы ни давали роли. */
  is_admin: boolean;
  /** Действующие роли: основная первой, остальные по названию; ролей из корзины нет. */
  roles: { id: string; name: string; main: boolean }[];
  /** Объекты, на которые роли что-то дают. */
  objects: Record<string, Record<keyof Permissions, string[]>>;
}

/** Настраиваемое поле объекта: роли, которые дают его видеть, задать в новой записи и править в существующей. */
export interface UserFieldRights {
  name: string;
  label: string;
  read_only: boolean;
  read: string[];
  create: string[];
  edit: string[];
}

/** Доступ к записям, которыми владеет другой: скрыты, только чтение, чтение и правка. */
export type Sharing = 'private' | 'related' | 'read' | 'read_write';

/** Настройки доступа к чужим записям; меняются только названные. */
export interface SharingSettings {
  sharing?: Sharing;
  manager_access?: boolean;
  record_visibility?: boolean;
}

export interface ObjectInfo {
  name: string;
  label: string;
  key_prefix: string;
  name_format: string | null;
  /** Создан в менеджере объектов: его можно удалить. */
  custom: boolean;
  /** `master` — дочерний объект master-detail: доступ как у главной записи. */
  sharing: Sharing | 'master';
  /** Получают ли руководители доступ к записям подчинённых; нет ключа — получают. */
  manager_access?: boolean;
  /** Есть ли у записи своя область видимости — поле `visibility` (docs/activities.md). */
  record_visibility?: boolean;
  /** Права текущего пользователя. */
  permissions: Permissions;
}

/** Поле другого объекта, ссылающееся на этот. */
export interface ChildRelationship {
  object: string;
  field: string;
  type: 'lookup' | 'masterdetail';
}

export interface ObjectDescribe extends ObjectInfo {
  /** Записи объекта согласуют (docs/approvals.md). Сервер до MC-33 ключа не отдаёт. */
  approvals?: boolean;
  fields: FieldMeta[];
  /** Поля `attr.*` — атрибуты продуктов (docs/attributes.md); только у объектов с полем `attributes`. */
  attributes?: FieldMeta[];
  child_relationships: ChildRelationship[];
  /** Тексты записей переводят (`components/RecordTranslations.tsx`). */
  translated?: boolean;
  /** Объекты, записи которых показывает лента активностей (docs/activities.md); нет ключа — ленты нет. */
  activities?: string[];
  /** У записей бывают планы действий (docs/action-plans.md). */
  action_plans?: boolean;
  /** По каким полям доска узнаёт завершённые записи и когда их завершили (docs/board.md); `null` — срока у доски нет. */
  closing?: { flag: string; date: string } | null;
}

/** Что текущий пользователь может делать с этой записью. */
export interface RecordAccess {
  /** `false` только в ответе на сохранение: запись отдана другому и больше не видна. */
  read: boolean;
  edit: boolean;
  delete: boolean;
  /**
   * Вправе ли пользователь вести перечень ручного доступа к записи (docs/record-sharing.md).
   * В ответах сервера до MC-15 ключа нет — это то же, что `false`.
   */
  share?: boolean;
}

/** Уровень ручного доступа к записи: видит или видит и меняет. */
export type ShareAccess = 'read' | 'edit';

/**
 * Строка перечня ручного доступа к записи. Получатель — пользователь, роль или группа: не `null`
 * ровно одна пара, `user_*`, `role_*` или `group_*`.
 */
export interface RecordShare {
  user_id: string | null;
  user_name: string | null;
  role_id: string | null;
  role_name: string | null;
  group_id: string | null;
  group_name: string | null;
  /** Получатель лежит в корзине. */
  deleted: boolean;
  access: ShareAccess;
  /** Кто открыл запись; `null`, если этого пользователя уже нет. */
  created_by_id: string | null;
  created_by_name: string | null;
  created_date: string;
}

/** Запись, открытая вручную, в обзоре для администратора. */
interface SharedRecord {
  record_id: string;
  /** `null` — только если строки записи нет. */
  record_name: string | null;
  /** Запись лежит в корзине (перечень она хранит). */
  record_deleted: boolean;
}

/**
 * Что открыто пользователю (обзор администратора, `GET /api/users/{id}/shares`): строки, где
 * получатель — он сам (`role_id` и `group_id` — `null`), одна из его ролей или групп не из корзины.
 */
export interface UserShare extends SharedRecord {
  object: string;
  object_label: string;
  role_id: string | null;
  role_name: string | null;
  group_id: string | null;
  group_name: string | null;
  access: ShareAccess;
  created_by_id: string | null;
  created_by_name: string | null;
  created_date: string;
}

/** Строка перечня записи объекта (обзор администратора, `GET /api/objects/{object}/shares`). */
export interface ObjectShare extends RecordShare, SharedRecord {}

/** Страница обзора ручного доступа: строки и сколько их всего. */
export interface SharesPage<T> {
  shares: T[];
  total: number;
}

export type RecordData = Record<string, unknown> & {
  id: string;
  name: string;
  /** Есть у одной записи; в списке — только если его попросили (`ListQuery.access`). */
  _access?: RecordAccess;
  /** Есть у одной записи, если у объекта есть сводные суммы по записям в разных валютах (`docs/currencies.md`). */
  _totals?: Record<string, RecordTotal>;
  /** Название на языке пользователя, где оно другое: в списках и подсказках. */
  _shown_name?: string;
};

/** Сводная сумма, чьи слагаемые приведены к одной валюте. */
export interface RecordTotal {
  currency: string;
  /** Почему итог пуст: нет курса, не посчитан итог, который складывают, либо число не помещается в поле; `null` — посчитан или складывать нечего. */
  reason: 'rates' | 'totals' | 'too_large' | null;
  /** Каких курсов нет и с какого дня; пусто и тогда, когда хоть часть складываемых записей от пользователя закрыта. */
  missing: { currency: string; date: string; records: number }[];
}

export interface RecordList {
  records: RecordData[];
  /** Сколько записей отобрано; с `total: false` в запросе этого ключа нет. */
  total: number;
  limit: number;
  offset: number;
  /** С `after` в запросе: место, с которого идёт следующая страница; `null` — эта последняя либо дальше ведёт только `offset`. */
  next?: string | null;
}

/** Запись в корзине. */
export interface BinRecord {
  id: string;
  object: string;
  name: string;
  deleted_by: { id: string; name: string };
  deleted_date: string;
  /** Сколько дочерних записей удалено вместе с этой. */
  details: number;
}

export interface BinList {
  records: BinRecord[];
  total: number;
  limit: number;
  offset: number;
}

export interface BinQuery {
  limit?: number;
  offset?: number;
  /** `name`, `object`, `deleted_by` или `deleted_date`; с минусом впереди — по убыванию. */
  sort?: string;
  q?: string;
  /** Имена объектов через запятую. */
  object?: string;
  /** Только удалённые самим пользователем. */
  mine?: boolean;
  /** Id удаливших через запятую. */
  deleted_by?: string;
  /** Дни `YYYY-MM-DD` включительно, по часовому поясу клиента. */
  deleted_from?: string;
  deleted_to?: string;
}

/** Пользователь, удаливший что-то из того, что видно в корзине. */
export interface BinDeleter {
  id: string;
  name: string;
}

/** Импорт CSV: `insert` — каждая строка создаёт запись, `upsert` — строка с Id меняет её. */
export type ImportMode = 'insert' | 'upsert';

/** Пачка строк импорта: текст ячеек по API-именам полей (docs/csv-import-export.md). */
export interface ImportRequest {
  mode: ImportMode;
  /** Только в `upsert`: поле-ключ, по которому ищется запись строки вместо Id (docs/import-by-key.md). */
  key?: string;
  /** Пояс, в котором читается дата со временем без пояса. */
  time_zone: string;
  /** Где-то в файле дробная часть отделена запятой: «12.500» тогда неоднозначно. */
  decimal_comma?: true;
  /** Ничего не сохранять, а ответить, что получилось бы. */
  preview?: true;
  /** Не сохранять пачку, которая приняла бы квоту, а спросить о ней. */
  ask?: true;
  rows: Record<string, string>[];
}

/** Квота, которую приняло бы действие; без ключа — роль поля не видит. */
export interface AcceptedQuote {
  id: string;
  effective_date?: string | null;
  /** Последний день предложения; его может и не быть. */
  valid_until?: string;
}

/** Без `results` — пачка не сохранена: с `ask` она сначала спрашивает о квотах, которые примет. */
export interface ImportAnswer {
  results?: ImportResult[];
  accepts?: AcceptedQuote[];
}

/** Итог строки импорта. */
export type ImportResult =
  | { id: string; action: 'created' | 'updated' | 'unchanged' }
  | { error: { code: string; message: string; field: string | null } };

/** Пакетное сохранение (docs/bulk-save.md): запись с `id` меняется, без него создаётся. */
export interface BatchRequest {
  /** Первая же ошибка отменяет всю пачку (`rolled_back` у остальных); по умолчанию сохраняется всё, что можно. */
  all_or_none?: boolean;
  /** От 1 до 200 записей; значения — как в `createRecord`/`updateRecord`. */
  records: Record<string, unknown>[];
}

/** Итог записи пачки; ошибка устроена как тело обычной ошибки ответа. */
export type BatchResult =
  | { id: string; action: 'created' | 'updated' }
  | {
      error: {
        code: string;
        message: string;
        field: string | null;
        errors?: FieldError[];
      };
    };

export interface RecordName {
  name: string;
  object: string;
}

export type NameMap = Record<string, RecordName>;

/** Одна из нескольких ошибок ответа: сработавшее правило проверки. */
export interface FieldError {
  message: string;
  field: string | null;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Поле, к которому относится ошибка, если сервер его назвал. */
    readonly field: string | null,
    /** Все ошибки по отдельности, когда их несколько; иначе пусто. */
    readonly errors: FieldError[] = [],
    /** Номер строки: квоты — на которой остановился расчёт, кода — которую не разобрать (`invalid_script`). */
    readonly line: number | null = null,
    /** То же у группы строк. */
    readonly group: number | null = null,
    /** Номер запроса у ошибки 5xx; в `message` он уже есть. */
    readonly requestId: string | null = null,
  ) {
    super(withCode(message, requestId));
    this.name = 'ApiError';
  }
}

/** Часовой пояс браузера: в нём сервер считает дни в фильтрах и правилах проверки. */
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

let onUnauthorized: (() => void) | null = null;

/** Что делать, когда сервер перестал узнавать сессию: приложение показывает вход. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

/** `x-language` — на каком языке отвечать; без него ответ — как в базе: страницам настройки нужны сами названия. */
type Named = boolean | 'source';
/** `named` — на языке пользователя и на странице настройки; `'source'` — исходные названия на любой. */
function pageHeaders(named: Named = false): Record<string, string> {
  const language = named === 'source' ? null : requestLanguage(named ? '' : undefined);
  // Названия нужны исходные, а сообщения и тогда — на языке пользователя.
  const code = language ?? spoken().code;
  return { 'x-time-zone': timeZone(), ...(code !== 'en' && { [language ? 'x-language' : 'x-message-language']: code }) };
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal, named: Named = false): Promise<T> {
  const headers = pageHeaders(named);
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`/api${path}`, {
    method,
    signal,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return answer<T>(response);
}

/** Файл, который составил сервер. */
export interface ServerFile {
  name: string;
  content: Blob;
}

async function requestFile(method: string, path: string, body?: unknown): Promise<ServerFile> {
  const headers = pageHeaders();
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) return answer<ServerFile>(response);
  const name = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1];
  return { name: name ?? 'quote.pdf', content: await response.blob() };
}

/** Ответ с отказом. */
export interface ErrorAnswer {
  error: { code: string; message: string; field?: string | null; errors?: FieldError[]; line?: number | null; group?: number | null; request_id?: string };
}

async function answer<T>(response: Response): Promise<T> {
  if (response.status === 204) {
    return undefined as T;
  }
  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    // Не JSON: например, прокси ответил страницей ошибки, пока сервер не запущен.
  }
  if (!response.ok) {
    const error = (payload as { error?: Partial<ErrorAnswer['error']> } | null)?.error;
    // 401 с этим кодом — сессии нет или она кончилась; неверный пароль приходит с другим кодом.
    if (response.status === 401 && error?.code === 'unauthorized') onUnauthorized?.();
    throw new ApiError(
      response.status,
      error?.code ?? 'http_error',
      error?.message ?? t('Request failed with status {status}', { status: response.status }),
      error?.field ?? null,
      Array.isArray(error?.errors) ? error.errors : [],
      error?.line ?? null,
      error?.group ?? null,
      error?.request_id ?? null,
    );
  }
  return payload as T;
}

/** Шаг цены: `before` нет у первого — цены прайс-листа. Числа — текстом. */
export interface PriceStep {
  /** Процедура, которая считала цену, — у первого шага, если это не стандартная. */
  procedure?: string;
  /** Вид шага (docs/quotes.md): по нему сервер решает, показать ли его. */
  kind?: string;
  label: string;
  before: string | null;
  after: string;
  /** Прайсовая цена — `percent` процентов от чистых цен других строк на сумму `base` (docs/derived-prices.md). */
  percent?: string;
  base?: string;
}

/** Квота, посчитанная сервером. */
export type AttributeType = 'Text' | 'Number' | 'Checkbox' | 'Date' | 'List';

/** Какой план действий начать у строки заказа с этим продуктом (docs/orders.md). */
/** Клиент в биллинге (docs/billing.md); суммы — текстом. */
export interface AccountBilling {
  /** `null` — поле роли закрыто. */
  on_hold: boolean | null;
  balances: { currency: string; due: string; overdue: string; credit: string }[];
  upcoming: { date: string; currency: string; amount: string }[];
  /** Разовое, которое выставят по исполнении. */
  awaiting: { currency: string; amount: string }[];
  /** Может ли пользователь напомнить о долге. */
  may_remind: boolean;
}

export interface BillingSettings {
  invoice_format: string;
  credit_format: string;
  next_invoice: number;
  next_credit: number;
  payment_days: number;
  time_zone: string | null;
  /** На какой день просрочки пора каждая ступень напоминания. */
  reminder_days: [number, number, number];
}

/** Письмо со счётом (docs/invoice-email.md). */
export interface InvoiceEmail {
  id: number;
  /** `unknown` — связь оборвалась, и ушло ли письмо, неизвестно. */
  status: 'sending' | 'sent' | 'failed' | 'unknown';
  /** Id и имя отправителя. */
  sent_by_id: string | null;
  sent_by: string | null;
  created_date: string;
  recipients: string[];
  /** `null` — письмо чужое, и в нём есть то, что пользователю закрыто; тогда же и `recipients` может быть пуст. */
  subject: string | null;
  body: string | null;
  /** Название шаблона документа при отправке; `null` — письмо старше MC-89, нет — напоминание. */
  template?: string | null;
  /** Слова почтового сервера. */
  error: string | null;
}

/** Почему письмо о счёте может быть лишним. Другой документ — без Id и номера, если пользователь его не видит. */
export interface InvoiceStanding {
  /** Кредит-нота, которая отменила счёт. */
  credited_by: { id: string | null; name: string | null } | null;
  /** Счёт, который отменяет эта кредит-нота. */
  credits: { id: string | null; name: string | null } | null;
  /** Остатка нет; `null` — пользователю это не видно. */
  is_paid: boolean | null;
}

export interface InvoiceEmailDraft extends InvoiceStanding {
  /** От кого уйдёт письмо; `null` — почта не настроена. */
  from: string | null;
  /** Пусто — у клиента нет адреса для счетов; `null` — пользователю он не виден. */
  to: string | null;
  /** Часть счёта пользователю закрыта: отправить его он не может. */
  is_partial: boolean;
  subject: string;
  body: string;
  file: string;
  /** Id шаблона, по которому это письмо, и отпечаток его содержимого: с ними письмо и отправляют. */
  template: string;
  template_version: string;
  /** Из чего выбирают шаблон письма и документа; обычный — первым. */
  templates: Pick<QuoteTemplate, 'id' | 'label' | 'is_default'>[];
  /** Счёт отмечен как не отправляемый по почте. */
  skip_email: boolean;
  contacts: { name: string; email: string }[];
  /** Новые впереди. */
  emails: InvoiceEmail[];
}

/** Выставленный счёт, который клиенту ещё не отправляли; `null` — пользователю не видно. */
export interface UnsentInvoice extends InvoiceStanding {
  id: string;
  name: string;
  kind: string | null;
  account: { id: string; name: string | null } | null;
  /** Пусто — у клиента нет адреса для счетов. */
  to: string | null;
  total: string | null;
  currency: string | null;
  issue_date: string | null;
  due_date: string | null;
  last: Pick<InvoiceEmail, 'id' | 'status' | 'error'> | null;
  may_send: boolean;
}

export interface UnsentList {
  from: string | null;
  /** Часть любого счёта пользователю закрыта: отправить он не может ни одного. */
  is_partial: boolean;
  /** Вправе ли пользователь отметить счёт как не отправляемый. */
  may_skip: boolean;
  invoices: UnsentInvoice[];
  /** Всего, вместе с непоказанными. */
  total: number;
}

/** Просроченный счёт клиента. */
export interface OverdueInvoice {
  id: string;
  name: string;
  currency: string | null;
  total: string;
  balance: string;
  due_date: string;
  /** Сколько дней просрочен. */
  days: number;
  is_paused: boolean;
  remind_after: string | null;
  remind_note: string | null;
  /** Сколько раз о нём уже писали. */
  reminders: number;
  /** Счёт, который пользователь менять не может, он и не напоминает. */
  may_remind: boolean;
}

export type ReminderStep = 1 | 2 | 3;

export interface PaymentReminder extends InvoiceEmail {
  step: ReminderStep;
  /** Номера счетов, которые пользователь видит. */
  invoices: string[];
}

export interface ReminderDraft extends Pick<InvoiceEmailDraft, 'from' | 'to' | 'is_partial' | 'subject' | 'body' | 'contacts'> {
  account: { id: string; name: string | null };
  step: ReminderStep;
  /** Какая ступень следующая после прежних писем. */
  next_step: ReminderStep;
  /** С какого дня она пора; `null` — последняя уже была или писать не о чем. */
  remind_on: string | null;
  is_due: boolean;
  /** Id счетов, о которых письмо. */
  chosen: string[];
  /** О каких письмо было бы, если не выбирать. */
  offered: string[];
  /** Все просроченные, самые давние впереди. */
  invoices: OverdueInvoice[];
  /** Что осталось на кредит-нотах клиента. */
  credit: { currency: string | null; amount: string }[];
  emails: PaymentReminder[];
}

export interface OverdueAccount {
  id: string;
  name: string;
  debts: { currency: string | null; amount: string }[];
  since: string;
  days: number;
  invoices: number;
  paused: number;
  paused_until: string | null;
  /** Последнее письмо, в том числе неудавшееся. */
  last: { id: number; step: ReminderStep; status: InvoiceEmail['status']; created_date: string } | null;
  /** Пусто — у клиента нет адреса для счетов, `null` — пользователю он не виден. */
  to: string | null;
  /** Остались ли у клиента кредит-ноты. */
  has_credit: boolean;
  /** О скольких счетах можно написать: в одно письмо войдёт не больше `REMINDER_INVOICES`. */
  remindable: number;
  /** Счета, о которых будет письмо, с остатками. */
  letter: { id: string; balance: string }[];
  /** `null` — последнее напоминание уже было. */
  next_step: ReminderStep | null;
  /** С какого дня пора. */
  remind_on: string | null;
  is_due: boolean;
}

export interface OverdueList {
  from: string | null;
  is_partial: boolean;
  accounts: OverdueAccount[];
  /** Всего, вместе с непоказанными. */
  total: number;
  may_remind: boolean;
}

export interface MailSettings {
  configured: boolean;
  problem?: string;
  server?: string;
  user?: string | null;
  from?: string;
}

/** Выгрузка для бухгалтерии (docs/accounting-export.md). */
export interface AccountingExport {
  number: number;
  from: string;
  to: string;
  invoices: number;
  payments: number;
  created_date: string;
  created_by: string | null;
}

export interface AccountingPreview {
  invoices: number;
  payments: number;
  /** Не выгружено до начала периода. */
  earlier: { invoices: number; payments: number; since: string | null };
}

export type AccountingFile = 'invoices.csv' | 'invoice-lines.csv' | 'payments.csv';

export interface OrderPlans {
  templates: { id: string; label: string; active: boolean }[];
  plans: Record<'add' | 'change' | 'remove', string | null>;
}

/** Чем задан атрибут продукта (docs/attributes.md). */
export interface AttributeSettings {
  /** Значения списка; у прочих типов — `null`. */
  values: string[] | null;
  default: unknown;
  required: boolean;
  read_only: boolean;
  hidden: boolean;
}

/** Атрибут в строке квоты; скрытых здесь нет. */
export interface LineAttribute extends Omit<AttributeSettings, 'hidden'> {
  code: string;
  label: string;
  type: AttributeType;
  /** Значения списка на языке пользователя; нет — перевода нет. */
  value_labels?: Record<string, string>;
}

/** Атрибут на карточке продукта: действующие настройки и настройки класса. */
export interface ProductAttribute extends AttributeSettings {
  code: string;
  label: string;
  type: AttributeType;
  value_labels?: Record<string, string>;
  class: AttributeSettings;
}

/** Цена, по которой продают компонент. */
export interface OfferedEntry {
  id: string;
  selling_model: string;
  billing_period: string | null;
  /** `null` — цена пользователю закрыта. */
  unit_price: number | string | null;
  /** Вместо суммы — процент от других строк квоты. */
  derived_percent?: number | string | null;
}

export interface OfferedProduct {
  id: string;
  name: string;
  /** Не пуст: продукта без цены в составе не предлагают. */
  entries: OfferedEntry[];
  is_bundle: boolean;
}

/** Позиция состава и продукты, которые в ней можно выбрать. Поле, закрытое пользователю, — `null`. */
export interface OfferedComponent {
  id: string;
  group_id: string | null;
  /** Название продукта или класса. */
  name: string;
  /** `null` — любой продукт класса. */
  product_id: string | null;
  quantity: number | null;
  quantity_rule: string | null;
  is_quantity_editable: boolean | null;
  min_quantity: number | null;
  max_quantity: number | null;
  is_required: boolean | null;
  is_default: boolean | null;
  is_included: boolean | null;
  products: OfferedProduct[];
}

export interface BundleOffer {
  name: string;
  groups: { id: string; name: string; description: string | null; min_count: number | null; max_count: number | null }[];
  components: OfferedComponent[];
}

/** Что говорят о квоте правила состава (docs/config-rules.md). */
export interface QuoteRules {
  messages: RuleMessage[];
  /** Доступные значения списков: Id строки → код атрибута → значения. */
  choices: Record<string, Record<string, string[]>>;
  /** Скрытые атрибуты: Id строки → коды. */
  hidden: Record<string, string[]>;
  /** Чего в этой квоте не продать, что бы в ней ни стояло. */
  unavailable: { products: string[]; classes: string[] };
  /** Строки, которые поставило правило: Id строки → имя правила. */
  added: Record<string, string>;
}

export interface RuleMessage {
  /** `null` — о квоте целиком. */
  line_id: string | null;
  level: 'info' | 'warning' | 'error';
  text: string;
  rule: string | null;
  /** Чем исполнить: какую строку добавить. */
  add?: {
    product_id: string;
    pricebook_entry_id: string;
    quantity: string;
    parent: string | null;
    /** Группа, в которую встанет строка. */
    group?: string | null;
    bundle_component_id: string | null;
    /** Срок, с которым строку поставило бы само правило. */
    start_date?: string | null;
    term?: number | null;
    end_date?: string | null;
  } | null;
}

/** Условия использования. Чего в них нет, того нет и в цене — либо оно пользователю закрыто. */
export interface UsageTerms {
  /** Id вида использования; у `offered` поля нет, если прайс-лист использования не предлагает. */
  type?: string;
  period?: string;
  /** На единицу количества строки за период. */
  included?: number;
  price?: number;
  tiering?: 'Graduated' | 'Volume';
  tiers?: { above: number; price: number }[];
  minimum?: number;
  rollover?: number;
  months?: number;
}

export interface LineUsage {
  name: string;
  unit: string | null;
  terms: UsageTerms;
  offered: UsageTerms;
}

/** Использование за период. Числа — текстом. */
export interface UsagePeriod {
  period_start: string;
  period_end: string;
  is_closed: boolean;
  used: string;
  /** Объёмы и суммы: `null` — пользователю закрыты. */
  included: string | null;
  /** Остаток прошлых периодов к началу этого. */
  carried: string | null;
  from_carried: string | null;
  from_packs: string | null;
  billed: string | null;
  by_minimum: boolean;
  amount: string | null;
}

export interface SubscriptionUsage {
  name: string;
  unit: string | null;
  measure: string;
  periods: UsagePeriod[];
}

export interface AccountUsage {
  subscriptions: (UsagePeriod & { subscription_id: string; subscription: string; name: string; unit: string | null; currency: string })[];
  packs: { order_line_id: string; name: string; unit: string | null; quantity: string; left: string; valid_until: string | null; /** Ещё не начался. */ starts_on: string | null }[];
}

export interface QuoteCalculation {
  quote: RecordData | null;
  /** Группы строк по порядку; нет поля или пусто — групп нет либо они закрыты. */
  groups?: RecordData[];
  /** Id групп в порядке `groups` запроса; только в ответе расчёта. */
  group_ids?: string[];
  /** Id новых групп по `key` запроса; только в ответе расчёта. */
  keys?: Record<string, string>;
  lines: RecordData[];
  /** Шаги цены по Id строки; пусто, если часть цен пользователю закрыта. */
  pricing: Record<string, PriceStep[]>;
  /** Id строк, чья цена выключена или удалена из прайс-листа. */
  withdrawn: string[];
  /**
   * Атрибуты по Id продукта, а у позиции бандла со своими исключениями — ещё и по «продукт:позиция». Нет поля — атрибуты
   * пользователю закрыты.
   */
  classes?: Record<string, LineAttribute[]>;
  /** Состав бандлов квоты по Id продукта (docs/bundles.md). */
  bundles?: Record<string, BundleOffer>;
  /** Сервер до MC-36 ключа не отдаёт. */
  rules?: QuoteRules;
  /** Условия использования по Id строки (docs/usage.md): нынешние и предложенные прайс-листом или подпиской. */
  usage?: Record<string, LineUsage>;
  /** Id строк в порядке `lines` запроса; только в ответе расчёта. */
  line_ids?: string[];
}

export interface CalculateRequest {
  quote?: Record<string, unknown>;
  /** С `id` — правка строки, без него — новая. */
  lines?: Record<string, unknown>[];
  delete?: string[];
  /** Группы строк: с `id` — правка, без него — новая, которую строки называют по `key`. */
  groups?: Record<string, unknown>[];
  delete_groups?: string[];
  /** Взять свежие цены прайс-листа для всех строк. */
  reprice?: boolean;
  preview?: boolean;
  /** Строки и группы, которые видел пользователь (`{Id: last_modified_date}`): изменились — отказ `lines_changed`. */
  seen?: Record<string, string>;
}

export interface ListQuery {
  limit?: number;
  offset?: number;
  /**
   * Имя поля, своего или связанной записи (`account_id.industry`); с минусом
   * впереди — по убыванию. Ссылка сортируется по названию записи за ней.
   */
  sort?: string;
  q?: string;
  filter?: ListFilter;
  /** Поля связанных записей: придут в каждой записи под своими составными именами. */
  include?: string[];
  /** У каждой записи будет `_access`: что пользователь может с ней делать (правка в ячейках списка). */
  access?: boolean;
  /** Чтение списка подряд: `next` прошлой страницы, пусто — с начала. */
  after?: string;
  /** Не считать, сколько записей отобрано. */
  total?: false;
  /**
   * Выбранное сохранённое представление (`viewParam` в `lib/views.ts`): сервер добавит к `filter` его
   * условия по полям, скрытым от пользователя (docs/field-permissions.md).
   */
  view?: string;
}

/** Параметры адреса запроса списка. */
export function listParams(query: ListQuery): URLSearchParams {
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.offset !== undefined) params.set('offset', String(query.offset));
  if (query.sort) params.set('sort', query.sort);
  if (query.q) params.set('q', query.q);
  if (query.include && query.include.length > 0) params.set('include', query.include.join(','));
  if (query.access) params.set('access', 'true');
  if (query.view) params.set('view', query.view);
  if (query.after !== undefined) params.set('after', query.after);
  if (query.total === false) params.set('total', 'false');
  if (query.filter && query.filter.conditions.length > 0) {
    params.set('filter', JSON.stringify(query.filter));
    // Дни, в том числе сегодняшний, отсчитываются в поясе пользователя.
    params.set('tz', timeZone());
  }
  return params;
}

function boardParams(query: ListQuery, closedDays: number | null): URLSearchParams {
  const params = listParams(query);
  if (closedDays !== null) {
    params.set('closed_days', String(closedDays));
    params.set('tz', timeZone());
  }
  return params;
}

/** Операции условий; какие подходят полю, зависит от его типа (см. `lib/filters.ts`). */
export type FilterOp =
  | 'contains'
  | 'not_contains'
  | 'starts_with'
  | 'ends_with'
  | 'eq'
  | 'ne'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'in'
  | 'not_in'
  | 'empty'
  | 'not_empty'
  | 'me'
  // Только в правилах проверки: прежнее значение поля и новизна записи (`$record`).
  | 'changed'
  | 'unchanged'
  | 'new'
  | 'existing'
  | 'deleted'
  | 'restored'
  | 'needs_approval'
  | 'invoiced'
  | 'pack_used';

export interface FilterCondition {
  /** Поле объекта или, через точку, записи, на которую он ссылается: `account_id.industry`. */
  field: string;
  op: FilterOp;
  /**
   * Нет у `empty`, `not_empty` и `me`; список — у `in` и `not_in`. У даты — день
   * или период: `this_month`, `last_n_days:30` (см. `lib/periods.ts`).
   */
  value?: string | number | boolean | string[];
}

export interface ListFilter {
  /** По умолчанию `and`. */
  logic?: 'and' | 'or';
  conditions: FilterCondition[];
  /**
   * Вместо `logic` — выражение по номерам условий: `1 AND (2 OR 3)`. Бывает у правил
   * проверки и условий видимости, у фильтра списка — нет (`lib/conditionLogic.ts`).
   */
  expression?: string;
}

/** Определение сохранённого представления списка. */
export interface ListViewInput {
  label: string;
  /** Общее: видят все, меняет администратор. */
  shared: boolean;
  /** С него открывается список объекта; только для общего. */
  default: boolean;
  filter: ListFilter;
  /** Имя поля; с минусом впереди — по убыванию. */
  sort: string;
  /** Поля, свои и связанных записей, в порядке показа; `null` — стандартный набор. */
  columns: string[] | null;
  /** Как фильтруют список: строкой под заголовками колонок или панелью (docs/filter-row.md). */
  filter_mode: FilterMode;
  /** Доска вместо таблицы (docs/board.md); `null` — таблица. */
  board: Board | null;
}

/** Доска представления: колонки и дорожки — по значениям полей, на карточке — выбранные поля. */
export interface Board {
  /** Поле-список. */
  column: string;
  /** Другое поле-список или ссылка на пользователя; `null` — без дорожек. */
  lane: string | null;
  /** Поля карточки по порядку; название записи есть на ней всегда. */
  fields: string[];
  /** Завершённые записи — только за столько дней; `null` — все. */
  closed_days: number | null;
}

/** Счёт по колонкам доски; пустых колонок и дорожек в ответе нет. */
export interface BoardCounts {
  /** `older` — завершены раньше срока: в `total` их нет. */
  columns: { value: string | null; total: number; older: number }[];
  /** Самые полные первыми, не больше 50. */
  lanes?: { value: string | null; total: number }[];
}

export type FilterMode = 'row' | 'panel';

export interface ListView extends ListViewInput {
  id: string;
  /** Может ли текущий пользователь его менять. */
  editable: boolean;
  /**
   * Только у общего представления и только администратору: роли, которые читают объект списка, но
   * не читают объект за ссылкой в условии, колонке или сортировке представления
   * (docs/field-permissions.md). Нет таких — пустой массив.
   */
  warnings?: ViewWarning[];
}

export type ReportChart = 'bar' | 'horizontal_bar' | 'line' | 'pie' | 'funnel' | 'number';
export type ReportFunction = 'count' | 'sum' | 'avg' | 'min' | 'max';
export type ReportPeriod = 'day' | 'week' | 'month' | 'quarter' | 'year';
export type ReportOrder = 'natural' | 'desc' | 'asc';

/** По чему делить записи; `by` — у дат и только у них. */
export interface ReportGrouping {
  field: string;
  by?: ReportPeriod;
}

export interface ReportMeasure {
  function: ReportFunction;
  field?: string;
}

/** Что считает отчёт и чем показан (docs/reports.md). */
export interface ReportDefinition {
  object: string;
  chart: ReportChart;
  /** `field` нет только у `count`. */
  measure: ReportMeasure;
  /** Второе число рядом с первым. */
  compare?: ReportMeasure;
  /** Рядом с итогом — план продаж смотрящего и его команды (docs/sales-forecast.md). */
  plan?: boolean;
  group: ReportGrouping | null;
  split: ReportGrouping | null;
  filter: ListFilter;
  order: ReportOrder;
  limit?: number;
}

/** Итог по группе: число текстом, чтобы дробное не потеряло точности, и сколько в ней записей. */
export interface ReportValue {
  value: string | null;
  /** Второе число; есть, если отчёт его просит. */
  compare?: string | null;
  count: number;
}

export interface ReportGroup extends ReportValue {
  /** Значение поля, Id записи или первый день отрезка; `null` — поле пустое. */
  key: string | null;
  /** `null` — подписи нет: дата, флажок, недоступная запись. */
  label: string | null;
  /** Итоги по рядам: `ReportSeries.id` → итог. */
  cells: Record<string, ReportValue>;
}

export interface ReportSeries {
  id: string;
  key: string | null;
  label: string | null;
  /** Ряд «остальные»: все значения, которым не хватило своего. */
  other: boolean;
}

/** Записи вне итогов: курса `currency` на их день нет. `first_rate` — день её первого курса, `null` — курсов нет вовсе. */
export interface LeftOut {
  currency: string;
  count: number;
  first_rate: string | null;
}

export interface ReportResult {
  total: ReportValue;
  /** Итог групп, которые не показаны; `null` — показаны все. */
  rest: ReportValue | null;
  group_count: number;
  groups: ReportGroup[];
  /** Пусто, если отчёт не разбит на ряды. */
  series: ReportSeries[];
  /** План продаж, если отчёт его просит: первый день отрезка → сумма, а у одного числа — сама сумма (`null` — не задан). */
  plan?: Record<string, string> | string | null;
  /** Первые дни месяцев, чьи планы в `currency` не пересчитать. */
  plans_without_rate?: string[];
  /** Валюта плана: `currency`, если первое число — деньги, иначе валюта компании. */
  plan_currency?: string;
  /** Валюта денежных чисел; этого и следующих ключей нет у отчёта не о деньгах. */
  currency?: string;
  company_currency?: string;
  /** Валюта смотрящего; `null` — не выбрана, и это валюта компании. */
  own_currency?: string | null;
  /** Пересчитано ли хоть что-то. */
  converted?: boolean;
  /** Записи, которых в итогах нет: нет курса этой валюты. */
  left_out?: LeftOut[];
  /** Сколько `currency` стоит сегодня единица валюты компании; `null` — курса нет. */
  company_rate?: string | null;
}

export type ForecastSpan = 'month' | 'quarter' | 'year';

/** Итог прогноза за отрезок; суммы текстом. */
export interface ForecastCell {
  /** `null` — плана нет либо его не пересчитать. */
  plan: string | null;
  /** План есть, но на какой-то его месяц нет курса. */
  plan_without_rate: boolean;
  closed: string;
  commit: string;
  best_case: string;
  pipeline: string;
  /** Выигранное и ожидаемые суммы открытых сделок. */
  expected: string;
  count: number;
}

export interface ForecastPerson {
  id: string;
  name: string;
  /** Глубина в дереве подчинения. */
  depth: number;
  /** По отрезкам, вместе с командой. */
  cells: ForecastCell[];
  /** Свои сделки; есть только у того, у кого есть команда. */
  own?: ForecastCell[];
}

/** Прогноз продаж (docs/sales-forecast.md). */
export interface Forecast {
  /** `end` не входит. */
  periods: { start: string; end: string }[];
  total: ForecastCell[];
  people: ForecastPerson[];
  stages: { period: number; stage: string; label: string; type: StageType; amount: string; expected: string; count: number }[];
  /** Валюта всех сумм ответа. */
  currency: string;
  company_currency: string;
  /** Валюта смотрящего; `null` — валюта компании. */
  own_currency: string | null;
  /** Сделки вне итогов: в день их закрытия нет курса этой валюты. */
  left_out: LeftOut[];
  /** Первые дни месяцев, чьи планы в `currency` не пересчитать. */
  plans_without_rate: string[];
}

export interface SalesPlans {
  year: number;
  /** Валюта компании: планы — в ней. */
  currency: string;
  /** `months`: первый день месяца → сумма. */
  people: { id: string; name: string; manager_id: string | null; active: boolean; months: Record<string, string> }[];
}

export interface SalesPlanChange {
  user_id: string;
  month: string;
  /** `null` — плана нет. */
  amount: string | null;
}

export interface ReportInput {
  label: string;
  /** Общий: видят все, меняет администратор. */
  shared: boolean;
  definition: ReportDefinition;
}

export interface Report {
  id: string;
  label: string;
  shared: boolean;
  editable: boolean;
  object: string;
  /** `false` — отчёт использует поля, закрытые для пользователя: определения в ответе нет. */
  available: boolean;
  definition: ReportDefinition | null;
  last_modified_date: string;
}

/** Ширина плитки в третях страницы. */
export type DashboardWidth = 1 | 2 | 3;

export interface DashboardItemInput {
  report_id: string;
  width: DashboardWidth;
  /** Цель показателя, число текстом; видна у отчёта из одного числа. */
  goal: string | null;
}

export interface DashboardItem extends DashboardItemInput {
  /** `null` — для пользователя такого отчёта нет. */
  report: Report | null;
}

export interface DashboardInput {
  label: string;
  /** Общий: видят все, меняет администратор. */
  shared: boolean;
  items: DashboardItemInput[];
}

/** Дашборд в перечне (docs/dashboards.md). */
export interface DashboardInfo {
  id: string;
  label: string;
  shared: boolean;
  editable: boolean;
  last_modified_date: string;
}

export interface Dashboard extends DashboardInfo {
  items: DashboardItem[];
}

/** Объект за ссылкой, который нужен представлению, и роли, которые его не читают. */
export interface ViewWarning {
  object: string;
  label: string;
  /** Пути из условий: пользователи этих ролей представление не откроют (403). */
  conditions: string[];
  /**
   * Пути из сортировки и колонок, кроме названных в `conditions`: у этих ролей интерфейс такие
   * колонки убирает, а сортировку заменяет на Name.
   */
  display: string[];
  roles: { id: string; name: string }[];
  /** Скольких активных пользователей это затронет с учётом всех их ролей. */
  users: number;
}

/** Поле на форме записи. */
export interface LayoutField {
  field: string;
  /** Когда поле показано: условия по полям самой записи; `null` — всегда. */
  visibility: ListFilter | null;
}

/** Секция формы записи: заголовок и поля в порядке показа. */
export interface LayoutSection {
  label: string;
  /** Во сколько колонок идут поля на широком экране. */
  columns: number;
  /** Когда секция показана; `null` — всегда. */
  visibility: ListFilter | null;
  fields: LayoutField[];
}

/** Секции формы по порядку: так с ними работают правки полей (`lib/layouts.ts`). */
export interface RecordLayout {
  sections: LayoutSection[];
}

/** Связанный список на форме: записи другого объекта, которые ссылаются на эту. */
export interface RelatedListItem {
  /** Дочерний объект и его поле-ссылка на объект формы. */
  object: string;
  field: string;
  /** Заголовок; `null` — подпись дочернего объекта. */
  label: string | null;
  /** Поля дочернего объекта по порядку; `null` — стандартный набор. */
  columns: string[] | null;
  /** Поле дочернего объекта; с минусом впереди — по убыванию. */
  sort: string;
  /** Сколько записей показывать. */
  rows: number;
  /** Когда список показан, условия по главной записи; `null` — всегда. */
  visibility: ListFilter | null;
}

/** Блок страницы записи — секция. */
export interface SectionBlock extends LayoutSection {
  type: 'section';
}

/** Блок страницы записи — связанный список. */
export interface RelatedListBlock extends RelatedListItem {
  type: 'related_list';
}

/**
 * Блок страницы записи — история изменений записи (`docs/field-history.md`): не
 * больше одного на странице, считается в предел связанных списков.
 */
export interface HistoryBlock {
  type: 'history';
  /** Заголовок; `null` — «History». */
  label: string | null;
  /** Сколько событий показывать сразу и догружать по «Show more». */
  rows: number;
  /** Когда история показана, условия по записи; `null` — всегда. */
  visibility: ListFilter | null;
}

/** Подчинённая запись ленты: поле `field` объекта `object` ссылается на запись страницы. */
export interface TimelineChild {
  object: string;
  field: string;
}

/** Блок страницы записи — лента активностей (docs/activities.md): не больше одного на странице. */
export interface TimelineBlock {
  type: 'timeline';
  /** Заголовок; `null` — «Activity». */
  label: string | null;
  /** Чьи ещё активности собирать; `null` — стандартный набор объекта, `[]` — ничьи. */
  rollup: TimelineChild[] | null;
  visibility: ListFilter | null;
}

/** Блок, который может стоять во вкладке: вкладки внутри вкладок не бывает. */
export type TabContentBlock = SectionBlock | RelatedListBlock | HistoryBlock | TimelineBlock;

/** Вкладка набора: подпись, условия видимости и блоки по порядку. */
export interface PageTab {
  /** `^[a-z0-9][a-z0-9_-]{0,39}$`, уникален на всей странице; по нему вкладку открывает адрес `?tab=`. */
  id: string;
  label: string;
  /** Когда вкладка показана; `null` — всегда. */
  visibility: ListFilter | null;
  blocks: TabContentBlock[];
}

/** Блок страницы записи — набор вкладок. */
export interface TabsBlock {
  type: 'tabs';
  /** Вкладка, открытая сразу; `null` — первая видимая. */
  default: string | null;
  tabs: PageTab[];
}

export type PageBlock = TabContentBlock | TabsBlock;

/** Вид активностей глазами пользователя (`crm.activity_kind`). */
export interface ActivityKind {
  key: string;
  label: string;
  icon: string;
  object: string;
  date_field: string;
  end_field: string | null;
  /** Признак выполнения; `null` — активность проходит сама, когда минует её время. */
  done_field: string | null;
  done_date_field: string | null;
  /** Поле, которым новая активность сошлётся на запись страницы. */
  link_field: string | null;
  /** Вправе ли пользователь создать такую из ленты. */
  create: boolean;
  /** Значения новой активности. */
  defaults: Record<string, unknown>;
  /** Значения, которые её завершают; `null` — завершать нечего или нельзя. */
  completion: Record<string, unknown> | null;
}

export type TimelineRange = 'all' | 'next_7' | 'last_7' | 'last_30';

export interface TimelineFilter {
  range: TimelineRange;
  mine: boolean;
  /** Ключи видов; `null` — все. */
  kinds: string[] | null;
  /** Порядок предстоящих; история всегда от новых. */
  sort: 'oldest' | 'newest';
}

/** Что показывает лента записей объекта. */
export interface TimelineInfo {
  kinds: ActivityKind[];
  /** Подчинённые записи, чьи активности можно собрать, и те, что собираются без настройки. */
  rollup: TimelineChild[];
  default_rollup: TimelineChild[];
  /** Сохранённый фильтр пользователя. */
  filter: TimelineFilter | null;
}

export interface TimelineRow {
  kind: string;
  object: string;
  /** Место в ленте; `null` — без срока. */
  at: string | null;
  record: RecordData;
}

export interface TimelinePage {
  rows: TimelineRow[];
  /** `after` следующей страницы; `null` — больше ничего нет. */
  next: string | null;
}

export interface TimelineQuery {
  section: 'upcoming' | 'past';
  filter: TimelineFilter;
  /** `null` — стандартный набор. */
  rollup: TimelineChild[] | null;
  limit: number;
  after?: string;
}

/** Шаблон раскладки страницы записи; набор фиксированный. */
export type PageTemplate = 'one_column' | 'main_side' | 'header_main_side' | 'header_two_columns';

/** Области страницы; называются одинаково во всех шаблонах. */
export type PageRegion = 'header' | 'main' | 'side';

/** Форма записи объекта — страница: шаблон и блоки его областей (`docs/record-page-tabs.md`). */
export interface RecordPageLayout {
  template: PageTemplate;
  /** Отсутствующая область — пустая. */
  regions: Partial<Record<PageRegion, PageBlock[]>>;
}

/** Форма для сохранения. */
export interface LayoutInput {
  page: RecordPageLayout;
}

/** Форма, настроенная администратором. */
export interface SavedLayout extends LayoutInput {
  last_modified_by: string | null;
  last_modified_date: string;
}

/** Вкладка приложения (docs/apps.md): объект по имени или страница (`APP_PAGES` в `lib/apps.ts`). */
export interface AppTab {
  type: 'object' | 'page';
  name: string;
}

/** Приложение глазами пользователя: только вкладки, которые ему открыты. */
export interface AppInfo {
  id: string;
  label: string;
  tabs: AppTab[];
}

/** Кому видно приложение: всем, выбранным ролям, только администраторам (им видно любое). */
export type AppAudience = 'everyone' | 'roles' | 'admins';

export interface AppInput {
  label: string;
  audience: AppAudience;
  /** Id ролей, если приложение — для них; иначе пусто. */
  roles: string[];
  tabs: AppTab[];
}

/** Приложение для настройки. */
export interface AppSetup extends AppInfo {
  audience: AppAudience;
  /** Удалённых ролей здесь нет. */
  roles: { id: string; name: string }[];
  /** Есть ли своя домашняя страница; нет — показывается общая. */
  has_home: boolean;
  last_modified_by: string | null;
  last_modified_date: string;
}

/** График домашней страницы (docs/home-page.md): сохранённый отчёт и цель, если он — одно число. */
export interface HomeChartInput {
  report_id: string;
  goal: string | null;
}

export interface HomeChart extends HomeChartInput {
  /** Отчёт глазами пользователя; `null` — такого для него нет (бывает только в редакторе). */
  report: Report | null;
}

export interface HomeSection<C = HomeChart> {
  type: 'section';
  label: string;
  /** Во сколько колонок стоят графики на широком экране. */
  columns: number;
  charts: C[];
}

export interface HomeTabs<C = HomeChart> {
  type: 'tabs';
  default: string | null;
  tabs: { id: string; label: string; blocks: HomeSection<C>[] }[];
}

/** Домашняя страница: шаблон и области — как у формы записи, в секциях — графики. */
export interface HomeLayout<C = HomeChart> {
  template: PageTemplate;
  regions: Partial<Record<PageRegion, (HomeSection<C> | HomeTabs<C>)[]>>;
}

/** Домашняя страница, настроенная администратором. */
export interface SavedHome {
  page: HomeLayout;
  last_modified_by: string | null;
  last_modified_date: string;
}

export interface NewObject {
  name: string;
  label: string;
  name_format?: string;
  /** Добавить записям владельца. */
  owner?: boolean;
}

/** Тип значения формулы. */
export type FormulaResult = 'text' | 'decimal' | 'checkbox' | 'date' | 'datetime';

export interface FormulaInput {
  expression: string;
  result: FormulaResult;
  /** Знаки после запятой; только у числа. */
  scale?: number;
  /** Поле, чью формулу правят; у нового его нет. */
  field?: string;
}

/** Поле, которое формула покажет ролям, от которых оно скрыто. */
export interface RevealedField {
  object: string;
  object_label: string;
  field: string;
  label: string;
  /** Названия ролей. */
  roles: string[];
}

export interface NewField {
  name: string;
  /** `rollup` — сводное поле: тип хранения определит сервер по тому, что считается; `formula` — тип даёт `result`. */
  type: FieldType | 'rollup' | 'formula';
  label: string;
  required?: boolean;
  length?: number;
  precision?: number;
  scale?: number;
  references?: string;
  rollup?: { object: string; function: RollupFunction; field?: string; relationship?: string };
  formula?: { expression: string; result: FormulaResult };
  /** Значения нового пиклиста. */
  values?: PicklistValueInput[];
  track_history?: boolean;
  searchable?: boolean;
  external_id?: boolean;
  /** Нет ключа — нет, а у сводного поля — как у поля, которое оно складывает. */
  money?: boolean;
  /** Права ролей на поле, по Id роли; не названная роль его не видит. */
  access?: Record<string, FieldAccess>;
  /** Ставить ли поле на настроенную форму записи; нет ключа — ставить. */
  on_form?: boolean;
}

/** Роль, которая читает объект, и её право на поле (`none` у ещё не созданного). */
export interface FieldRole {
  id: string;
  name: string;
  /** Роль создаёт или меняет записи объекта: иначе право на правку поля ничего не даёт. */
  edit: boolean;
  access: FieldAccess;
}

/** Права ролей на поле; `open` — поле открыто всегда, права ролей на него не действуют. */
export interface FieldAccessInfo {
  open: boolean;
  roles: FieldRole[];
}

/** Что изменить у объекта; чего нет, то остаётся прежним. Имя объекта не меняется. */
export interface ObjectChanges {
  label?: string;
  /** Только у объекта, записи которого уже нумеруются. */
  name_format?: string;
}

/** Что изменить у поля; чего нет, то остаётся прежним. Имя и тип не меняются. */
export interface FieldChanges {
  label?: string;
  required?: boolean;
  /** `null` — без ограничения (только у текстовой области). */
  length?: number | null;
  precision?: number;
  scale?: number;
  /** Писать ли изменения поля в историю записи; можно и у стандартных и системных полей. */
  track_history?: boolean;
  /** Искать ли по полю в глобальном поиске; только у полей text и textarea, кроме системных. */
  searchable?: boolean;
  /** Ключ ли поле (External ID); только у полей text и integer, кроме системных и вычисляемых. */
  external_id?: boolean;
  /** Сумма ли это; только у своих числовых полей, считая сводные и формулы. */
  money?: boolean;
  /** Новый текст формулы; только у поля-формулы. */
  formula?: string;
}

/** Где в записи нашлось слово запроса, которого нет в Name. */
export interface SearchMatch {
  /** API-имя поля. */
  field: string;
  /** Подпись поля. */
  label: string;
  /** Значение поля целиком; у текстовой области — до 200 символов. */
  value: string;
}

/** Найденная запись. */
export interface SearchRecord {
  id: string;
  name: string;
  /** `null` — все слова нашлись в Name. */
  match: SearchMatch | null;
}

/** Найденное у одного объекта: `total` — сколько всего, `records` — запрошенная страница. */
export interface SearchGroup {
  object: string;
  /** Подпись объекта. */
  label: string;
  total: number;
  records: SearchRecord[];
}

/** Ответ глобального поиска: только объекты, где что-то нашлось, в порядке навигации. */
export interface SearchResults {
  /** Запрос как пришёл на сервер. */
  q: string;
  groups: SearchGroup[];
}

/** Страница глобального поиска: `limit` записей на объект (1..50); `object` — только этот объект. */
export interface SearchQuery {
  limit: number;
  object?: string;
  offset?: number;
}

/** Событие истории записи: создание, правка отслеживаемого поля, корзина и возврат из неё. */
export type HistoryEvent = 'created' | 'changed' | 'deleted' | 'restored';

/** Строка истории записи, новые — сверху. */
export interface HistoryRow {
  id: number;
  /** ISO-строка с поясом. */
  date: string;
  event: HistoryEvent;
  /** Поле; есть только у `changed`. */
  field: string | null;
  /** Значения как в записи: multipicklist — массив, ссылка — Id; пусто — `null`. */
  old: unknown;
  new: unknown;
  /** Кто; `null` — пользователя уже нет. */
  by: { id: string; name: string } | null;
}

export interface HistoryPage {
  total: number;
  rows: HistoryRow[];
}

/** Триггер, в коде которого встречается имя удаляемого поля или объекта. */
export interface TriggerMention {
  id: string;
  object: string;
  object_label: string;
  label: string;
}

/** Где поле упоминается и что мешает его удалить. */
export interface FieldUsage {
  /** В скольких записях, считая корзину, поле заполнено; у сводного поля — `null`. */
  records: number | null;
  /** Причины, по которым удалить нельзя; пусто — можно. */
  blockers: string[];
  /** Настроенная форма записи; `null` — форма стандартная. */
  layout: { placed: boolean; conditions: number } | null;
  /** Общие представления списков, которые перестанут упоминать поле. */
  views: { object: string; object_label: string; label: string; filter: boolean; sort: boolean; columns: boolean; board: boolean }[];
  /** Связанные списки на формах других объектов, где поле — колонка или порядок. */
  related_lists: { object: string; object_label: string; columns: boolean; sort: boolean }[];
  /** Сколько таких же личных представлений. */
  personal_views: number;
  triggers: TriggerMention[];
}

/** Что уйдёт вместе с объектом и что мешает его удалить. */
export interface ObjectUsage {
  records: number;
  deleted_records: number;
  blockers: string[];
  /** Свои, не системные поля. */
  fields: number;
  views: number;
  triggers: number;
  /** Флоу, которые запускают события его записей. */
  flows: number;
  /** Отчёты по его записям, личные тоже. */
  reports: number;
  validation_rules: number;
  approval_processes: number;
  /** Согласования его записей, по которым ещё ждут решения. */
  approval_requests: number;
  action_plan_templates: number;
  /** Идущие планы его записей. */
  action_plans: number;
  activity_kinds: number;
  /** Свои переводы его названий, полей, значений и сообщений правил. */
  translations: number;
  /** Приложения с его вкладкой. */
  apps: number;
  /** Дашборды и домашние страницы с его отчётами. */
  dashboards: number;
  home_pages: number;
  /** Формы других объектов с его связанным списком или активностями в ленте. */
  related_forms: number;
  /** Роли с правами на объект. */
  roles: number;
  /** Настроена ли форма записи. */
  layout: boolean;
  /** Триггеры других объектов, упоминающие этот. */
  mentions: TriggerMention[];
}

export interface PicklistValueInput {
  value: string;
  label?: string;
  active?: boolean;
  default?: boolean;
  accepted?: boolean;
  /** Только у стадии сделки; у закрытой вероятность и категорию ставит сервер. */
  stage?: { type: 'open'; probability: number; category: string } | { type: 'won' | 'lost' };
}

/** Параметры конвертации лида; без `account_id` и `contact_id` записи создаются. */
export interface ConvertLeadRequest {
  account_id?: string;
  contact_id?: string;
  create_opportunity?: boolean;
  opportunity_name?: string;
  status?: string;
}

/** Что станет с заполненными полями лида: в какие новые записи каждое перейдёт. */
export interface LeadConversion {
  fields: { name: string; to: string[] }[];
}

/** Записи, которыми стал лид. */
export interface ConvertLeadResult {
  account_id: string;
  contact_id: string;
  opportunity_id: string | null;
}

export type TriggerTiming = 'before' | 'after';
/** `record` — для каждой записи пачки, `batch` — один раз на всю пачку (`records`). */
export type TriggerScope = 'record' | 'batch';
export type TriggerEvent = 'insert' | 'update' | 'delete' | 'undelete';

/** Пользовательский триггер: код, который сервер выполняет при операциях с записями. */
export interface TriggerInput {
  label: string;
  active: boolean;
  timing: TriggerTiming;
  events: TriggerEvent[];
  scope: TriggerScope;
  /** Порядок среди триггеров объекта: меньшие — раньше. */
  order: number;
  source: string;
}

export interface Trigger extends TriggerInput {
  id: string;
  last_modified_by: string | null;
  last_modified_date: string;
}

/** Правило проверки (docs/validation-rules.md): при каком условии запись не сохраняется. */
export interface ValidationRuleInput {
  label: string;
  active: boolean;
  /** Зачем правило нужно — для того, кто его не писал. */
  description: string;
  /** Условие ошибки в формате фильтра; `field: '$record'` — сама запись (`new`, `existing`). */
  condition: ListFilter;
  message: string;
  /** Поле, у которого показать сообщение; `null` — над формой. */
  error_field: string | null;
}

export interface ValidationRule extends ValidationRuleInput {
  id: string;
  last_modified_by: string | null;
  last_modified_date: string;
}

/** Пробный запуск черновика: операция выполняется по-настоящему и отменяется. */
export interface TriggerTest {
  /** Сохранённый триггер, вместо которого работает черновик. */
  id?: string;
  timing: TriggerTiming;
  event: TriggerEvent;
  /** Пакетный черновик получает `records` из одной записи-образца. */
  scope: TriggerScope;
  source: string;
  record_id?: string;
  values?: Record<string, unknown>;
}

export interface TriggerTestResult {
  /** `line` — строка черновика, с единицы. */
  error: { message: string; line: number | null; field: string | null } | null;
  log: { trigger: string; text: string }[];
  changes: { field: string; from: unknown; to: unknown }[];
}

export interface CurrentUser {
  id: string;
  name: string;
  username: string;
  /** Администратор меняет схему и управляет пользователями. */
  is_admin: boolean;
  /** Id служебного пользователя (System). Сервер до MC-18 ключа не отдаёт. */
  system_user_id?: string;
  /** Ведёт правила цены: администратор или роль с этим правом. Сервер до MC-31 ключа не отдаёт. */
  manages_pricing?: boolean;
  /** Выгружает счета и оплаты для бухгалтерии. Сервер до MC-70 ключа не отдаёт. */
  exports_accounting?: boolean;
  /** Работают ли встроенные флоу; `null` — выключены. */
  flows?: boolean | null;
  /** В какой валюте видит итоги; `null` — в валюте компании. */
  currency?: string | null;
  company_currency?: string;
}

// --- Каналы и звонки (docs/softphone.md, docs/phone-calls.md) -----------------

/** Включённый канал, которым пользователь может пользоваться. */
export interface Channel {
  /** Имя канала; с него начинается ключ каждого его звонка. */
  key: string;
  kind: string;
  label: string;
  /** Кто говорит с телефонией: `practice` — учебный софтфон. */
  adapter: string;
  settings: Record<string, unknown>;
}

/** Запись, у которой нашёлся номер телефона. */
export interface PhoneMatch {
  object: string;
  id: string;
  name: string;
  /** Поле, в котором стоит номер. */
  field: string;
}

export interface PhoneMatches {
  number: string;
  matches: PhoneMatch[];
  /** У какого-то объекта таких записей больше, чем показано. */
  more: boolean;
}

// --- Валюты и курсы (docs/currencies.md) -------------------------------------

export interface CurrencyInfo {
  code: string;
  label: string;
  active: boolean;
  /** Курс на сегодня: сколько валюты компании стоит единица этой; `null` — курса нет. */
  rate: string | null;
  /** Сколько этой валюты стоит единица валюты компании. */
  inverse_rate: string | null;
  /** С какого дня он действует. */
  date: string | null;
}

export interface Currencies {
  company: string;
  currencies: CurrencyInfo[];
  /** Валюта вошедшего; есть в ответе `currencies`. `null` — валюта компании. */
  own?: string | null;
}

export interface ExchangeRate {
  currency: string;
  date: string;
  rate: string;
  inverse_rate: string;
  last_modified_by: string | null;
  last_modified_date: string;
}

export interface ExchangeRates {
  rates: ExchangeRate[];
  /** В `before` следующей страницы. */
  next: string | null;
  /** Администратору: сделки, закрытые до первого курса валюты, и день самой ранней. */
  early_deals?: { count: number; from: string | null };
}

export type ExchangeRateInput = { currency: string; date: string; rate?: string; inverse_rate?: string };

export type ExchangeRateResult = { result: 'set' | 'unchanged' | 'deleted' } | { error: { code: string; message: string; field: string | null } };

// --- Языки и переводы (docs/translations.md) ------------------------------------

export interface LanguageInfo {
  code: string;
  /** На самом этом языке. */
  name: string;
  /** Вид дат и чисел; `null` — как принято у языка. */
  locale: string | null;
  direction: 'ltr' | 'rtl';
  active: boolean;
}

export interface Languages {
  company: string;
  /** Язык вошедшего; `null` — язык компании. */
  own: string | null;
  languages: LanguageInfo[];
}

export type TranslationKind =
  | 'object' | 'field' | 'value' | 'section' | 'app' | 'activity' | 'rule' | 'template' | 'label' | 'record' | 'interface' | 'message' | 'document';
export type TranslationState = 'missing' | 'outdated' | 'own';

export interface TranslationItem {
  kind: TranslationKind;
  owner: string;
  part: string;
  source: string;
  /** Где этот текст видят. */
  place: string;
  /** Перевод администратора. */
  text: string | null;
  /** Перевод, который пришёл вместе с CRM. */
  shipped: string | null;
  /** Исходный текст с тех пор изменили. */
  outdated: boolean;
}

export interface TranslationPage {
  items: TranslationItem[];
  total: number;
  counts: Partial<Record<TranslationKind, { total: number; missing: number; outdated: number }>>;
}

/** Пустой `text` убирает перевод администратора. */
export type TranslationChange = Pick<TranslationItem, 'kind' | 'owner' | 'part'> & { text: string };

export interface RecordTranslations {
  columns: { name: string; label: string; source: string | null }[];
  languages: { code: string; name: string }[];
  texts: Record<string, Record<string, { text: string; outdated: boolean }>>;
}

export interface CustomLabel {
  name: string;
  value: string;
  description: string | null;
  translations: Record<string, { text: string; outdated: boolean }>;
}

// --- Правила цены (docs/price-rules.md) ---------------------------------------

export type PriceEffect = 'discount_percent' | 'discount_amount' | 'markup_percent' | 'markup_amount' | 'price';

export interface PriceTable {
  kind: 'table';
  /** Поля строки квоты, с которыми сравниваются колонки: `product_id`, `quote_id.account_id.industry`. */
  keys: string[];
  /** Что сравнивается с порогом «от». */
  measure: 'quantity' | 'amount' | 'months';
  /** По каким строкам квоты оно складывается. */
  scope: 'line' | 'product' | 'matching';
  /** Ступень — на всё количество или каждая единица по своей. */
  tiers: 'whole' | 'steps';
}

export type PriceValue = { kind: 'number'; value: string } | { kind: 'formula'; expression: string } | PriceTable;

/** Строка таблицы: ключ — Id либо имя записи или значение поля; пустой — «любое». Числа — текстом. */
export interface PriceRow {
  keys: string[];
  from: string;
  value: string;
}

export interface PriceRowsAnswer {
  rows: PriceRow[];
  /** Имена записей, на которые ссылаются ключи. */
  names: Record<string, string>;
  /** Записи, которых по имени не найти: в файл идёт Id. */
  by_id: string[];
}

export interface PriceRuleInput {
  label: string;
  active: boolean;
  valid_from: string | null;
  valid_to: string | null;
  /** Без условий правило действует на все строки. */
  condition: ListFilter;
  /** Условия о составе квоты: нужны все. Пустые не посылают: сервер до MC-36 их не знает. */
  counts?: CountCondition[];
  effect: PriceEffect;
  /** От чего считается процент: от прайсовой цены или от цены после предыдущих правил. */
  base: 'list' | 'current';
  value: PriceValue;
  best_of: string | null;
  last: boolean;
  /** Набор правил для своего шага процедуры расчёта. */
  set: string | null;
  /** Строки таблицы целиком; нет — прежние. */
  rows?: PriceRow[];
}

export interface PriceRule extends Omit<PriceRuleInput, 'condition' | 'counts' | 'value' | 'rows'> {
  id: string;
  position: number;
  /** Правило читает поле, скрытое от пользователя: условия и значения сервер не отдаёт. */
  locked: boolean;
  condition: ListFilter | null;
  /** Сервер до MC-36 ключа не отдаёт. */
  counts?: CountCondition[] | null;
  value: PriceValue | null;
  row_count: number;
  last_modified_by: string | null;
  last_modified_date: string;
}

// --- Правила состава (docs/config-rules.md) -----------------------------------

/** «Среди таких строк квоты — не меньше N»: условие о составе. */
export interface CountCondition {
  within: 'quote' | 'bundle' | 'parts';
  condition: ListFilter;
  /** Что складывается; пусто — число строк. */
  sum: string | null;
  op: 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte';
  value: string | number | { field: string };
}

export type ConfigSetValue =
  | { kind: 'value'; value: string }
  | { kind: 'path'; path: string }
  | { kind: 'formula'; expression: string }
  | { kind: 'table'; keys: string[] }
  | { kind: 'sum'; within: CountCondition['within']; condition: ListFilter; field: string | null };

export type ConfigAction =
  | { kind: 'require'; product_id: string; quantity: string; per: 'quote' | 'line' | 'unit'; place: 'quote' | 'bundle'; add: boolean; must: boolean }
  | { kind: 'forbid'; products: string[]; classes: string[]; remove: boolean }
  | { kind: 'limit'; attribute: string; values: string[]; except: boolean }
  | { kind: 'hide'; attribute: string }
  | { kind: 'allow'; keys: string[] }
  | { kind: 'set'; field: string; value: ConfigSetValue; suggest: boolean }
  | { kind: 'message'; level: RuleMessage['level'] };

/** Строка таблицы: пустой ключ — «любое»; значение — только у правила, которое его ставит. */
export interface ConfigRow {
  keys: string[];
  value: string | null;
}

export interface ConfigRuleInput {
  label: string;
  active: boolean;
  valid_from: string | null;
  valid_to: string | null;
  /** О чём правило: о каждой строке или о квоте целиком. */
  scope: 'line' | 'quote';
  condition: ListFilter;
  counts: CountCondition[];
  action: ConfigAction;
  message: string | null;
  /** Строки таблицы целиком; нет — прежние. */
  rows?: ConfigRow[];
}

export interface ConfigRule extends Omit<ConfigRuleInput, 'rows'> {
  id: string;
  position: number;
  row_count: number;
  /** Имена продуктов и классов, которые называет действие. */
  names: Record<string, string>;
  last_modified_by: string | null;
  last_modified_date: string;
}

export interface ConfigRowsAnswer {
  rows: ConfigRow[];
  names: Record<string, string>;
  by_id: string[];
}

/** Откуда процедура берёт исходную цену. */
export type PriceSource = 'contracted' | 'list' | 'subscription' | 'first_purchase';
export type ProcedureStepKind = 'price' | 'rules' | 'manual_discount' | 'quote_discount' | 'floor' | 'amendment' | 'term';

/** Шаг процедуры расчёта; настройка — только своего вида. */
export interface ProcedureStep {
  kind: ProcedureStepKind;
  /** На какие строки действует; нет — на все. */
  condition?: ListFilter;
  from?: PriceSource[];
  set?: string;
  mode?: 'replace' | 'added_only';
  whole_periods?: boolean;
}

/** Чего документ: у каждого вида свои шаблоны и свой обычный. */
export type DocumentKind = 'quote' | 'invoice';

export interface QuoteTemplateInput {
  /** После создания не меняется. */
  document: DocumentKind;
  label: string;
  is_default: boolean;
  /** Кто продаёт: имя, адрес, реквизиты. */
  seller: string;
  terms: string;
  /** Текст Typst; `null` — стандартный вид. */
  body: string | null;
  /** Письмо со счётом; пусто — стандартное. */
  email_subject: string;
  email_body: string;
  /** Напоминания о долге, по одному на ступень; пусто — стандартные. */
  reminders: { subject: string; body: string }[];
}

export interface QuoteTemplate extends QuoteTemplateInput {
  id: string;
  has_logo: boolean;
  last_modified_date: string;
  last_modified_by: string | null;
}

export interface PriceProcedureInput {
  label: string;
  active: boolean;
  /** Условие на квоту; без условий — для всех. */
  condition: ListFilter;
  steps: ProcedureStep[];
}

/** Процедура расчёта (docs/price-procedures.md). */
export interface PriceProcedure extends Omit<PriceProcedureInput, 'condition' | 'steps'> {
  id: string;
  /** Стандартную не правят, а копируют. */
  standard: boolean;
  /** Процедура читает поле, скрытое от пользователя: условия и шаги сервер не отдаёт. */
  locked: boolean;
  condition: ListFilter | null;
  steps: ProcedureStep[] | null;
  last_modified_by: string | null;
  last_modified_date: string;
}

// --- Планы действий (docs/action-plans.md) --------------------------------------

export type PlanAssignee = { kind: 'record_owner' } | { kind: 'plan_owner' } | { kind: 'user'; id: string };

/** Повторение задачи; дни недели — от 1 (понедельник) до 7. `count` нет — пока план не остановят. */
export type PlanRepeat = { count?: number } & (
  | { unit: 'day' | 'completion'; every: number }
  | { unit: 'week'; every: number; weekdays: number[] }
  | { unit: 'month'; every: number; day: number | 'last' }
  | { unit: 'month'; every: number; nth: number | 'last'; weekday: number }
);

export interface PlanTask {
  id: string;
  subject: string;
  description: string | null;
  priority: string | null;
  /** Id задач, которые надо выполнить раньше. */
  after: string[];
  days: number;
  days_from: 'start' | 'previous';
  assignee: PlanAssignee;
  required: boolean;
  repeat: PlanRepeat | null;
}

export interface PlanTemplateInput {
  label: string;
  description: string | null;
  active: boolean;
  skip_weekends: boolean;
  tasks: PlanTask[];
}

export interface PlanTemplate extends PlanTemplateInput {
  id: string;
  /** Сколько начатых по нему планов идёт. */
  running: number;
  /** Имена пользователей из `assignee`. */
  users: Record<string, string>;
}

/** Даты, известные заранее: у повторяющейся — первые, у ждущей выполнения других — ни одной. */
export type PlanDates = { task: string; dates: string[] }[];

export interface PlanStep {
  task: string;
  subject: string;
  after: string[];
  repeat: PlanRepeat | null;
  required: boolean;
  state: 'waiting' | 'open' | 'done' | 'skipped' | 'failed';
  /** Номер повторения; у задачи без него — 0. */
  number: number | null;
  /** `null` — задачи ещё нет, она удалена или закрыта от пользователя. */
  record_id: string | null;
  due_date: string | null;
  error: string | null;
}

export interface ActionPlan {
  id: string;
  label: string;
  status: 'active' | 'completed' | 'stopped';
  start_date: string;
  finished_date: string | null;
  owner: { id: string; name: string } | null;
  can_stop: boolean;
  can_retry: boolean;
  steps: PlanStep[];
}

export interface RecordPlans {
  can_start: boolean;
  templates: { id: string; label: string; description: string | null; tasks: Pick<PlanTask, 'id' | 'subject' | 'after' | 'repeat' | 'required'>[] }[];
  plans: ActionPlan[];
}

// --- События записей и кнопки карточки запускают флоу (docs/flows.md) -----------

export type FlowEvent = 'created' | 'changed' | 'deleted' | 'restored';
/** После сохранения записи, до него или по кнопке на карточке. */
export type FlowKind = 'events' | 'before' | 'button';
/** Флоу до сохранения не ответил: не сохранять запись или сохранить без него. */
export type FlowOnFailure = 'refuse' | 'skip';

export interface FlowInput {
  /** Нет — события. */
  kind?: FlowKind;
  /** Id ролей, которым видна кнопка. */
  roles?: string[];
  label: string;
  is_active: boolean;
  events: FlowEvent[];
  /** Для `changed`: важны только эти поля; пусто — любое изменение. */
  watched_fields: string[];
  sent_fields: string[];
  ignored_user_id: string | null;
  /** Каким записям нужен флоу; нет ключа — всем. У кнопки не бывает. */
  condition?: ListFilter;
  /** Только у `before`, и там он нужен. */
  on_failure?: FlowOnFailure;
  /** Флоу встроенного Flowman; без ключа — подключённого. */
  is_own?: boolean;
  /** Флоу из списка; тогда адреса и секрета нет. */
  flow_id?: number;
  flow_name?: string;
  /** Адрес и секрет сервер не показывает; при правке нет ключа — останутся прежние. */
  url?: string;
  secret?: string;
}

export interface Flow {
  id: string;
  kind: FlowKind;
  roles: { id: string; name: string }[];
  label: string;
  is_active: boolean;
  events: FlowEvent[];
  watched_fields: string[];
  sent_fields: string[];
  ignored_user: { id: string; name: string } | null;
  condition: ListFilter | null;
  on_failure: FlowOnFailure | null;
  /** Флоу встроенного Flowman, а не подключённого: номера у них свои. */
  is_own: boolean;
  /** `null` — вписан адрес webhook. */
  flow_id: number | null;
  /** Как флоу назывался, когда его выбрали. */
  flow_name: string | null;
  /** Узел сохранённого адреса или подключённого Flowman; у встроенного — `null`. */
  host: string | null;
  counts: { pending: number; failed: number };
  last_done_at: string | null;
}

export type DeliveryStatus = 'pending' | 'sending' | 'done' | 'failed';
/** Чем кончился запуск, по словам Flowman; `started` — ещё не сообщал или сообщать не настроен. */
export type FlowRunStatus = 'started' | 'completed' | 'failed' | 'cancelled';

export interface FlowDelivery {
  id: string;
  /** Записи одного вызова флоу; `null` — ещё не отправляли. */
  call_id: string | null;
  /** `requested` — нажали кнопку. */
  event: FlowEvent | 'requested';
  record_id: string;
  /** `null` — карточки нет. */
  record_name: string | null;
  status: DeliveryStatus;
  attempts: number;
  next_try_at: string | null;
  error: string | null;
  /** Номер запуска во Flowman, если он его назвал. */
  run_id: string | number | null;
  /** `null` — запуск ещё не начат. */
  run_status: FlowRunStatus | null;
  /** Слова Flowman: не переводятся. */
  run_error: string | null;
  run_ended_at: string | null;
  created_date: string;
  finished_date: string | null;
}

export interface FlowDeliveries {
  total: number;
  rows: FlowDelivery[];
}

/** Подключение Flowman: одно на CRM. Сам токен сервер не показывает. */
export interface FlowmanConnection {
  url: string;
  /** Последние четыре знака токена. */
  token_tail: string;
}

/** Флоу, которые можно выбрать: встроенного Flowman, если он работает, иначе подключённого. */
export interface FlowmanFlows {
  is_own: boolean;
  flows: FlowmanFlow[];
}

export interface FlowmanFlow {
  id: number;
  name: string;
  description: string | null;
}

/** Кнопка флоу на карточке; `busy` — прежнее нажатие на этой записи ещё не доставлено. */
export interface FlowButton {
  id: string;
  label: string;
  busy: boolean;
}

export interface FlowRun {
  id: number;
  flow: { id: string; label: string };
  event: FlowDelivery['event'];
  user: { id: string; name: string } | null;
  created_date: string;
  /** Моложе часа по часам сервера: часы этого компьютера могут врать. */
  is_recent: boolean;
  status: DeliveryStatus;
  run_status: FlowRunStatus | null;
  run_ended_at: string | null;
  /** Дальше — только администратору. */
  error?: string | null;
  run_error?: string | null;
  run_id?: number | null;
  flowman_url?: string;
}

export interface RecordFlows {
  buttons: FlowButton[];
  /** Новые сверху. */
  runs: FlowRun[];
}

// --- Вход для программ (docs/program-access.md) ---------------------------------

export interface ApiToken {
  id: string;
  name: string;
  /** Последние четыре знака токена: самого его сервер больше не покажет. */
  hint: string;
  /** `null` — бессрочный. */
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  created_by: { id: string; name: string } | null;
}

/** Ответ на создание — единственный, в котором есть сам токен. */
export interface NewApiToken extends ApiToken {
  token: string;
}

// --- Согласование (docs/approvals.md) ------------------------------------------

/** Действие сделано — новое состояние; `accepts` — не сделано: с `ask` оно сначала спрашивает о квотах, которые примет. */
export type ApprovalAnswer = { status: string | null; accepts?: undefined } | { accepts: AcceptedQuote[] };

/** Кто решает на уровне: `manager` — руководитель отправителя, `field` — пользователь из поля записи. */
export type Approver =
  | { kind: 'user' | 'role' | 'group'; id: string; name?: string | null }
  | { kind: 'manager' }
  | { kind: 'field'; field: string };

export interface ApprovalLevel {
  /** Ставит сервер; по нему уровень узнают при повторной отправке. */
  id?: string;
  label: string;
  /** Когда уровень нужен; без условий — всегда. */
  condition: ListFilter;
  /** Поля, смена которых требует согласовать заново, кроме тех, что в условии. */
  watch: string[];
  approver: Approver;
  /** У роли и группы: нужны решения всех, а не одного. */
  everyone: boolean;
}

export type ApprovalStep = 'submit' | 'approve' | 'reject' | 'withdraw';

export interface ApprovalProcessInput {
  label: string;
  active: boolean;
  condition: ListFilter;
  levels: ApprovalLevel[];
  /** Какие поля записи поставить на каждом шаге. */
  updates: Partial<Record<ApprovalStep, Record<string, unknown>>>;
}

export interface ApprovalProcess extends ApprovalProcessInput {
  id: string;
  last_modified_by: string | null;
  last_modified_date: string;
}

export interface Person {
  id: string;
  name: string;
}

export interface ApprovalRequestLevel {
  number: number;
  label: string;
  status: 'waiting' | 'pending' | 'approved' | 'rejected' | 'skipped';
  everyone: boolean;
  approver: (Person & { kind: 'user' | 'role' | 'group' }) | null;
  /** Чьего решения ждёт; `null` — не ждёт. */
  waiting_for: Person[] | null;
  decisions: { user: Person | null; approved: boolean; comment: string | null; date: string }[];
}

export interface ApprovalRequest {
  id: string;
  process: string;
  status: 'pending' | 'approved' | 'rejected' | 'recalled' | 'withdrawn';
  submitted_by: Person | null;
  submitted_date: string;
  comment: string | null;
  finished_by: Person | null;
  finished_date: string | null;
  finish_comment: string | null;
  levels: ApprovalRequestLevel[];
}

/** Согласование записи: состояние, что пользователю можно, и запросы, новые сверху. */
export interface RecordApproval {
  status: 'Pending' | 'Approved' | 'Rejected' | null;
  /** Без согласования запись не пройдёт. */
  needed: boolean;
  can_submit: boolean;
  can_recall: boolean;
  can_decide: boolean;
  can_reassign: boolean;
  requests: ApprovalRequest[];
}

/** Запрос, который ждёт решения пользователя. */
export interface WaitingApproval {
  request: string;
  level: number;
  level_label: string;
  process: string;
  object: string;
  object_label: string;
  record_id: string;
  record_name: string;
  submitted_by: Person | null;
  submitted_date: string;
  comment: string | null;
}

/** Квота по подпискам (docs/subscriptions.md). */
export interface SubscriptionQuoteRequest {
  subscriptions: string[];
  kind: 'change' | 'cancel' | 'renew';
  /** Нет — с сегодняшнего дня, а продление — сразу после конца подписки. */
  start_date: string | null;
  /** Нет — в новой сделке. */
  opportunity_id: string | null;
}

/** Какой подписка стала после принятой квоты; скрытое от пользователя — `null`. */
export interface SubscriptionChange {
  version: number;
  changed_on: string;
  quantity: string | null;
  unit_price: string | null;
  period_total: string | null;
  amount: string | null;
  quote_id: string | null;
  quote: string | null;
}

export type TriedPrice = { unit_price: string; total_price: string; steps: PriceStep[] } | { error: string } | null;

/** Квота в примерке правила: суммы без него и с ним; `null` — одну из цен не посчитать. */
export interface TriedQuote {
  id: string;
  name: string;
  /** Поля, скрытые от пользователя, — `null`, здесь и в строках. */
  status: string | null;
  currency: string | null;
  before: string | null;
  after: string | null;
  lines: {
    id: string;
    name: string;
    product: string | null;
    quantity: string | null;
    term: number | null;
    list_price: string | null;
    before: TriedPrice;
    after: TriedPrice;
  }[];
}

const enc = encodeURIComponent;

/** Параметры страницы `offset` и `limit` в строке запроса. */
const pageParams = (query: { offset: number; limit: number }) =>
  new URLSearchParams({ offset: String(query.offset), limit: String(query.limit) });

/** Сколько названий сервер отдаёт за один запрос. */
const MAX_NAMES = 500;

const ofApp = (app: string | null) => (app === null ? '' : `?app=${enc(app)}`);

export const api = {
  me: (signal?: AbortSignal) => request<CurrentUser>('GET', '/me', undefined, signal),

  login: (username: string, password: string) =>
    request<CurrentUser>('POST', '/auth/login', { username, password }),

  logout: () => request<void>('POST', '/auth/logout'),

  /** Администратор задаёт пароль пользователю. */
  setUserPassword: (userId: string, password: string) =>
    request<void>('PUT', `/users/${enc(userId)}/password`, { password }),

  changePassword: (currentPassword: string, newPassword: string) =>
    request<void>('POST', '/auth/password', { current_password: currentPassword, new_password: newPassword }),

  /** `named` — с названиями на языке пользователя и там, где остальным нужны исходные: для меню. */
  listObjects: (signal?: AbortSignal, named = false) =>
    request<{ objects: ObjectInfo[] }>('GET', '/objects', undefined, signal, named).then((r) => r.objects),

  /** `named` — названия на языке пользователя и тогда, когда открыта страница настройки: спрашивает не она. */
  describe: (object: string, signal?: AbortSignal, named = false) =>
    request<ObjectDescribe>('GET', `/objects/${enc(object)}`, undefined, signal, named),

  createObject: (body: NewObject) => request<ObjectDescribe>('POST', '/objects', body),

  updateObject: (object: string, changes: ObjectChanges) =>
    request<ObjectDescribe>('PATCH', `/objects/${enc(object)}`, changes),

  objectUsage: (object: string, signal?: AbortSignal) =>
    request<ObjectUsage>('GET', `/objects/${enc(object)}/usage`, undefined, signal),

  /** Удаляет объект насовсем, вместе с записями и настройками. */
  deleteObject: (object: string) => request<void>('DELETE', `/objects/${enc(object)}`),

  createField: (object: string, body: NewField) =>
    request<ObjectDescribe>('POST', `/objects/${enc(object)}/fields`, body),

  /** Проверяет формулу, ничего не сохраняя: отказ `invalid_formula` либо поля, которые она раскроет. */
  checkFormula: (object: string, input: FormulaInput, signal?: AbortSignal) =>
    request<{ reveals: RevealedField[] }>('POST', `/objects/${enc(object)}/formula-check`, input, signal).then(
      (r) => r.reveals,
    ),

  /** Роли, которые читают объект: кому открыть новое поле. */
  listObjectRoles: (object: string, signal?: AbortSignal) =>
    request<{ roles: FieldRole[] }>('GET', `/objects/${enc(object)}/roles`, undefined, signal).then((r) => r.roles),

  fieldAccess: (object: string, field: string, signal?: AbortSignal) =>
    request<FieldAccessInfo>('GET', `/objects/${enc(object)}/fields/${enc(field)}/access`, undefined, signal),

  /** Меняет права названных ролей на поле; остальные роли остаются как были. */
  changeFieldAccess: (object: string, field: string, roles: Record<string, FieldAccess>) =>
    request<FieldAccessInfo>('PUT', `/objects/${enc(object)}/fields/${enc(field)}/access`, { roles }),

  updateField: (object: string, field: string, changes: FieldChanges) =>
    request<ObjectDescribe>('PATCH', `/objects/${enc(object)}/fields/${enc(field)}`, changes),

  fieldUsage: (object: string, field: string, signal?: AbortSignal) =>
    request<FieldUsage>('GET', `/objects/${enc(object)}/fields/${enc(field)}/usage`, undefined, signal),

  /** Удаляет поле вместе со значениями; возвращает объект уже без него. */
  deleteField: (object: string, field: string) =>
    request<ObjectDescribe>('DELETE', `/objects/${enc(object)}/fields/${enc(field)}`),

  replacePicklistValues: (object: string, field: string, values: PicklistValueInput[]) =>
    request<ObjectDescribe>('PUT', `/objects/${enc(object)}/fields/${enc(field)}/picklist-values`, values),

  setSharing: (object: string, settings: SharingSettings) =>
    request<ObjectDescribe>('PUT', `/objects/${enc(object)}/sharing`, settings),

  /** Даёт записям объекта владельца; у существующих им становится автор. */
  addOwner: (object: string) => request<ObjectDescribe>('POST', `/objects/${enc(object)}/owner`),

  rolePermissions: (role: string, signal?: AbortSignal) =>
    request<RolePermissions>('GET', `/roles/${enc(role)}/permissions`, undefined, signal),

  /** Меняет названные права роли на объекты и на поля; ответ — все права роли. */
  changeRolePermissions: (role: string, body: RolePermissionsInput) =>
    request<RolePermissions>('PUT', `/roles/${enc(role)}/permissions`, body),

  /** Дополнительные роли пользователя, по названию роли (основной здесь нет). */
  listUserRoles: (user: string, signal?: AbortSignal) =>
    request<{ roles: RoleAssignment[] }>('GET', `/users/${enc(user)}/roles`, undefined, signal).then((r) => r.roles),

  /** Пользователи роли не из корзины, у кого она основная и у кого дополнительная, по имени. */
  listRoleUsers: (role: string, query: { offset: number; limit: number }, signal?: AbortSignal) =>
    request<{ users: RoleAssignment[]; total: number }>('GET', `/roles/${enc(role)}/users?${pageParams(query)}`, undefined, signal).then(
      (r) => ({ rows: r.users, total: r.total }),
    ),

  /** Токены программ, которые действуют от имени пользователя; новые сверху (только администратору). */
  listTokens: (user: string, signal?: AbortSignal) =>
    request<{ tokens: ApiToken[] }>('GET', `/users/${enc(user)}/tokens`, undefined, signal).then((r) => r.tokens),

  /** `days: null` — бессрочный. */
  createToken: (user: string, name: string, days: number | null) =>
    request<NewApiToken>('POST', `/users/${enc(user)}/tokens`, { name, expires_in_days: days }),

  revokeToken: (user: string, token: string) => request<void>('DELETE', `/users/${enc(user)}/tokens/${enc(token)}`),

  /** Что дают пользователю его роли (только администратору). */
  userRights: (user: string, signal?: AbortSignal) =>
    request<UserRights>('GET', `/users/${enc(user)}/access`, undefined, signal),

  /** Какая роль открывает пользователю поля объекта, в порядке описания объекта. */
  userFieldRights: (user: string, object: string, signal?: AbortSignal) =>
    request<{ fields: UserFieldRights[] }>('GET', `/users/${enc(user)}/access/${enc(object)}`, undefined, signal).then((r) => r.fields),

  /** Назначает пользователю дополнительную роль; повтор отдаёт прежнее назначение. */
  assignRole: (user: string, role: string) =>
    request<RoleAssignment>('PUT', `/users/${enc(user)}/roles/${enc(role)}`),

  /** Снимает с пользователя дополнительную роль. */
  unassignRole: (user: string, role: string) => request<void>('DELETE', `/users/${enc(user)}/roles/${enc(role)}`),

  listViews: (object: string, signal?: AbortSignal) =>
    request<{ views: ListView[] }>('GET', `/objects/${enc(object)}/views`, undefined, signal).then((r) => r.views),

  createView: (object: string, body: ListViewInput) =>
    request<ListView>('POST', `/objects/${enc(object)}/views`, body),

  replaceView: (object: string, id: string, body: ListViewInput) =>
    request<ListView>('PUT', `/objects/${enc(object)}/views/${enc(id)}`, body),

  deleteView: (object: string, id: string) => request<void>('DELETE', `/objects/${enc(object)}/views/${enc(id)}`),

  reports: (signal?: AbortSignal) => request<{ reports: Report[] }>('GET', '/reports', undefined, signal).then((r) => r.reports),

  report: (id: string, signal?: AbortSignal) => request<Report>('GET', `/reports/${enc(id)}`, undefined, signal),

  /** `currency` — в чём показать суммы; без неё — в валюте смотрящего. */
  runReport: (definition: ReportDefinition, signal?: AbortSignal, currency?: string | null) =>
    request<ReportResult>('POST', `/reports/run${currency ? `?${new URLSearchParams({ currency })}` : ''}`, definition, signal),

  forecast: (query: { by: ForecastSpan; from: string; count: number; user?: string; currency?: string }, signal?: AbortSignal) =>
    request<Forecast>(
      'GET',
      `/forecast?${new URLSearchParams({ by: query.by, from: query.from, count: String(query.count), ...(query.user ? { user: query.user } : {}), ...(query.currency ? { currency: query.currency } : {}) })}`,
      undefined,
      signal,
    ),

  salesPlans: (year: number, signal?: AbortSignal) => request<SalesPlans>('GET', `/sales-plans?year=${year}`, undefined, signal),

  changeSalesPlans: (year: number, changes: SalesPlanChange[]) => request<SalesPlans>('PUT', '/sales-plans', { year, changes }),

  createReport: (body: ReportInput) => request<Report>('POST', '/reports', body),

  replaceReport: (id: string, body: ReportInput) => request<Report>('PUT', `/reports/${enc(id)}`, body),

  deleteReport: (id: string) => request<void>('DELETE', `/reports/${enc(id)}`),

  dashboards: (signal?: AbortSignal) =>
    request<{ dashboards: DashboardInfo[] }>('GET', '/dashboards', undefined, signal).then((r) => r.dashboards),

  dashboard: (id: string, signal?: AbortSignal) => request<Dashboard>('GET', `/dashboards/${enc(id)}`, undefined, signal),

  createDashboard: (body: DashboardInput) => request<Dashboard>('POST', '/dashboards', body),

  replaceDashboard: (id: string, body: DashboardInput) => request<Dashboard>('PUT', `/dashboards/${enc(id)}`, body),

  deleteDashboard: (id: string) => request<void>('DELETE', `/dashboards/${enc(id)}`),

  /** Приложения, которые пользователю видны, по порядку. */
  apps: (signal?: AbortSignal, named = false) => request<{ apps: AppInfo[] }>('GET', '/apps', undefined, signal, named).then((r) => r.apps),

  /** Все приложения с настройками. */
  appsSetup: (signal?: AbortSignal) => request<{ apps: AppSetup[] }>('GET', '/apps/setup', undefined, signal).then((r) => r.apps),

  app: (id: string, signal?: AbortSignal) => request<AppSetup>('GET', `/apps/${enc(id)}`, undefined, signal),

  createApp: (body: AppInput) => request<AppSetup>('POST', '/apps', body),

  replaceApp: (id: string, body: AppInput) => request<AppSetup>('PUT', `/apps/${enc(id)}`, body),

  deleteApp: (id: string) => request<void>('DELETE', `/apps/${enc(id)}`),

  /** Порядок приложений: Id всех. */
  orderApps: (ids: string[]) => request<{ apps: AppSetup[] }>('PUT', '/apps/order', { ids }).then((r) => r.apps),

  /**
   * Домашняя страница приложения (`null` — общая) глазами пользователя. `page: null` — не настроена или ничего на ней ему
   * не доступно; `common` — показана общая.
   */
  home: (app: string | null, signal?: AbortSignal) =>
    request<{ page: HomeLayout | null; common: boolean }>('GET', `/home${ofApp(app)}`, undefined, signal),

  /** Домашняя страница для редактора; `null` — не настроена. */
  homeSetup: (app: string | null, signal?: AbortSignal) =>
    request<{ home: SavedHome | null }>('GET', `/home/setup${ofApp(app)}`, undefined, signal).then((r) => r.home),

  replaceHome: (app: string | null, page: HomeLayout<HomeChartInput>) =>
    request<{ home: SavedHome }>('PUT', `/home/setup${ofApp(app)}`, { page }).then((r) => r.home),

  deleteHome: (app: string | null) => request<void>('DELETE', `/home/setup${ofApp(app)}`),

  /** Настроенная форма записи; `null` — форма стандартная (см. `standardPage` в `lib/page.ts`). */
  getLayout: (object: string, signal?: AbortSignal) =>
    request<{ layout: SavedLayout | null }>('GET', `/objects/${enc(object)}/layout`, undefined, signal).then(
      (r) => r.layout,
    ),

  replaceLayout: (object: string, layout: LayoutInput) =>
    request<{ layout: SavedLayout }>('PUT', `/objects/${enc(object)}/layout`, layout).then((r) => r.layout),

  /** Возвращает объекту стандартную форму. */
  deleteLayout: (object: string) => request<void>('DELETE', `/objects/${enc(object)}/layout`),

  listTriggers: (object: string, signal?: AbortSignal) =>
    request<{ triggers: Trigger[] }>('GET', `/objects/${enc(object)}/triggers`, undefined, signal).then(
      (r) => r.triggers,
    ),

  createTrigger: (object: string, body: TriggerInput) =>
    request<Trigger>('POST', `/objects/${enc(object)}/triggers`, body),

  replaceTrigger: (object: string, id: string, body: TriggerInput) =>
    request<Trigger>('PUT', `/objects/${enc(object)}/triggers/${enc(id)}`, body),

  deleteTrigger: (object: string, id: string) =>
    request<void>('DELETE', `/objects/${enc(object)}/triggers/${enc(id)}`),

  listRules: (object: string, signal?: AbortSignal) =>
    request<{ rules: ValidationRule[] }>('GET', `/objects/${enc(object)}/rules`, undefined, signal).then(
      (r) => r.rules,
    ),

  createRule: (object: string, body: ValidationRuleInput) =>
    request<ValidationRule>('POST', `/objects/${enc(object)}/rules`, body),

  replaceRule: (object: string, id: string, body: ValidationRuleInput) =>
    request<ValidationRule>('PUT', `/objects/${enc(object)}/rules/${enc(id)}`, body),

  deleteRule: (object: string, id: string) => request<void>('DELETE', `/objects/${enc(object)}/rules/${enc(id)}`),

  listPlanTemplates: (object: string, signal?: AbortSignal) =>
    request<{ available: boolean; templates: PlanTemplate[] }>('GET', `/objects/${enc(object)}/action-plan-templates`, undefined, signal),

  createPlanTemplate: (object: string, body: PlanTemplateInput) =>
    request<PlanTemplate>('POST', `/objects/${enc(object)}/action-plan-templates`, body),

  replacePlanTemplate: (object: string, id: string, body: PlanTemplateInput) =>
    request<PlanTemplate>('PUT', `/objects/${enc(object)}/action-plan-templates/${enc(id)}`, body),

  deletePlanTemplate: (object: string, id: string) =>
    request<void>('DELETE', `/objects/${enc(object)}/action-plan-templates/${enc(id)}`),

  previewPlanTemplate: (object: string, template: PlanTemplateInput) =>
    request<{ steps: PlanDates }>('POST', `/objects/${enc(object)}/action-plan-templates/preview`, { template }).then((r) => r.steps),

  /** `null` — не подключён. */
  flowman: (signal?: AbortSignal) => request<FlowmanConnection | null>('GET', '/flowman', undefined, signal),

  /** Без `token` остаётся прежний, если сервер тот же. */
  connectFlowman: (body: { url: string; token?: string }) => request<FlowmanConnection>('PUT', '/flowman', body),

  disconnectFlowman: () => request<void>('DELETE', '/flowman'),

  flowmanFlows: (signal?: AbortSignal) => request<FlowmanFlows>('GET', '/flowman/flows', undefined, signal),
  /** Список подключённого Flowman, хотя бы встроенный и работал. */
  connectedFlows: () => request<FlowmanFlows>('GET', '/flowman/flows?connected=true').then((r) => r.flows),

  listFlows: (object: string, signal?: AbortSignal) =>
    request<{ flows: Flow[] }>('GET', `/objects/${enc(object)}/flows`, undefined, signal).then((r) => r.flows),

  recordFlows: (object: string, id: string, signal?: AbortSignal) => request<RecordFlows>('GET', `/records/${enc(object)}/${enc(id)}/flows`, undefined, signal),

  pressFlow: (object: string, id: string, button: string) => request<{ id: number }>('POST', `/records/${enc(object)}/${enc(id)}/flows/${enc(button)}`),

  createFlow: (object: string, body: FlowInput) => request<Flow>('POST', `/objects/${enc(object)}/flows`, body),

  replaceFlow: (object: string, id: string, body: FlowInput) => request<Flow>('PUT', `/objects/${enc(object)}/flows/${enc(id)}`, body),

  deleteFlow: (object: string, id: string) => request<void>('DELETE', `/objects/${enc(object)}/flows/${enc(id)}`),

  flowDeliveries: (object: string, id: string, query: { status: DeliveryStatus | null; offset: number; limit: number }, signal?: AbortSignal) => {
    const params = new URLSearchParams({ offset: String(query.offset), limit: String(query.limit) });
    if (query.status) params.set('status', query.status);
    return request<FlowDeliveries>('GET', `/objects/${enc(object)}/flows/${enc(id)}/deliveries?${params}`, undefined, signal);
  },

  retryDelivery: (object: string, id: string, delivery: string) =>
    request<void>('POST', `/objects/${enc(object)}/flows/${enc(id)}/deliveries/${enc(delivery)}/retry`),

  retryFailedDeliveries: (object: string, id: string) =>
    request<{ retried: number }>('POST', `/objects/${enc(object)}/flows/${enc(id)}/retry-failed`).then((r) => r.retried),

  recordPlans: (object: string, id: string, signal?: AbortSignal) =>
    request<RecordPlans>('GET', `/records/${enc(object)}/${enc(id)}/action-plans`, undefined, signal),

  previewPlan: (object: string, id: string, template: string, start: string, signal?: AbortSignal) =>
    request<{ steps: PlanDates }>(
      'GET',
      `/records/${enc(object)}/${enc(id)}/action-plans/preview?${new URLSearchParams({ template_id: template, start_date: start })}`,
      undefined,
      signal,
    ).then((r) => r.steps),

  startPlan: (object: string, id: string, body: { template_id: string; start_date: string }) =>
    request<ActionPlan>('POST', `/records/${enc(object)}/${enc(id)}/action-plans`, body),

  stopPlan: (id: string, delete_open_tasks: boolean) =>
    request<ActionPlan>('POST', `/action-plans/${enc(id)}/stop`, { delete_open_tasks }),

  retryPlan: (id: string) => request<ActionPlan>('POST', `/action-plans/${enc(id)}/retry`),

  listApprovalProcesses: (object: string, signal?: AbortSignal) =>
    request<{ processes: ApprovalProcess[] }>('GET', `/objects/${enc(object)}/approval-processes`, undefined, signal).then(
      (r) => r.processes,
    ),

  createApprovalProcess: (object: string, body: ApprovalProcessInput) =>
    request<ApprovalProcess>('POST', `/objects/${enc(object)}/approval-processes`, body),

  replaceApprovalProcess: (object: string, id: string, body: ApprovalProcessInput) =>
    request<ApprovalProcess>('PUT', `/objects/${enc(object)}/approval-processes/${enc(id)}`, body),

  deleteApprovalProcess: (object: string, id: string) =>
    request<void>('DELETE', `/objects/${enc(object)}/approval-processes/${enc(id)}`),

  orderApprovalProcesses: (object: string, ids: string[]) =>
    request<{ processes: ApprovalProcess[] }>('PUT', `/objects/${enc(object)}/approval-processes/order`, { ids }).then(
      (r) => r.processes,
    ),

  recordApproval: (object: string, id: string, signal?: AbortSignal) =>
    request<RecordApproval>('GET', `/records/${enc(object)}/${enc(id)}/approval`, undefined, signal),

  submitForApproval: (object: string, id: string, comment: string, ask: boolean) =>
    request<ApprovalAnswer>('POST', `/records/${enc(object)}/${enc(id)}/approval`, { comment, ask }),

  /** `level` — номер уровня, который видел решающий: запрос мог уйти дальше. */
  decideApproval: (request_id: string, body: { level: number; approve: boolean; comment: string; ask: boolean }) =>
    request<ApprovalAnswer>('POST', `/approvals/${enc(request_id)}/decision`, body),

  recallApproval: (request_id: string, comment: string, ask: boolean) =>
    request<ApprovalAnswer>('POST', `/approvals/${enc(request_id)}/recall`, { comment, ask }),

  reassignApproval: (request_id: string, body: { level: number; user_id: string }) =>
    request<void>('POST', `/approvals/${enc(request_id)}/reassign`, body),

  /** Что ждёт решения пользователя, старое сверху. */
  waitingApprovals: (signal?: AbortSignal) =>
    request<{ approvals: WaitingApproval[] }>('GET', '/approvals', undefined, signal).then((r) => r.approvals),

  /** Снимаются ли ежедневные копии базы: только администратору. */
  backups: (signal?: AbortSignal) => request<BackupState>('GET', '/backups', undefined, signal),

  approvalCount: (signal?: AbortSignal) =>
    request<{ count: number }>('GET', '/approvals/count', undefined, signal).then((r) => r.count),

  listPriceRules: (signal?: AbortSignal) =>
    request<{ rules: PriceRule[] }>('GET', '/price-rules', undefined, signal).then((r) => r.rules),

  createPriceRule: (body: PriceRuleInput) => request<PriceRule>('POST', '/price-rules', body),

  replacePriceRule: (id: string, body: PriceRuleInput) => request<PriceRule>('PUT', `/price-rules/${enc(id)}`, body),

  deletePriceRule: (id: string) => request<void>('DELETE', `/price-rules/${enc(id)}`),

  orderPriceRules: (ids: string[]) =>
    request<{ rules: PriceRule[] }>('PUT', '/price-rules/order', { ids }).then((r) => r.rules),

  priceRows: (id: string, signal?: AbortSignal) =>
    request<PriceRowsAnswer>('GET', `/price-rules/${enc(id)}/rows`, undefined, signal),

  /** Чем стали бы цены квот с этим правилом; ничего не сохраняет. */
  tryPriceRule: (id: string | null, rule: PriceRuleInput, quotes: string[]) =>
    request<{ quotes: TriedQuote[] }>('POST', '/price-rules/try', { id, rule, quotes }).then((r) => r.quotes),

  listConfigRules: (signal?: AbortSignal) =>
    request<{ rules: ConfigRule[] }>('GET', '/config-rules', undefined, signal).then((r) => r.rules),

  createConfigRule: (body: ConfigRuleInput) => request<ConfigRule>('POST', '/config-rules', body),

  replaceConfigRule: (id: string, body: ConfigRuleInput) => request<ConfigRule>('PUT', `/config-rules/${enc(id)}`, body),

  deleteConfigRule: (id: string) => request<void>('DELETE', `/config-rules/${enc(id)}`),

  orderConfigRules: (ids: string[]) =>
    request<{ rules: ConfigRule[] }>('PUT', '/config-rules/order', { ids }).then((r) => r.rules),

  configRows: (id: string, signal?: AbortSignal) =>
    request<ConfigRowsAnswer>('GET', `/config-rules/${enc(id)}/rows`, undefined, signal),

  listPriceProcedures: (signal?: AbortSignal) =>
    request<{ procedures: PriceProcedure[] }>('GET', '/price-procedures', undefined, signal).then((r) => r.procedures),

  createPriceProcedure: (body: PriceProcedureInput) => request<PriceProcedure>('POST', '/price-procedures', body),

  replacePriceProcedure: (id: string, body: PriceProcedureInput) =>
    request<PriceProcedure>('PUT', `/price-procedures/${enc(id)}`, body),

  deletePriceProcedure: (id: string) => request<void>('DELETE', `/price-procedures/${enc(id)}`),

  /** Порядок всех процедур, кроме стандартной: она всегда последняя. */
  orderPriceProcedures: (ids: string[]) =>
    request<{ procedures: PriceProcedure[] }>('PUT', '/price-procedures/order', { ids }).then((r) => r.procedures),

  /** Чем стали бы цены квот с этой процедурой; ничего не сохраняет. */
  tryPriceProcedure: (id: string | null, procedure: PriceProcedureInput, quotes: string[]) =>
    request<{ quotes: TriedQuote[] }>('POST', '/price-procedures/try', { id, procedure, quotes }).then((r) => r.quotes),

  testTrigger: (object: string, body: TriggerTest) =>
    request<TriggerTestResult>('POST', `/objects/${enc(object)}/triggers/test`, body),

  listRecords: (object: string, query: ListQuery = {}, signal?: AbortSignal) => {
    const params = listParams(query);
    const suffix = params.size > 0 ? `?${params}` : '';
    return request<RecordList>('GET', `/records/${enc(object)}${suffix}`, undefined, signal);
  },

  /** Карточки одной колонки доски (docs/board.md): отбор — как у списка, `value: null` — без значения. */
  listColumn: (object: string, column: { field: string; value: string | null }, closedDays: number | null, query: ListQuery, signal?: AbortSignal) => {
    const params = boardParams(query, closedDays);
    params.set('column', JSON.stringify(column));
    return request<RecordList>('GET', `/records/${enc(object)}?${params}`, undefined, signal);
  },

  /** Сколько записей в каждой колонке и дорожке доски. */
  countColumns: (object: string, { column, lane, closed_days }: Omit<Board, 'fields'>, { view, q, filter }: ListQuery, signal?: AbortSignal) => {
    const params = boardParams({ view, q, filter }, closed_days);
    params.set('by', column);
    if (lane !== null) params.set('lane', lane);
    return request<BoardCounts>('GET', `/records/${enc(object)}/columns?${params}`, undefined, signal);
  },

  /** Пачка строк импорта CSV: по итогу на строку, в том же порядке. */
  importRecords: (object: string, body: ImportRequest, signal?: AbortSignal) =>
    request<ImportAnswer>('POST', `/records/${enc(object)}/import`, body, signal),

  /** Пакетное сохранение: по итогу на запись, в том же порядке. */
  saveRecords: (object: string, body: BatchRequest) =>
    request<{ results: BatchResult[] }>('POST', `/records/${enc(object)}/batch`, body).then((r) => r.results),

  getRecord: (object: string, id: string, signal?: AbortSignal) =>
    request<RecordData>('GET', `/records/${enc(object)}/${enc(id)}`, undefined, signal),

  createRecord: (object: string, body: Record<string, unknown>) =>
    request<RecordData>('POST', `/records/${enc(object)}`, body),

  updateRecord: (object: string, id: string, body: Record<string, unknown>) =>
    request<RecordData>('PATCH', `/records/${enc(object)}/${enc(id)}`, body),

  /** Правит запись с этим значением поля-ключа, а если её нет — создаёт (docs/import-by-key.md). */
  saveRecordByKey: (object: string, field: string, key: string, body: Record<string, unknown>) =>
    request<RecordData>('PUT', `/records/${enc(object)}/by/${enc(field)}/${enc(key)}`, body),

  /** Каналы, которыми пользователь может пользоваться сейчас. */
  channels: (signal?: AbortSignal) => request<{ channels: Channel[] }>('GET', '/channels', undefined, signal).then((r) => r.channels),

  /** Записи с таким номером телефона, которые видит пользователь. */
  phoneMatches: (number: string, signal?: AbortSignal) =>
    request<PhoneMatches>('GET', `/phone-matches?number=${enc(number)}`, undefined, signal),

  /** История записи, новые события сверху; `limit` — 1..200. */
  recordHistory: (object: string, id: string, query: { offset: number; limit: number }, signal?: AbortSignal) =>
    request<HistoryPage>(
      'GET',
      `/records/${enc(object)}/${enc(id)}/history?${new URLSearchParams({
        offset: String(query.offset),
        limit: String(query.limit),
      })}`,
      undefined,
      signal,
    ),

  timelineInfo: (object: string, signal?: AbortSignal) =>
    request<TimelineInfo>('GET', `/objects/${enc(object)}/timeline`, undefined, signal),

  saveTimelineFilter: (object: string, filter: TimelineFilter) =>
    request<TimelineFilter>('PUT', `/objects/${enc(object)}/timeline/filter`, filter),

  deleteTimelineFilter: (object: string) => request<void>('DELETE', `/objects/${enc(object)}/timeline/filter`),

  timeline: (object: string, id: string, query: TimelineQuery, signal?: AbortSignal) => {
    const { range, mine, kinds, sort } = query.filter;
    const params = new URLSearchParams({ section: query.section, range, mine: String(mine), sort, limit: String(query.limit) });
    if (kinds) params.set('kinds', kinds.join());
    if (query.rollup) params.set('rollup', query.rollup.map((c) => `${c.object}.${c.field}`).join());
    if (query.after !== undefined) params.set('after', query.after);
    return request<TimelinePage>('GET', `/records/${enc(object)}/${enc(id)}/timeline?${params}`, undefined, signal);
  },

  deleteRecord: (object: string, id: string) =>
    request<void>('DELETE', `/records/${enc(object)}/${enc(id)}`),

  /** Прямые участники группы (только администратору), по названию. */
  listGroupMembers: (group: string, query: { offset: number; limit: number }, signal?: AbortSignal) =>
    request<{ members: GroupMember[]; total: number }>('GET', `/groups/${enc(group)}/members?${pageParams(query)}`, undefined, signal).then(
      (r) => ({ rows: r.members, total: r.total }),
    ),

  /** Добавляет в группу пользователя, роль или другую группу (`memberId`); повтор отдаёт прежнюю строку. */
  addGroupMember: (group: string, memberId: string) =>
    request<GroupMember>('PUT', `/groups/${enc(group)}/members/${enc(memberId)}`),

  /** Убирает участника из группы. */
  removeGroupMember: (group: string, memberId: string) =>
    request<void>('DELETE', `/groups/${enc(group)}/members/${enc(memberId)}`),

  /** Кому запись открыта вручную (пользователям, ролям и группам), по названию получателя. */
  listShares: (object: string, id: string, signal?: AbortSignal) =>
    request<{ shares: RecordShare[] }>('GET', `/records/${enc(object)}/${enc(id)}/shares`, undefined, signal).then(
      (r) => r.shares,
    ),

  /**
   * Открывает запись получателю (`recipientId` — Id пользователя, роли или группы) или меняет его уровень;
   * возвращает его строку перечня.
   */
  setShare: (object: string, id: string, recipientId: string, access: ShareAccess) =>
    request<RecordShare>('PUT', `/records/${enc(object)}/${enc(id)}/shares/${enc(recipientId)}`, { access }),

  /** Снимает с получателя (пользователя, роли или группы) ручной доступ к записи. */
  removeShare: (object: string, id: string, recipientId: string) =>
    request<void>('DELETE', `/records/${enc(object)}/${enc(id)}/shares/${enc(recipientId)}`),

  /**
   * Что открыто пользователю вручную — ему самому, его ролям и группам (только администратору), новые
   * сверху; `limit` — 1..200.
   */
  listUserShares: (user: string, query: { offset: number; limit: number }, signal?: AbortSignal) =>
    request<SharesPage<UserShare>>('GET', `/users/${enc(user)}/shares?${pageParams(query)}`, undefined, signal),

  /** Записи, открытые роли (только администратору), новые сверху; `role_*` строк — она сама. */
  listRoleShares: (role: string, query: { offset: number; limit: number }, signal?: AbortSignal) =>
    request<SharesPage<UserShare>>('GET', `/roles/${enc(role)}/shares?${pageParams(query)}`, undefined, signal),

  /** Записи, открытые группе (только администратору), новые сверху; `group_*` строк — она сама. */
  listGroupShares: (group: string, query: { offset: number; limit: number }, signal?: AbortSignal) =>
    request<SharesPage<UserShare>>('GET', `/groups/${enc(group)}/shares?${pageParams(query)}`, undefined, signal),

  /** Перечни ручного доступа всех записей объекта (только администратору), по названию записи. */
  listObjectShares: (object: string, query: { offset: number; limit: number }, signal?: AbortSignal) =>
    request<SharesPage<ObjectShare>>('GET', `/objects/${enc(object)}/shares?${pageParams(query)}`, undefined, signal),

  listRecycleBin: (query: BinQuery = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined && value !== '' && value !== false) params.set(name, String(value));
    }
    const suffix = params.size > 0 ? `?${params}` : '';
    return request<BinList>('GET', `/recycle-bin${suffix}`, undefined, signal);
  },

  /** Кто удалил записи, видимые пользователю в корзине, по имени. */
  recycleBinDeletedBy: (signal?: AbortSignal) =>
    request<{ users: BinDeleter[] }>('GET', '/recycle-bin/deleted-by', undefined, signal),

  /** Возвращает запись из корзины. */
  undeleteRecord: (object: string, id: string) =>
    request<RecordData>('POST', `/records/${enc(object)}/${enc(id)}/undelete`),

  /** Удаляет запись из корзины насовсем. */
  purgeRecord: (object: string, id: string) =>
    request<void>('DELETE', `/records/${enc(object)}/${enc(id)}?permanent=true`),

  /** Заполненные поля лида и новые записи, в которые каждое перейдёт. */
  leadConversion: (id: string, signal?: AbortSignal) => request<LeadConversion>('GET', `/leads/${enc(id)}/conversion`, undefined, signal),
  convertLead: (id: string, body: ConvertLeadRequest) =>
    request<ConvertLeadResult>('POST', `/leads/${enc(id)}/convert`, body),

  /**
   * Глобальный поиск по Name и полям «Searchable» всех читаемых объектов
   * (`docs/global-search.md`). Запрос короче 2 символов — пустой ответ.
   */
  search: (q: string, query: SearchQuery, signal?: AbortSignal) => {
    const params = new URLSearchParams({ q, limit: String(query.limit) });
    if (query.object !== undefined) params.set('object', query.object);
    if (query.offset !== undefined) params.set('offset', String(query.offset));
    return request<SearchResults>('GET', `/search?${params}`, undefined, signal);
  },

  /** Квота, её строки и объяснение цен (`docs/quotes.md`). */
  quoteLines: (id: string, signal?: AbortSignal) =>
    request<QuoteCalculation>('GET', `/quotes/${enc(id)}/lines`, undefined, signal),

  /** Правит строки и шапку квоты и считает её; `preview` — посчитать и не сохранять. */
  calculateQuote: (id: string, body: CalculateRequest, signal?: AbortSignal) =>
    request<QuoteCalculation>('POST', `/quotes/${enc(id)}/calculate`, body, signal),

  /** Атрибуты продукта вместе со скрытыми и с тем, что задал класс (`docs/attributes.md`). */
  /** Планы действий, которые заказ начинает для продукта. */
  orderPlans: (id: string, signal?: AbortSignal) => request<OrderPlans>('GET', `/products/${enc(id)}/order-plans`, undefined, signal),

  setOrderPlans: (id: string, plans: OrderPlans['plans']) => request<OrderPlans>('PUT', `/products/${enc(id)}/order-plans`, plans),

  productAttributes: (id: string, signal?: AbortSignal) =>
    request<{ attributes: ProductAttribute[] }>('GET', `/products/${enc(id)}/attributes`, undefined, signal).then(
      (r) => r.attributes,
    ),

  /** То же для позиции бандла: под `class` — что задал её продукт или класс (`docs/bundles.md`). */
  componentAttributes: (id: string, signal?: AbortSignal) =>
    request<{ attributes: ProductAttribute[] }>('GET', `/bundle-components/${enc(id)}/attributes`, undefined, signal).then(
      (r) => r.attributes,
    ),

  /** Новая квота той же сделки с теми же строками и прежними ценами. */
  copyQuote: (id: string) => request<{ id: string }>('POST', `/quotes/${enc(id)}/copy`),

  /** Документ квоты; `template` не назван — обычный шаблон (`docs/quote-pdf.md`). */
  documentPdf: (document: DocumentKind, id: string, template: string | null) =>
    requestFile('GET', `/${document}s/${enc(id)}/pdf${template === null ? '' : `?template=${enc(template)}`}`),

  /** Шаблоны квот, за ними — счетов; у каждого вида первым — обычный. Не администратору — только имена. */
  listQuoteTemplates: (signal?: AbortSignal) =>
    request<{ templates: QuoteTemplate[]; standard?: string; standard_invoice?: string }>('GET', '/quote-templates', undefined, signal),

  createQuoteTemplate: (body: QuoteTemplateInput) => request<QuoteTemplate>('POST', '/quote-templates', body),

  replaceQuoteTemplate: (id: string, body: QuoteTemplateInput) =>
    request<QuoteTemplate>('PUT', `/quote-templates/${enc(id)}`, body),

  deleteQuoteTemplate: (id: string) => request<void>('DELETE', `/quote-templates/${enc(id)}`),

  /** PNG или JPEG; `null` убирает логотип. */
  setQuoteTemplateLogo: (id: string, image: Blob | null) =>
    fetch(`/api/quote-templates/${enc(id)}/logo`, {
      method: 'PUT',
      headers: { ...pageHeaders(), 'content-type': 'application/octet-stream' },
      body: image ?? '',
    }).then((response) => answer<QuoteTemplate>(response)),

  /** Документ по шаблону, который ещё правят. */
  previewQuoteTemplate: (body: Pick<QuoteTemplateInput, 'seller' | 'terms' | 'body'> & { id: string | null; quote_id?: string; invoice_id?: string }) =>
    requestFile('POST', '/quote-templates/preview', body),

  /** Выставить счёт с тем итогом, который видел пользователь; иначе `invoice_changed`. */
  issueInvoice: (id: string, total: number | null) => request<RecordData>('POST', `/invoices/${enc(id)}/issue`, { total }),

  /** Кредит-нота на весь счёт; `again` — то же самое причитается снова. */
  creditInvoice: (id: string, body: { again: boolean; reason: string | null }) => request<{ id: string }>('POST', `/invoices/${enc(id)}/credit`, body),

  /** Зачесть кредит-ноту в счёт; без суммы — сколько можно. */
  applyCredit: (id: string, body: { credit_note_id: string; amount: number | null }) => request<void>('POST', `/invoices/${enc(id)}/apply-credit`, body),

  /** Письмо со счётом; `template` не назван — обычным шаблоном. */
  invoiceEmail: (id: string, template: string | null = null, signal?: AbortSignal) =>
    request<InvoiceEmailDraft>('GET', `/invoices/${enc(id)}/email${template === null ? '' : `?template=${enc(template)}`}`, undefined, signal),

  /**
   * `after` — последнее письмо, которое видел отправитель: появилось новее — `already_emailed`. `template` — чем печатать документ, `template_version` — каким
   * его видели: изменился — `template_changed`. `unless_skipped` — не слать отмеченный Do Not Email;
   * `sender` — кто отправляет: в сеансе уже другой — `sender_changed`.
   */
  sendInvoice: (id: string, body: { to: string; subject: string; body: string; after: number | null; template?: string; template_version?: string; unless_skipped?: boolean; sender?: string }) =>
    request<InvoiceEmail>('POST', `/invoices/${enc(id)}/email`, body),

  unsentInvoices: (signal?: AbortSignal) => request<UnsentList>('GET', '/unsent-invoices', undefined, signal),

  overdue: (signal?: AbortSignal) => request<OverdueList>('GET', '/overdue', undefined, signal),

  /** Без `step` — следующая ступень, без `invoices` — все, кроме тех, что на паузе. */
  reminder: (account: string, choice: { step: ReminderStep | null; invoices: string[] | null }, signal?: AbortSignal) => {
    const query = new URLSearchParams();
    if (choice.step !== null) query.set('step', String(choice.step));
    if (choice.invoices !== null) query.set('invoices', choice.invoices.join(','));
    return request<ReminderDraft>('GET', `/accounts/${enc(account)}/reminder?${query}`, undefined, signal);
  },

  /** `balance` счетов и `after` — то, что видел отправитель: изменилось — отказ `reminder_changed` или `already_reminded`. */
  sendReminder: (
    account: string,
    body: { to: string; subject: string; body: string; step: ReminderStep; invoices: { id: string; balance: string }[]; after: number | null; sender?: string },
  ) => request<{ id: number; status: string }>('POST', `/accounts/${enc(account)}/reminder`, body),

  mailSettings: (signal?: AbortSignal) => request<MailSettings>('GET', '/mail', undefined, signal),

  /** Соединиться с почтовым сервером и войти, ничего не отправляя. */
  checkMail: () => request<void>('POST', '/mail/check'),

  accountingExports: (signal?: AbortSignal) => request<{ exports: AccountingExport[] }>('GET', '/accounting-exports', undefined, signal).then((r) => r.exports),

  accountingPreview: (from: string, to: string, signal?: AbortSignal) =>
    request<AccountingPreview>('GET', `/accounting-exports/preview?${new URLSearchParams({ from, to })}`, undefined, signal),

  exportAccounting: (from: string, to: string) => request<AccountingExport>('POST', '/accounting-exports', { from, to }),

  accountingFile: (number: number, file: AccountingFile) => requestFile('GET', `/accounting-exports/${number}/${file}`),

  /** Выгрузку не загрузили: её записи снова ждут. */
  takeBackAccountingExport: (number: number) => request<void>('DELETE', `/accounting-exports/${number}`),

  accountBilling: (id: string, signal?: AbortSignal) => request<AccountBilling>('GET', `/accounts/${enc(id)}/billing`, undefined, signal),

  accountUsage: (id: string, signal?: AbortSignal) => request<AccountUsage>('GET', `/accounts/${enc(id)}/usage`, undefined, signal),

  /** `null` — использование подписки не измеряют. */
  subscriptionUsage: (id: string, signal?: AbortSignal) => request<SubscriptionUsage | null>('GET', `/subscriptions/${enc(id)}/usage`, undefined, signal),

  currencies: (signal?: AbortSignal) => request<Currencies>('GET', '/currencies', undefined, signal),

  setCompanyCurrency: (currency: string) => request<Currencies>('PUT', '/currencies/company', { currency }),

  /** `null` — видеть итоги в валюте компании. */
  setOwnCurrency: (currency: string | null) => request<CurrentUser>('PUT', '/me/currency', { currency }),

  languages: (signal?: AbortSignal) => request<Languages>('GET', '/languages', undefined, signal),

  /** `null` — язык компании. */
  setOwnLanguage: (language: string | null) => request<void>('PUT', '/me/language', { language }),

  setCompanyLanguage: (language: string) => request<Languages>('PUT', '/languages/company', { language }),

  saveLanguage: (code: string, body: Omit<LanguageInfo, 'code'>) => request<Languages>('PUT', `/languages/${enc(code)}`, body),

  /** `limit` 0 — всё сразу. */
  translations: (code: string, search: { kind: string; state: string; q: string; offset: number; limit: number }, signal?: AbortSignal) => {
    const params = Object.entries(search).filter(([, value]) => value !== '').map(([name, value]) => [name, String(value)]);
    return request<TranslationPage>('GET', `/translations/${enc(code)}?${new URLSearchParams(params)}`, undefined, signal);
  },

  saveTranslations: (code: string, items: TranslationChange[]) => request<{ saved: number; removed: number }>('PUT', `/translations/${enc(code)}`, { items }),

  recordTranslations: (object: string, id: string, signal?: AbortSignal) =>
    request<RecordTranslations>('GET', `/records/${enc(object)}/${enc(id)}/translations`, undefined, signal),

  saveRecordTranslations: (object: string, id: string, language: string, texts: Record<string, string | null>) =>
    request<RecordTranslations>('PUT', `/records/${enc(object)}/${enc(id)}/translations`, { language, texts }),

  customLabels: (signal?: AbortSignal) => request<{ labels: CustomLabel[] }>('GET', '/custom-labels', undefined, signal).then((r) => r.labels),

  saveCustomLabel: (name: string, body: { value: string; description: string | null; translations: Record<string, string | null> }) =>
    request<{ labels: CustomLabel[] }>('PUT', `/custom-labels/${enc(name)}`, body).then((r) => r.labels),

  deleteCustomLabel: (name: string) => request<{ labels: CustomLabel[] }>('DELETE', `/custom-labels/${enc(name)}`).then((r) => r.labels),

  /** Курсы валюты, новые сверху; `before` — `next` прошлой страницы. */
  exchangeRates: (currency: string, before: string | null, limit: number, signal?: AbortSignal) =>
    request<ExchangeRates>(
      'GET',
      `/exchange-rates?${new URLSearchParams({ currency, limit: String(limit), ...(before === null ? {} : { before }) })}`,
      undefined,
      signal,
    ),

  changeExchangeRates: (action: 'set' | 'delete', rates: ExchangeRateInput[]) =>
    request<{ results: ExchangeRateResult[] }>('POST', '/exchange-rates', { action, rates }),

  billingSettings: (signal?: AbortSignal) => request<BillingSettings>('GET', '/billing-settings', undefined, signal),

  saveBillingSettings: (body: BillingSettings) => request<BillingSettings>('PUT', '/billing-settings', body),

  /** Квота на изменение, отмену или продление подписок. */
  quoteSubscriptions: (body: SubscriptionQuoteRequest) =>
    request<{ id: string; opportunity_id: string }>('POST', '/subscriptions/quote', body),

  /** История подписки, последнее — первым. */
  subscriptionChanges: (id: string, signal?: AbortSignal) =>
    request<{ changes: SubscriptionChange[] }>('GET', `/subscriptions/${enc(id)}/changes`, undefined, signal).then(
      (r) => r.changes,
    ),

  /** Названия записей по Id; удалённые, недоступные и неизвестные Id в ответ не попадают. */
  names: async (ids: string[], signal?: AbortSignal, named?: Named): Promise<NameMap> => {
    const requests: Promise<{ names: NameMap }>[] = [];
    for (let i = 0; i < ids.length; i += MAX_NAMES) {
      requests.push(request('POST', '/names', { ids: ids.slice(i, i + MAX_NAMES) }, signal, named));
    }
    const parts = await Promise.all(requests);
    return Object.assign({}, ...parts.map((part) => part.names)) as NameMap;
  },
};
