import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom';

import {
  api,
  ApiError,
  type ApprovalLevel,
  type ApprovalProcess,
  type ApprovalStep,
  type Approver,
  type FieldMeta,
  type NameMap,
  type ObjectDescribe,
} from '../api';
import { useObjects } from '../App';
import { AddSelect } from '../components/AddSelect';
import { ConditionsEditor } from '../components/ConditionsEditor';
import { ErrorBanner } from '../components/ErrorBanner';
import { FieldControl } from '../components/FieldInput';
import { LookupInput } from '../components/LookupInput';
import { useAsync, useUnloadWarning } from '../hooks';
import {
  APPROVAL_STEPS,
  APPROVER_KINDS,
  MAX_LEVELS,
  NEW_PROCESS,
  newLevel,
  processInput,
  processKey,
  toProcessDraft,
  updatableFields,
  updateRecordIds,
  withApprover,
  type LevelDraft,
  type ProcessDraft,
  type UpdateDraft,
} from '../lib/approvals';
import { availableListFields, toFormValue } from '../lib/fields';
import { filterRecordIds } from '../lib/filters';
import { t } from '../lib/i18n';
import { moved, priceOperators } from '../lib/priceRules';
import { relatedFields, relatedObjects } from '../lib/relatedFields';
import { RECIPIENT_OBJECT } from '../lib/sharing';

/** Процесс согласования объекта: каким записям, какие уровни и что поставить в запись. */
export function ApprovalProcessPage() {
  const { object = '', id = NEW_PROCESS } = useParams();
  const { objects } = useObjects();
  const loaded = useAsync(
    async (signal) => {
      const [describe, processes] = await Promise.all([api.describe(object, signal), api.listApprovalProcesses(object, signal)]);
      const related = await Promise.all(relatedObjects(describe, objects).map((name) => api.describe(name, signal)));
      // Состояние ставит само согласование: условие на него снимало бы его же.
      const fields = [...availableListFields(describe), ...relatedFields(describe, objects, related)].filter(
        (f) => f.name !== 'approval_status',
      );
      const process = processes.find((p) => p.id === id) ?? null;
      const draft = toProcessDraft(process, describe);
      const ids = [
        ...filterRecordIds(draft.condition, fields),
        ...draft.levels.flatMap(({ level }) => filterRecordIds(level.condition, fields)),
        ...updateRecordIds(draft, describe),
      ];
      const names = ids.length > 0 ? await api.names([...new Set(ids)], signal) : {};
      return { key: `${object} ${id}`, describe, process, draft, fields, names };
    },
    [object, objects, id],
  );

  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data || loaded.data.key !== `${object} ${id}`) return <p className="empty">{t('Loading…')}</p>;
  const { key, process, ...rest } = loaded.data;
  if (!process && id !== NEW_PROCESS) return <p className="empty">{t('Approval process not found.')}</p>;
  return <ProcessForm key={key} loaded={process} {...rest} />;
}

interface FormProps {
  /** `null` — новый. */
  loaded: ApprovalProcess | null;
  draft: ProcessDraft;
  describe: ObjectDescribe;
  /** Поля для условий: самой записи и связанных с ней. */
  fields: FieldMeta[];
  names: NameMap;
}

function ProcessForm({ loaded, draft: initial, describe, fields, names: loadedNames }: FormProps) {
  const navigate = useNavigate();
  const object = describe.name;
  const [saved, setSaved] = useState(() => processKey(initial));
  const [draft, setDraft] = useState(initial);
  const [title, setTitle] = useState(loaded?.label ?? null);
  const [names, setNames] = useState(loadedNames);
  /** Недописанные условия: ключ уровня (или `process`) → номер условия. */
  const [unfinished, setUnfinished] = useState<Record<string, number | null>>({});
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  const nextKey = useRef(100);
  /** Куда перейти фокусу после удаления уровня: его кнопки больше нет. */
  const nextFocus = useRef<string | null>(null);
  useEffect(() => {
    if (nextFocus.current === null) return;
    document.getElementById(nextFocus.current)?.focus();
    nextFocus.current = null;
  }, [draft.levels]);
  const leaving = useRef(false);
  const targets = useMemo(() => updatableFields(describe), [describe]);
  const changed = processKey(draft) !== saved || Object.values(unfinished).some((n) => n !== null);
  const field = error instanceof ApiError ? error.field : null;

  useUnloadWarning(changed);
  const blocker = useBlocker(() => changed && !leaving.current);

  const edit = (change: (current: ProcessDraft) => ProcessDraft) => {
    setStatus('');
    setDraft(change);
  };
  const patch = (change: Partial<ProcessDraft>) => edit((current) => ({ ...current, ...change }));
  const patchLevel = (key: number, change: (level: ApprovalLevel) => ApprovalLevel) =>
    edit((current) => ({
      ...current,
      levels: current.levels.map((item) => (item.key === key ? { ...item, level: change(item.level) } : item)),
    }));
  const drop = (key: number) => {
    setUnfinished((current) => ({ ...current, [key]: null }));
    const at = draft.levels.findIndex((item) => item.key === key);
    const neighbour = draft.levels[at + 1] ?? draft.levels[at - 1];
    nextFocus.current = neighbour ? `level-${neighbour.key}-remove` : null;
    patch({ levels: draft.levels.filter((item) => item.key !== key) });
  };
  const newKey = () => {
    nextKey.current += 1;
    return nextKey.current;
  };
  const addNames = (more: NameMap) => setNames((current) => ({ ...current, ...more }));

  const body = () => {
    if (unfinished.process != null) throw new Error(t('Condition {number} has no usable value: finish it or remove it.', { number: unfinished.process }));
    draft.levels.forEach((item, index) => {
      const row = unfinished[item.key];
      if (row != null) throw new Error(t('Condition {number} of level {level} has no usable value: finish it or remove it.', { number: row, level: index + 1 }));
    });
    return processInput(draft, describe);
  };

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setStatus('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    run(async () => {
      if (!loaded) {
        const next = await api.createApprovalProcess(object, body());
        leaving.current = true;
        navigate(`/setup/${object}/approvals/${next.id}`, { replace: true });
        return;
      }
      const next = await api.replaceApprovalProcess(object, loaded.id, body());
      // Id новых уровней ставит сервер: без них следующее сохранение завело бы уровни заново.
      const stored = { ...draft, levels: draft.levels.map((item, i) => ({ ...item, level: { ...item.level, id: next.levels[i]?.id } })) };
      setDraft(stored);
      setSaved(processKey(stored));
      setTitle(next.label);
      setStatus(t('Saved'));
    });
  const remove = () =>
    run(async () => {
      if (!loaded) return;
      await api.deleteApprovalProcess(object, loaded.id);
      leaving.current = true;
      navigate(`/setup/${object}`);
    });

  return (
    <div className="page price-rule price-procedure">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/setup/${object}`}>
            {t('{object}: approval processes', { object: describe.label })}
          </Link>
          <h1>{title ?? t('New approval process')}</h1>
        </div>
        {loaded && !confirmingDelete && (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            {t('Delete…')}
          </button>
        )}
        {confirmingDelete && (
          <>
            <span className="hint">{t('Delete this process? Records already submitted keep going through its levels.')}</span>
            <button type="button" className="danger" disabled={busy} onClick={remove}>
              {t('Delete')}
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              {t('Cancel')}
            </button>
          </>
        )}
        <button type="button" className="primary" disabled={busy || !changed} onClick={save}>
          {busy ? t('Saving…') : t('Save')}
        </button>
      </header>
      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label={t('Unsaved changes')}>
          <span>{t('The process has unsaved changes.')}</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            {t('Stay')}
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            {t('Discard them')}
          </button>
        </div>
      )}
      <ErrorBanner error={error} />
      <p className="hint" role="status">
        {status}
      </p>

      <fieldset className="plain-fieldset" disabled={busy} aria-label={t('Approval process')}>
        <section className="card fields">
          <div className="field">
            <label htmlFor="process-label">{t('Name')}</label>
            <input
              id="process-label"
              type="text"
              maxLength={80}
              value={draft.label}
              aria-invalid={field === 'label'}
              onChange={(e) => patch({ label: e.target.value })}
            />
          </div>
          <div className="field">
            <label>
              <input type="checkbox" checked={draft.active} onChange={(e) => patch({ active: e.target.checked })} /> {t('Active')}
            </label>
            <div className="hint">{t('An inactive process takes no new records; those already submitted go on.')}</div>
          </div>
        </section>
        <section className="card">
          <h2>{t('Used by records when')}</h2>
          <ConditionsEditor
            id="process-condition"
            fields={fields}
            value={draft.condition.conditions.length > 0 ? draft.condition : null}
            names={names}
            onNames={addNames}
            operators={priceOperators}
            onChange={(condition, row) => {
              setUnfinished((current) => ({ ...current, process: row }));
              patch({ condition: condition ?? { conditions: [] } });
            }}
            emptyHint={t('No conditions: used by every record, and the processes below it by none.')}
            unfinishedHint={t('Without conditions every record uses the process. A condition with a field needs a value.')}
          />
          <p className="hint">
            {t('Say which records need approval, not where they are now: when a field named here or in a level changes, the approval is withdrawn. A condition on the status of a record would withdraw it as soon as the record moves on.')}
          </p>
        </section>
        {draft.levels.map((item, index) => (
          <LevelCard
            key={item.key}
            item={item}
            index={index}
            count={draft.levels.length}
            fields={fields}
            names={names}
            onNames={addNames}
            onChange={(change) => patchLevel(item.key, change)}
            onUnfinished={(row) => setUnfinished((current) => ({ ...current, [item.key]: row }))}
            onMove={(delta) => patch({ levels: moved(draft.levels, index, delta) })}
            onRemove={() => drop(item.key)}
          />
        ))}
        <div className="form-actions">
          <button
            type="button"
            disabled={draft.levels.length >= MAX_LEVELS}
            onClick={() => patch({ levels: [...draft.levels, newLevel(newKey())] })}
          >
            {t('Add a level')}
          </button>
        </div>
        <section className="card">
          <h2>{t('Change the record')}</h2>
          {APPROVAL_STEPS.map(({ value: step, label }) => (
            <StepUpdates
              key={step}
              step={step}
              label={label}
              rows={draft.updates[step]}
              fields={targets}
              names={names}
              onNames={addNames}
              newKey={newKey}
              onChange={(rows) => edit((current) => ({ ...current, updates: { ...current.updates, [step]: rows } }))}
            />
          ))}
          <p className="hint">{t('An empty value clears the field. Approval Status is set by the process itself.')}</p>
        </section>
      </fieldset>
    </div>
  );
}

interface LevelProps {
  item: LevelDraft;
  index: number;
  count: number;
  fields: FieldMeta[];
  names: NameMap;
  onNames: (names: NameMap) => void;
  onChange: (change: (level: ApprovalLevel) => ApprovalLevel) => void;
  onUnfinished: (row: number | null) => void;
  onMove: (delta: number) => void;
  onRemove: () => void;
}

function LevelCard({ item, index, count, fields, names, onNames, onChange, onUnfinished, onMove, onRemove }: LevelProps) {
  const { key, level } = item;
  const { approver } = level;
  const id = `level-${key}`;
  const labelOf = (name: string) => fields.find((f) => f.name === name)?.label ?? name;
  return (
    <section className="card" aria-label={t('Level {number}', { number: index + 1 })}>
      <div className="step-header">
        <h2>{t('Level {number}', { number: index + 1 })}</h2>
        <div className="form-actions">
          <button type="button" aria-label={t('Move level {number} up', { number: index + 1 })} aria-disabled={index === 0} onClick={() => index > 0 && onMove(-1)}>
            ↑
          </button>
          <button type="button" aria-label={t('Move level {number} down', { number: index + 1 })} aria-disabled={index === count - 1} onClick={() => index < count - 1 && onMove(1)}>
            ↓
          </button>
          <button type="button" id={`${id}-remove`} aria-label={t('Remove level {number}', { number: index + 1 })} disabled={count === 1} onClick={onRemove}>
            {t('Remove')}
          </button>
        </div>
      </div>
      <div className="fields">
        <div className="field">
          <label htmlFor={`${id}-label`}>{t('Level name')}</label>
          <input
            id={`${id}-label`}
            type="text"
            maxLength={80}
            value={level.label}
            onChange={(e) => onChange((old) => ({ ...old, label: e.target.value }))}
          />
        </div>
        <div className="field">
          <label htmlFor={`${id}-kind`}>{t('Who approves')}</label>
          <select
            id={`${id}-kind`}
            value={approver.kind}
            onChange={(e) => onChange((old) => withApprover(old, e.target.value as Approver['kind']))}
          >
            {APPROVER_KINDS.map((kind) => (
              <option key={kind.value} value={kind.value}>
                {kind.label}
              </option>
            ))}
          </select>
        </div>
        {'id' in approver && (
          <div className="field">
            <label htmlFor={`${id}-approver`}>{APPROVER_KINDS.find((k) => k.value === approver.kind)?.label}</label>
            <LookupInput
              id={`${id}-approver`}
              object={RECIPIENT_OBJECT[approver.kind]}
              value={approver.id}
              displayName={approver.name ?? undefined}
              fieldLabel={APPROVER_KINDS.find((k) => k.value === approver.kind)?.label}
              invalid={false}
              onChange={(chosen, name) => onChange((old) => ({ ...old, approver: { kind: approver.kind, id: chosen, name } }))}
            />
          </div>
        )}
        {approver.kind === 'field' && (
          <div className="field">
            <label htmlFor={`${id}-field`}>{t('Field')}</label>
            <select
              id={`${id}-field`}
              value={approver.field}
              onChange={(e) => onChange((old) => ({ ...old, approver: { kind: 'field', field: e.target.value } }))}
            >
              <option value="" disabled>
                {t('— Field —')}
              </option>
              {fields
                .filter((f) => f.references === 'app_user')
                .map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.label}
                  </option>
                ))}
            </select>
          </div>
        )}
        {(approver.kind === 'role' || approver.kind === 'group') && (
          <div className="field">
            <label htmlFor={`${id}-everyone`}>{t('Decisions needed')}</label>
            <select
              id={`${id}-everyone`}
              value={level.everyone ? 'all' : 'one'}
              onChange={(e) => onChange((old) => ({ ...old, everyone: e.target.value === 'all' }))}
            >
              <option value="one">{t('of any one person')}</option>
              <option value="all">{t('of everyone')}</option>
            </select>
          </div>
        )}
      </div>
      <h3>{t('Needed when')}</h3>
      <ConditionsEditor
        id={`${id}-condition`}
        fields={fields}
        value={level.condition.conditions.length > 0 ? level.condition : null}
        names={names}
        onNames={onNames}
        operators={priceOperators}
        onChange={(condition, row) => {
          onUnfinished(row);
          onChange((old) => ({ ...old, condition: condition ?? { conditions: [] } }));
        }}
        emptyHint={t('No conditions: always needed.')}
        unfinishedHint={t('Without conditions the level is always needed. A condition with a field needs a value.')}
      />
      <h3>{t('Approve again when these change, too')}</h3>
      <div className="watched">
        {level.watch.map((name) => (
          <span className="tag" key={name}>
            {labelOf(name)}{' '}
            <button
              type="button"
              className="link"
              aria-label={t('Stop watching {field}', { field: labelOf(name) })}
              onClick={() => onChange((old) => ({ ...old, watch: old.watch.filter((n) => n !== name) }))}
            >
              ×
            </button>
          </span>
        ))}
        <AddSelect
          label={t('Watch a field on level {number}', { number: index + 1 })}
          onAdd={(name) => onChange((old) => ({ ...old, watch: [...old.watch, name] }))}
        >
          <option value="">{t('— Add a field —')}</option>
          {fields
            .filter((f) => !level.watch.includes(f.name))
            .map((f) => (
              <option key={f.name} value={f.name}>
                {f.label}
              </option>
            ))}
        </AddSelect>
      </div>
      <p className="hint">{t('Fields in the conditions are watched already. A level needs at least one field in either place.')}</p>
    </section>
  );
}

interface UpdatesProps {
  step: ApprovalStep;
  label: string;
  rows: UpdateDraft[];
  fields: FieldMeta[];
  names: NameMap;
  onNames: (names: NameMap) => void;
  newKey: () => number;
  onChange: (rows: UpdateDraft[]) => void;
}

/** Какие поля записи поставить на одном шаге. */
function StepUpdates({ step, label, rows, fields, names, onNames, newKey, onChange }: UpdatesProps) {
  const taken = new Set(rows.map((r) => r.field));
  const replace = (row: UpdateDraft, next: UpdateDraft) => onChange(rows.map((r) => (r === row ? next : r)));
  return (
    <div className="approval-updates" role="group" aria-label={label}>
      <h3>{label}</h3>
      {rows.map((row) => {
        const field = fields.find((f) => f.name === row.field);
        const id = `update-${step}-${row.key}`;
        return (
          <div className="condition-row" key={row.key}>
            <select
              aria-label={t('Field to set')}
              value={row.field}
              onChange={(e) => {
                const chosen = fields.find((f) => f.name === e.target.value);
                if (chosen) replace(row, { ...row, field: chosen.name, value: toFormValue(chosen, null) });
              }}
            >
              <option value="" disabled>
                {t('— Field —')}
              </option>
              {fields
                .filter((f) => f.name === row.field || !taken.has(f.name))
                .map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.label}
                  </option>
                ))}
            </select>
            {field && (
              <FieldControl
                id={id}
                field={field}
                // Управляющего поля здесь нет: зависимый пиклист предлагает все значения.
                fields={[field]}
                values={{ [field.name]: row.value }}
                names={names}
                invalid={false}
                label={t('{field}: new value', { field: field.label })}
                onChange={(value, name) => {
                  if (name && typeof value === 'string' && value !== '') onNames({ [value]: { name, object: field.references ?? '' } });
                  replace(row, { ...row, value });
                }}
              />
            )}
            <button type="button" aria-label={field ? t('Do not set {field}', { field: field.label }) : t('Do not set this field')} onClick={() => onChange(rows.filter((r) => r !== row))}>
              ×
            </button>
          </div>
        );
      })}
      <div className="condition-row">
        <button type="button" onClick={() => onChange([...rows, { key: newKey(), field: '', value: '' }])}>
          {t('Set a field')}
        </button>
      </div>
    </div>
  );
}
