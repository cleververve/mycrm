import { useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom';

import {
  api,
  ApiError,
  type FieldMeta,
  type NameMap,
  type ObjectDescribe,
  type PriceRowsAnswer,
  type PriceRule,
  type PriceRuleInput,
  type PriceTable,
  type PriceValue,
} from '../api';
import { useObjects } from '../App';
import { ConditionsEditor } from '../components/ConditionsEditor';
import { ErrorBanner } from '../components/ErrorBanner';
import { FormulaEditor } from '../components/FormulaEditor';
import { PriceRows } from '../components/PriceRows';
import { PriceTrial } from '../components/PriceTrial';
import { useAsync, useUnloadWarning } from '../hooks';
import { filterRecordIds } from '../lib/filters';
import {
  EFFECTS,
  LINE_OBJECT,
  MAX_KEYS,
  MEASURES,
  NEW_PRICE_RULE,
  QUOTE_OBJECT,
  SCOPES,
  isPriceRuleChanged,
  keyFields,
  newPriceRule,
  newTable,
  priceFields,
  priceOperators,
  pricedObjects,
  sentRows,
  toDraft,
  usesBase,
  withKeys,
  withTable,
} from '../lib/priceRules';

/** Правило цены: когда действует, что делает и примерка на квотах. */
export function PriceRulePage() {
  const { id = NEW_PRICE_RULE } = useParams();
  const { objects } = useObjects();
  const loaded = useAsync(
    async (signal) => {
      const [line, quote, rules] = await Promise.all([
        api.describe(LINE_OBJECT, signal),
        api.describe(QUOTE_OBJECT, signal),
        api.listPriceRules(signal),
      ]);
      const others = pricedObjects(line, quote, objects).filter((name) => name !== QUOTE_OBJECT);
      const describes = [quote, ...(await Promise.all(others.map((name) => api.describe(name, signal))))];
      const fields = priceFields(line, objects, describes);
      const rule = rules.find((r) => r.id === id) ?? null;
      const open = rule !== null && !rule.locked;
      const [names, table] = await Promise.all([
        open && rule.condition ? api.names(filterRecordIds(rule.condition, fields), signal) : {},
        open && rule.value?.kind === 'table' ? api.priceRows(rule.id, signal) : { rows: [], names: {}, by_id: [] },
      ]);
      const groups = [...new Set(rules.flatMap((r) => (r.best_of ? [r.best_of] : [])))];
      const sets = [...new Set(rules.flatMap((r) => (r.set ? [r.set] : [])))];
      return { id, line, fields, rule, names, table, groups, sets };
    },
    [objects, id],
  );

  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data || loaded.data.id !== id) return <p className="empty">Loading…</p>;
  const { line, fields, rule, names, table, groups, sets } = loaded.data;
  if (!rule && id !== NEW_PRICE_RULE) return <p className="empty">Price rule not found.</p>;
  if (rule?.locked) return <p className="empty">This rule uses fields that are hidden from you: ask your administrator.</p>;
  return <RuleForm key={id} line={line} fields={fields} groups={groups} sets={sets} saved={rule} names={names} table={table} />;
}

interface FormProps {
  line: ObjectDescribe;
  /** Поля для условий и колонок таблицы. */
  fields: FieldMeta[];
  /** Имена групп «лучшее из», которые уже есть. */
  groups: string[];
  /** Имена наборов, которые уже есть. */
  sets: string[];
  saved: PriceRule | null;
  names: NameMap;
  table: PriceRowsAnswer;
}

/** Описание строки квоты для редактора формулы: без цен, которые ставит сам расчёт. */
const insertable = (line: ObjectDescribe): ObjectDescribe => ({
  ...line,
  fields: line.fields.filter((f) => f.name !== 'unit_price' && f.name !== 'total_price'),
});

function RuleForm({ line, fields, groups, sets, saved: loadedRule, names: loadedNames, table }: FormProps) {
  const navigate = useNavigate();
  const [saved, setSaved] = useState(loadedRule);
  const [draft, setDraft] = useState<PriceRuleInput>(() => (loadedRule ? toDraft(loadedRule) : newPriceRule()));
  const [names, setNames] = useState(loadedNames);
  const [rows, setRows] = useState(table.rows);
  /** Имена записей в строках, что лежат на сервере. */
  const [stored, setStored] = useState(table);
  /** Значения других видов: переключение туда и обратно их не теряет. */
  const kept = useRef<Partial<Record<PriceValue['kind'], PriceValue>>>({});
  /** Номер недописанного условия: без него правило действовало бы шире, чем хотели. */
  const [unfinished, setUnfinished] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  /** Уход после сохранения или удаления не переспрашивает. */
  const leaving = useRef(false);
  const rowsChanged = draft.value.kind === 'table' && (saved?.value?.kind !== 'table' || rows !== stored.rows);
  const changed = isPriceRuleChanged(draft, saved ? toDraft(saved) : newPriceRule()) || rowsChanged || unfinished !== null;
  const field = error instanceof ApiError ? error.field : null;
  const several = error instanceof ApiError && error.errors.length > 0;

  useUnloadWarning(changed);
  const blocker = useBlocker(() => changed && !leaving.current);

  const patch = (change: Partial<PriceRuleInput>) => {
    setStatus('');
    setDraft((current) => ({ ...current, ...change }));
  };
  const chooseKind = (kind: PriceValue['kind']) => {
    kept.current[draft.value.kind] = draft.value;
    const fresh: Record<PriceValue['kind'], PriceValue> = {
      number: { kind: 'number', value: '' },
      formula: { kind: 'formula', expression: '' },
      table: newTable(),
    };
    patch({ value: kept.current[kind] ?? fresh[kind] });
  };
  const chooseKeys = (keys: string[]) => {
    if (draft.value.kind !== 'table') return;
    setRows(withKeys(rows, draft.value.keys, keys));
    patch({ value: { ...draft.value, keys } });
  };

  /** Правило к отправке. Нетронутые строки таблицы не уходят: их тем временем мог сменить кто-то ещё. */
  const body = (): PriceRuleInput => {
    if (unfinished !== null) throw new Error(`Condition ${unfinished} has no usable value: finish it or remove it.`);
    return {
      ...draft,
      label: draft.label.trim(),
      valid_from: draft.valid_from || null,
      valid_to: draft.valid_to || null,
      best_of: draft.best_of?.trim() || null,
      set: draft.set?.trim() || null,
      base: usesBase(draft.effect) ? draft.base : 'current',
      ...(rowsChanged ? { rows: sentRows(rows) } : {}),
    };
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
      const next = saved ? await api.replacePriceRule(saved.id, body()) : await api.createPriceRule(body());
      if (!saved) {
        leaving.current = true;
        navigate(`/price-rules/${next.id}`, { replace: true });
        return;
      }
      setSaved(next);
      setDraft(toDraft(next));
      if (next.value?.kind === 'table') {
        // Имена, набранные в ячейках, сервер заменил на Id.
        const table = await api.priceRows(next.id);
        setRows(table.rows);
        setStored(table);
      }
      setStatus('Saved');
    });

  const remove = () =>
    run(async () => {
      if (!saved) return;
      await api.deletePriceRule(saved.id);
      leaving.current = true;
      navigate('/price-rules');
    });

  const version = useMemo(() => ({ draft, rows, unfinished }), [draft, rows, unfinished]);
  const unit = EFFECTS.find((e) => e.value === draft.effect)?.label ?? '';
  const { value } = draft;

  return (
    <div className="page price-rule">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to="/price-rules">
            Price rules
          </Link>
          <h1>{saved ? saved.label : 'New price rule'}</h1>
        </div>
        {saved && !confirmingDelete && (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            Delete…
          </button>
        )}
        {confirmingDelete && (
          <>
            <span className="hint">Delete this rule? Quotes keep their prices until their lines are edited.</span>
            <button type="button" className="danger" disabled={busy} onClick={remove}>
              Delete
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              Cancel
            </button>
          </>
        )}
        <button type="button" className="primary" disabled={busy || !changed} onClick={save}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </header>
      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label="Unsaved changes">
          <span>The rule has unsaved changes.</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            Stay
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            Discard them
          </button>
        </div>
      )}
      {several ? (
        <ul className="field-error" role="alert">
          {(error as ApiError).errors.map((e, index) => (
            <li key={index}>{e.message}</li>
          ))}
        </ul>
      ) : (
        // Ошибку формулы показывает её редактор.
        <ErrorBanner error={field === 'formula' && value.kind === 'formula' ? null : error} />
      )}
      <p className="hint" role="status">
        {status}
      </p>

      {/* Набранное, пока правило сохраняется, пропало бы: ответ заменяет черновик. */}
      <fieldset className="plain-fieldset" disabled={busy} aria-label="Price rule">
        <section className="card fields">
          <div className="field">
            <label htmlFor="price-label">Name</label>
            <input
              id="price-label"
              type="text"
              maxLength={80}
              value={draft.label}
              aria-invalid={field === 'label'}
              onChange={(e) => patch({ label: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="price-from">First day</label>
            <input
              id="price-from"
              type="date"
              value={draft.valid_from ?? ''}
              aria-invalid={field === 'valid_from'}
              onChange={(e) => patch({ valid_from: e.target.value || null })}
            />
          </div>
          <div className="field">
            <label htmlFor="price-to">Last day</label>
            <input
              id="price-to"
              type="date"
              value={draft.valid_to ?? ''}
              aria-invalid={field === 'valid_to'}
              onChange={(e) => patch({ valid_to: e.target.value || null })}
            />
          </div>
          <div className="field">
            <label>
              <input type="checkbox" checked={draft.active} onChange={(e) => patch({ active: e.target.checked })} /> Active
            </label>
          </div>
        </section>

        <section className="card">
          <h2>Applies to quote lines when</h2>
          <ConditionsEditor
            id="price-condition"
            fields={fields}
            value={draft.condition.conditions.length > 0 ? draft.condition : null}
            names={names}
            onNames={(more) => setNames((current) => ({ ...current, ...more }))}
            operators={priceOperators}
            onChange={(condition, draftRow) => {
              setUnfinished(draftRow);
              patch({ condition: condition ?? { conditions: [] } });
            }}
            emptyHint="No conditions: applies to every line."
            unfinishedHint="Without conditions the rule applies to every line. A condition with a field needs a value."
          />
        </section>

        <section className="card">
          <h2>Price</h2>
          <div className="fields">
            <div className="field">
              <label htmlFor="price-effect">Effect</label>
              <select
                id="price-effect"
                value={draft.effect}
                onChange={(e) => patch({ effect: e.target.value as PriceRuleInput['effect'] })}
              >
                {EFFECTS.map((effect) => (
                  <option key={effect.value} value={effect.value}>
                    {effect.label}
                  </option>
                ))}
              </select>
            </div>
            {usesBase(draft.effect) && (
              <div className="field">
                <label htmlFor="price-base">Percent of</label>
                <select
                  id="price-base"
                  value={draft.base}
                  onChange={(e) => patch({ base: e.target.value as PriceRuleInput['base'] })}
                >
                  <option value="current">the price after the rules above</option>
                  <option value="list">the list price</option>
                </select>
              </div>
            )}
            <div className="field">
              <label htmlFor="price-kind">Value from</label>
              <select id="price-kind" value={value.kind} onChange={(e) => chooseKind(e.target.value as PriceValue['kind'])}>
                <option value="number">One number</option>
                <option value="table">A table</option>
                <option value="formula">A formula</option>
              </select>
            </div>
            {value.kind === 'number' && (
              <div className="field">
                <label htmlFor="price-value">{unit}</label>
                <input
                  id="price-value"
                  type="text"
                  inputMode="decimal"
                  value={value.value}
                  aria-invalid={field === 'value'}
                  onChange={(e) => patch({ value: { kind: 'number', value: e.target.value } })}
                />
              </div>
            )}
          </div>
          {value.kind === 'formula' && (
            <>
              <FormulaEditor
                object={insertable(line)}
                field={null}
                value={value.expression}
                error={field === 'formula' ? error : null}
                checked={null}
                failed={null}
                onChange={(expression) => patch({ value: { kind: 'formula', expression } })}
              />
              <p className="hint">The formula gives a number for each line. Where it gives nothing, the rule does not apply.</p>
            </>
          )}
          {value.kind === 'table' && (
            <TableSettings
              table={value}
              fields={fields}
              onChange={(change) => patch({ value: withTable(value, change) })}
              onKeys={chooseKeys}
            />
          )}
          {value.kind === 'table' && (
            <PriceRows
              fields={value.keys.map((key) => fields.find((f) => f.name === key))}
              known={fields}
              keys={value.keys}
              rows={rows}
              names={stored.names}
              byId={stored.by_id}
              fromLabel={`${MEASURES.find((m) => m.value === value.measure)?.label ?? ''} from`}
              valueLabel={unit}
              fileName={`${draft.label.trim() || 'price rule'}.csv`}
              disabled={busy}
              onChange={(next) => {
                setStatus('');
                setRows(next);
              }}
            />
          )}
        </section>

        <section className="card fields">
          <div className="field">
            <label htmlFor="price-group">Best of</label>
            <input
              id="price-group"
              type="text"
              list="price-groups"
              maxLength={80}
              value={draft.best_of ?? ''}
              aria-describedby="price-group-hint"
              onChange={(e) => patch({ best_of: e.target.value })}
            />
            <datalist id="price-groups">
              {groups.map((group) => (
                <option key={group} value={group} />
              ))}
            </datalist>
            <div className="hint" id="price-group-hint">
              Of the rules with the same name here only one applies: the one with the lowest price.
            </div>
          </div>
          <div className="field">
            <label>
              <input type="checkbox" checked={draft.last} onChange={(e) => patch({ last: e.target.checked })} /> Stop after this
              rule
            </label>
            <div className="hint">Where this rule applies, the rules below it do not.</div>
          </div>
          <div className="field">
            <label htmlFor="price-set">Set</label>
            <input
              id="price-set"
              type="text"
              list="price-sets"
              maxLength={80}
              value={draft.set ?? ''}
              aria-invalid={field === 'set'}
              aria-describedby="price-set-hint"
              onChange={(e) => patch({ set: e.target.value })}
            />
            <datalist id="price-sets">
              {sets.map((set) => (
                <option key={set} value={set} />
              ))}
            </datalist>
            <div className="hint" id="price-set-hint">
              A price procedure can apply the rules of one set in a step of its own.
            </div>
          </div>
        </section>
      </fieldset>

      <PriceTrial what="rule" version={version} run={(quotes) => api.tryPriceRule(saved?.id ?? null, body(), quotes)}>
        Shows the prices with this rule turned on, whatever its dates, next to the prices by the rules in force today.
        Nothing is saved, neither the rule nor the quotes.
      </PriceTrial>
    </div>
  );
}

interface TableProps {
  table: PriceTable;
  fields: FieldMeta[];
  onChange: (change: Partial<PriceTable>) => void;
  onKeys: (keys: string[]) => void;
}

/** Колонки таблицы и её порог. */
function TableSettings({ table, fields, onChange, onKeys }: TableProps) {
  const candidates = keyFields(fields);
  const free = candidates.filter((f) => !table.keys.includes(f.name));
  return (
    <>
      <div className="fields">
        {table.keys.map((key, index) => (
          <div className="field" key={key}>
            <label htmlFor={`price-key-${index}`}>Column {index + 1}</label>
            <span className="with-unit">
              <select
                id={`price-key-${index}`}
                value={key}
                onChange={(e) => onKeys(table.keys.map((k, i) => (i === index ? e.target.value : k)))}
              >
                {/* Путь длиннее, чем предлагает экран, — у правила, созданного через API. */}
                {!candidates.some((f) => f.name === key) && <option value={key}>{key}</option>}
                {candidates
                  .filter((f) => f.name === key || !table.keys.includes(f.name))
                  .map((f) => (
                    <option key={f.name} value={f.name}>
                      {f.label}
                    </option>
                  ))}
              </select>
              <button
                type="button"
                aria-label={`Remove column ${index + 1}`}
                onClick={() => onKeys(table.keys.filter((_, i) => i !== index))}
              >
                ×
              </button>
            </span>
          </div>
        ))}
        {table.keys.length < MAX_KEYS && (
          <div className="field">
            <label htmlFor="price-key-new">Add a column</label>
            <select id="price-key-new" value="" onChange={(e) => onKeys([...table.keys, e.target.value])}>
              <option value="" disabled>
                — Field —
              </option>
              {free.map((f) => (
                <option key={f.name} value={f.name}>
                  {f.label}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      <div className="fields">
        <div className="field">
          <label htmlFor="price-measure">Tiers by</label>
          <select
            id="price-measure"
            value={table.measure}
            onChange={(e) => onChange({ measure: e.target.value as PriceTable['measure'] })}
          >
            {MEASURES.map((measure) => (
              <option key={measure.value} value={measure.value}>
                {measure.label}
              </option>
            ))}
          </select>
        </div>
        {table.measure !== 'months' && (
          <div className="field">
            <label htmlFor="price-scope">Counted</label>
            <select
              id="price-scope"
              value={table.scope}
              onChange={(e) => onChange({ scope: e.target.value as PriceTable['scope'] })}
            >
              {SCOPES.map((scope) => (
                <option key={scope.value} value={scope.value}>
                  {scope.label}
                </option>
              ))}
            </select>
          </div>
        )}
        {table.measure === 'quantity' && (
          <div className="field">
            <label htmlFor="price-tiers">The reached tier</label>
            <select
              id="price-tiers"
              value={table.tiers}
              onChange={(e) => onChange({ tiers: e.target.value as PriceTable['tiers'] })}
            >
              <option value="whole">applies to every unit</option>
              <option value="steps">applies to the units above it</option>
            </select>
          </div>
        )}
      </div>
    </>
  );
}
