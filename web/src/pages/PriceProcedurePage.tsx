import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams, useSearchParams } from 'react-router-dom';

import {
  api,
  ApiError,
  type FieldMeta,
  type NameMap,
  type PriceProcedure,
  type PriceSource,
  type ProcedureStep,
  type ProcedureStepKind,
} from '../api';
import { useObjects } from '../App';
import { ConditionsEditor } from '../components/ConditionsEditor';
import { ErrorBanner } from '../components/ErrorBanner';
import { PriceTrial } from '../components/PriceTrial';
import { useAsync, useUnloadWarning } from '../hooks';
import { availableListFields } from '../lib/fields';
import { filterRecordIds } from '../lib/filters';
import { t } from '../lib/i18n';
import {
  MAX_STEPS,
  NEW_PRICE_PROCEDURE,
  SOURCES,
  STEP_KINDS,
  copyOf,
  describeStep,
  procedureInput,
  procedureKey,
  stepDraft,
  toProcedureDraft,
  withKind,
  withSource,
  type ProcedureDraft,
  type StepDraft,
} from '../lib/priceProcedures';
import { LINE_OBJECT, QUOTE_OBJECT, moved, priceFields, priceOperators, pricedObjects } from '../lib/priceRules';
import { relatedFields } from '../lib/relatedFields';

/** Цена, которую ставит сам расчёт: выбрать по ней процедуру нельзя. */
const OUTCOME = new Set(['total', 'opportunity_id.amount']);

/** Процедура расчёта: каким квотам, какие шаги и примерка. */
export function PriceProcedurePage() {
  const { id = NEW_PRICE_PROCEDURE } = useParams();
  const [search] = useSearchParams();
  const from = search.get('from');
  const { objects } = useObjects();
  const loaded = useAsync(
    async (signal) => {
      const [line, quote, procedures, rules] = await Promise.all([
        api.describe(LINE_OBJECT, signal),
        api.describe(QUOTE_OBJECT, signal),
        api.listPriceProcedures(signal),
        api.listPriceRules(signal),
      ]);
      const others = pricedObjects(line, quote, objects).filter((name) => name !== QUOTE_OBJECT);
      const describes = [quote, ...(await Promise.all(others.map((name) => api.describe(name, signal))))];
      const lineFields = priceFields(line, objects, describes);
      const quoteFields = [...availableListFields(quote), ...relatedFields(quote, objects, describes)].filter(
        (f) => !OUTCOME.has(f.name),
      );
      const isNew = id === NEW_PRICE_PROCEDURE;
      const source =
        procedures.find((p) => p.id === (isNew ? from : id)) ?? (isNew ? procedures.find((p) => p.standard) : undefined) ?? null;
      const ids = [
        ...(source?.condition ? filterRecordIds(source.condition, quoteFields) : []),
        ...(source?.steps ?? []).flatMap((s) => (s.condition ? filterRecordIds(s.condition, lineFields) : [])),
      ];
      const names = ids.length > 0 ? await api.names([...new Set(ids)], signal) : {};
      const sets = [...new Set(rules.flatMap((r) => (r.set ? [r.set] : [])))];
      return { key: `${id} ${from}`, isNew, source, lineFields, quoteFields, names, sets };
    },
    [objects, id, from],
  );

  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data || loaded.data.key !== `${id} ${from}`) return <p className="empty">{t('Loading…')}</p>;
  const { source, isNew, key, ...rest } = loaded.data;
  if (!source) return <p className="empty">{t('Price procedure not found.')}</p>;
  if (source.locked) return <p className="empty">{t('This procedure uses fields that are hidden from you: ask your administrator.')}</p>;
  return <ProcedureForm key={key} loaded={isNew ? null : source} draft={isNew ? copyOf(source) : toProcedureDraft(source)} {...rest} />;
}

interface FormProps {
  /** `null` — новая. */
  loaded: PriceProcedure | null;
  draft: ProcedureDraft;
  lineFields: FieldMeta[];
  quoteFields: FieldMeta[];
  names: NameMap;
  sets: string[];
}

function ProcedureForm({ loaded, draft: initial, lineFields, quoteFields, names: loadedNames, sets }: FormProps) {
  const navigate = useNavigate();
  const [saved, setSaved] = useState(loaded ? procedureKey(initial) : null);
  const [draft, setDraft] = useState(initial);
  const [title, setTitle] = useState(loaded?.label ?? null);
  const [names, setNames] = useState(loadedNames);
  /** Недописанные условия: ключ шага (или `quote`) → номер условия. */
  const [unfinished, setUnfinished] = useState<Record<string, number | null>>({});
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  const [untouched] = useState(() => procedureKey(initial));
  const nextKey = useRef(initial.steps.length);
  /** Куда перейти фокусу после удаления шага: его кнопки больше нет. */
  const nextFocus = useRef<string | null>(null);
  useEffect(() => {
    if (nextFocus.current === null) return;
    document.getElementById(nextFocus.current)?.focus();
    nextFocus.current = null;
  }, [draft.steps]);
  const leaving = useRef(false);
  const standard = loaded?.standard === true;
  const pending = Object.values(unfinished).some((n) => n !== null);
  const changed = !standard && (procedureKey(draft) !== saved || pending);
  // Копию, в которой ничего не правили, терять не жалко.
  const edited = changed && (saved !== null || pending || procedureKey(draft) !== untouched);
  const field = error instanceof ApiError ? error.field : null;

  useUnloadWarning(edited);
  const blocker = useBlocker(() => edited && !leaving.current);

  const patch = (change: Partial<ProcedureDraft>) => {
    setStatus('');
    setDraft((current) => ({ ...current, ...change }));
  };
  const patchStep = (key: number, change: (item: StepDraft) => StepDraft) => {
    setStatus('');
    setDraft((current) => ({ ...current, steps: current.steps.map((item) => (item.key === key ? change(item) : item)) }));
  };
  const drop = (key: number) => {
    setUnfinished((current) => ({ ...current, [key]: null }));
    const at = draft.steps.findIndex((item) => item.key === key);
    const neighbour = draft.steps[at + 1] ?? draft.steps[at - 1];
    nextFocus.current = neighbour ? `step-${neighbour.key}-remove` : null;
    patch({ steps: draft.steps.filter((item) => item.key !== key) });
  };
  const add = () => {
    const step = stepDraft(nextKey.current, { kind: 'rules' });
    nextKey.current += 1;
    // После скидки квоты цену больше не меняют: новый шаг встаёт перед ней, а без неё — перед изменением подписки и сроком.
    const end = draft.steps.findIndex((item) => ['quote_discount', 'amendment', 'term'].includes(item.step.kind));
    const at = end === -1 ? draft.steps.length : end;
    patch({ steps: [...draft.steps.slice(0, at), step, ...draft.steps.slice(at)] });
  };

  const body = () => {
    if (unfinished.quote != null) throw new Error(t('Condition {number} on the quote has no usable value: finish it or remove it.', { number: unfinished.quote }));
    draft.steps.forEach((item, index) => {
      const row = unfinished[item.key];
      if (item.conditional && row != null) {
        throw new Error(t('Condition {number} of step {step} has no usable value: finish it or remove it.', { number: row, step: index + 1 }));
      }
    });
    return procedureInput(draft);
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
        const next = await api.createPriceProcedure(body());
        leaving.current = true;
        navigate(`/price-procedures/${next.id}`, { replace: true });
        return;
      }
      const next = await api.replacePriceProcedure(loaded.id, body());
      setSaved(procedureKey(draft));
      setTitle(next.label);
      setStatus(t('Saved'));
    });
  const remove = () =>
    run(async () => {
      if (!loaded) return;
      await api.deletePriceProcedure(loaded.id);
      leaving.current = true;
      navigate('/price-procedures');
    });

  const version = useMemo(() => ({ draft, unfinished }), [draft, unfinished]);

  return (
    <div className="page price-rule price-procedure">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to="/price-procedures">
            {t('Price procedures')}
          </Link>
          <h1>{title ?? t('New price procedure')}</h1>
        </div>
        {loaded && !confirmingDelete && (
          <Link className="button" to={`/price-procedures/new?from=${loaded.id}`}>
            {t('Copy')}
          </Link>
        )}
        {loaded && !standard && !confirmingDelete && (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            {t('Delete…')}
          </button>
        )}
        {confirmingDelete && (
          <>
            <span className="hint">{t('Delete this procedure? Quotes keep their prices until their lines are edited.')}</span>
            <button type="button" className="danger" disabled={busy} onClick={remove}>
              {t('Delete')}
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              {t('Cancel')}
            </button>
          </>
        )}
        {!standard && (
          <button type="button" className="primary" disabled={busy || !changed} onClick={save}>
            {busy ? t('Saving…') : t('Save')}
          </button>
        )}
      </header>
      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label={t('Unsaved changes')}>
          <span>{t('The procedure has unsaved changes.')}</span>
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
        {status || (standard ? t('The standard procedure cannot be changed: copy it and change the copy.') : '')}
      </p>

      {standard ? (
        <section className="card">
          <h2>{t('Steps')}</h2>
          <ol className="procedure-steps">
            {draft.steps.map((item) => (
              <li key={item.key}>{describeStep(item.step)}</li>
            ))}
          </ol>
        </section>
      ) : (
        <fieldset className="plain-fieldset" disabled={busy} aria-label={t('Price procedure')}>
          <section className="card fields">
            <div className="field">
              <label htmlFor="procedure-label">{t('Name')}</label>
              <input
                id="procedure-label"
                type="text"
                maxLength={80}
                value={draft.label}
                aria-invalid={field === 'label'}
                onChange={(e) => patch({ label: e.target.value })}
              />
            </div>
            <div className="field">
              <label>
                <input type="checkbox" checked={draft.active} onChange={(e) => patch({ active: e.target.checked })} />{' '}
                {t('Active')}
              </label>
            </div>
          </section>
          <section className="card">
            <h2>{t('Used by quotes when')}</h2>
            <ConditionsEditor
              id="procedure-condition"
              fields={quoteFields}
              value={draft.condition.conditions.length > 0 ? draft.condition : null}
              names={names}
              onNames={(more) => setNames((current) => ({ ...current, ...more }))}
              operators={priceOperators}
              onChange={(condition, row) => {
                setUnfinished((current) => ({ ...current, quote: row }));
                patch({ condition: condition ?? { conditions: [] } });
              }}
              emptyHint={t('No conditions: used by every quote, and the procedures below it by none.')}
              unfinishedHint={t('Without conditions every quote uses the procedure. A condition with a field needs a value.')}
            />
          </section>
          {draft.steps.map((item, index) => (
            <StepCard
              key={item.key}
              item={item}
              index={index}
              count={draft.steps.length}
              fields={lineFields}
              names={names}
              sets={sets}
              onNames={(more) => setNames((current) => ({ ...current, ...more }))}
              onChange={(change) => patchStep(item.key, change)}
              onUnfinished={(row) => setUnfinished((current) => ({ ...current, [item.key]: row }))}
              onMove={(delta) => patch({ steps: moved(draft.steps, index, delta) })}
              onRemove={() => drop(item.key)}
            />
          ))}
          <div className="form-actions">
            <button type="button" disabled={draft.steps.length >= MAX_STEPS} onClick={add}>
              {t('Add a step')}
            </button>
          </div>
        </fieldset>
      )}

      {!standard && (
        <PriceTrial what="procedure" version={version} run={async (quotes) => api.tryPriceProcedure(loaded?.id ?? null, body(), quotes)}>
          {t('Shows the prices with this procedure turned on next to the prices of today. A quote that meets the conditions of a procedure higher in the list keeps using that one. Nothing is saved, neither the procedure nor the quotes.')}
        </PriceTrial>
      )}
    </div>
  );
}

interface StepProps {
  item: StepDraft;
  index: number;
  count: number;
  fields: FieldMeta[];
  names: NameMap;
  sets: string[];
  onNames: (names: NameMap) => void;
  onChange: (change: (item: StepDraft) => StepDraft) => void;
  onUnfinished: (row: number | null) => void;
  onMove: (delta: number) => void;
  onRemove: () => void;
}

function StepCard({ item, index, count, fields, names, sets, onNames, onChange, onUnfinished, onMove, onRemove }: StepProps) {
  const { step, conditional, key } = item;
  const id = `step-${key}`;
  const patch = (change: Partial<ProcedureStep>) => onChange((old) => ({ ...old, step: { ...old.step, ...change } }));
  const from = step.from ?? [];
  // Исходная цена нужна каждой строке: первый шаг — всегда она и без условия.
  const first = index === 0;
  return (
    <section className="card" aria-label={t('Step {number}', { number: index + 1 })}>
      <div className="step-header">
        <h2>{t('Step {number}', { number: index + 1 })}</h2>
        <div className="form-actions">
          <button type="button" aria-label={t('Move step {number} up', { number: index + 1 })} aria-disabled={first} onClick={() => !first && onMove(-1)}>
            ↑
          </button>
          <button type="button" aria-label={t('Move step {number} down', { number: index + 1 })} aria-disabled={index === count - 1} onClick={() => index < count - 1 && onMove(1)}>
            ↓
          </button>
          <button type="button" id={`${id}-remove`} aria-label={t('Remove step {number}', { number: index + 1 })} disabled={count === 1} onClick={onRemove}>
            {t('Remove')}
          </button>
        </div>
      </div>
      <div className="fields">
        <div className="field">
          <label htmlFor={`${id}-kind`}>{t('What it does')}</label>
          <select
            id={`${id}-kind`}
            value={step.kind}
            onChange={(e) => onChange((old) => ({ ...old, step: withKind(old.step, e.target.value as ProcedureStepKind) }))}
          >
            {STEP_KINDS.map((kind) => (
              <option key={kind.value} value={kind.value}>
                {kind.label}
              </option>
            ))}
          </select>
        </div>
        {step.kind === 'price' &&
          [...from, ''].slice(0, SOURCES.length).map((source, at) => (
            <div className="field" key={at}>
              <label htmlFor={`${id}-from-${at}`}>{at === 0 ? t('From', {}, 'source') : t('If there is none, from')}</label>
              <select
                id={`${id}-from-${at}`}
                value={source}
                onChange={(e) => patch({ from: withSource(from, at, e.target.value as PriceSource | '') })}
              >
                {(at > 0 || from.length > 1 || source === '') && <option value="">—</option>}
                {SOURCES.filter((s) => s.value === source || !from.includes(s.value)).map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>
          ))}
        {step.kind === 'rules' && (
          <div className="field">
            <label htmlFor={`${id}-set`}>{t('Set', {}, 'rule set')}</label>
            <input
              id={`${id}-set`}
              type="text"
              list={`${id}-sets`}
              maxLength={80}
              value={step.set ?? ''}
              onChange={(e) => patch({ set: e.target.value })}
            />
            <datalist id={`${id}-sets`}>
              {sets.map((set) => (
                <option key={set} value={set} />
              ))}
            </datalist>
            <div className="hint">{t('Empty: all rules that no other step of this procedure takes.')}</div>
          </div>
        )}
        {step.kind === 'amendment' && (
          <div className="field">
            <label htmlFor={`${id}-mode`}>{t('When units are added')}</label>
            <select id={`${id}-mode`} value={step.mode ?? 'replace'} onChange={(e) => patch({ mode: e.target.value as 'replace' | 'added_only' })}>
              <option value="replace">{t('all units get the new price')}</option>
              <option value="added_only">{t('only the added units get the new price')}</option>
            </select>
          </div>
        )}
        {step.kind === 'term' && (
          <div className="field">
            <label>
              <input
                type="checkbox"
                checked={step.whole_periods ?? false}
                onChange={(e) => patch({ whole_periods: e.target.checked })}
              />{' '}
              {t('Charge a part of a period as a whole one')}
            </label>
          </div>
        )}
        {(!first || conditional) && (
          <div className="field">
            <label>
              <input
                type="checkbox"
                checked={conditional}
                onChange={(e) => {
                  if (!e.target.checked) onUnfinished(null);
                  onChange((old) => {
                    const { condition: _, ...step } = old.step;
                    return { ...old, step, conditional: e.target.checked };
                  });
                }}
              />{' '}
              {t('Only for some lines')}
            </label>
          </div>
        )}
      </div>
      {conditional && (
        <ConditionsEditor
          id={`${id}-condition`}
          fields={fields}
          value={step.condition ?? null}
          names={names}
          onNames={onNames}
          operators={priceOperators}
          onChange={(condition, row) => {
            onUnfinished(row);
            onChange((old) => {
              const { condition: _, ...step } = old.step;
              return { ...old, step: condition ? { ...step, condition } : step };
            });
          }}
          emptyHint={t('No conditions yet.')}
          unfinishedHint={t('A condition with a field needs a value.')}
        />
      )}
    </section>
  );
}
