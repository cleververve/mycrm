import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';

import {
  api,
  type FieldMeta,
  type ObjectDescribe,
  type SavedLayout,
  type Sharing,
  type SharingSettings,
  type Trigger,
  type ValidationRule,
} from '../api';
import { useObjects } from '../App';
import { ActionPlanTemplateList } from '../components/ActionPlanTemplateList';
import { ApprovalProcessList } from '../components/ApprovalProcessList';
import { ErrorBanner } from '../components/ErrorBanner';
import { FlowList } from '../components/FlowList';
import { LeaveGuard } from '../components/LeaveGuard';
import { ObjectSettings } from '../components/ObjectSettings';
import { SetupGrid, type SetupColumn } from '../components/SetupGrid';
import { SharedRecords } from '../components/SharedRecords';
import { useAsync } from '../hooks';
import { SHARING_OPTIONS, isAdminObject } from '../lib/access';
import { formatDateTime } from '../lib/fields';
import { inSentence, rich, t } from '../lib/i18n';
import { placedNames, unplacedFields } from '../lib/layouts';
import { pageHistory, pageLayout, pageLists, pageSections, pageTabs, templateLabel } from '../lib/page';
import { NEW_RULE, ruleLocation } from '../lib/rules';
import { fieldTags, fieldTypeLabel } from '../lib/setup';
import { fieldPath, isOwnerField } from '../lib/schema';
import { effectiveSharing, hasObjectShares } from '../lib/sharing';
import { NEW_TRIGGER, triggerMoment } from '../lib/triggers';

/** Настройка объекта: он сам, список полей, форма записи, триггеры, правила, флоу и доступ. Поле — своя страница. */
export function SetupObject() {
  const { object = '' } = useParams();
  const describe = useAsync((signal) => api.describe(object, signal), [object]);
  // Настроенная форма записи: по ней видно, какие поля в карточке не показаны.
  const layout = useAsync((signal) => api.getLayout(object, signal), [object]);

  if (describe.error) return <ErrorBanner error={describe.error} />;
  if (!describe.data) return <p className="empty">{t('Loading…')}</p>;
  const data = describe.data;
  const offForm = layout.data ? unplacedFields(data, pageLayout(layout.data.page)).length : 0;

  return (
    <div className="page">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to="/setup">
            {t('Object Manager')}
          </Link>
          <h1>{data.label}</h1>
        </div>
        <Link className="button" to={`/o/${data.name}`}>
          {t('View records')}
        </Link>
      </header>

      {/* Другой объект — другое состояние формы. */}
      <ObjectSettings key={data.name} describe={data} onSaved={describe.setData} />

      <section className="card field-list">
        <div className="related-header">
          <h2>{t('Fields')}</h2>
          <div className="form-actions">
            <Link className="button primary" to={`/setup/${data.name}/new-field`}>
              {t('New field')}
            </Link>
          </div>
        </div>
        {/* Другой объект — другой поиск. */}
        <FieldList key={data.name} describe={data} layout={layout.data} />
      </section>

      {!layout.loading && !layout.error && <LayoutSummary object={data.name} layout={layout.data} offForm={offForm} />}

      <TriggerList key={`triggers-${data.name}`} object={data.name} />
      <RuleList key={`rules-${data.name}`} describe={data} />
      {!isAdminObject(data.name) && <ApprovalProcessList key={`approvals-${data.name}`} describe={data} />}
      {!isAdminObject(data.name) && <ActionPlanTemplateList key={`action-plans-${data.name}`} object={data.name} />}
      {!isAdminObject(data.name) && <FlowList key={`flows-${data.name}`} object={data.name} />}

      {!isAdminObject(data.name) && <SharingForm key={`sharing-${data.name}`} describe={data} onSaved={describe.setData} />}
      {!isAdminObject(data.name) && hasObjectShares(data) && (
        // Другой объект — другие страницы обзора.
        <SharedRecords
          key={`shares-${data.name}`}
          panel="object"
          object={data.name}
          objectLabel={data.label}
          sharing={effectiveSharing(data)}
        />
      )}
    </div>
  );
}

const fieldId = (field: FieldMeta) => field.name;
const codeCell = ({ value }: { value?: unknown }) => <code>{String(value)}</code>;

interface FieldListProps {
  describe: ObjectDescribe;
  /** Настроенная форма записи: по ней видно, каких полей в карточке нет. */
  layout: SavedLayout | null;
}

/** Поля объекта; подпись ведёт на страницу поля. */
function FieldList({ describe, layout }: FieldListProps) {
  const offForm = useMemo(
    () => new Set(layout ? unplacedFields(describe, pageLayout(layout.page)).map((f) => f.name) : []),
    [describe, layout],
  );

  const columns = useMemo<SetupColumn<FieldMeta>[]>(
    () => [
      // При окне 1200 px гриду в карточке настройки остаётся ~900 px: сумма min-ширин — не больше.
      // История (MC-5), поиск (MC-7) и свой ключ (MC-12) — метки в Tags, а не свои колонки.
      {
        field: 'label',
        headerName: t('Label'),
        width: 200,
        rowHeader: true,
        hideable: false,
        renderCell: ({ row }) => <Link to={fieldPath(describe.name, row.name)}>{row.label}</Link>,
      },
      { field: 'name', headerName: t('API name'), width: 180, renderCell: codeCell },
      {
        field: 'type',
        headerName: t('Type'),
        flex: 1,
        minWidth: 140,
        valueGetter: (_, field) => fieldTypeLabel(field),
        filter: { values: (field) => [fieldTypeLabel(field)] },
      },
      {
        field: 'required',
        headerName: t('Required'),
        width: 130,
        valueGetter: (_, field) => (field.required ? t('Yes') : ''),
        filter: { values: (field) => [field.required ? t('Yes') : t('No')] },
      },
      {
        field: 'tags',
        headerName: t('Tags'),
        flex: 1,
        minWidth: 160,
        valueGetter: (_, field) => fieldTags(field, !offForm.has(field.name)).join(', '),
        renderCell: ({ row }) =>
          fieldTags(row, !offForm.has(row.name)).map((tag) => (
            <span key={tag} className="tag">
              {tag}
            </span>
          )),
        filter: { values: (field) => fieldTags(field, !offForm.has(field.name)) },
      },
    ],
    [offForm, describe.name],
  );

  return (
    <SetupGrid<FieldMeta>
      label={t('Fields')}
      rows={describe.fields}
      columns={columns}
      getRowId={fieldId}
      noRowsLabel={t('No fields.')}
      searchLabel={t('Search fields')}
      noMatchLabel={t('No fields match the search and the filters.')}
    />
  );
}

/** Форма записи одной строкой и ссылка на её настройку. */
function LayoutSummary({ object, layout, offForm }: { object: string; layout: SavedLayout | null; offForm: number }) {
  const parts = () => {
    if (!layout) return '';
    const sections = pageSections(layout.page).length;
    const fields = placedNames(pageLayout(layout.page)).size;
    const lists = pageLists(layout.page).length + pageHistory(layout.page).length;
    const tabs = pageTabs(layout.page).length;
    return [
      inSentence(templateLabel(layout.page.template)),
      t('{count, plural, one {# section} other {# sections}}', { count: sections }),
      t('{count, plural, one {# field} other {# fields}}', { count: fields }),
      ...(offForm > 0 ? [t('{count, plural, one {# field not on the form} other {# fields not on the form}}', { count: offForm })] : []),
      t('{count, plural, one {# related list} other {# related lists}}', { count: lists }),
      ...(tabs > 0 ? [t('{count, plural, one {# tab} other {# tabs}}', { count: tabs })] : []),
    ].join(', ');
  };
  const changed = () => {
    if (!layout) return '';
    const date = formatDateTime(layout.last_modified_date);
    return layout.last_modified_by
      ? t('Last changed {date} by {user}.', { date, user: layout.last_modified_by })
      : t('Last changed {date}.', { date });
  };
  return (
    <section className="card">
      <h2>{t('Record form')}</h2>
      <p className="hint">
        {layout
          ? `${t('Customized: {summary}.', { summary: parts() })} ${changed()}`
          : t('Standard: a Details tab with every field, in the order the fields were created, and a Related tab with every related list, and the History list when fields track history.')}{' '}
        {t('The form sets which fields and related lists a record page shows, where, in which order and under which conditions.')}
      </p>
      <div className="form-actions">
        <Link className="button" to={`/setup/${object}/form`}>
          {t('Edit record form')}
        </Link>
      </div>
    </section>
  );
}

const triggerId = (trigger: Trigger) => trigger.id;

function triggerColumns(object: string): SetupColumn<Trigger>[] {
  return [
    {
      field: 'label',
      headerName: t('Name'),
      width: 170,
      rowHeader: true,
      hideable: false,
      renderCell: ({ row }) => <Link to={`/setup/${object}/triggers/${row.id}`}>{row.label}</Link>,
    },
    {
      field: 'timing',
      headerName: t('When'),
      flex: 1,
      minWidth: 170,
      // Поиск находит и метку пакетного триггера.
      valueGetter: (_, trigger) => `${triggerMoment(trigger)}${trigger.scope === 'batch' ? ` ${t('Batch')}` : ''}`,
      renderCell: ({ row }) => (
        <>
          {triggerMoment(row)}
          {row.scope === 'batch' && (
            <>
              {' '}
              <span className="tag">{t('Batch')}</span>
            </>
          )}
        </>
      ),
    },
    { field: 'order', headerName: t('Order'), width: 110, type: 'number' },
    {
      field: 'last_modified_date',
      headerName: t('Last modified'),
      width: 160,
      type: 'dateTime',
      valueGetter: (value: string) => new Date(value),
      valueFormatter: (value: unknown) => formatDateTime(value),
    },
    { field: 'last_modified_by', headerName: t('Modified by'), width: 150 },
    {
      field: 'active',
      headerName: t('Status'),
      width: 110,
      // Поиск находит то, что видно: у активного триггера ячейка пустая.
      valueGetter: (_, trigger) => (trigger.active ? '' : t('Inactive')),
      filter: { values: (trigger) => [trigger.active ? t('Active') : t('Inactive')] },
      renderCell: ({ row }) => !row.active && <span className="tag">{t('Inactive')}</span>,
    },
  ];
}

/** Триггеры объекта в порядке выполнения. */
function TriggerList({ object }: { object: string }) {
  const triggers = useAsync((signal) => api.listTriggers(object, signal), [object]);
  const columns = useMemo(() => triggerColumns(object), [object]);
  return (
    <section className="card trigger-list">
      <h2>{t('Triggers')}</h2>
      <ErrorBanner error={triggers.error} />
      {triggers.data && triggers.data.length > 0 ? (
        <SetupGrid<Trigger>
          label={t('Triggers')}
          rows={triggers.data}
          columns={columns}
          getRowId={triggerId}
          noRowsLabel={t('No triggers.')}
          searchLabel={t('Search triggers')}
          noMatchLabel={t('No triggers match the search and the filters.')}
        />
      ) : (
        triggers.data && (
          <p className="hint">
            {t('Code in JavaScript or TypeScript that runs whenever records are created, changed, deleted or restored.')}
          </p>
        )
      )}
      <div className="form-actions">
        <Link className="button" to={`/setup/${object}/triggers/${NEW_TRIGGER}`}>
          {t('New trigger')}
        </Link>
      </div>
    </section>
  );
}

const ruleId = (rule: ValidationRule) => rule.id;

function ruleColumns(describe: ObjectDescribe): SetupColumn<ValidationRule>[] {
  return [
    {
      field: 'label',
      headerName: t('Name'),
      width: 220,
      rowHeader: true,
      hideable: false,
      renderCell: ({ row }) => <Link to={`/setup/${describe.name}/rules/${row.id}`}>{row.label}</Link>,
    },
    {
      field: 'description',
      headerName: t('Description'),
      flex: 2,
      minWidth: 260,
      renderCell: ({ row }) => (row.description === '' ? <span className="hint">{t('Not described yet')}</span> : <span title={row.description}>{row.description}</span>),
    },
    { field: 'message', headerName: t('Error message'), flex: 1, minWidth: 200 },
    {
      field: 'error_field',
      headerName: t('Shown at'),
      width: 160,
      valueGetter: (_, rule) => ruleLocation(rule, describe),
    },
    {
      field: 'last_modified_date',
      headerName: t('Last modified'),
      width: 180,
      type: 'dateTime',
      valueGetter: (value: string) => new Date(value),
      valueFormatter: (value: unknown) => formatDateTime(value),
    },
    {
      field: 'active',
      headerName: t('Status'),
      width: 110,
      valueGetter: (_, rule) => (rule.active ? '' : t('Inactive')),
      filter: { values: (rule) => [rule.active ? t('Active') : t('Inactive')] },
      renderCell: ({ row }) => !row.active && <span className="tag">{t('Inactive')}</span>,
    },
  ];
}

/** Правила проверки объекта по имени. */
function RuleList({ describe }: { describe: ObjectDescribe }) {
  const rules = useAsync((signal) => api.listRules(describe.name, signal), [describe.name]);
  const columns = useMemo(() => ruleColumns(describe), [describe]);
  return (
    <section className="card rule-list">
      <h2>{t('Validation rules')}</h2>
      <ErrorBanner error={rules.error} />
      {rules.data && rules.data.length > 0 ? (
        <SetupGrid<ValidationRule>
          label={t('Validation rules')}
          rows={rules.data}
          columns={columns}
          getRowId={ruleId}
          noRowsLabel={t('No validation rules.')}
          searchLabel={t('Search validation rules')}
          noMatchLabel={t('No validation rules match the search and the filters.')}
        />
      ) : (
        rules.data && (
          <p className="hint">
            {t('Conditions under which a record is not saved, with the message the user sees. No code needed.')}
          </p>
        )
      )}
      <div className="form-actions">
        <Link className="button" to={`/setup/${describe.name}/rules/${NEW_RULE}`}>
          {t('New rule')}
        </Link>
      </div>
    </section>
  );
}

/** Каждый следующий выбор открывает записи шире прежнего; `WIDER` — что именно изменится. */
const WIDTH: Sharing[] = ['private', 'related', 'read', 'read_write'];
const WIDER: Partial<Record<Sharing, (object: string) => string>> = {
  related: (object) => t('After saving, whoever sees a related record will also see its {object} records.', { object }),
  read: (object) => t('After saving, everyone will see all {object} records.', { object }),
  read_write: (object) => t('After saving, everyone will see and change all {object} records.', { object }),
};

/** Что доступно в записях, которыми владеет другой пользователь. */
function SharingForm({ describe, onSaved }: { describe: ObjectDescribe; onSaved: (describe: ObjectDescribe) => void }) {
  const { reload } = useObjects();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  /** Выбранное, но не сохранённое: стрелки меняют переключатель сразу, и до записей оно доходит только по кнопке. */
  const [draft, setDraft] = useState<SharingSettings>({});
  const hasOwner = describe.fields.some(isOwnerField);
  const stored = { sharing: describe.sharing, manager_access: describe.manager_access !== false, record_visibility: describe.record_visibility === true };
  const shown = { ...stored, ...draft };
  const changes = Object.fromEntries(
    Object.entries(draft).filter(([name, value]) => value !== stored[name as keyof SharingSettings]),
  ) as SharingSettings;
  const changed = Object.keys(changes).length > 0;
  const wider = changes.sharing && describe.sharing !== 'master' && WIDTH.indexOf(changes.sharing) > WIDTH.indexOf(describe.sharing) ? WIDER[changes.sharing]?.(describe.label) : null;
  const opened = [
    wider,
    wider && shown.record_visibility && t('Records with limited visibility stay closed.'),
    changes.manager_access && shown.sharing !== 'read_write' && t("After saving, managers will have the owner's access to {object} records of their subordinates.", { object: describe.label }),
  ];

  const apply = async (request: Promise<ObjectDescribe>, done?: () => void) => {
    setSaving(true);
    setError(null);
    try {
      onSaved(await request);
      done?.();
      reload();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card">
      {changed && <LeaveGuard />}
      <h2>{t('Records of other users')}</h2>
      <ErrorBanner error={error} />
      {describe.sharing === 'master' ? (
        <p className="hint">
          {t('{object} is a detail object: whoever sees the master record sees its details, whoever can edit the master record can edit them.', { object: describe.label })}
        </p>
      ) : (
        <fieldset className="choices" aria-label={t('Records of other users')} disabled={saving}>
          {SHARING_OPTIONS.map((option) => (
            <label className="choice" key={option.value}>
              <input
                type="radio"
                name="sharing"
                id={`sharing-${option.value}`}
                checked={shown.sharing === option.value}
                disabled={(option.value === 'private' || option.value === 'related') && !hasOwner}
                onChange={() => setDraft({ ...draft, sharing: option.value })}
              />
              <span>
                {option.label} <span className="hint">— {option.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {describe.sharing !== 'master' && hasOwner && (
        <fieldset className="choices" aria-label={t('Limits on access')} disabled={saving}>
          <label className="choice">
            <input
              type="checkbox"
              checked={shown.manager_access}
              onChange={(e) => setDraft({ ...draft, manager_access: e.target.checked })}
            />
            <span>
              {rich("Managers <hint>— have the owner's access to records of their subordinates.</hint>", {
                hint: (text) => <span className="hint">{text}</span>,
              })}
            </span>
          </label>
          <label className="choice">
            <input
              type="checkbox"
              checked={shown.record_visibility}
              onChange={(e) => setDraft({ ...draft, record_visibility: e.target.checked })}
            />
            <span>
              {rich('Visibility of each record <hint>— adds the Visibility field: the owner can leave a record to themselves or to themselves and their managers, whatever is chosen above.</hint>', {
                hint: (text) => <span className="hint">{text}</span>,
              })}
            </span>
          </label>
        </fieldset>
      )}
      {describe.sharing !== 'master' && (
        <div className="form-actions">
          <button type="button" className="primary" disabled={saving || !changed} onClick={() => apply(api.setSharing(describe.name, changes), () => setDraft({}))}>
            {t('Save access')}
          </button>
          <span className="hint warning" role="status">
            {opened.filter(Boolean).join(' ')}
          </span>
        </div>
      )}
      {describe.sharing !== 'master' && !hasOwner && (
        <p className="hint">
          {rich('{object} records have no owner, so they cannot be private or follow related records. <button>Add an owner field</button> — the creator of each existing record becomes its owner.', {
            object: describe.label,
            button: (text) => (
              <button type="button" className="link" disabled={saving} onClick={() => apply(api.addOwner(describe.name))}>
                {text}
              </button>
            ),
          })}
        </p>
      )}
      <p className="hint">
        {rich('What a user can do with {object} records at all is set in their <link>role</link>.', {
          object: describe.label,
          link: (text) => <Link to="/o/role">{text}</Link>,
        })}
        {describe.sharing !== 'master' && ' '}
        {describe.sharing !== 'master' &&
          (describe.record_visibility
            ? t('“View all” and “Modify all” in a role open the records of other users regardless of this setting, except those visible to the owner only.')
            : t('“View all” and “Modify all” in a role open the records of other users regardless of this setting.'))}
      </p>
    </section>
  );
}
