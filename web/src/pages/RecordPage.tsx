import { Fragment, useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import { api, ApiError, type NameMap, type ObjectDescribe, type RecordData, type RecordPageLayout, type TimelineFilter } from '../api';
import { useObjects } from '../App';
import { AccountBilling } from '../components/AccountBilling';
import { ApiTokens } from '../components/ApiTokens';
import { DocumentPdf } from '../components/DocumentPdf';
import { ErrorBanner } from '../components/ErrorBanner';
import { GroupMembers } from '../components/GroupMembers';
import { FieldInput } from '../components/FieldInput';
import { FieldValue } from '../components/FieldValue';
import { HistoryList } from '../components/HistoryList';
import { InvoiceActions } from '../components/InvoiceActions';
import { InvoiceLines } from '../components/InvoiceLines';
import { OrderLines } from '../components/OrderLines';
import { PageLayout } from '../components/PageLayout';
import { ProductAttributes } from '../components/ProductAttributes';
import { ProductPlans } from '../components/ProductPlans';
import { RecordTranslations } from '../components/RecordTranslations';
import { QuoteOrder } from '../components/QuoteOrder';
import { RecordApproval } from '../components/RecordApproval';
import { RecordFlows } from '../components/RecordFlows';
import { RecordSharing } from '../components/RecordSharing';
import { RelatedList } from '../components/RelatedLists';
import { RoleAssignments } from '../components/RoleAssignments';
import { RolePermissions } from '../components/RolePermissions';
import { LeaveGuard, UnsavedContext, useUnsavedPanels } from '../components/LeaveGuard';
import { Timeline } from '../components/Timeline';
import { SubscriptionChanges } from '../components/SubscriptionChanges';
import { AccountUsage, SubscriptionUsage } from '../components/Usage';
import { SharedRecords } from '../components/SharedRecords';
import { UserRights } from '../components/UserRights';
import { useAsync, useFocusAfter } from '../hooks';
import { GROUP_OBJECT, ROLE_OBJECT, USER_OBJECT, isAdminObject, isOwnUser, newRecordPreset, withoutOwnAccess } from '../lib/access';
import { APPROVALS_PATH } from '../lib/approvals';
import { ignoreKeyRepeat } from '../lib/assignments';
import {
  applyChange,
  buildPayload,
  clashingFields,
  describeFor,
  detailObjects,
  formFields,
  initialFormValues,
  isReference,
  lookupIds,
  presetFromParams,
  validateValues,
  withFixedControlling,
  withFresh,
  withSeen,
  type FormValues,
} from '../lib/fields';
import { currencyHolder, currencyLink, ownCurrency, type CurrencyHolder } from '../lib/currencies';
import { inSentence, t } from '../lib/i18n';
import { USAGE_RECORD_OBJECT } from '../lib/usage';
import { INVOICE_LINE_OBJECT, INVOICE_OBJECT } from '../lib/invoices';
import { formRecord, type ShownSection } from '../lib/layouts';
import { LEAD_OBJECT, isConvertedLead } from '../lib/leads';
import { QUOTE_OBJECT } from '../lib/quoteLines';
import { ORDER_LINE_OBJECT, ORDER_OBJECT } from '../lib/orders';
import { ACCOUNT_OBJECT, SUBSCRIPTION_OBJECT, laterText, subscriptionsUrl, today } from '../lib/subscriptions';
import {
  activeTab,
  parseTabParam,
  shownPage,
  standardPage,
  tabErrors,
  selectedTabParam,
  withOpenedTabs,
  withoutUnknown,
  type ShownBlock,
  type ShownContent,
  type ShownTabs,
} from '../lib/page';
import { acceptQuestion, daysText, expiredNotice, isExpired, looksAccepted, notAcceptedText, wouldAccept } from '../lib/acceptance';
import { attentionText, showFailure } from '../lib/formFocus';
import { UNCHOSEN } from '../lib/lookup';
import { listKey } from '../lib/relatedLists';
import { mainRoleOf } from '../lib/roles';
import { formErrors, withoutFieldError } from '../lib/rules';
import { canShareRecord, effectiveSharing, ownerOf } from '../lib/sharing';
import { CallStrip } from '../phone/CallStrip';
import { CALL_OBJECT, linkOf } from '../phone/calls';
import { CallLinkContext } from '../phone/context';

/** Параметр адреса с открытыми вкладками: `?tab=details,billing`. */
const TAB_PARAM = 'tab';

interface Loaded {
  describe: ObjectDescribe;
  /** Страница записи: настроенная администратором либо стандартная. */
  page: RecordPageLayout;
  record: RecordData | null;
  names: NameMap;
  /** Документ, строка которого эта запись: валюта у них одна. */
  holder: CurrencyHolder | null;
  /** Значения новой записи из адреса страницы, например главная запись. */
  preset: Record<string, string>;
}

/** Документ с валютой этой записи; своя у неё, документ закрыт или не прочитался — `null`. */
const readHolder = async (object: string, record: RecordData, signal?: AbortSignal): Promise<CurrencyHolder | null> =>
  currencyLink(object) === null ? null : currencyHolder(object, record, (parent, id) => api.getRecord(parent, id, signal)).catch(() => null);

/** Карточка записи: просмотр, правка и создание (маршрут `/o/:object/new`). */
export function RecordPage() {
  const { object = '', id } = useParams();
  const [searchParams] = useSearchParams();
  const isAdmin = useObjects().me?.is_admin === true;
  // Значения новой записи берутся из адреса; открытая вкладка к ним не относится,
  // и её переключение не должно перезагружать форму с уже введённым.
  const presetParams = new URLSearchParams(searchParams);
  presetParams.delete(TAB_PARAM);
  const query = id ? '' : presetParams.toString();
  const loaded = useAsync<Loaded>(
    async (signal) => {
      // Описание спрашивают каждый раз: из памяти оно показало бы прежние права, а карточку всё равно не ускорило бы — её ждут вместе с записью.
      const [described, saved, record] = await Promise.all([
        api.describe(object, signal),
        api.getLayout(object, signal),
        id ? api.getRecord(object, id, signal) : null,
      ]);
      // Роли могут давать поле только в новых записях или только в существующих.
      const describe = describeFor(described, id ? 'edit' : 'create');
      const page = withoutUnknown(
        // Администратору пользователей роли показывает панель «Users» под страницей.
        saved?.page ?? standardPage(describe, isAdmin),
        describe,
      );
      const preset = record ? {} : presetFromParams(describe, new URLSearchParams(query));
      const ids = record ? lookupIds(describe.fields, [record]) : Object.values(preset);
      const [names, holder] = await Promise.all([api.names(ids, signal), record && readHolder(object, record, signal)]);
      return { describe, page, record, names, holder, preset };
    },
    [object, id, query, isAdmin],
  );

  if (loaded.error) {
    return (
      <div className="page">
        <ErrorBanner error={loaded.error} />
        <Link to={`/o/${object}`}>{t('Back to list')}</Link>
      </div>
    );
  }
  if (!loaded.data || loaded.loading) return <p className="empty">{t('Loading…')}</p>;

  const { describe, page, record, names, holder, preset } = loaded.data;
  if (!record && !describe.permissions.create) {
    const name = inSentence(describe.label);
    return (
      <p className="empty">
        {isAdminObject(object)
          ? t('Only an administrator can add a {name}.', { name })
          : t('Your roles do not allow you to create {object} records.', { object: describe.label })}
      </p>
    );
  }
  return (
    <RecordView
      // Новая запись или другая запись — новое состояние формы.
      key={record?.id ?? 'new'}
      describe={describe}
      page={page}
      record={record}
      names={names}
      holder={holder}
      preset={preset}
      onSaved={(saved, savedNames, savedHolder) =>
        loaded.setData({
          describe,
          page,
          record: saved,
          names: savedNames,
          holder: savedHolder,
          preset: {},
        })
      }
    />
  );
}

interface ViewProps {
  describe: ObjectDescribe;
  page: RecordPageLayout;
  record: RecordData | null;
  names: NameMap;
  holder: CurrencyHolder | null;
  preset: Record<string, string>;
  onSaved: (record: RecordData, names: NameMap, holder: CurrencyHolder | null) => void;
}

/** Сетка полей секции: не больше стольких колонок, сколько задано в форме. */
const columnsStyle = (columns: number) => ({ '--columns': columns }) as CSSProperties;

function RecordView({ describe, page, record, names: loadedNames, holder, preset, onSaved }: ViewProps) {
  const navigate = useNavigate();
  const arrived = useLocation().state as { from?: string } | null;
  /** Карточка, со списка которой создают эту запись: Cancel ведёт на неё. Переключение вкладки состояние адреса стирает. */
  const [from] = useState(arrived?.from);
  const [searchParams, setSearchParams] = useSearchParams();
  const { me, objects } = useObjects();
  const object = describe.name;
  const money = currencyLink(object) === null ? record && { object, record } : holder;
  const currency = money && ownCurrency(money.object, money.record, me?.company_currency);
  const [editing, setEditing] = useState(record === null);
  // Владелец новой записи — текущий пользователь, как и поставила бы база.
  const [initial, setInitial] = useState<FormValues>(() =>
    initialFormValues(describe, record, {
      ...newRecordPreset(me, object),
      ...preset,
    }),
  );
  const [values, setValues] = useState<FormValues>(initial);
  const [names, setNames] = useState<NameMap>(() =>
    me ? { [me.id]: { name: me.name, object: 'app_user' }, ...loadedNames } : loadedNames,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<ApiError | Error | null>(null);
  /** Введённое, о котором спросили «принять квоту?»: поправили что-нибудь — вопрос снят. */
  const [asked, setAsked] = useState<FormValues | null>(null);
  const accepting = asked === values;
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  /** Сколько раз карточку перечитали: связанные списки перечитываются с ней. */
  const [rereads, setRereads] = useState(0);
  // Панель «Sharing». Другая запись — новый `RecordView` (ключ), и панель закрыта.
  const [sharing, setSharing] = useState(false);
  const sharingButton = useRef<HTMLButtonElement>(null);
  const sharingId = useId();
  /** Фильтр ленты активностей до ухода со страницы: правка карточки ленту размонтирует. */
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter | null>(null);
  /** Сколько раз на этой карточке меняли дополнительные роли: обзор прав перечитывается. */
  const [rolesVersion, setRolesVersion] = useState(0);
  /** Сколько раз на этой карточке меняли активности: строки заказа ведут и задачи. */
  const [activityVersion, setActivityVersion] = useState(0);
  /** Набранное в полях lookup, но не выбранное: у формы, а не у полей — закрытая вкладка их убирает. */
  const [typed, setTyped] = useState<Record<string, string>>({});
  const changed =
    editing && (Object.values(typed).some((text) => text.trim() !== '') || Object.keys(buildPayload(describe, values, initial)).length > 0);
  /** Уход после сохранения и по Cancel не переспрашивает. */
  const leaving = useRef(false);
  /** Запись, какой её видит правящий: с ней сервер сверит поля, которые он меняет. */
  const seen = useRef(record);
  /** Панели с несохранённым: Edit и Delete его бы потеряли. */
  const { unsaved, panels } = useUnsavedPanels(leaving);
  const unsavedHint = unsaved.length > 0 ? t('Save or cancel it first: {what}', { what: unsaved[0]! }) : undefined;
  const root = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  /** Сколько раз не удалось сохранить: после отрисовки фокус уходит к ошибке. */
  const [failures, setFailures] = useState(0);
  useEffect(() => {
    if (failures > 0) showFailure(form.current, root.current);
  }, [failures]);
  const editButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  useFocusAfter(editing, () => {
    // Права на правку после сохранения могло уже не быть.
    if (!editing) return editButton.current ?? root.current?.closest<HTMLElement>('.content-body');
    // Только поля: кнопка у выбранной записи её сбрасывает. Закрытые вкладки спрятаны.
    const inputs = form.current?.querySelectorAll<HTMLElement>(':is(input, select, textarea):enabled') ?? [];
    return [...inputs].find((input) => input.closest('[hidden]') === null) ?? saveButton.current;
  });
  useFocusAfter(accepting, () => saveButton.current);
  useFocusAfter(confirmingDelete, () => deleteButton.current);
  // Вкладки, которые уже открывали на этой странице записи: их панели остаются
  // смонтированными (скрытыми), и списки на них не грузятся заново при каждом
  // переключении. Другая запись — новый `RecordView` (ключ) и пустой набор.
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => setNames((current) => ({ ...current, ...loadedNames })), [loadedNames]);

  const ownUser = isOwnUser(me, object, record?.id);
  const converted = isConvertedLead(object, record);
  const canEdit = record?._access?.edit === true && !converted;
  const canDelete = record?._access?.delete === true && !ownUser;
  const canShare = canShareRecord(record?._access);
  const editable = withoutOwnAccess(formFields(describe, record === null), ownUser);
  // Условия видимости считаются по тому, что сейчас в форме: поля появляются и
  // прячутся по мере ввода. Спрятанное поле своё значение сохраняет.
  const context = { userId: me?.id ?? null };
  const regions =
    editing || record
      ? shownPage(
          page,
          describe,
          editing ? formRecord(describe, record, values) : (record ?? {}),
          context,
          // Связанные списки в правке не показываются, как и раньше.
          editing ? { fields: editable, lists: false } : {},
        )
      : [];
  // Открытые вкладки: из адреса, иначе по умолчанию, иначе первая видимая.
  const requested = parseTabParam(searchParams.get(TAB_PARAM));
  const opened = (set: ShownTabs) => activeTab(set, requested);
  // Открытая сейчас вкладка запоминается в этом же проходе: панель, ушедшая из
  // открытых, не размонтируется ни на один коммит. В правке списков нет и
  // запоминать нечего: иначе после неё загрузились бы вкладки, открытые в правке.
  const keptTabs = editing
    ? visitedTabs
    : withOpenedTabs(
        visitedTabs,
        regions.flatMap((r) => r.blocks).flatMap((b) => (b.type === 'tabs' ? [opened(b)] : [])),
      );
  if (keptTabs !== visitedTabs) setVisitedTabs(keptTabs);
  const onScreen = (blocks: ShownBlock[]): ShownContent[] =>
    blocks.flatMap((b) => (b.type === 'tabs' ? (b.tabs.find((tab) => tab.id === opened(b))?.blocks ?? []) : [b]));
  const sectionsOf = (blocks: ShownBlock[]): ShownSection[] =>
    blocks.flatMap((b) =>
      b.type === 'tabs' ? sectionsOf(b.tabs.flatMap((tab) => tab.blocks)) : b.type === 'section' ? [b.section] : [],
    );
  /** Поля, которые сейчас на экране: в областях и на открытых вкладках. */
  const shownNames = new Set(
    regions
      .flatMap((r) => onScreen(r.blocks))
      .flatMap((b) => (b.type === 'section' ? b.section.fields.map((f) => f.name) : [])),
  );
  /** Показанные поля каждой секции страницы, на всех вкладках, по номеру секции. */
  const sectionFields = new Map(
    regions.flatMap((r) => sectionsOf(r.blocks)).map((s) => [s.index, s.fields.map((f) => f.name)] as const),
  );
  // Дочерние записи master-detail уходят в корзину вместе с этой: об этом стоит сказать заранее.
  const details = detailObjects(describe).map((name) => objects.find((o) => o.name === name)?.label ?? name);

  const startEdit = () => {
    seen.current = record;
    const fresh = initialFormValues(describe, record);
    setInitial(fresh);
    setValues(fresh);
    setAsked(null);
    setTyped({});
    setError(null);
    // Правка размонтирует списки: после неё (Cancel, Save) грузится только открытая вкладка.
    setVisitedTabs(new Set());
    // В правке панели «Sharing» нет; после сохранения у записи может быть другой владелец.
    setSharing(false);
    setEditing(true);
  };

  const cancel = () => {
    if (record === null) {
      leaving.current = true;
      navigate(from ?? `/o/${object}`);
      return;
    }
    setError(null);
    setEditing(false);
  };

  /**
   * Показывает запись, какой она стала. Другая ссылка — другой документ или цена, а с ценой сделка могла перейти в другую валюту:
   * документ читают заново и до ответа новую сумму не показывают — рядом с ней стоял бы прежний код.
   */
  const show = async (fresh: RecordData, freshNames: Promise<NameMap>) => {
    const relinked = describe.fields.some((f) => isReference(f) && !f.system && fresh[f.name] !== record?.[f.name]);
    onSaved(fresh, ...(await Promise.all([freshNames, relinked ? readHolder(object, fresh) : holder])));
  };

  const save = async (accept = false) => {
    // Поле, которого форма сейчас не показывает ни на одной вкладке, исправить нельзя: оно и не мешает.
    const leftover = [...sectionFields.values()].flat().find((name) => typed[name]?.trim());
    const invalid = leftover === undefined ? validateValues(describe, values) : { field: leftover, message: UNCHOSEN };
    if (invalid) {
      // Ошибка поля, которого сейчас не видно, покажется над формой: без названия поля её не понять.
      const label = describe.fields.find((f) => f.name === invalid.field)?.label ?? invalid.field;
      const message = shownNames.has(invalid.field) ? invalid.message : `${label}: ${invalid.message}`;
      setError(new ApiError(400, 'invalid_value', message, invalid.field));
      setFailures((n) => n + 1);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const payload = buildPayload(describe, values, record ? initial : null);
      if (record && Object.keys(payload).length === 0) {
        setEditing(false);
        return;
      }
      if (record && !accept && wouldAccept(describe, record, payload)) {
        setAsked(values);
        return;
      }
      setAsked(null);
      const saved = record
        ? await api.updateRecord(object, record.id, withSeen(payload, seen.current ?? record))
        : await api.createRecord(object, payload);
      if (saved._access?.read === false) {
        // Сохранённая запись пользователю больше не доступна (`_access` ответа — по
        // ручному доступу на момент ответа). Либо у неё другой владелец (отдал сам
        // пользователь или триггер), а чужие записи объекта скрыты, — об этом и
        // сказать; либо владелец тот же, а ручной доступ к ней сняли, пока правка
        // ждала своей очереди, — тогда о смене владельца ни слова. Владелец новой
        // записи до сохранения — сам пользователь, как поставила бы база.
        const ownerBefore = record ? record.owner_id : me?.id;
        // Кто пользователь, ещё не известно (`me` грузится) — о владельце тоже ни слова.
        const changedOwner =
          ownerBefore !== undefined && saved.owner_id !== undefined && saved.owner_id !== ownerBefore;
        const notice = changedOwner
          ? t('{name} was saved. It now belongs to another user and is no longer visible to you.', { name: saved.name })
          : t('{name} was saved. It is no longer available to you.', { name: saved.name });
        leaving.current = true;
        navigate(`/o/${object}`, { state: { notice } });
        return;
      }
      if (record) {
        // Запись уже сохранена: без названий связанных записей видны их id, а правка всё равно закончена.
        await show(saved, api.names(lookupIds(describe.fields, [saved])).catch(() => names));
        setEditing(false);
      } else {
        leaving.current = true;
        navigate(`/o/${object}/${saved.id}`, { replace: true });
      }
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setFailures((n) => n + 1);
      // О чужой правке этих полей человек теперь знает: второе Save её заменит, а Cancel покажет.
      const clashing = record && e instanceof ApiError ? clashingFields(e) : null;
      if (record && clashing) {
        const fresh = await api.getRecord(object, record.id).catch(() => null);
        if (fresh) {
          seen.current = withFresh(seen.current ?? record, fresh, clashing);
          setInitial((shown) => withFresh(shown, initialFormValues(describe, fresh), clashing));
          await show(fresh, api.names(lookupIds(describe.fields, [fresh])).catch(() => names));
        }
      }
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!record) return;
    setSaving(true);
    setError(null);
    try {
      await api.deleteRecord(object, record.id);
      navigate(`/o/${object}`, {
        state: {
          notice: t('“{name}” was moved to the recycle bin.', { name: record.name }),
          binned: true,
        },
      });
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setSaving(false);
      setConfirmingDelete(false);
    }
  };

  /** Согласование или панель поменяли запись. Решивший мог видеть её только на время своего уровня. */
  const reread = async () => {
    if (!record) return;
    try {
      const fresh = await api.getRecord(object, record.id);
      await show(fresh, api.names(lookupIds(describe.fields, [fresh])));
      setRereads((n) => n + 1);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) throw e;
      navigate(APPROVALS_PATH);
    }
  };

  const copyQuote = async () => {
    if (!record) return;
    setSaving(true);
    setError(null);
    try {
      const copy = await api.copyQuote(record.id);
      navigate(`/o/${QUOTE_OBJECT}/${copy.id}`);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setSaving(false);
    }
  };

  // Где менять подписки: у клиента — все его, у действующей подписки — её саму. Меняет их новая квота.
  const subscriptions = (() => {
    const quotes = objects.some((o) => o.name === QUOTE_OBJECT && o.permissions.create);
    if (!record || !quotes || !objects.some((o) => o.name === SUBSCRIPTION_OBJECT)) return null;
    if (object === ACCOUNT_OBJECT) return subscriptionsUrl(record.id);
    if (object !== SUBSCRIPTION_OBJECT || record.status !== 'Active' || !record.account_id) return null;
    return subscriptionsUrl(String(record.account_id), record.id);
  })();

  // Историю подписки читают один раз: для строки над формой и для таблицы под ней.
  const changes = useAsync(
    async (signal) => (object === SUBSCRIPTION_OBJECT && record ? api.subscriptionChanges(record.id, signal) : null),
    [object, record?.id, record?.version],
  );
  const later = object === SUBSCRIPTION_OBJECT && record && changes.data ? laterText(record, changes.data, today()) : null;

  const title = record ? record.name : t('New {object}', { object: describe.label });
  // Ошибку конкретного поля показываем под ним, остальное — над формой.
  const shownErrors = formErrors(
    error,
    editing ? shownNames : new Set<string>(),
    (name) => describe.fields.find((f) => f.name === name)?.label ?? name,
  );
  // Ошибка поля на закрытой вкладке отмечается у заголовка вкладки.
  const errorsByTab =
    editing && shownErrors.fields.length > 0
      ? tabErrors(page, shownErrors.fields, (_, i) => sectionFields.get(i) ?? [])
      : new Map<string, number>();

  const selectTab = (index: number, id: string) =>
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set(TAB_PARAM, selectedTabParam(page, index, parseTabParam(current.get(TAB_PARAM)), id));
        return next;
      },
      { replace: true },
    );

  // Варианты зависимых пиклистов: управляющее поле, которого пользователь не меняет, — из записи.
  const choiceValues = withFixedControlling(describe.fields, values, record);
  const sectionView = (section: ShownSection) => (
    <section className="card" key={`s${section.index}`}>
      <h2>{section.label}</h2>
      {editing ? (
        <div className="fields columns" style={columnsStyle(section.columns)}>
          {section.fields.map((field) => (
            <FieldInput
              key={field.name}
              field={field}
              values={choiceValues}
              fields={describe.fields}
              names={names}
              error={shownErrors.byField.get(field.name)}
              typed={typed[field.name]}
              onTyped={(text) => {
                setTyped((current) => ({ ...current, [field.name]: text }));
                setError((current) => withoutFieldError(current, field.name));
              }}
              onChange={(value, lookupName) => {
                setValues((current) => applyChange(describe, current, field.name, value));
                // Поле исправляют — его ошибка больше не актуальна.
                setError((current) => withoutFieldError(current, field.name));
                if (lookupName && typeof value === 'string' && value !== '') {
                  setNames((current) => ({
                    ...current,
                    [value]: {
                      name: lookupName,
                      object: field.references ?? '',
                    },
                  }));
                }
              }}
            />
          ))}
        </div>
      ) : (
        record && (
          <CallLinkContext.Provider value={linkOf(object, record, (id) => id in names)}>
          <dl className="fields columns" style={columnsStyle(section.columns)}>
            {section.fields.map((field) => (
              <div className={`field${field.type === 'textarea' ? ' wide' : ''}`} key={field.name}>
                <dt>{field.label}</dt>
                <dd>
                  <FieldValue field={field} value={record[field.name]} names={names} total={record._totals?.[field.name]} currency={currency} />
                </dd>
              </div>
            ))}
          </dl>
          </CallLinkContext.Provider>
        )
      )}
    </section>
  );

  const contentView = (block: ShownContent) => {
    if (block.type === 'section') return sectionView(block.section);
    if (!record) return null;
    if (block.type === 'timeline') {
      return (
        <Timeline
          key="timeline"
          block={block.timeline}
          describe={describe}
          record={record}
          applied={timelineFilter}
          onApplied={setTimelineFilter}
          onChanged={
            object === ORDER_OBJECT
              ? () => {
                  setActivityVersion((v) => v + 1);
                  reread().catch(() => {});
                }
              : undefined
          }
        />
      );
    }
    return block.type === 'history' ? (
      <HistoryList key="history" block={block.history} describe={describe} record={record} currency={currency} />
    ) : (
      <RelatedList key={listKey(block.list)} item={block.list} describe={describe} record={record} currency={currency} version={rereads} />
    );
  };

  const tabSets = regions.flatMap((r) => r.blocks).filter((b): b is ShownTabs => b.type === 'tabs');
  const layoutView = (
    <PageLayout
      template={page.template}
      regions={regions}
      opened={(index) => {
        const set = tabSets.find((s) => s.index === index);
        return set ? opened(set) : null;
      }}
      kept={keptTabs}
      onSelect={selectTab}
      errors={errorsByTab}
      emptyTab={editing ? t('Nothing to fill in on this tab.') : t('Nothing to show on this tab.')}
    >
      {contentView}
    </PageLayout>
  );

  return (
    <UnsavedContext value={panels}>
    <div className="page" ref={root}>
      {changed && <LeaveGuard leaving={leaving} />}
      {unsaved.length > 0 && <LeaveGuard question={t('Leave without saving? Not saved yet: {what}.', { what: unsaved[0]! })} leaving={leaving} />}
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/o/${object}`}>
            {describe.label}
          </Link>
          <h1>{title}</h1>
        </div>
        {record && !editing && (canEdit || canDelete || canShare || object === QUOTE_OBJECT || object === INVOICE_OBJECT || subscriptions !== null) && (
          <div className="actions">
            {confirmingDelete ? (
              <>
                <span className="hint">
                  {details.length > 0
                    ? t('Move to the recycle bin together with its detail records ({names})?', { names: details.join(', ') })
                    : t('Move to the recycle bin?')}
                </span>
                <button type="button" className="danger" disabled={saving || unsaved.length > 0} title={unsavedHint} onClick={remove}>
                  {t('Delete')}
                </button>
                <button type="button" autoFocus disabled={saving} onClick={() => setConfirmingDelete(false)}>
                  {t('Cancel')}
                </button>
              </>
            ) : (
              <>
                {canEdit && (
                  <button type="button" ref={editButton} className="primary" disabled={unsaved.length > 0} title={unsavedHint} onClick={startEdit}>
                    {t('Edit')}
                  </button>
                )}
                {object === LEAD_OBJECT && canEdit && (
                  <Link className="button" to={`/o/${object}/${record.id}/convert`}>
                    {t('Convert')}
                  </Link>
                )}
                {object === QUOTE_OBJECT && (
                  <Link className="button" to={`/o/${object}/${record.id}/lines`}>
                    {canEdit ? t('Edit lines') : t('Lines')}
                  </Link>
                )}
                {object === QUOTE_OBJECT && record.accepted_date != null && objects.some((o) => o.name === ORDER_OBJECT) && <QuoteOrder quote={record.id} />}
                {object === QUOTE_OBJECT && <DocumentPdf document="quote" id={record.id} onError={setError} />}
                {object === INVOICE_OBJECT && <DocumentPdf document="invoice" id={record.id} onError={setError} />}
                {object === QUOTE_OBJECT && canEdit && describe.permissions.create && (
                  <button type="button" disabled={saving} onClick={copyQuote}>
                    {t('Copy')}
                  </button>
                )}
                {subscriptions && (
                  <Link className="button" to={subscriptions}>
                    {object === ACCOUNT_OBJECT ? t('Subscriptions') : t('Change or renew')}
                  </Link>
                )}
                {object === USER_OBJECT && canEdit && (
                  <Link className="button" to={`/o/${object}/${record.id}/password`}>
                    {t('Set password')}
                  </Link>
                )}
                {canShare && (
                  <button
                    type="button"
                    ref={sharingButton}
                    aria-expanded={sharing}
                    aria-controls={sharing ? sharingId : undefined}
                    onClick={() => setSharing((open) => !open)}
                    // Close возвращает фокус сюда: удержанный Enter открыл бы панель снова.
                    onKeyDown={ignoreKeyRepeat}
                  >
                    {t('Sharing')}
                  </button>
                )}
                {canDelete && (
                  <button
                    type="button"
                    ref={deleteButton}
                    disabled={unsaved.length > 0}
                    title={unsavedHint}
                    onClick={() => {
                      setConfirmingDelete(true);
                      // Кнопка Sharing на время подтверждения уходит, и закрытой панели
                      // некуда было бы вернуть фокус.
                      setSharing(false);
                    }}
                  >
                    {t('Delete')}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </header>

      <ErrorBanner error={shownErrors.banner} />
      {object === CALL_OBJECT && record && <CallStrip record={record} editing={editing} onStale={() => void reread().catch(() => {})} />}

      {editing ? (
        <form ref={form} className="record-form" onSubmit={(event) => {
          event.preventDefault();
          void save();
        }} noValidate>
          {sectionFields.size === 0 ? (
            <p className="empty">{t('The form of this object has no fields to fill in.')}</p>
          ) : (
            layoutView
          )}
          <div className="form-actions">
            {accepting ? (
              <Fragment key="accepting">
                <span role="alert">
                  {acceptQuestion(1)}
                  {daysText([{ ...record, ...values }], today())}
                </span>
                <button type="button" className="primary" disabled={saving} onClick={() => void save(true)}>
                  {t('Accept the quote')}
                </button>
                <button type="button" autoFocus onClick={() => setAsked(null)}>
                  {t('Keep editing')}
                </button>
              </Fragment>
            ) : (
              <Fragment key="editing">
                <button type="submit" ref={saveButton} className="primary" disabled={saving}>
                  {saving ? t('Saving…') : t('Save')}
                </button>
                <button type="button" disabled={saving} onClick={cancel}>
                  {t('Cancel')}
                </button>
              </Fragment>
            )}
            {shownErrors.byField.size > 0 && (
              <span className="attention" role="alert">
                {attentionText(shownErrors.byField.size)}
              </span>
            )}
          </div>
        </form>
      ) : (
        record && (
          <>
            {converted && (
              <p className="notice" role="status">
                {t('This lead has been converted and can no longer be edited.')}
              </p>
            )}
            {looksAccepted(describe, record) && (
              <p className="notice" role="status">
                {notAcceptedText(record)}
              </p>
            )}
            {isExpired(describe, record, today()) && (
              <p className="notice warning" role="status">
                {expiredNotice(record)}
              </p>
            )}
            {later !== null && (
              <p className="notice" role="status">
                {later}
              </p>
            )}
            {sharing && canShare && (
              <RecordSharing
                id={sharingId}
                object={object}
                recordId={record.id}
                owner={ownerOf(record, names)}
                sharing={effectiveSharing(describe, record.visibility)}
                objectLabel={describe.label}
                onClose={() => {
                  setSharing(false);
                  sharingButton.current?.focus();
                }}
              />
            )}
            {describe.approvals && <RecordApproval object={object} record={record} onChanged={reread} />}
            {!isAdminObject(object) && <RecordFlows object={object} id={record.id} isAdmin={me?.is_admin === true} />}
            {/* Дополнительные роли — только администратору. В правке панели нет: после
                сохранения она монтируется заново и перечитывает перечень — новая основная
                роль из него уходит. */}
            {object === USER_OBJECT && me?.is_admin && (
              <>
                <RoleAssignments
                  panel="user"
                  recordId={record.id}
                  mainRole={mainRoleOf(record, names)}
                  onChange={() => setRolesVersion((v) => v + 1)}
                />
                {/* Что дают все роли вместе и какая роль дала право (MC-19). */}
                <UserRights userId={record.id} version={rolesVersion} />
                {/* Что открыто пользователю вручную — только чтение (MC-18). */}
                <SharedRecords panel="user" userId={record.id} />
                {/* Чем от его имени входят программы (MC-69). */}
                <ApiTokens userId={record.id} isActive={record.is_active === true} />
              </>
            )}
            {object === ORDER_OBJECT && objects.some((o) => o.name === ORDER_LINE_OBJECT) && <OrderLines id={record.id} version={activityVersion} onChanged={reread} />}
            {object === INVOICE_OBJECT && canEdit && <InvoiceActions invoice={record} canCreate={describe.permissions.create} onChanged={reread} />}
            {object === INVOICE_OBJECT && objects.some((o) => o.name === INVOICE_LINE_OBJECT) && <InvoiceLines invoice={record} canEdit={canEdit} onChanged={reread} />}
            {object === ACCOUNT_OBJECT && objects.some((o) => o.name === INVOICE_OBJECT) && <AccountBilling id={record.id} version={record.last_modified_date} />}
            {object === ACCOUNT_OBJECT && objects.some((o) => o.name === USAGE_RECORD_OBJECT) && <AccountUsage id={record.id} version={record.last_modified_date} />}
            {layoutView}
            {object === 'product' && record.product_class_id && describe.fields.some((f) => f.name === 'attribute_overrides') && (
              <ProductAttributes
                key={String(record.product_class_id)}
                id={record.id}
                canEdit={canEdit && describe.fields.some((f) => f.name === 'attribute_overrides' && !f.read_only)}
                onSaved={reread}
              />
            )}
            {describe.translated && <RecordTranslations key={record.id} object={object} id={record.id} canEdit={canEdit} version={String(record.system_modstamp ?? record.last_modified_date)} />}
            {object === 'product' && objects.some((o) => o.name === ORDER_LINE_OBJECT) && <ProductPlans id={record.id} canEdit={canEdit} isAdmin={me?.is_admin === true} />}
            {object === 'bundle_component' && describe.fields.some((f) => f.name === 'attribute_overrides') && (
              <ProductAttributes
                key={`${String(record.component_id)}-${String(record.component_class_id)}`}
                object="bundle_component"
                id={record.id}
                canEdit={canEdit && describe.fields.some((f) => f.name === 'attribute_overrides' && !f.read_only)}
                onSaved={reread}
              />
            )}
            {object === SUBSCRIPTION_OBJECT && record.usage_type_id != null && objects.some((o) => o.name === USAGE_RECORD_OBJECT) && (
              <SubscriptionUsage id={record.id} account={record.account_id} currency={record.currency} version={record.last_modified_date} />
            )}
            {object === SUBSCRIPTION_OBJECT && <SubscriptionChanges changes={changes.data} error={changes.error} currency={record.currency} />}
            {object === ROLE_OBJECT && me?.is_admin && (
              <>
                <RoleAssignments panel="role" recordId={record.id} />
                <RolePermissions roleId={record.id} />
                {/* Что открыто роли вручную — только чтение (MC-21). */}
                <SharedRecords panel="role" id={record.id} />
              </>
            )}
            {object === GROUP_OBJECT && me?.is_admin && (
              <>
                <GroupMembers groupId={record.id} />
                {/* Что открыто группе вручную — только чтение (MC-23). */}
                <SharedRecords panel="group" id={record.id} />
              </>
            )}
          </>
        )
      )}
    </div>
    </UnsavedContext>
  );
}
