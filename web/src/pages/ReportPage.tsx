import { useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom';

import {
  api,
  ApiError,
  type FieldMeta,
  type NameMap,
  type Report,
  type ReportDefinition,
  type ReportGroup,
  type ReportGrouping,
  type ReportInput,
  type ReportMeasure,
  type ReportResult,
  type ReportSeries,
} from '../api';
import { useObjects } from '../App';
import { ConditionsEditor } from '../components/ConditionsEditor';
import { ErrorBanner } from '../components/ErrorBanner';
import { ReportChart } from '../components/ReportChart';
import { CurrencySelect, MissingRates, inCurrency, useAskedCurrency } from '../components/ReportCurrency';
import { useAsync, useDebounced, useUnloadWarning } from '../hooks';
import { isAdminObject } from '../lib/access';
import { filterRecordIds } from '../lib/filters';
import { t } from '../lib/i18n';
import { loadReportFields } from '../lib/reportFields';
import {
  CHARTS,
  MAX_GROUPS,
  MAX_SLICES,
  NEW_REPORT,
  ORDERS,
  PERIODS,
  REPORTS_PATH,
  canCompare,
  canPlan,
  canSplit,
  describeReport,
  formatTotal,
  functionsOf,
  groupFields,
  groupingBy,
  groupingLabel,
  isDate,
  isEmptyResult,
  measureFields,
  measureLabel,
  missingPart,
  newReport,
  normalized,
  planCurrency,
  planDigits,
  recordsFilter,
  recordsPath,
  reportKey,
  reportView,
  shareOf,
  totalDigits,
  type Digits,
  withChart,
} from '../lib/reports';

const unfinishedText = (row: number) => t('Condition {row} has no usable value: finish it or remove it.', { row });
const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Что набрано к смене объекта: поля у нового объекта другие, а имя остаётся. */
interface Chosen {
  /** Отчёт, у которого сменили объект. */
  id: string;
  object: string;
  label: string;
  shared: boolean;
  /** Набранное по объектам: возврат к прежнему объекту его возвращает. */
  drafts: Record<string, Draft>;
}

interface Draft {
  definition: ReportDefinition;
  /** Названия записей в условиях. */
  names: NameMap;
  /** Есть ли в нём что терять. */
  changed: boolean;
}

/** Отчёт: график, таблица чисел под ним и настройка. */
export function ReportPage() {
  const { id = NEW_REPORT } = useParams();
  const { objects } = useObjects();
  const isNew = id === NEW_REPORT;
  const { data, error, setData } = useAsync((signal) => (isNew ? Promise.resolve(null) : api.report(id, signal)), [id]);
  const [choice, setChoice] = useState<Chosen | null>(null);
  // Страница одна на все отчёты: до ответа в `data` лежит прежний.
  const saved = !isNew && data?.id === id ? data : null;
  const chosen = choice?.id === id ? choice : null;
  // Ушли к другому отчёту — от набранного здесь отказались: вернувшись, его не увидят.
  if (choice && !chosen) setChoice(null);

  if (error) return <ErrorBanner error={error} />;
  if (!isNew && !saved) return <p className="empty">{t('Loading…')}</p>;
  if (saved && !saved.definition) return <ClosedReport key={id} report={saved} />;
  const object = chosen?.object ?? saved?.object ?? (objects.find((o) => !isAdminObject(o.name)) ?? objects[0])?.name;
  if (!object) return <p className="empty">{t('You do not have access to any records yet.')}</p>;
  return (
    // Другой отчёт или другой объект — другие поля и другое состояние формы.
    <ReportFields key={`${id} ${object}`} object={object} saved={saved} chosen={chosen} onObject={(next) => setChoice({ id, ...next })} onSaved={(report) => {
        // Сохранено одно из набранного: прежнее о других объектах больше не нужно.
        setChoice(null);
        setData(report);
      }}
    />
  );
}

/** Отчёт на данных, которых пользователь больше не видит: свой можно хотя бы удалить. */
function ClosedReport({ report }: { report: Report }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const remove = async () => {
    setBusy(true);
    try {
      await api.deleteReport(report.id);
      navigate(REPORTS_PATH);
    } catch (e) {
      setError(asError(e));
      setBusy(false);
    }
  };
  return (
    <div className="page report-page">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={REPORTS_PATH}>
            {t('Reports')}
          </Link>
          <h1>{report.label}</h1>
        </div>
        {report.editable && (
          <button type="button" className="danger" disabled={busy} onClick={remove}>
            {t('Delete this report')}
          </button>
        )}
      </header>
      <ErrorBanner error={error} />
      <p className="empty">{t('“{name}” uses data you do not have access to. Ask an administrator.', { name: report.label })}</p>
    </div>
  );
}

interface FieldsProps {
  object: string;
  saved: Report | null;
  chosen: Chosen | null;
  onObject: (chosen: Omit<Chosen, 'id'>) => void;
  /** Сервер сохранил этот же отчёт. */
  onSaved: (report: Report) => void;
}

/** Загружает поля объекта и связанных с ним. */
function ReportFields(props: FieldsProps) {
  const { object, saved } = props;
  const { objects } = useObjects();
  const { data, error } = useAsync(
    async (signal) => {
      const fields = await loadReportFields(object, objects, signal);
      const filter = saved?.object === object ? saved.definition?.filter : undefined;
      const names = filter ? await api.names(filterRecordIds(filter, fields), signal) : {};
      return { fields, names };
    },
    [object, objects],
  );
  if (error) return <ErrorBanner error={error} />;
  if (!data) return <p className="empty">{t('Loading…')}</p>;
  return <ReportForm {...props} fields={data.fields} names={data.names} />;
}

interface FormProps extends FieldsProps {
  fields: FieldMeta[];
  names: NameMap;
}

function ReportForm({ object, saved, chosen, fields, names: loadedNames, onObject, onSaved }: FormProps) {
  const navigate = useNavigate();
  const { objects, me } = useObjects();
  const [draft, setDraft] = useState<ReportInput>(() => ({
    label: chosen?.label ?? saved?.label ?? '',
    shared: chosen?.shared ?? saved?.shared ?? false,
    definition: chosen?.drafts[object]?.definition ?? (saved?.definition && saved.object === object ? saved.definition : newReport(object, fields)),
  }));
  const [names, setNames] = useState(() => ({ ...loadedNames, ...chosen?.drafts[object]?.names }));
  const [unfinished, setUnfinished] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const { definition } = draft;
  /** С чем сравнивать: сохранённый отчёт, а у нового — нетронутая заготовка. */
  const before: ReportInput = saved?.definition
    ? { label: saved.label, shared: saved.shared, definition: saved.definition }
    : { label: '', shared: false, definition: newReport(object, fields) };
  const elsewhere = Object.entries(chosen?.drafts ?? {}).some(([name, kept]) => name !== object && kept.changed);
  const changed = unfinished !== null || elsewhere || reportKey(draft) !== reportKey(before);
  const missing = missingPart(definition);
  const fieldError = error instanceof ApiError ? error.field : null;
  // Чужой общий отчёт меняют у себя: сохраняется свой.
  const editable = saved !== null && saved.editable;

  /** Уход после сохранения или удаления не переспрашивает. */
  const leaving = useRef(false);
  const [currency] = useAskedCurrency();
  useUnloadWarning(changed);
  // Выбор валюты меняет адрес, но никуда не уводит.
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => changed && !leaving.current && currentLocation.pathname !== nextLocation.pathname,
  );

  const patch = (change: Partial<ReportDefinition>) =>
    setDraft((current) => ({ ...current, definition: { ...current.definition, ...change } }));

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(asError(e));
    } finally {
      setBusy(false);
    }
  };

  const save = (copy: boolean) =>
    run(async () => {
      if (unfinished !== null) throw new Error(unfinishedText(unfinished));
      if (missing) throw new Error(missing);
      const label = draft.label.trim();
      // Приписка — отдельно от имени: имя сохраняется, и служебным знакам подстановки в нём не место.
      const mark = t('(copy)');
      const body: ReportInput = {
        label: copy && label === saved?.label && saved.editable ? `${label.slice(0, 79 - mark.length)} ${mark}` : label,
        shared: me?.is_admin === true && draft.shared,
        definition: normalized(definition),
      };
      const next = saved && !copy ? await api.replaceReport(saved.id, body) : await api.createReport(body);
      if (next.id !== saved?.id) {
        leaving.current = true;
        navigate(inCurrency(`${REPORTS_PATH}/${next.id}`, currency), { replace: saved === null });
        return;
      }
      onSaved(next);
      setDraft({ label: next.label, shared: next.shared, definition: next.definition ?? definition });
    });

  const remove = () =>
    run(async () => {
      if (!saved) return;
      await api.deleteReport(saved.id);
      leaving.current = true;
      navigate(REPORTS_PATH);
    });

  const grouped = groupFields(fields, definition.chart);
  const numbers = measureFields(fields);

  return (
    <div className="page report-page">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={REPORTS_PATH}>
            {t('Reports')}
          </Link>
          <h1>{saved ? saved.label : t('New report')}</h1>
        </div>
        {editable && !confirmingDelete && (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            {t('Delete…')}
          </button>
        )}
        {confirmingDelete && (
          <>
            <span className="hint">{saved?.shared ? t('Delete this report for everyone?') : t('Delete this report?')}</span>
            <button type="button" className="danger" disabled={busy} onClick={remove}>
              {t('Delete')}
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              {t('Cancel')}
            </button>
          </>
        )}
        {editable && (
          <button type="button" disabled={busy} onClick={() => save(true)}>
            {t('Save a copy')}
          </button>
        )}
        <button type="button" className="primary" disabled={busy || (editable && !changed)} onClick={() => save(!editable)}>
          {busy ? t('Saving…') : saved && !editable ? t('Save as my report') : t('Save')}
        </button>
      </header>
      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label={t('Unsaved changes')}>
          <span>{t('The report has unsaved changes.')}</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            {t('Stay')}
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            {t('Discard them')}
          </button>
        </div>
      )}
      <ErrorBanner error={error} />

      <ReportOutput definition={definition} fields={fields} missing={missing} />

      {/* Ответ на сохранение заменяет черновик: правка, сделанная за это время, пропала бы. */}
      <fieldset className="report-settings" disabled={busy}>
        <section className="card fields" aria-label={t('Settings')}>
          <div className="field">
            <label htmlFor="report-label">{t('Name')}</label>
            <input
              id="report-label"
              value={draft.label}
              maxLength={80}
              aria-invalid={fieldError === 'label'}
              onChange={(e) => setDraft((current) => ({ ...current, label: e.target.value }))}
            />
          </div>
          <div className="field">
            <label htmlFor="report-object">{t('Records')}</label>
            <select id="report-object" value={object}
              // Форма другого объекта — новая: фокус остаётся там, где его сменили.
              autoFocus={chosen !== null}
              onChange={(e) => {
                // Недописанное условие живёт в редакторе и пропало бы вместе с ним.
                if (unfinished !== null) return setError(new Error(unfinishedText(unfinished)));
                const kept = { definition, names, changed: reportKey({ ...before, definition }) !== reportKey(before) };
                onObject({ object: e.target.value, label: draft.label, shared: draft.shared, drafts: { ...chosen?.drafts, [object]: kept } });
              }}
            >
              {objects.map((o) => (
                <option key={o.name} value={o.name}>
                  {o.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="report-chart">{t('Chart')}</label>
            <select
              id="report-chart"
              value={definition.chart}
              onChange={(e) => {
                const chart = CHARTS.find((c) => c.value === e.target.value)!.value;
                setDraft((current) => ({ ...current, definition: withChart(current.definition, chart, fields) }));
              }}
            >
              {CHARTS.map((c) => (
                <option key={c.value} value={c.value}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="report-function">{t('Show')}</label>
            <select
              id="report-function"
              value={definition.measure.function}
              onChange={(e) => {
                const { value } = functionsOf(definition.chart).find((f) => f.value === e.target.value)!;
                const field = definition.measure.field ?? numbers[0]?.name;
                patch({ measure: value === 'count' || !field ? { function: value } : { function: value, field } });
              }}
            >
              {functionsOf(definition.chart).map((f) => (
                <option key={f.value} value={f.value} disabled={f.value !== 'count' && numbers.length === 0}>
                  {f.label}
                </option>
              ))}
            </select>
          </div>
          {definition.measure.function !== 'count' && (
            <div className="field">
              <label htmlFor="report-measure">{t('Of', {}, 'measure')}</label>
              <FieldSelect
                id="report-measure"
                value={definition.measure.field ?? ''}
                fields={numbers}
                onChange={(field) => patch({ measure: { ...definition.measure, field } })}
              />
            </div>
          )}
          {definition.chart !== 'number' && (
            <GroupingInput
              id="report-group"
              label={t('By', {}, 'grouping')}
              value={definition.group}
              fields={grouped}
              onChange={(group) =>
                patch({ group, ...(definition.split && definition.split.field === group?.field ? { split: null } : {}) })
              }
            />
          )}
          {canSplit(definition.chart) && (
            <GroupingInput
              id="report-split"
              label={t('Split into series by')}
              none={t('— Do not split —')}
              value={definition.split}
              fields={groupFields(fields, 'bar').filter((f) => f.name !== definition.group?.field)}
              onChange={(split) => patch({ split })}
            />
          )}
          {canCompare(definition) && (
            <CompareInput
              definition={definition}
              fields={numbers}
              onChange={(compare) =>
                setDraft((current) => {
                  const { compare: _, ...rest } = current.definition;
                  return { ...current, definition: compare ? { ...rest, compare } : rest };
                })
              }
            />
          )}
          {canPlan(definition) && (
            <div className="field">
              <label htmlFor="report-plan">
                <input id="report-plan" type="checkbox" checked={definition.plan ?? false} onChange={(e) => patch({ plan: e.target.checked })} />{' '}
                {t('Show the sales plan')}
              </label>
              <p className="hint">{t('Each person sees their own plan together with the plans of their team.')}</p>
            </div>
          )}
          {definition.chart !== 'number' && definition.chart !== 'line' && (
            <div className="field">
              <label htmlFor="report-order">{t('Order')}</label>
              <select
                id="report-order"
                value={definition.order}
                onChange={(e) => patch({ order: ORDERS.find((o) => o.value === e.target.value)!.value })}
              >
                {ORDERS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
          )}
          {definition.chart !== 'number' && (
            <div className="field">
              <label htmlFor="report-limit">{t('At most, groups')}</label>
              <LimitInput
                value={definition.limit}
                max={definition.chart === 'pie' ? MAX_SLICES : MAX_GROUPS}
                onChange={(limit) =>
                  setDraft((current) => {
                    const { limit: _, ...rest } = current.definition;
                    return { ...current, definition: limit === undefined ? rest : { ...rest, limit } };
                  })
                }
              />
            </div>
          )}
          {me?.is_admin && (
            <div className="field">
              <label htmlFor="report-shared">
                <input
                  id="report-shared"
                  type="checkbox"
                  checked={draft.shared}
                  onChange={(e) => setDraft((current) => ({ ...current, shared: e.target.checked }))}
                />{' '}
                {t('Everyone sees this report')}
              </label>
              <p className="hint">{t('Each person’s numbers cover only the records that person can see.')}</p>
            </div>
          )}
        </section>

        <section className="card">
          <h2>{t('Only records where')}</h2>
          <ConditionsEditor
            id="report-filter"
            fields={fields}
            value={definition.filter.conditions.length > 0 ? definition.filter : null}
            names={names}
            onNames={(more) => setNames((current) => ({ ...current, ...more }))}
            onChange={(filter, draftRow) => {
              patch({ filter: filter ?? { conditions: [] } });
              setUnfinished(draftRow);
            }}
            emptyHint={t('No conditions: all the records you can see.')}
            unfinishedHint={t('A condition without a field or a usable value is not applied yet.')}
          />
        </section>
      </fieldset>
    </div>
  );
}

function FieldSelect({ id, value, fields, none, onChange }: {
  id: string;
  value: string;
  fields: FieldMeta[];
  /** Что выбрать, чтобы поля не было. */
  none?: string;
  onChange: (name: string) => void;
}) {
  return (
    <select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
      {none !== undefined ? (
        <option value="">{none}</option>
      ) : (
        <option value="" disabled>
          {t('— Field —')}
        </option>
      )}
      {/* Поле, выбранное через API: среди предложенных его нет, но оно действует. */}
      {value !== '' && !fields.some((f) => f.name === value) && <option value={value}>{value}</option>}
      {fields.map((f) => (
        <option key={f.name} value={f.name}>
          {f.label}
        </option>
      ))}
    </select>
  );
}

/** Второе число: сколько записей либо то же действие над другим полем. */
function CompareInput({ definition, fields, onChange }: {
  definition: ReportDefinition;
  fields: FieldMeta[];
  onChange: (value: ReportMeasure | null) => void;
}) {
  const { measure, compare } = definition;
  const same = (a: ReportMeasure | undefined, b: ReportMeasure) => a?.function === b.function && a.field === b.field;
  const choices: ReportMeasure[] = [
    { function: 'count' as const },
    ...fields.map((f) => ({ function: measure.function === 'count' ? ('sum' as const) : measure.function, field: f.name })),
  ].filter((choice) => !same(measure, choice));
  // Выбранное раньше остаётся в списке и после смены первого числа.
  if (compare && !choices.some((choice) => same(compare, choice))) choices.push(compare);
  const index = compare ? choices.findIndex((choice) => same(compare, choice)) : -1;
  return (
    <div className="field">
      <label htmlFor="report-compare">{t('Compare with')}</label>
      <select id="report-compare" value={index} onChange={(e) => onChange(choices[Number(e.target.value)] ?? null)}>
        <option value={-1}>{t('— Nothing —')}</option>
        {choices.map((choice, i) => (
          <option key={`${choice.function} ${choice.field ?? ''}`} value={i}>
            {measureLabel({ measure: choice }, fields)}
          </option>
        ))}
      </select>
    </div>
  );
}

function GroupingInput({ id, label, none, value, fields, onChange }: {
  id: string;
  label: string;
  none?: string;
  value: ReportGrouping | null;
  fields: FieldMeta[];
  onChange: (value: ReportGrouping | null) => void;
}) {
  const field = fields.find((f) => f.name === value?.field);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="report-grouping">
        <FieldSelect
          id={id}
          value={value?.field ?? ''}
          fields={fields}
          {...(none === undefined ? {} : { none })}
          onChange={(name) => onChange(groupingBy(name, fields, value))}
        />
        {value && (isDate(field) || value.by) && (
          <select
            aria-label={t('{label}: period', { label })}
            value={value.by ?? ''}
            onChange={(e) => onChange({ field: value.field, by: PERIODS.find((p) => p.value === e.target.value)!.value })}
          >
            {PERIODS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
        )}
      </div>
    </div>
  );
}

function LimitInput({ value, max, onChange }: { value: number | undefined; max: number; onChange: (value: number | undefined) => void }) {
  const [text, setText] = useState(value === undefined ? '' : String(value));
  const [seen, setSeen] = useState(value);
  // Другой график мог убрать предел; пока набранное не годится, поле остаётся каким его набрали.
  if (seen !== value) {
    setSeen(value);
    if (Number(text) !== value) setText(value === undefined ? '' : String(value));
  }
  const usable = (n: number) => Number.isInteger(n) && n >= 1 && n <= max;
  const invalid = text.trim() !== '' && !usable(Number(text));
  return (
    <>
      <input
        id="report-limit"
        inputMode="numeric"
        placeholder={t('Automatic')}
        value={text}
        aria-invalid={invalid}
        aria-describedby={invalid ? 'report-limit-hint' : undefined}
        onChange={(e) => {
          setText(e.target.value);
          const n = Number(e.target.value);
          const next = e.target.value.trim() === '' ? undefined : usable(n) ? n : value;
          setSeen(next);
          if (next !== value) onChange(next);
        }}
      />
      {invalid && (
        <p className="hint warning" id="report-limit-hint">
          {t('A whole number from 1 to {max}.', { max })}
        </p>
      )}
    </>
  );
}

interface OutputProps {
  definition: ReportDefinition;
  fields: FieldMeta[];
  missing: string | null;
}

/** Расчёт отчёта, каким он сейчас настроен: график и таблица. */
function ReportOutput({ definition, fields, missing }: OutputProps) {
  const key = JSON.stringify(normalized(definition));
  // Настройку меняют подряд: считается последняя.
  const wanted = useDebounced(key, 300);
  const { me } = useObjects();
  const [currency, setCurrency] = useAskedCurrency();
  const { data, error, loading } = useAsync(async (signal) => {
    if (missing) return null;
    const asked = JSON.parse(wanted) as ReportDefinition;
    // Ответ показывается вместе с настройкой, по которой посчитан: новая настройка его числам не подходит.
    return { definition: asked, result: await api.runReport(asked, signal, currency) };
  }, [wanted, currency]);

  if (missing) {
    return (
      <section className="card">
        <p className="empty">{missing}</p>
      </section>
    );
  }
  return (
    <section className="card report-output" aria-label={t('Report')} aria-busy={loading || wanted !== key}>
      <ErrorBanner error={error} />
      {!data && !error && <p className="empty">{t('Loading…')}</p>}
      {data?.result.currency && (
        <CurrencySelect own={data.result.own_currency} company={data.result.company_currency} asked={currency} onChange={setCurrency} />
      )}
      {/* Валюта из адреса могла и быть причиной отказа. */}
      {error && currency !== null && <CurrencySelect own={me?.currency} company={me?.company_currency} asked={currency} onChange={setCurrency} />}
      {data && <ReportResultView definition={data.definition} result={data.result} fields={fields} />}
    </section>
  );
}

function PlanCells({ value, plan, digits }: { value: string | null; plan: string | null; digits: Digits }) {
  const share = shareOf(value, plan);
  return (
    <>
      <td className="number">{formatTotal(plan, digits)}</td>
      <td className="number">{share === null ? '–' : `${share}%`}</td>
    </>
  );
}

function ReportResultView({ definition, result, fields }: { definition: ReportDefinition; result: ReportResult; fields: FieldMeta[] }) {
  const navigate = useNavigate();
  const view = useMemo(() => reportView(definition, result, fields), [definition, result, fields]);
  const pathOf = (group: ReportGroup, series: ReportSeries | null) => {
    const filter = recordsFilter(definition, group, series, fields);
    return filter && recordsPath(definition.object, filter);
  };
  const missing = result.currency && (
    <MissingRates currency={result.currency} leftOut={result.left_out ?? []} months={result.plans_without_rate ?? []} />
  );
  if (isEmptyResult(result)) {
    return (
      <>
        {missing}
        <p className="empty">{t('No records match this report.')}</p>
      </>
    );
  }
  const measure = measureLabel(definition, fields, result.currency);
  const { compare } = definition;
  const planIn = planCurrency(definition, fields, result);
  const digits = totalDigits(definition, fields, result.currency);
  const compareDigits = compare && totalDigits({ measure: compare }, fields, result.currency);
  const counts = definition.measure.function === 'count';
  const hidden = result.group_count - result.groups.length;
  return (
    <>
      <h2>{describeReport(definition, fields, result.currency, planIn)}</h2>
      {result.converted && (
        <p className="hint">
          {t('Each amount is converted at the exchange rate of its date: the close date of an opportunity, the issue date of an invoice. An amount without a date is converted at today’s rate.')}
        </p>
      )}
      {missing}
      <ReportChart
        definition={definition}
        result={result}
        view={view}
        fields={fields}
        onOpen={(group, series) => {
          const path = pathOf(group, series);
          if (path) navigate(path);
        }}
      />
      {view.gaps && <p className="hint">{t('Periods without records are left out: there are too many of them.')}</p>}
      {hidden > 0 && (
        <p className="hint">
          {t('Shown: {shown} of {total, plural, one {# group} other {# groups}}. The table counts the others in one row.', {
            shown: result.groups.length,
            total: result.group_count,
          })}
        </p>
      )}
      {definition.group && (
        <div className="report-table">
          <table className="plain">
            <thead>
              <tr>
                <th>{groupingLabel(definition.group, fields)}</th>
                {view.series.map((s) => (
                  <th key={s.id} className="number">
                    {s.name}
                  </th>
                ))}
                <th className="number">{view.series.length > 0 ? t('All: {measure}', { measure }) : measure}</th>
                {compare && <th className="number">{measureLabel({ measure: compare }, fields, result.currency)}</th>}
                {definition.plan && <th className="number">{planIn ? t('Plan ({currency})', { currency: planIn }) : t('Plan')}</th>}
                {definition.plan && <th className="number">{t('% of plan')}</th>}
                {!counts && <th className="number">{t('Records')}</th>}
              </tr>
            </thead>
            <tbody>
              {[...view.rows, ...(view.rest ? [view.rest] : [])].map((row, index) => {
                const path = row.group && row.count > 0 ? pathOf(row.group, null) : null;
                return (
                  <tr key={index}>
                    <th scope="row">{path ? <Link to={path}>{row.name}</Link> : row.name}</th>
                    {row.cells.map((cell, i) => (
                      <td key={view.series[i]!.id} className="number">
                        {formatTotal(cell, digits)}
                      </td>
                    ))}
                    <td className="number">{formatTotal(row.value, digits)}</td>
                    {compare && <td className="number">{formatTotal(row.compare, compareDigits)}</td>}
                    {definition.plan && <PlanCells value={row.value} plan={row.plan} digits={planDigits(result)} />}
                    {!counts && <td className="number">{formatTotal(String(row.count))}</td>}
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row">{t('All records')}</th>
                {view.series.length > 0 && <td colSpan={view.series.length} />}
                <td className="number">{formatTotal(result.total.value, digits)}</td>
                {compare && <td className="number">{formatTotal(result.total.compare ?? null, compareDigits)}</td>}
                {/* Итог — по всем сделкам отчёта, а план — только по показанным отрезкам: рядом они не сравнимы. */}
                {definition.plan && <td colSpan={2} />}
                {!counts && <td className="number">{formatTotal(String(result.total.count))}</td>}
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </>
  );
}
