import { useEffect, useId, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import { api, ApiError, type NameMap, type ObjectDescribe, type RecordData, type RecordPageLayout, type TimelineFilter } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { GroupMembers } from '../components/GroupMembers';
import { FieldInput } from '../components/FieldInput';
import { FieldValue } from '../components/FieldValue';
import { HistoryList } from '../components/HistoryList';
import { ProductAttributes } from '../components/ProductAttributes';
import { QuotePdf } from '../components/QuotePdf';
import { RecordApproval } from '../components/RecordApproval';
import { RecordSharing } from '../components/RecordSharing';
import { RelatedList } from '../components/RelatedLists';
import { RoleAssignments } from '../components/RoleAssignments';
import { RolePermissions } from '../components/RolePermissions';
import { Timeline } from '../components/Timeline';
import { SubscriptionChanges } from '../components/SubscriptionChanges';
import { SharedRecords } from '../components/SharedRecords';
import { UserRights } from '../components/UserRights';
import { useAsync } from '../hooks';
import { GROUP_OBJECT, ROLE_OBJECT, USER_OBJECT, isAdminObject, isOwnUser, newRecordPreset, withoutOwnAccess } from '../lib/access';
import { APPROVALS_PATH } from '../lib/approvals';
import { ignoreKeyRepeat } from '../lib/assignments';
import {
  applyChange,
  buildPayload,
  describeFor,
  detailObjects,
  formFields,
  initialFormValues,
  lookupIds,
  presetFromParams,
  validateValues,
  withFixedControlling,
  type FormValues,
} from '../lib/fields';
import { formRecord, type ShownSection } from '../lib/layouts';
import { LEAD_OBJECT, isConvertedLead } from '../lib/leads';
import { QUOTE_OBJECT } from '../lib/quoteLines';
import { ACCOUNT_OBJECT, SUBSCRIPTION_OBJECT, subscriptionsUrl } from '../lib/subscriptions';
import {
  activeTab,
  parseTabParam,
  shownPage,
  standardPage,
  tabErrors,
  tabForKey,
  selectedTabParam,
  withOpenedTabs,
  withoutUnknown,
  type ShownBlock,
  type ShownContent,
  type ShownTabs,
} from '../lib/page';
import { listKey } from '../lib/relatedLists';
import { mainRoleOf } from '../lib/roles';
import { formErrors, withoutFieldError } from '../lib/rules';
import { canShareRecord, effectiveSharing, ownerOf } from '../lib/sharing';

/** Параметр адреса с открытыми вкладками: `?tab=details,billing`. */
const TAB_PARAM = 'tab';

interface Loaded {
  describe: ObjectDescribe;
  /** Страница записи: настроенная администратором либо стандартная. */
  page: RecordPageLayout;
  record: RecordData | null;
  names: NameMap;
  /** Значения новой записи из адреса страницы, например главная запись. */
  preset: Record<string, string>;
}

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
      const [described, saved] = await Promise.all([api.describe(object, signal), api.getLayout(object, signal)]);
      // Роли могут давать поле только в новых записях или только в существующих.
      const describe = describeFor(described, id ? 'edit' : 'create');
      const page = withoutUnknown(
        // Администратору пользователей роли показывает панель «Users» под страницей.
        saved?.page ?? standardPage(describe, isAdmin),
        describe,
      );
      const record = id ? await api.getRecord(object, id, signal) : null;
      const preset = record ? {} : presetFromParams(describe, new URLSearchParams(query));
      const ids = record ? lookupIds(describe.fields, [record]) : Object.values(preset);
      const names = await api.names(ids, signal);
      return { describe, page, record, names, preset };
    },
    [object, id, query, isAdmin],
  );

  if (loaded.error) {
    return (
      <div className="page">
        <ErrorBanner error={loaded.error} />
        <Link to={`/o/${object}`}>Back to list</Link>
      </div>
    );
  }
  if (!loaded.data || loaded.loading) return <p className="empty">Loading…</p>;

  const { describe, page, record, names, preset } = loaded.data;
  if (!record && !describe.permissions.create) {
    const name = describe.label.toLowerCase();
    return (
      <p className="empty">
        {isAdminObject(object)
          ? `Only an administrator can add a ${name}.`
          : `Your roles do not allow you to create ${describe.label} records.`}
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
      preset={preset}
      onSaved={(saved, savedNames) =>
        loaded.setData({
          describe,
          page,
          record: saved,
          names: savedNames,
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
  preset: Record<string, string>;
  onSaved: (record: RecordData, names: NameMap) => void;
}

/** Id вкладки и её панели в DOM: id вкладок уникальны на всей странице. */
const tabElementId = (id: string) => `record-tab-${id}`;
const panelElementId = (id: string) => `record-tabpanel-${id}`;

/** Сетка полей секции: не больше стольких колонок, сколько задано в форме. */
const columnsStyle = (columns: number) => ({ '--columns': columns }) as CSSProperties;

function RecordView({ describe, page, record, names: loadedNames, preset, onSaved }: ViewProps) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { me, objects } = useObjects();
  const object = describe.name;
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
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Панель «Sharing». Другая запись — новый `RecordView` (ключ), и панель закрыта.
  const [sharing, setSharing] = useState(false);
  const sharingButton = useRef<HTMLButtonElement>(null);
  const sharingId = useId();
  /** Фильтр ленты активностей до ухода со страницы: правка карточки ленту размонтирует. */
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter | null>(null);
  /** Сколько раз на этой карточке меняли дополнительные роли: обзор прав перечитывается. */
  const [rolesVersion, setRolesVersion] = useState(0);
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
    blocks.flatMap((b) => (b.type === 'tabs' ? (b.tabs.find((t) => t.id === opened(b))?.blocks ?? []) : [b]));
  const sectionsOf = (blocks: ShownBlock[]): ShownSection[] =>
    blocks.flatMap((b) =>
      b.type === 'tabs' ? sectionsOf(b.tabs.flatMap((t) => t.blocks)) : b.type === 'section' ? [b.section] : [],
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
    const fresh = initialFormValues(describe, record);
    setInitial(fresh);
    setValues(fresh);
    setError(null);
    // Правка размонтирует списки: после неё (Cancel, Save) грузится только открытая вкладка.
    setVisitedTabs(new Set());
    // В правке панели «Sharing» нет; после сохранения у записи может быть другой владелец.
    setSharing(false);
    setEditing(true);
  };

  const cancel = () => {
    if (record === null) {
      navigate(`/o/${object}`);
      return;
    }
    setError(null);
    setEditing(false);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const invalid = validateValues(describe, values);
    if (invalid) {
      // Ошибка поля, которого сейчас не видно, покажется над формой: без названия поля её не понять.
      const label = describe.fields.find((f) => f.name === invalid.field)?.label ?? invalid.field;
      const message = shownNames.has(invalid.field) ? invalid.message : `${label}: ${invalid.message}`;
      setError(new ApiError(400, 'invalid_value', message, invalid.field));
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
      const saved = record
        ? await api.updateRecord(object, record.id, payload)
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
          ? `${saved.name} was saved. It now belongs to another user and is no longer visible to you.`
          : `${saved.name} was saved. It is no longer available to you.`;
        navigate(`/o/${object}`, { state: { notice } });
        return;
      }
      const savedNames = await api.names(lookupIds(describe.fields, [saved]));
      if (record) {
        onSaved(saved, savedNames);
        setEditing(false);
      } else {
        navigate(`/o/${object}/${saved.id}`, { replace: true });
      }
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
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
          notice: `“${record.name}” was moved to the recycle bin.`,
          binned: true,
        },
      });
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setSaving(false);
      setConfirmingDelete(false);
    }
  };

  /** Согласование поменяло запись. Решивший мог видеть её только на время своего уровня. */
  const reread = async () => {
    if (!record) return;
    try {
      const fresh = await api.getRecord(object, record.id);
      onSaved(fresh, await api.names(lookupIds(describe.fields, [fresh])));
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

  const title = record ? record.name : `New ${describe.label}`;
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

  const selectTab = (set: ShownTabs, id: string) =>
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set(TAB_PARAM, selectedTabParam(page, set.index, parseTabParam(current.get(TAB_PARAM)), id));
        return next;
      },
      { replace: true },
    );

  /** Клавиатура полосы вкладок: стрелки и Home/End открывают вкладку и переводят на неё фокус. */
  const tabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, set: ShownTabs, id: string) => {
    // Alt+← — «назад» браузера, с модификаторами клавиши не наши.
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const next = tabForKey(
      set.tabs.map((t) => t.id),
      id,
      event.key,
    );
    if (next === null) return;
    event.preventDefault();
    if (next !== id) selectTab(set, next);
    document.getElementById(tabElementId(next))?.focus();
  };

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
          <dl className="fields columns" style={columnsStyle(section.columns)}>
            {section.fields.map((field) => (
              <div className={`field${field.type === 'textarea' ? ' wide' : ''}`} key={field.name}>
                <dt>{field.label}</dt>
                <dd>
                  <FieldValue field={field} value={record[field.name]} names={names} />
                </dd>
              </div>
            ))}
          </dl>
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
        />
      );
    }
    return block.type === 'history' ? (
      <HistoryList key="history" block={block.history} describe={describe} record={record} />
    ) : (
      <RelatedList key={listKey(block.list)} item={block.list} describe={describe} record={record} />
    );
  };

  const tabsView = (set: ShownTabs) => {
    const current = opened(set);
    // Панели открытой вкладки и тех, что открывали раньше; остальные не рисуются и не грузятся.
    const panels = set.tabs.filter((t) => t.id === current || keptTabs.has(t.id));
    return (
      <div className="record-tabs" key={`t${set.index}`}>
        <div className="tab-strip" role="tablist">
          {set.tabs.map((t) => {
            const selected = t.id === current;
            const errors = selected ? 0 : (errorsByTab.get(t.id) ?? 0);
            return (
              <button
                type="button"
                role="tab"
                key={t.id}
                id={tabElementId(t.id)}
                aria-selected={selected}
                aria-controls={panels.includes(t) ? panelElementId(t.id) : undefined}
                // Фокус в полосе — только у открытой вкладки, по остальным ходят стрелками.
                tabIndex={selected ? 0 : -1}
                className={selected ? 'selected' : undefined}
                onClick={() => selectTab(set, t.id)}
                onKeyDown={(event) => tabKeyDown(event, set, t.id)}
              >
                {t.label}
                {errors > 0 && (
                  <span
                    className="tab-error"
                    title={errors === 1 ? 'A field here has an error' : `${errors} fields here have errors`}
                  >
                    <span aria-hidden="true">!</span> {errors}
                    <span className="visually-hidden">{errors === 1 ? ' error' : ' errors'}</span>
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {panels.map((tab) => (
          <div
            className="tab-panel"
            role="tabpanel"
            key={tab.id}
            id={panelElementId(tab.id)}
            aria-labelledby={tabElementId(tab.id)}
            hidden={tab.id !== current}
            // Tab с полосы ведёт в содержимое, даже если в панели нечего фокусировать.
            tabIndex={0}
          >
            {tab.blocks.length === 0 ? (
              <p className="hint">{editing ? 'Nothing to fill in on this tab.' : 'Nothing to show on this tab.'}</p>
            ) : (
              tab.blocks.map(contentView)
            )}
          </div>
        ))}
      </div>
    );
  };

  // Основная и боковая области встают рядом, только когда обе есть; на узком экране — друг под другом.
  const shownRegions = new Set(regions.map((r) => r.region));
  const split = shownRegions.has('main') && shownRegions.has('side');
  const layoutView = (
    <div
      className={`record-layout${split ? (page.template === 'header_two_columns' ? ' split-even' : ' split-wide') : ''}`}
    >
      {regions.map((r) => (
        <div className={`record-region record-region-${r.region}`} key={r.region}>
          {r.blocks.map((block) => (block.type === 'tabs' ? tabsView(block) : contentView(block)))}
        </div>
      ))}
    </div>
  );

  return (
    <div className="page">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/o/${object}`}>
            {describe.label}
          </Link>
          <h1>{title}</h1>
        </div>
        {record && !editing && (canEdit || canDelete || canShare || object === QUOTE_OBJECT || subscriptions !== null) && (
          <div className="actions">
            {confirmingDelete ? (
              <>
                <span className="hint">
                  {details.length > 0
                    ? `Move to the recycle bin together with its detail records (${details.join(', ')})?`
                    : 'Move to the recycle bin?'}
                </span>
                <button type="button" className="danger" disabled={saving} onClick={remove}>
                  Delete
                </button>
                <button type="button" disabled={saving} onClick={() => setConfirmingDelete(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                {canEdit && (
                  <button type="button" className="primary" onClick={startEdit}>
                    Edit
                  </button>
                )}
                {object === LEAD_OBJECT && canEdit && (
                  <Link className="button" to={`/o/${object}/${record.id}/convert`}>
                    Convert
                  </Link>
                )}
                {object === QUOTE_OBJECT && (
                  <Link className="button" to={`/o/${object}/${record.id}/lines`}>
                    {canEdit ? 'Edit lines' : 'Lines'}
                  </Link>
                )}
                {object === QUOTE_OBJECT && <QuotePdf quote={record.id} onError={setError} />}
                {object === QUOTE_OBJECT && canEdit && describe.permissions.create && (
                  <button type="button" disabled={saving} onClick={copyQuote}>
                    Copy
                  </button>
                )}
                {subscriptions && (
                  <Link className="button" to={subscriptions}>
                    {object === ACCOUNT_OBJECT ? 'Subscriptions' : 'Change or renew'}
                  </Link>
                )}
                {object === USER_OBJECT && canEdit && (
                  <Link className="button" to={`/o/${object}/${record.id}/password`}>
                    Set password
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
                    Sharing
                  </button>
                )}
                {canDelete && (
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmingDelete(true);
                      // Кнопка Sharing на время подтверждения уходит, и закрытой панели
                      // некуда было бы вернуть фокус.
                      setSharing(false);
                    }}
                  >
                    Delete
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </header>

      <ErrorBanner error={shownErrors.banner} />

      {editing ? (
        <form className="record-form" onSubmit={save} noValidate>
          {sectionFields.size === 0 ? (
            <p className="empty">The form of this object has no fields to fill in.</p>
          ) : (
            layoutView
          )}
          <div className="form-actions">
            <button type="submit" className="primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save'}
            </button>
            <button type="button" disabled={saving} onClick={cancel}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        record && (
          <>
            {converted && (
              <p className="notice" role="status">
                This lead has been converted and can no longer be edited.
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
              </>
            )}
            {layoutView}
            {object === 'product' && record.product_class_id && describe.fields.some((f) => f.name === 'attribute_overrides') && (
              <ProductAttributes
                key={String(record.product_class_id)}
                id={record.id}
                canEdit={canEdit && describe.fields.some((f) => f.name === 'attribute_overrides' && !f.read_only)}
                onSaved={reread}
              />
            )}
            {object === 'bundle_component' && describe.fields.some((f) => f.name === 'attribute_overrides') && (
              <ProductAttributes
                key={`${String(record.component_id)}-${String(record.component_class_id)}`}
                object="bundle_component"
                id={record.id}
                canEdit={canEdit && describe.fields.some((f) => f.name === 'attribute_overrides' && !f.read_only)}
                onSaved={reread}
              />
            )}
            {object === SUBSCRIPTION_OBJECT && <SubscriptionChanges id={record.id} currency={record.currency} />}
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
  );
}
