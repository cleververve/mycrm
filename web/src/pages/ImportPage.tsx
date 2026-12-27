import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';

import { ApiError, api, type AcceptedQuote, type ImportMode, type ObjectDescribe } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import {
  DELIMITERS,
  decodeCsv,
  detectDelimiter,
  downloadCsv,
  parseCsv,
  toCsv,
  type CsvDelimiter,
  type CsvEncoding,
} from '../lib/csv';
import {
  MAX_FILE_BYTES,
  SHOWN_ERRORS,
  autoMapping,
  batchOutcomes,
  externalIdFields,
  failedRows,
  importTargets,
  keyHint,
  keyProblem,
  makeBatches,
  mappingForMode,
  mappingProblem,
  mayAccept,
  readImportFile,
  rowsMayCreate,
  summarize,
  upsertLabel,
  unmappedRequired,
  dotColumns,
  usesDecimalComma,
  type ImportFile,
  type RowOutcome,
  type Target,
} from '../lib/csvImport';
import { alsoAccepts } from '../lib/acceptance';
import { locale, t } from '../lib/i18n';
import { numberText } from '../lib/numbers';
import { localDay } from '../lib/periods';
import { isUncertain } from '../lib/uncertain';

/** Мастер импорта CSV в объект (docs/csv-import-export.md, поиск по ключу — docs/import-by-key.md). */
export function ImportPage() {
  const { object = '' } = useParams();
  const loaded = useAsync((signal) => api.describe(object, signal), [object]);
  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (loaded.data?.name !== object) return <p className="empty">{t('Loading…')}</p>;
  return <ImportWizard key={object} describe={loaded.data} />;
}

interface Source {
  name: string;
  bytes: ArrayBuffer;
}

type Parsed =
  | { error: string }
  | { file: ImportFile; encoding: 'utf-8' | 'windows-1251'; delimiter: CsvDelimiter };

function parse(source: Source, encoding: CsvEncoding, delimiter: CsvDelimiter | 'auto'): Parsed {
  try {
    const decoded = decodeCsv(source.bytes, encoding);
    const used = delimiter === 'auto' ? detectDelimiter(decoded.text) : delimiter;
    return { file: readImportFile(parseCsv(decoded.text, used)), encoding: decoded.encoding, delimiter: used };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Отказы, которые проходят сами: сколько раз отправить пачку и пауза между попытками, мс. Столкнулась с другим сохранением —
 * или заняты флоу до сохранения: их ждут другие пачки, и это секунды.
 */
const RETRIES: Record<string, { attempts: number; pause: number }> = {
  conflict: { attempts: 3, pause: 500 },
  flows_busy: { attempts: 5, pause: 3000 },
};
const retryOf = (error: unknown) => (error instanceof ApiError ? RETRIES[error.code] : undefined);

/** Отказ `RETRIES`: пачка не оставила следов, поэтому её можно отправить снова. */
const isPassing = (error: unknown): error is ApiError => retryOf(error) !== undefined;

async function untilSettled<T>(send: () => Promise<T>, isCancelled: () => boolean): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      const retry = retryOf(error);
      if (!retry || attempt >= retry.attempts || isCancelled()) throw error;
      await new Promise((resolve) => setTimeout(resolve, retry.pause));
      if (isCancelled()) throw error;
    }
  }
}

const NOT_SENT = t('Not imported: the import stopped before this row');

/** Строки пачек, до которых не дошло. */
const unsent = (batches: { rows: number[] }[]): RowOutcome[] =>
  batches.flatMap((batch) => batch.rows.map((row) => ({ row, error: { field: '', message: NOT_SENT } })));

const delimiterLabel = (d: CsvDelimiter) => DELIMITERS.find((x) => x.value === d)?.label ?? d;

/** Первые непустые значения колонки — чтобы узнать её при сопоставлении. */
function samples(file: ImportFile, column: number): string {
  const values: string[] = [];
  for (const row of file.rows) {
    const value = row.cells[column]?.trim() ?? '';
    if (value !== '') values.push(value.length > 40 ? `${value.slice(0, 40)}…` : value);
    if (values.length === 3) break;
  }
  return values.join(' · ');
}

interface Run {
  /** Пробный прогон: примет ли файл квоты. Ничего ещё не сохраняется. */
  checking?: true;
  /** Загрузка ждёт ответа: примет ли человек квоты. */
  question?: { text: string; answer: (yes: boolean) => void };
  done: number;
  total: number;
  outcomes: RowOutcome[];
  finished: boolean;
  /** Почему загрузка остановилась раньше конца. */
  stopped: string | null;
}

function ImportWizard({ describe }: { describe: ObjectDescribe }) {
  const object = describe.name;
  const back = `/o/${object}`;
  const { create, edit } = describe.permissions;
  const [source, setSource] = useState<Source | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [encoding, setEncoding] = useState<CsvEncoding>('auto');
  const [delimiter, setDelimiter] = useState<CsvDelimiter | 'auto'>('auto');
  const [mode, setMode] = useState<ImportMode>(create ? 'insert' : 'upsert');
  /** «Match by»: API-имя поля-ключа; пусто — по Id. Действует только во втором режиме. */
  const [matchBy, setMatchBy] = useState('');
  const keys = externalIdFields(describe);
  const key = mode === 'upsert' && matchBy !== '' ? matchBy : null;
  const [mapping, setMapping] = useState<Target[]>([]);
  const [run, setRun] = useState<Run | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const cancelled = useRef(false);
  /** Какой выбор файла последний: файл, прочитанный позже следующего выбора, не нужен. */
  const choice = useRef(0);
  const ids = useId();
  // Ушли со страницы — загрузка останавливается после текущей пачки, как по кнопке.
  useEffect(
    () => () => {
      cancelled.current = true;
    },
    [],
  );

  const parsed = useMemo(() => (source ? parse(source, encoding, delimiter) : null), [source, encoding, delimiter]);
  const file = parsed && 'file' in parsed ? parsed.file : null;

  // Новые заголовки — новое сопоставление; та же раскладка колонок его сохраняет.
  const headersKey = file ? JSON.stringify(file.headers) : '';
  const [mappedFor, setMappedFor] = useState('');
  if (file && headersKey !== mappedFor) {
    setMappedFor(headersKey);
    setMapping(autoMapping(file.headers, describe, mode, key));
  }

  const running = run !== null && !run.finished;
  useEffect(() => {
    if (!running) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [running]);

  const targets = importTargets(describe, mode, key);
  const problem = file ? mappingProblem(mapping, describe) : null;
  const keyMissing = file ? keyProblem(mapping, describe, key) : null;
  const missing = file ? unmappedRequired(describe, mapping) : [];
  const dots = useMemo(() => (file ? dotColumns(file.rows, mapping, describe) : []), [file, mapping, describe]);
  const willCreate = rowsMayCreate(mode, key, mapping);

  const chooseFile = async (chosen: File | undefined) => {
    const mine = ++choice.current;
    setCheckError(null);
    setRun(null);
    setFileError(null);
    setSource(null);
    if (!chosen) return;
    if (chosen.size > MAX_FILE_BYTES) {
      setFileError(t('The file is {size} MB; at most 10 MB can be imported at once', { size: numberText(Number((chosen.size / 1024 / 1024).toFixed(1))) }));
      return;
    }
    const bytes = await chosen.arrayBuffer();
    if (mine === choice.current) setSource({ name: chosen.name, bytes });
  };

  const chooseMode = (next: ImportMode) => {
    setMode(next);
    const nextKey = next === 'upsert' && matchBy !== '' ? matchBy : null;
    setMapping((current) => mappingForMode(current, next, file?.headers ?? [], nextKey, describe, mode));
  };

  const chooseKey = (next: string) => {
    setMatchBy(next);
    setMapping((current) => mappingForMode(current, mode, file?.headers ?? [], next === '' ? null : next, describe));
  };

  const start = async () => {
    if (!file || problem || keyMissing) return;
    cancelled.current = false;
    setCheckError(null);
    const batches = makeBatches(file.rows, mapping);
    const decimalComma = usesDecimalComma(file.rows, mapping, describe);
    const outcomes: RowOutcome[] = file.problems.map((p) => ({ row: p.row, error: { field: '', message: p.message } }));
    const total = file.rows.length;
    let done = 0;
    let stopped: string | null = null;
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const send = (rows: Record<string, string>[], how: { preview?: true; ask?: true }) =>
      untilSettled(
        () => api.importRecords(object, { mode, ...(key !== null && { key }), ...(decimalComma && { decimal_comma: true }), ...how, time_zone: timeZone, rows }),
        () => cancelled.current,
      );
    /** Человек согласился принять квоты этого файла. */
    let confirmed = false;
    const ask = async (accepts: AcceptedQuote[], state: Run) => {
      // Одна квота бывает в нескольких пачках.
      const quotes = [...new Map(accepts.map((quote) => [quote.id, quote])).values()];
      // О квотах следующих пачек ещё не известно: согласие — и на них.
      const saved = state.done > 0 ? `${t('{count, plural, one {# row is processed already.} other {# rows are processed already.}}', { count: state.done })} ` : '';
      const rest = state.checking ? '' : ` ${t('Your answer covers the rest of the file.')}`;
      confirmed = await new Promise<boolean>((answer) => {
        setRun({ ...state, question: { text: saved + alsoAccepts(quotes, localDay(new Date())) + rest, answer } });
      });
      return confirmed;
    };
    if (mayAccept(object, mode, mapping)) {
      const accepts: AcceptedQuote[] = [];
      const check: Run = { checking: true, done: 0, total, outcomes: [], finished: false, stopped: null };
      for (const batch of batches) {
        setRun({ ...check });
        try {
          accepts.push(...((await send(batch.values, { preview: true })).accepts ?? []));
        } catch (error) {
          // О квотах такой пачки спросит сама загрузка.
          if (!isPassing(error) && !cancelled.current) {
            setRun(null);
            setCheckError(t('Nothing is imported: {reason}', { reason: error instanceof Error ? error.message : String(error) }));
            return;
          }
        }
        if (cancelled.current) {
          setRun(null);
          return;
        }
        check.done += batch.rows.length;
      }
      if (accepts.length > 0 && !(await ask(accepts, { ...check, done: 0 }))) {
        setRun(null);
        return;
      }
    }
    setRun({ done, total, outcomes: [...outcomes], finished: false, stopped });
    for (const [index, batch] of batches.entries()) {
      /** Что сказать о строках пачки, если она не прошла. */
      let failed = NOT_SENT;
      if (cancelled.current) {
        stopped = t('You stopped the import.');
      } else {
        try {
          let { results, accepts } = await send(batch.values, confirmed ? {} : { ask: true });
          if (!results && (await ask(accepts ?? [], { done, total, outcomes: [...outcomes], finished: false, stopped }))) {
            setRun({ done, total, outcomes: [...outcomes], finished: false, stopped });
            ({ results, accepts } = await send(batch.values, {}));
          }
          if (!results) {
            stopped = t('You stopped the import.');
            outcomes.push(...unsent(batches.slice(index)));
            break;
          }
          outcomes.push(...batchOutcomes(batch.rows, results, describe));
          done += batch.rows.length;
          setRun({ done, total, outcomes: [...outcomes], finished: false, stopped });
          continue;
        } catch (error) {
          if (isPassing(error)) {
            // Известно, что не сохранено ничего: остальному файлу это не мешает.
            outcomes.push(...batch.rows.map((row) => ({ row, error: { field: '', message: t('Not imported: {reason}', { reason: error.message }) } })));
            done += batch.rows.length;
            setRun({ done, total, outcomes: [...outcomes], finished: false, stopped });
            continue;
          }
          const reason = error instanceof Error ? error : new Error(String(error));
          stopped = t('The import stopped: {reason}.', { reason: reason.message });
          // Без ответа сервер мог пачку и сохранить; отказ — это ответ: из неё не сохранено ничего.
          failed = isUncertain(reason) ? t('Unknown: no answer for this row; check the list before importing it again') : t('Not imported: {reason}', { reason: reason.message });
        }
      }
      // Необработанные строки — в отчёт, чтобы их можно было скачать и загрузить снова.
      outcomes.push(...batch.rows.map((row) => ({ row, error: { field: '', message: failed } })));
      outcomes.push(...unsent(batches.slice(index + 1)));
      break;
    }
    setRun({ done, total, outcomes, finished: true, stopped });
  };

  if (!create && !edit) {
    return (
      <div className="page narrow">
        <ImportHeader describe={describe} back={back} />
        <p className="empty">{t('Your roles do not allow you to create or change {object} records.', { object: describe.label })}</p>
      </div>
    );
  }

  return (
    <div className="page narrow import-page">
      <ImportHeader describe={describe} back={back} />
      {run?.finished ? (
        <ImportReport
          describe={describe}
          file={file!}
          run={run}
          back={back}
          sourceName={source?.name ?? 'import.csv'}
          onAgain={() => {
            setRun(null);
            setSource(null);
          }}
        />
      ) : (
        <>
          <div className="card fields">
            <div className="field wide">
              <label htmlFor={`${ids}-file`}>{t('CSV file')}</label>
              <input
                id={`${ids}-file`}
                type="file"
                accept=".csv,text/csv,text/plain"
                disabled={running}
                onChange={(e) => void chooseFile(e.target.files?.[0])}
              />
              <p className="hint">{t('The first row holds column names. Up to 10,000 rows and 10 MB.')}</p>
            </div>
            <div className="field">
              <label htmlFor={`${ids}-encoding`}>{t('Encoding')}</label>
              <select
                id={`${ids}-encoding`}
                value={encoding}
                disabled={running}
                onChange={(e) => setEncoding(e.target.value as CsvEncoding)}
              >
                <option value="auto">
                  {t('Auto')}{parsed && 'file' in parsed ? ` (${parsed.encoding === 'utf-8' ? 'UTF-8' : 'Windows-1251'})` : ''}
                </option>
                <option value="utf-8">UTF-8</option>{/* not-translated */}
                <option value="windows-1251">{t('Windows-1251 (Cyrillic)')}</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor={`${ids}-delimiter`}>{t('Delimiter')}</label>
              <select
                id={`${ids}-delimiter`}
                value={delimiter}
                disabled={running}
                onChange={(e) => setDelimiter(e.target.value as CsvDelimiter | 'auto')}
              >
                <option value="auto">
                  {t('Auto')}{parsed && 'file' in parsed ? ` (${delimiterLabel(parsed.delimiter)})` : ''}
                </option>
                {DELIMITERS.map((d) => (
                  <option key={d.label} value={d.value}>
                    {d.label}
                  </option>
                ))}
              </select>
            </div>
            <fieldset className="field choices wide">
              <legend>{t('What to do')}</legend>
              <label className="choice">
                <input
                  type="radio"
                  name={`${ids}-mode`}
                  checked={mode === 'insert'}
                  disabled={running || !create}
                  onChange={() => chooseMode('insert')}
                />
                {create ? t('Create new records') : t('Create new records — your roles do not allow it')}
              </label>
              <label className="choice">
                <input
                  type="radio"
                  name={`${ids}-mode`}
                  checked={mode === 'upsert'}
                  disabled={running}
                  onChange={() => chooseMode('upsert')}
                />
                {upsertLabel(describe, key)}
              </label>
              {mode === 'upsert' && keys.length > 0 && (
                <div className="match-by">
                  <label htmlFor={`${ids}-match`}>{t('Match by')}</label>
                  <select
                    id={`${ids}-match`}
                    value={matchBy}
                    disabled={running}
                    onChange={(e) => chooseKey(e.target.value)}
                  >
                    <option value="">Id</option>{/* not-translated */}
                    {keys.map((f) => (
                      <option key={f.name} value={f.name}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                  {keyMissing ? (
                    <p className="field-error">{keyMissing}</p>
                  ) : (
                    key !== null && <p className="hint">{keyHint(describe, key)}</p>
                  )}
                </div>
              )}
              {mode === 'upsert' && (
                <p className="hint">{t('Empty cells leave the field as it is: an import cannot clear a field.')}</p>
              )}
            </fieldset>
          </div>
          <ErrorBanner error={fileError ?? (parsed && 'error' in parsed ? parsed.error : null)} />
          {file && (
            <>
              <h2>{t('Columns')}</h2>
              <p className="hint">
                {file.problems.length > 0
                  ? t('{count, plural, one {# row} other {# rows}} to import, {problems} with too many values (they will be reported).', {
                      count: file.rows.length,
                      problems: file.problems.length,
                    })
                  : t('{count, plural, one {# row} other {# rows}} to import.', { count: file.rows.length })}{' '}
                {t('Columns are matched to fields by name; columns without a field are not imported.')}
              </p>
              <div className="related-list">
                <table className="plain import-mapping">
                  <thead>
                    <tr>
                      <th scope="col">{t('Column in the file')}</th>
                      <th scope="col">{t('Field')}</th>
                      <th scope="col">{t('First values')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {file.headers.map((header, index) => (
                      <tr key={index}>
                        <th scope="row">{header || <span className="hint">{t('(no name)')}</span>}</th>
                        <td>
                          <select
                            aria-label={t('Field for column {column}', { column: header || index + 1 })}
                            value={mapping[index] ?? ''}
                            disabled={running}
                            onChange={(e) =>
                              setMapping((current) =>
                                current.map((old, i) => (i === index ? e.target.value || null : old)),
                              )
                            }
                          >
                            <option value="">{t('— Don’t import —')}</option>
                            {targets.map((target) => (
                              <option key={target.value} value={target.value}>
                                {target.label}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="hint">{samples(file, index)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {problem && <p className="field-error">{problem}</p>}
              {dots.map(({ label, example }) => (
                <p key={label} className="notice" role="status">
                  {t('{field}: “{example}” will be read as {number}. If the dot separates thousands, remove it from the file first.', { field: label, example, number: numberText(Number(example)) })}
                </p>
              ))}
              {!problem && willCreate && missing.length > 0 && (
                <p className="notice" role="status">
                  {t(
                    '{count, plural, one {Required field without a column: {fields}. New records fail unless a trigger fills it.} other {Required fields without a column: {fields}. New records fail unless a trigger fills them.}}',
                    { count: missing.length, fields: missing.map((f) => f.label).join(', ') },
                  )}
                </p>
              )}
            </>
          )}
          {running && run && !run.question && (
            <div className="import-progress" role="status">
              <progress max={run.total} value={run.done} />
              <span>
                {run.checking
                  ? t('Checking which quotes the file accepts: {done} of {total} rows… Nothing is imported yet.', { done: run.done.toLocaleString(locale()), total: run.total.toLocaleString(locale()) })
                  : t('Imported {done} of {total} rows… Stay on this page: leaving it stops the import.', { done: run.done.toLocaleString(locale()), total: run.total.toLocaleString(locale()) })}
              </span>
            </div>
          )}
          {/* Ошибка — той же проверки: импорт о своих пишет в отчёт. */}
          <ErrorBanner error={checkError} />
          <div className="form-actions">
            {run?.question ? (
              <Fragment key="asking">
                <span role="alert">{run.question.text}</span>
                <button type="button" className="primary" onClick={() => run.question?.answer(true)}>
                  {t('Import and accept')}
                </button>
                <button type="button" autoFocus onClick={() => run.question?.answer(false)}>
                  {run.checking ? t('Go back') : t('Stop the import')}
                </button>
              </Fragment>
            ) : running ? (
              <button
                type="button"
                onClick={() => {
                  cancelled.current = true;
                }}
              >
                {run?.checking ? t('Cancel') : t('Stop after this batch')}
              </button>
            ) : (
              <Fragment key="editing">
                <button
                  type="button"
                  className="primary"
                  disabled={!file || problem !== null || keyMissing !== null}
                  onClick={() => void start()}
                >
                  {t('Import')}
                </button>
                <Link className="button" to={back}>
                  {t('Cancel')}
                </Link>
              </Fragment>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function ImportHeader({ describe, back }: { describe: ObjectDescribe; back: string }) {
  return (
    <header className="page-header">
      <div className="titles">
        <Link className="crumb" to={back}>
          {describe.label}
        </Link>
        <h1>{t('Import {object} records', { object: describe.label })}</h1>
      </div>
    </header>
  );
}

function ImportReport({
  describe,
  file,
  run,
  back,
  sourceName,
  onAgain,
}: {
  describe: ObjectDescribe;
  file: ImportFile;
  run: Run;
  back: string;
  sourceName: string;
  onAgain: () => void;
}) {
  const summary = summarize(run.outcomes);
  const errors = run.outcomes.filter((o) => o.error).sort((a, b) => a.row - b.row);
  const parts = [
    t('{count, plural, one {# created} other {# created}}', { count: summary.created }),
    t('{count, plural, one {# updated} other {# updated}}', { count: summary.updated }),
    ...(summary.unchanged > 0 ? [t('{count, plural, one {# unchanged} other {# unchanged}}', { count: summary.unchanged })] : []),
    t('{count, plural, one {# failed} other {# failed}}', { count: summary.failed }),
  ];
  return (
    <>
      {run.stopped && <ErrorBanner error={run.stopped} />}
      <p className="notice" role="status">
        {describe.label}: {parts.join(', ')}.
      </p>
      {errors.length > 0 && (
        <>
          <h2>{t('Rows that were not imported')}</h2>
          <div className="related-list">
            <table className="plain import-errors">
              <thead>
                <tr>
                  <th scope="col">{t('Row')}</th>
                  <th scope="col">{t('Field')}</th>
                  <th scope="col">{t('Problem')}</th>
                </tr>
              </thead>
              <tbody>
                {errors.slice(0, SHOWN_ERRORS).map((o) => (
                  <tr key={o.row}>
                    <td>{o.row}</td>
                    <td>{o.error!.field}</td>
                    <td>{o.error!.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {errors.length > SHOWN_ERRORS && (
            <p className="hint">
              {t('The first {shown} of {total} are shown; the download has them all.', { shown: SHOWN_ERRORS, total: errors.length.toLocaleString(locale()) })}
            </p>
          )}
        </>
      )}
      <div className="form-actions">
        {errors.length > 0 && (
          <button
            type="button"
            className="primary"
            onClick={() =>
              downloadCsv(`${sourceName.replace(/\.csv$/i, '')}-failed.csv`, toCsv(failedRows(file, run.outcomes)))
            }
          >
            {t('Download failed rows')}
          </button>
        )}
        <Link className={errors.length > 0 ? 'button' : 'button primary'} to={back}>
          {t('Back to the list')}
        </Link>
        <button type="button" onClick={onAgain}>
          {t('Import another file')}
        </button>
      </div>
      {errors.length > 0 && (
        <p className="hint">
          {t('The download has the failed rows as they were in the file, plus an Error column with the reason. Fix them and import that file again.')}
        </p>
      )}
    </>
  );
}
