import { useCallback, useMemo, useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';

import {
  api,
  type FieldMeta,
  type FieldType,
  type NewField,
  type ObjectDescribe,
  type PicklistValueInput,
  type RollupFunction,
  type SavedLayout,
  type Sharing,
  type Trigger,
  type ValidationRule,
} from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { FieldEditor } from '../components/FieldEditor';
import { ObjectSettings } from '../components/ObjectSettings';
import { SetupGrid, type SetupColumn } from '../components/SetupGrid';
import { SharedRecords } from '../components/SharedRecords';
import { useAsync } from '../hooks';
import { SHARING_OPTIONS, isAdminObject } from '../lib/access';
import { formatDateTime, rollupSourceFields, suggestFieldName } from '../lib/fields';
import { placedNames, unplacedFields } from '../lib/layouts';
import { pageHistory, pageLayout, pageLists, pageSections, pageTabs, templateLabel } from '../lib/page';
import { NEW_RULE, ruleLocation } from '../lib/rules';
import { FIELD_TYPES, fieldTags, fieldTypeLabel } from '../lib/setup';
import { hasObjectShares } from '../lib/sharing';
import { NEW_TRIGGER, triggerMoment } from '../lib/triggers';

const ROLLUP_FUNCTIONS: { value: RollupFunction; label: string }[] = [
  { value: 'count', label: 'Count' },
  { value: 'sum', label: 'Sum' },
  { value: 'min', label: 'Min' },
  { value: 'max', label: 'Max' },
];

/** Настройка объекта: он сам, его поля (правка, удаление, добавление), форма записи, значения пиклистов. */
export function SetupObject() {
  const { object = '' } = useParams();
  const describe = useAsync((signal) => api.describe(object, signal), [object]);
  // Настроенная форма записи: по ней видно, какие поля в карточке не показаны.
  const layout = useAsync((signal) => api.getLayout(object, signal), [object]);
  const [picklistField, setPicklistField] = useState<string | null>(null);
  const { setData } = describe;
  const { reload: reloadLayout } = layout;
  const onFieldDeleted = useCallback(
    (next: ObjectDescribe) => {
      setData(next);
      // База сама убрала поле с настроенной формы.
      reloadLayout();
    },
    [setData, reloadLayout],
  );

  if (describe.error) return <ErrorBanner error={describe.error} />;
  if (!describe.data) return <p className="empty">Loading…</p>;
  const data = describe.data;
  const editedPicklist = data.fields.find((f) => f.name === picklistField) ?? null;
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

      <section className="card">
        <h2>Fields</h2>
        {/* Другой объект — другие поиск и раскрытая панель. */}
        <FieldList
          key={data.name}
          describe={data}
          layout={layout.data}
          onSaved={describe.setData}
          onDeleted={onFieldDeleted}
          onPicklist={setPicklistField}
        />
      </section>

      {editedPicklist && (
        <PicklistEditor
          // Другое поле — другое состояние редактора.
          key={editedPicklist.name}
          object={data.name}
          field={editedPicklist}
          onSaved={describe.setData}
          onClose={() => setPicklistField(null)}
        />
      )}

      {!layout.loading && !layout.error && <LayoutSummary object={data.name} layout={layout.data} offForm={offForm} />}

      <TriggerList key={`triggers-${data.name}`} object={data.name} />
      <RuleList key={`rules-${data.name}`} describe={data} />

      {!isAdminObject(data.name) && <SharingForm describe={data} onSaved={describe.setData} />}
      {!isAdminObject(data.name) && hasObjectShares(data) && (
        // Другой объект — другие страницы обзора.
        <SharedRecords
          key={`shares-${data.name}`}
          panel="object"
          object={data.name}
          objectLabel={data.label}
          sharing={data.sharing}
        />
      )}

      <NewFieldForm
        describe={data}
        onCreated={(next) => {
          describe.setData(next);
          // Новое поле база сама поставила на настроенную форму.
          layout.reload();
        }}
      />
    </div>
  );
}

const fieldId = (field: FieldMeta) => field.name;
const codeCell = ({ value }: { value?: unknown }) => <code>{String(value)}</code>;

interface FieldListProps {
  describe: ObjectDescribe;
  /** Настроенная форма записи: по ней видно, каких полей в карточке нет. */
  layout: SavedLayout | null;
  onSaved: (describe: ObjectDescribe) => void;
  onDeleted: (describe: ObjectDescribe) => void;
  onPicklist: (field: string) => void;
}

/** Поля объекта; форма правки поля раскрывается панелью прямо под его строкой. */
function FieldList({ describe, layout, onSaved, onDeleted, onPicklist }: FieldListProps) {
  const [edited, setEdited] = useState<string | null>(null);
  const offForm = useMemo(
    () => new Set(layout ? unplacedFields(describe, pageLayout(layout.page)).map((f) => f.name) : []),
    [describe, layout],
  );

  const columns = useMemo<SetupColumn<FieldMeta>[]>(
    () => [
      // Сумма min-ширин — 900 px: в карточке настройки при окне 1200 px гриду остаётся ~900 px.
      // История (MC-5), поиск (MC-7) и свой ключ (MC-12) — метки в Tags, а не свои колонки.
      { field: 'label', headerName: 'Label', width: 150, rowHeader: true, hideable: false },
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
      {
        field: 'actions',
        headerName: 'Actions',
        renderHeader: () => null,
        width: 140,
        sortable: false,
        hideable: false,
        disableColumnMenu: true,
        filterable: false,
        getApplyQuickFilterFn: () => null,
        renderCell: ({ row }) => (
          <span className="field-actions">
            <button
              type="button"
              className="link"
              aria-label={`Edit field ${row.label}`}
              aria-expanded={edited === row.name}
              onClick={() => setEdited(edited === row.name ? null : row.name)}
            >
              Edit
            </button>
            {row.picklist_values && (
              <button type="button" className="link" onClick={() => onPicklist(row.name)}>
                Values ({row.picklist_values.length})
              </button>
            )}
          </span>
        ),
      },
    ],
    [offForm, onPicklist, edited],
  );

  const content = useCallback(
    (field: FieldMeta) => (
      <div className="field-panel">
        <FieldEditor
          describe={describe}
          field={field}
          onSaved={onSaved}
          onDeleted={(next) => {
            setEdited(null);
            onDeleted(next);
          }}
          onClose={() => setEdited(null)}
        />
      </div>
    ),
    [describe, onSaved, onDeleted],
  );

  return (
    <SetupGrid<FieldMeta>
      label="Fields"
      rows={describe.fields}
      columns={columns}
      getRowId={fieldId}
      noRowsLabel="No fields."
      detailPanel={{ rowId: edited, content, onChange: setEdited }}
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
  const hasOwner = describe.fields.some((f) => f.name === 'owner_id' && f.references === 'app_user');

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
                disabled={option.value === 'private' && !hasOwner}
                onChange={() => apply(api.setSharing(describe.name, option.value as Sharing))}
              />
              <span>
                {option.label} <span className="hint">— {option.hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {describe.sharing !== 'master' && !hasOwner && (
        <p className="hint">
          {describe.label} records have no owner, so they cannot be private.{' '}
          <button type="button" className="link" disabled={saving} onClick={() => apply(api.addOwner(describe.name))}>
            Add an owner field
          </button>{' '}
          — the creator of each existing record becomes its owner.
        </p>
      )}
      <p className="hint">
        What a user can do with {describe.label} records at all is set in their <Link to="/o/role">role</Link>.
        {describe.sharing !== 'master' &&
          ' “View all” and “Modify all” in a role open the records of other users regardless of this setting.'}
        {' '}
        Managers have the owner's access to records of their subordinates.
      </p>
    </section>
  );
}

interface NewFieldProps {
  describe: ObjectDescribe;
  onCreated: (describe: ObjectDescribe) => void;
}

function NewFieldForm({ describe, onCreated }: NewFieldProps) {
  const object = describe.name;
  const { objects } = useObjects();
  const [label, setLabel] = useState('');
  const [name, setName] = useState('');
  const [nameEdited, setNameEdited] = useState(false);
  const [type, setType] = useState<FieldType | 'rollup'>('text');
  const [required, setRequired] = useState(false);
  const [length, setLength] = useState('');
  const [precision, setPrecision] = useState('18');
  const [scale, setScale] = useState('2');
  const [references, setReferences] = useState('');
  // Сводное поле: по какой связи, что и какой функцией считать.
  const [rollupSource, setRollupSource] = useState('');
  const [rollupFunction, setRollupFunction] = useState<RollupFunction>('count');
  const [rollupField, setRollupField] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const suggested = suggestFieldName(label);
  const isRelationship = type === 'lookup' || type === 'masterdetail';
  // По соглашению схемы колонки-ссылки заканчиваются на _id.
  const apiName = nameEdited ? name : isRelationship && suggested ? `${suggested}_id` : suggested;

  const source = describe.child_relationships.find((r) => `${r.object}.${r.field}` === rollupSource) ?? null;
  const sourceObject = type === 'rollup' ? (source?.object ?? null) : null;
  const child = useAsync(
    (signal) => (sourceObject ? api.describe(sourceObject, signal) : Promise.resolve(null)),
    [sourceObject],
  );
  const summarizable = child.data && child.data.name === sourceObject ? rollupSourceFields(child.data, rollupFunction) : [];
  const objectLabel = (name: string) => objects.find((o) => o.name === name)?.label ?? name;

  const create = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    const body: NewField = { name: apiName, type, label: label.trim() };
    if (type === 'rollup' && source) {
      body.rollup = { object: source.object, relationship: source.field, function: rollupFunction };
      if (rollupFunction !== 'count') body.rollup.field = rollupField;
    }
    if (required && type !== 'checkbox' && type !== 'masterdetail' && type !== 'rollup') body.required = true;
    if ((type === 'text' || type === 'textarea') && length.trim() !== '') body.length = Number(length);
    if (type === 'decimal') {
      body.precision = Number(precision);
      body.scale = Number(scale);
    }
    if (isRelationship) body.references = references;
    try {
      onCreated(await api.createField(object, body));
      setLabel('');
      setName('');
      setNameEdited(false);
      setRequired(false);
      setLength('');
      setRollupField('');
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="card">
      <h2>New field</h2>
      <ErrorBanner error={error} />
      <form onSubmit={create} className="fields">
        <div className="field">
          <label htmlFor="field-label">Label</label>
          <input id="field-label" value={label} required onChange={(e) => setLabel(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="field-name">API name</label>
          <input
            id="field-name"
            value={apiName}
            required
            pattern="[a-z][a-z0-9_]*"
            onChange={(e) => {
              setName(e.target.value);
              setNameEdited(true);
            }}
          />
        </div>
        <div className="field">
          <label htmlFor="field-type">Type</label>
          <select id="field-type" value={type} onChange={(e) => setType(e.target.value as FieldType | 'rollup')}>
            {FIELD_TYPES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
            <option value="rollup">Roll-up summary</option>
          </select>
        </div>
        {type === 'rollup' && (
          <>
            <div className="field">
              <label htmlFor="rollup-source">Summarized object</label>
              <select
                id="rollup-source"
                value={rollupSource}
                required
                onChange={(e) => {
                  setRollupSource(e.target.value);
                  setRollupField('');
                }}
              >
                <option value="">— Select —</option>
                {describe.child_relationships.map((r) => (
                  <option key={`${r.object}.${r.field}`} value={`${r.object}.${r.field}`}>
                    {objectLabel(r.object)} ({r.field})
                  </option>
                ))}
              </select>
              {describe.child_relationships.length === 0 && (
                <div className="hint">
                  No object refers to {describe.label} yet. Add a lookup or master-detail field pointing here to the
                  object whose records you want to summarize.
                </div>
              )}
            </div>
            <div className="field">
              <label htmlFor="rollup-function">Function</label>
              <select
                id="rollup-function"
                value={rollupFunction}
                onChange={(e) => {
                  setRollupFunction(e.target.value as RollupFunction);
                  setRollupField('');
                }}
              >
                {ROLLUP_FUNCTIONS.map((f) => (
                  <option key={f.value} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </select>
            </div>
            {rollupFunction !== 'count' && (
              <div className="field">
                <label htmlFor="rollup-field">Field to summarize</label>
                <select id="rollup-field" value={rollupField} required onChange={(e) => setRollupField(e.target.value)}>
                  <option value="">— Select —</option>
                  {summarizable.map((f) => (
                    <option key={f.name} value={f.name}>
                      {f.label}
                    </option>
                  ))}
                </select>
                <div className="hint">
                  {rollupFunction === 'sum' ? 'Integer and decimal fields.' : 'Integer, decimal, date and date-time fields.'}
                </div>
              </div>
            )}
            <div className="field">
              <div className="hint">
                Calculated from the related records that are not in the recycle bin and kept up to date automatically.
                The field is read-only.
              </div>
            </div>
          </>
        )}
        {(type === 'text' || type === 'textarea') && (
          <div className="field">
            <label htmlFor="field-length">Max length</label>
            <input
              id="field-length"
              inputMode="numeric"
              placeholder={type === 'text' ? '255' : 'Unlimited'}
              value={length}
              onChange={(e) => setLength(e.target.value)}
            />
          </div>
        )}
        {type === 'decimal' && (
          <>
            <div className="field">
              <label htmlFor="field-precision">Total digits</label>
              <input id="field-precision" inputMode="numeric" value={precision} onChange={(e) => setPrecision(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="field-scale">Decimal places</label>
              <input id="field-scale" inputMode="numeric" value={scale} onChange={(e) => setScale(e.target.value)} />
            </div>
          </>
        )}
        {isRelationship && (
          <div className="field">
            <label htmlFor="field-references">{type === 'masterdetail' ? 'Master object' : 'Related object'}</label>
            <select id="field-references" value={references} required onChange={(e) => setReferences(e.target.value)}>
              <option value="">— Select —</option>
              {/* Объект не бывает главным для самого себя. */}
              {objects
                .filter((o) => type !== 'masterdetail' || o.name !== object)
                .map((o) => (
                <option key={o.name} value={o.name}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
        )}
        {type === 'masterdetail' && (
          <div className="field">
            <div className="hint">
              Always required and cannot be changed after a record is created. Deleting the master record deletes its
              detail records too. Can only be added while the object has no records, the recycle bin included.
            </div>
          </div>
        )}
        {type !== 'checkbox' && type !== 'masterdetail' && type !== 'rollup' && (
          <div className="field">
            <label htmlFor="field-required">
              <input id="field-required" type="checkbox" checked={required} onChange={(e) => setRequired(e.target.checked)} />{' '}
              Required
            </label>
            <div className="hint">A required field cannot be added while the object has records.</div>
          </div>
        )}
        <div className="form-actions wide">
          <button type="submit" className="primary" disabled={saving || label.trim() === ''}>
            Add field
          </button>
        </div>
      </form>
    </section>
  );
}

interface EditorProps {
  object: string;
  field: FieldMeta;
  onSaved: (describe: ObjectDescribe) => void;
  onClose: () => void;
}

interface ValueRow {
  key: number;
  value: string;
  label: string;
  active: boolean;
  default: boolean;
}

function PicklistEditor({ object, field, onSaved, onClose }: EditorProps) {
  const [rows, setRows] = useState<ValueRow[]>(() =>
    (field.picklist_values ?? []).map((v, index) => ({ key: index, ...v })),
  );
  const [nextKey, setNextKey] = useState(rows.length);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const multi = field.type === 'multipicklist';

  const patch = (key: number, change: Partial<ValueRow>) =>
    setRows((current) => current.map((r) => (r.key === key ? { ...r, ...change } : r)));

  const move = (index: number, delta: number) =>
    setRows((current) => {
      const target = index + delta;
      const moved = current[index];
      const other = current[target];
      if (!moved || !other) return current;
      const next = [...current];
      next[index] = other;
      next[target] = moved;
      return next;
    });

  const save = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    const values: PicklistValueInput[] = rows
      .filter((r) => r.value.trim() !== '')
      .map((r) => ({ value: r.value.trim(), label: r.label.trim() || r.value.trim(), active: r.active, default: r.default }));
    try {
      onSaved(await api.replacePicklistValues(object, field.name, values));
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setSaving(false);
    }
  };

  return (
    <section className="card">
      <h2>Values of “{field.label}”</h2>
      <p className="hint">
        The list only drives what the form offers: records keep whatever value they already have, and removing a value
        here does not change them.
      </p>
      <ErrorBanner error={error} />
      <form onSubmit={save}>
        <table className="plain">
          <thead>
            <tr>
              <th>Value</th>
              <th>Label</th>
              <th>Active</th>
              <th>Default</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={row.key}>
                <td>
                  <input
                    aria-label="Value"
                    value={row.value}
                    onChange={(e) => patch(row.key, { value: e.target.value })}
                  />
                </td>
                <td>
                  <input
                    aria-label="Label"
                    value={row.label}
                    placeholder={row.value}
                    onChange={(e) => patch(row.key, { label: e.target.value })}
                  />
                </td>
                <td>
                  <input
                    type="checkbox"
                    aria-label="Active"
                    checked={row.active}
                    onChange={(e) => patch(row.key, { active: e.target.checked })}
                  />
                </td>
                <td>
                  <input
                    type="checkbox"
                    aria-label="Default"
                    checked={row.default}
                    onChange={(e) =>
                      // У обычного пиклиста значение по умолчанию одно.
                      setRows((current) =>
                        current.map((r) =>
                          r.key === row.key
                            ? { ...r, default: e.target.checked }
                            : multi || !e.target.checked
                              ? r
                              : { ...r, default: false },
                        ),
                      )
                    }
                  />
                </td>
                <td className="row-actions">
                  <button type="button" aria-label="Move up" disabled={index === 0} onClick={() => move(index, -1)}>
                    ↑
                  </button>
                  <button
                    type="button"
                    aria-label="Move down"
                    disabled={index === rows.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    aria-label="Remove"
                    onClick={() => setRows((current) => current.filter((r) => r.key !== row.key))}
                  >
                    ×
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="form-actions">
          <button
            type="button"
            onClick={() => {
              setRows((current) => [...current, { key: nextKey, value: '', label: '', active: true, default: false }]);
              setNextKey((k) => k + 1);
            }}
          >
            Add value
          </button>
          <button type="submit" className="primary" disabled={saving}>
            Save values
          </button>
          <button type="button" disabled={saving} onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </section>
  );
}
