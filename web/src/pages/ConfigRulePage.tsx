import { useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom';

import {
  api,
  ApiError,
  type ConfigAction,
  type ConfigRowsAnswer,
  type ConfigRule,
  type ConfigRuleInput,
  type FieldMeta,
  type NameMap,
  type ObjectDescribe,
  type PriceRow,
} from '../api';
import { useObjects } from '../App';
import { ConditionsEditor } from '../components/ConditionsEditor';
import { ConfigActionEditor } from '../components/ConfigActionEditor';
import { CountsEditor } from '../components/CountsEditor';
import { ErrorBanner } from '../components/ErrorBanner';
import { KeyColumns } from '../components/KeyColumns';
import { PriceRows } from '../components/PriceRows';
import { useAsync, useUnloadWarning } from '../hooks';
import {
  NEW_CONFIG_RULE,
  isConfigRuleChanged,
  lineFields,
  newConfigRule,
  quoteFields,
  ruleNames,
  ruleRecordIds,
  tableKeys,
  toConfigDraft,
  toConfigRows,
  toTableRows,
  type RuleTables,
  sentAction,
  tableOf,
  withActionTable,
  withScope,
  withTableKeys,
} from '../lib/configRules';
import { t } from '../lib/i18n';
import { LINE_OBJECT, QUOTE_OBJECT, isBlankRow, priceOperators, pricedObjects, sentCounts } from '../lib/priceRules';

const NO_TABLE: PriceRow[] = [];
const NO_ROWS: ConfigRowsAnswer = { rows: [], names: {}, by_id: [] };

/** Правило состава: о чём оно, когда действует и что делает (docs/config-rules.md). */
export function ConfigRulePage() {
  const { id = NEW_CONFIG_RULE } = useParams();
  const { objects } = useObjects();
  const loaded = useAsync(
    async (signal) => {
      const [line, quote, rules] = await Promise.all([
        api.describe(LINE_OBJECT, signal),
        api.describe(QUOTE_OBJECT, signal),
        id === NEW_CONFIG_RULE ? [] : api.listConfigRules(signal),
      ]);
      const others = pricedObjects(line, quote, objects).filter((name) => name !== QUOTE_OBJECT);
      const describes = [quote, ...(await Promise.all(others.map((name) => api.describe(name, signal))))];
      const fields = { line: lineFields(line, objects, describes), quote: quoteFields(quote, objects, describes) };
      const rule = rules.find((r) => r.id === id) ?? null;
      const [names, table] = await Promise.all([
        rule ? api.names(ruleRecordIds(rule, fields[rule.scope], fields.line), signal) : {},
        rule && tableKeys(rule.action) ? api.configRows(rule.id, signal) : NO_ROWS,
      ]);
      return { id, line, fields, rule, names: rule ? { ...ruleNames(rule), ...names } : names, table };
    },
    [objects, id],
  );

  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data || loaded.data.id !== id) return <p className="empty">{t('Loading…')}</p>;
  const { line, fields, rule, names, table } = loaded.data;
  if (!rule && id !== NEW_CONFIG_RULE) return <p className="empty">{t('Configuration rule not found.')}</p>;
  return <RuleForm key={id} line={line} fields={fields} saved={rule} names={names} table={table} />;
}

interface FormProps {
  line: ObjectDescribe;
  fields: Record<ConfigRuleInput['scope'], FieldMeta[]>;
  saved: ConfigRule | null;
  names: NameMap;
  table: ConfigRowsAnswer;
}

/** Описание строки квоты для формулы: без того, что ставит расчёт, и без итогов самих правил. */
const insertable = (line: ObjectDescribe): ObjectDescribe => ({
  ...line,
  fields: line.fields.filter((f) => !['unit_price', 'total_price', 'rule_error', 'problem_count'].includes(f.name)),
});

function RuleForm({ line, fields, saved: loadedRule, names: loadedNames, table }: FormProps) {
  const navigate = useNavigate();
  const [saved, setSaved] = useState(loadedRule);
  const [draft, setDraft] = useState<ConfigRuleInput>(() => (loadedRule ? toConfigDraft(loadedRule) : newConfigRule()));
  const [names, setNames] = useState(loadedNames);
  /** Таблица, какой она лежит на сервере, и действие, которому она принадлежит. */
  const [stored, setStored] = useState(() => ({ ...table, rows: toTableRows(table.rows), of: loadedRule ? tableOf(loadedRule.action) : null }));
  /** Таблицы действий: переключение туда и обратно их не теряет. */
  const [tables, setTables] = useState<RuleTables>(() => (loadedRule ? withActionTable({}, loadedRule.action, stored.rows) : {}));
  /** Недописанные условия по местам: без них правило действовало бы шире, чем хотели. */
  const [unfinished, setUnfinished] = useState({ condition: false, counts: false, action: false });
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  /** Уход после сохранения или удаления не переспрашивает. */
  const leaving = useRef(false);
  const keys = tableKeys(draft.action);
  const open = unfinished.condition || unfinished.counts || unfinished.action;
  const kind = tableOf(draft.action);
  const rows = (kind && tables[kind]?.rows) ?? NO_TABLE;
  const rowsChanged = kind !== null && (kind !== stored.of || rows !== stored.rows);
  const changed = isConfigRuleChanged(draft, saved ? toConfigDraft(saved) : newConfigRule()) || (rowsChanged && (rows.length > 0 || kind === stored.of)) || open;
  const field = error instanceof ApiError ? error.field : null;
  const several = error instanceof ApiError && error.errors.length > 0;
  const inFormula = field === 'formula' && draft.action.kind === 'set' && draft.action.value.kind === 'formula';

  useUnloadWarning(changed);
  const blocker = useBlocker(() => changed && !leaving.current);

  const patch = (change: Partial<ConfigRuleInput>) => {
    setStatus('');
    setDraft((current) => ({ ...current, ...change }));
  };
  const addNames = (more: NameMap) => setNames((current) => ({ ...current, ...more }));
  const setRows = (next: PriceRow[]) => setTables((current) => withActionTable(current, draft.action, next));
  /** `row` — недописано ли условие суммы; не названо — как было. */
  const chooseAction = (action: ConfigAction, row?: boolean) => {
    setTables((current) => withActionTable(current, action));
    if (row !== undefined) setUnfinished((current) => ({ ...current, action: row }));
    patch({ action });
  };

  /** Правило к отправке. Нетронутые строки таблицы не уходят: их тем временем мог сменить кто-то ещё. */
  const body = (sent: PriceRow[]): ConfigRuleInput => {
    if (open) throw new Error(t('One of the conditions has no usable value: finish it or remove it.'));
    return {
      ...draft,
      label: draft.label.trim(),
      valid_from: draft.valid_from || null,
      valid_to: draft.valid_to || null,
      message: draft.message?.trim() || null,
      counts: sentCounts(draft.counts),
      action: sentAction(draft.action, fields.line),
      ...(rowsChanged ? { rows: toConfigRows(sent, draft.action.kind === 'set') } : {}),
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
      // Незаполненные строки уходят и с экрана: сервер называет строку по её номеру.
      const kept = rows.some(isBlankRow) ? rows.filter((row) => !isBlankRow(row)) : rows;
      if (kept !== rows) setRows(kept);
      const next = saved ? await api.replaceConfigRule(saved.id, body(kept)) : await api.createConfigRule(body(kept));
      if (!saved) {
        leaving.current = true;
        navigate(`/config-rules/${next.id}`, { replace: true });
        return;
      }
      // Правило уже сохранено, даже если перечитать его таблицу не удастся.
      const of = tableOf(next.action);
      setSaved(next);
      setDraft(toConfigDraft(next));
      setStored((current) => ({ ...current, rows: kept, of }));
      if (of !== null) {
        // Имена, набранные в ячейках, сервер заменил на Id.
        const table = await api.configRows(next.id);
        const fresh = { ...table, rows: toTableRows(table.rows), of };
        setStored(fresh);
        setTables((current) => withActionTable(current, next.action, fresh.rows));
      }
      setStatus(t('Saved'));
    });

  const remove = () =>
    run(async () => {
      if (!saved) return;
      await api.deleteConfigRule(saved.id);
      leaving.current = true;
      navigate('/config-rules');
    });

  const own = fields[draft.scope];
  const target = draft.action.kind === 'set' ? draft.action.field : null;
  const targetField = fields.line.find((f) => f.name === target);

  return (
    <div className="page price-rule">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to="/config-rules">
            {t('Configuration rules')}
          </Link>
          <h1>{saved ? saved.label : t('New configuration rule')}</h1>
        </div>
        {saved && !confirmingDelete && (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            {t('Delete…')}
          </button>
        )}
        {confirmingDelete && (
          <>
            <span className="hint">{t('Delete this rule? The lines it has added stay in their quotes.')}</span>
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
          <span>{t('The rule has unsaved changes.')}</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            {t('Stay')}
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            {t('Discard them')}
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
        <ErrorBanner error={inFormula ? null : error} />
      )}
      <p className="hint" role="status">
        {status}
      </p>

      {/* Набранное, пока правило сохраняется, пропало бы: ответ заменяет черновик. */}
      <fieldset className="plain-fieldset" disabled={busy} aria-label={t('Configuration rule')}>
        <section className="card fields">
          <div className="field">
            <label htmlFor="config-label">{t('Name')}</label>
            <input id="config-label" type="text" maxLength={80} value={draft.label} aria-invalid={field === 'label'} onChange={(e) => patch({ label: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="config-scope">{t('Looks at')}</label>
            <select
              id="config-scope"
              value={draft.scope}
              onChange={(e) => {
                setUnfinished({ condition: false, counts: false, action: false });
                patch(withScope(draft, e.target.value as ConfigRuleInput['scope']));
              }}
            >
              <option value="line">{t('each line of the quote')}</option>
              <option value="quote">{t('the quote as a whole')}</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="config-from">{t('First day')}</label>
            <input id="config-from" type="date" value={draft.valid_from ?? ''} aria-invalid={field === 'valid_from'} onChange={(e) => patch({ valid_from: e.target.value || null })} />
          </div>
          <div className="field">
            <label htmlFor="config-to">{t('Last day')}</label>
            <input id="config-to" type="date" value={draft.valid_to ?? ''} aria-invalid={field === 'valid_to'} onChange={(e) => patch({ valid_to: e.target.value || null })} />
          </div>
          <div className="field">
            <label>
              <input type="checkbox" checked={draft.active} onChange={(e) => patch({ active: e.target.checked })} /> {t('Active')}
            </label>
          </div>
        </section>

        <section className="card">
          <h2>{draft.scope === 'line' ? t('Applies to quote lines when') : t('Applies to the quote when')}</h2>
          <ConditionsEditor
            key={draft.scope}
            id="config-condition"
            fields={own}
            value={draft.condition.conditions.length > 0 ? draft.condition : null}
            names={names}
            onNames={addNames}
            operators={priceOperators}
            onChange={(condition, row) => {
              setUnfinished((current) => ({ ...current, condition: row !== null }));
              patch({ condition: condition ?? { conditions: [] } });
            }}
            emptyHint={draft.scope === 'line' ? t('No conditions: applies to every line.') : t('No conditions: applies to every quote.')}
            unfinishedHint={t('Without conditions the rule always applies. A condition with a field needs a value.')}
          />
          <CountsEditor
            key={`counts-${draft.scope}`}
            id="config-counts"
            fields={fields.line}
            ownFields={own}
            places={draft.scope === 'line'}
            value={draft.counts}
            names={names}
            onNames={addNames}
            onChange={(counts, row) => {
              setUnfinished((current) => ({ ...current, counts: row }));
              patch({ counts });
            }}
          />
        </section>

        <section className="card">
          <h2>{t('Then')}</h2>
          <ConfigActionEditor
            scope={draft.scope}
            action={draft.action}
            line={insertable(line)}
            fields={fields.line}
            names={names}
            invalid={field}
            formulaError={inFormula ? error : null}
            onNames={addNames}
            onChange={chooseAction}
          />
          {keys !== null && (
            <>
              <div className="fields">
                <KeyColumns
                  fields={fields.line}
                  keys={keys}
                  onChange={(next) => chooseAction(withTableKeys(draft.action, next))}
                />
              </div>
              <PriceRows
                fields={keys.map((key) => fields.line.find((f) => f.name === key))}
                known={fields.line}
                keys={keys}
                rows={rows}
                names={stored.names}
                byId={stored.by_id}
                fromLabel={null}
                valueLabel={target === null ? null : (targetField?.label ?? target)}
                valueField={targetField}
                hint={target === null ? t('Only these combinations can be sold.') : t('The row with the most matching cells wins.')}
                fileName={`${draft.label.trim() || t('configuration rule')}.csv`}
                disabled={busy}
                onChange={(next) => {
                  setStatus('');
                  setRows(next);
                }}
              />
            </>
          )}
          <div className="field wide">
            <label htmlFor="config-message">{t('Message')}</label>
            <input
              id="config-message"
              type="text"
              maxLength={255}
              value={draft.message ?? ''}
              aria-invalid={field === 'message'}
              aria-describedby="config-message-hint"
              onChange={(e) => patch({ message: e.target.value })}
            />
            <div className="hint" id="config-message-hint">
              {draft.action.kind === 'message' ? t('Everyone who sees the lines of the quote sees it.') : t('Shown instead of the usual text. Everyone who sees the lines of the quote sees it.')}
            </div>
          </div>
        </section>
      </fieldset>
    </div>
  );
}
