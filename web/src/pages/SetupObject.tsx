import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';

import {
  api,
  type FieldMeta,
  type ObjectDescribe,
  type SavedLayout,
  type Trigger,
  type ValidationRule,
} from '../api';
import { useObjects } from '../App';
import { ActionPlanTemplateList } from '../components/ActionPlanTemplateList';
import { ApprovalProcessList } from '../components/ApprovalProcessList';
import { ErrorBanner } from '../components/ErrorBanner';
import { FlowList } from '../components/FlowList';
import { ObjectSettings } from '../components/ObjectSettings';
import { SetupGrid, type SetupColumn } from '../components/SetupGrid';
import { SharedRecords } from '../components/SharedRecords';
import { useAsync } from '../hooks';
import { SHARING_OPTIONS, isAdminObject } from '../lib/access';
import { formatDateTime } from '../lib/fields';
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
  if (!describe.data) return <p className="empty">Loading…</p>;
  const data = describe.data;
  const offForm = layout.data ? unplacedFields(data, pageLayout(layout.data.page)).length : 0;

  return (
    <div className="page">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to="/setup">
            Object Manager
          </Link>
          <h1>{data.label}</h1>
        </div>
        <Link className="button" to={`/o/${data.name}`}>
          View records
        </Link>
      </header>

      {/* Другой объект — другое состояние формы. */}
      <ObjectSettings key={data.name} describe={data} onSaved={describe.setData} />

      <section className="card field-list">
        <div className="related-header">
          <h2>Fields</h2>
          <div className="form-actions">
            <Link className="button primary" to={`/setup/${data.name}/new-field`}>
              New field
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

      {!isAdminObject(data.name) && <SharingForm describe={data} onSaved={describe.setData} />}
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
        headerName: 'Label',
        width: 200,
        rowHeader: true,
        hideable: false,
        renderCell: ({ row }) => <Link to={fieldPath(describe.name, row.name)}>{row.label}</Link>,
      },
      { field: 'name', headerName: 'API name', width: 180, renderCell: codeCell },
      {
        field: 'type',
        headerName: 'Type',
        flex: 1,
        minWidth: 140,
        valueGetter: (_, field) => fieldTypeLabel(field),
        filter: { values: (field) => [fieldTypeLabel(field)] },
      },
      {
        field: 'required',
        headerName: 'Required',
        width: 130,
        valueGetter: (_, field) => (field.required ? 'Yes' : ''),
        filter: { values: (field) => [field.required ? 'Yes' : 'No'] },
      },
      {
        field: 'tags',
        headerName: 'Tags',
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
      label="Fields"
      rows={describe.fields}
      columns={columns}
      getRowId={fieldId}
      noRowsLabel="No fields."
    />
  );
}

/** Форма записи одной строкой и ссылка на её настройку. */
function LayoutSummary({ object, layout, offForm }: { object: string; layout: SavedLayout | null; offForm: number }) {
  const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;
  return (
    <section className="card">
      <h2>Record form</h2>
      <p className="hint">
        {layout
          ? `Customized: ${templateLabel(layout.page.template).toLowerCase()}, ${count(
              pageSections(layout.page).length,
              'section',
            )}, ${count(placedNames(pageLayout(layout.page)).size, 'field')}${
              offForm > 0 ? `, ${count(offForm, 'field')} not on the form` : ''
            }, ${count(pageLists(layout.page).length + pageHistory(layout.page).length, 'related list')}${
              pageTabs(layout.page).length > 0 ? `, ${count(pageTabs(layout.page).length, 'tab')}` : ''
            }. Last changed ${formatDateTime(layout.last_modified_date)}${
              layout.last_modified_by ? ` by ${layout.last_modified_by}` : ''
            }.`
          : 'Standard: a Details tab with every field, in the order the fields were created, and a Related tab with every related list, and the History list when fields track history.'}{' '}
        The form sets which fields and related lists a record page shows, where, in which order and under which
        conditions.
      </p>
      <div className="form-actions">
        <Link className="button" to={`/setup/${object}/form`}>
          Edit record form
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
      headerName: 'Name',
      width: 170,
      rowHeader: true,
      hideable: false,
      renderCell: ({ row }) => <Link to={`/setup/${object}/triggers/${row.id}`}>{row.label}</Link>,
    },
    {
      field: 'timing',
      headerName: 'When',
      flex: 1,
      minWidth: 170,
      // Поиск находит и метку пакетного триггера.
      valueGetter: (_, trigger) => `${triggerMoment(trigger)}${trigger.scope === 'batch' ? ' Batch' : ''}`,
      renderCell: ({ row }) => (
        <>
          {triggerMoment(row)}
          {row.scope === 'batch' && (
            <>
              {' '}
              <span className="tag">Batch</span>
            </>
          )}
        </>
      ),
    },
    { field: 'order', headerName: 'Order', width: 110, type: 'number' },
    {
      field: 'last_modified_date',
      headerName: 'Last modified',
      width: 160,
      type: 'dateTime',
      valueGetter: (value: string) => new Date(value),
      valueFormatter: (value: unknown) => formatDateTime(value),
    },
    { field: 'last_modified_by', headerName: 'Modified by', width: 150 },
    {
      field: 'active',
      headerName: 'Status',
      width: 110,
      // Поиск находит то, что видно: у активного триггера ячейка пустая.
      valueGetter: (_, trigger) => (trigger.active ? '' : 'Inactive'),
      filter: { values: (trigger) => [trigger.active ? 'Active' : 'Inactive'] },
      renderCell: ({ row }) => !row.active && <span className="tag">Inactive</span>,
    },
  ];
}

/** Триггеры объекта в порядке выполнения. */
function TriggerList({ object }: { object: string }) {
  const triggers = useAsync((signal) => api.listTriggers(object, signal), [object]);
  const columns = useMemo(() => triggerColumns(object), [object]);
  return (
    <section className="card trigger-list">
      <h2>Triggers</h2>
      <ErrorBanner error={triggers.error} />
      {triggers.data && triggers.data.length > 0 ? (
        <SetupGrid<Trigger>
          label="Triggers"
          rows={triggers.data}
          columns={columns}
          getRowId={triggerId}
          noRowsLabel="No triggers."
        />
      ) : (
        triggers.data && (
          <p className="hint">
            Code in JavaScript or TypeScript that runs whenever records are created, changed, deleted or restored.
          </p>
        )
      )}
      <div className="form-actions">
        <Link className="button" to={`/setup/${object}/triggers/${NEW_TRIGGER}`}>
          New trigger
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
      headerName: 'Name',
      width: 220,
      rowHeader: true,
      hideable: false,
      renderCell: ({ row }) => <Link to={`/setup/${describe.name}/rules/${row.id}`}>{row.label}</Link>,
    },
    {
      field: 'description',
      headerName: 'Description',
      flex: 2,
      minWidth: 260,
      renderCell: ({ row }) => (row.description === '' ? <span className="hint">Not described yet</span> : <span title={row.description}>{row.description}</span>),
    },
    { field: 'message', headerName: 'Error message', flex: 1, minWidth: 200 },
    {
      field: 'error_field',
      headerName: 'Shown at',
      width: 160,
      valueGetter: (_, rule) => ruleLocation(rule, describe),
    },
    {
      field: 'last_modified_date',
      headerName: 'Last modified',
      width: 180,
      type: 'dateTime',
      valueGetter: (value: string) => new Date(value),
      valueFormatter: (value: unknown) => formatDateTime(value),
    },
    {
      field: 'active',
      headerName: 'Status',
      width: 110,
      valueGetter: (_, rule) => (rule.active ? '' : 'Inactive'),
      filter: { values: (rule) => [rule.active ? 'Active' : 'Inactive'] },
      renderCell: ({ row }) => !row.active && <span className="tag">Inactive</span>,
    },
  ];
}

/** Правила проверки объекта по имени. */
function RuleList({ describe }: { describe: ObjectDescribe }) {
  const rules = useAsync((signal) => api.listRules(describe.name, signal), [describe.name]);
  const columns = useMemo(() => ruleColumns(describe), [describe]);
  return (
    <section className="card rule-list">
      <h2>Validation rules</h2>
      <ErrorBanner error={rules.error} />
      {rules.data && rules.data.length > 0 ? (
        <SetupGrid<ValidationRule>
          label="Validation rules"
          rows={rules.data}
          columns={columns}
          getRowId={ruleId}
          noRowsLabel="No validation rules."
        />
      ) : (
        rules.data && (
          <p className="hint">
            Conditions under which a record is not saved, with the message the user sees. No code needed.
          </p>
        )
      )}
      <div className="form-actions">
        <Link className="button" to={`/setup/${describe.name}/rules/${NEW_RULE}`}>
          New rule
        </Link>
      </div>
    </section>
  );
}

/** Что доступно в записях, которыми владеет другой пользователь. Сохраняется сразу при выборе. */
function SharingForm({ describe, onSaved }: { describe: ObjectDescribe; onSaved: (describe: ObjectDescribe) => void }) {
  const { reload } = useObjects();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const hasOwner = describe.fields.some(isOwnerField);
  const managerAccess = describe.manager_access !== false;

  const apply = async (request: Promise<ObjectDescribe>) => {
    setSaving(true);
    setError(null);
    try {
      onSaved(await request);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card">
      <h2>Records of other users</h2>
      <ErrorBanner error={error} />
      {describe.sharing === 'master' ? (
        <p className="hint">
          {describe.label} is a detail object: whoever sees the master record sees its details, whoever can edit the
          master record can edit them.
        </p>
      ) : (
        <fieldset className="choices" aria-label="Records of other users" disabled={saving}>
          {SHARING_OPTIONS.map((option) => (
            <label className="choice" key={option.value}>
              <input
                type="radio"
                name="sharing"
                id={`sharing-${option.value}`}
                checked={describe.sharing === option.value}
                disabled={(option.value === 'private' || option.value === 'related') && !hasOwner}
                onChange={() => apply(api.setSharing(describe.name, { sharing: option.value }))}
              />
              <span>
                {option.label} <span className="hint">— {option.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {describe.sharing !== 'master' && hasOwner && (
        <fieldset className="choices" aria-label="Limits on access" disabled={saving}>
          <label className="choice">
            <input
              type="checkbox"
              checked={managerAccess}
              onChange={(e) => apply(api.setSharing(describe.name, { manager_access: e.target.checked }))}
            />
            <span>
              Managers <span className="hint">— have the owner's access to records of their subordinates.</span>
            </span>
          </label>
          <label className="choice">
            <input
              type="checkbox"
              checked={describe.record_visibility === true}
              onChange={(e) => apply(api.setSharing(describe.name, { record_visibility: e.target.checked }))}
            />
            <span>
              Visibility of each record{' '}
              <span className="hint">
                — adds the Visibility field: the owner can leave a record to themselves or to themselves and their managers,
                whatever is chosen above.
              </span>
            </span>
          </label>
        </fieldset>
      )}
      {describe.sharing !== 'master' && !hasOwner && (
        <p className="hint">
          {describe.label} records have no owner, so they cannot be private or follow related records.{' '}
          <button type="button" className="link" disabled={saving} onClick={() => apply(api.addOwner(describe.name))}>
            Add an owner field
          </button>{' '}
          — the creator of each existing record becomes its owner.
        </p>
      )}
      <p className="hint">
        What a user can do with {describe.label} records at all is set in their <Link to="/o/role">role</Link>.
        {describe.sharing !== 'master' &&
          ` “View all” and “Modify all” in a role open the records of other users regardless of this setting${
            describe.record_visibility ? ', except those visible to the owner only' : ''
          }.`}
      </p>
    </section>
  );
}
