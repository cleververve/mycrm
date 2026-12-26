import { useState } from 'react';

import { api, type AccountingExport, type AccountingFile } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { LoadError } from '../components/LoadError';
import { useAsync } from '../hooks';
import { download } from '../lib/csv';
import { formatDate, formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import { localToday } from '../lib/invoices';

/** Прошлый месяц: за него и отчитываются. */
export function lastMonth(now = new Date()): { from: string; to: string } {
  return { from: localToday(new Date(now.getFullYear(), now.getMonth() - 1, 1)), to: localToday(new Date(now.getFullYear(), now.getMonth(), 0)) };
}

/** Счета и оплаты для бухгалтерии (`docs/accounting-export.md`). */
export function AccountingExportPage() {
  const { me } = useObjects();
  if (!me?.exports_accounting) return <p className="empty">{t('To export for accounting, you need the right to change all invoices and all payments.')}</p>;
  return <Exports />;
}

function Exports() {
  const [period, setPeriod] = useState(lastMonth);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  const [returning, setReturning] = useState<number | null>(null);
  const isWhole = period.from !== '' && period.to !== '';
  const preview = useAsync(async (signal) => (isWhole ? { period, ...(await api.accountingPreview(period.from, period.to, signal)) } : null), [period]);
  const list = useAsync((signal) => api.accountingExports(signal), []);
  // Ответ на прежние даты новым не годится.
  const found = preview.data?.period === period ? preview.data : null;
  const isEmpty = found !== null && found.invoices === 0 && found.payments === 0;
  const earlier = found && found.earlier.invoices + found.earlier.payments > 0 ? found.earlier : null;

  const run = async (action: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setStatus('');
    try {
      setStatus(await action());
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
      setReturning(null);
      preview.reload();
      list.reload();
    }
  };
  const save = async (number: number, file: AccountingFile) => {
    const { name, content } = await api.accountingFile(number, file);
    download(name, content);
  };
  const get = async (number: number, file: AccountingFile) => {
    setError(null);
    try {
      await save(number, file);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    }
  };
  const amounts = (one: { invoices: number; payments: number }) =>
    [
      t('{count, plural, one {# invoice} other {# invoices}}', { count: one.invoices }),
      t('{count, plural, one {# payment} other {# payments}}', { count: one.payments }),
    ].join(', ');

  return (
    <div className="page accounting-export">
      <header className="page-header">
        <h1>{t('Accounting export')}</h1>
      </header>
      <p className="hint">{t('CSV files with issued invoices, their lines and payments. Everything goes into one export only, so nothing gets into accounting twice.')}</p>
      <ErrorBanner error={error} />
      <p role="status">{status}</p>
      <form
        className="card inline-form"
        aria-label={t('New export')}
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const made = await api.exportAccounting(period.from, period.to);
            return t('Export {number} is ready: download its files below.', { number: made.number });
          });
        }}
      >
        <label>
          {t('From', {}, 'date')}
          <input type="date" required value={period.from} max={period.to || undefined} onChange={(e) => setPeriod({ ...period, from: e.target.value })} />
        </label>
        <label>
          {t('To', {}, 'date')}
          <input type="date" required value={period.to} min={period.from || undefined} onChange={(e) => setPeriod({ ...period, to: e.target.value })} />
        </label>
        <button type="submit" className="primary" disabled={busy || !found || isEmpty}>
          {busy ? t('Working…') : t('Export', {}, 'verb')}
        </button>
        <p className="hint">
          {isEmpty ? t('There is nothing new to export for these dates.') : found ? t('To be exported: {what}.', { what: amounts(found) }) : isWhole && !preview.error ? t('Loading…') : ''}
        </p>
        {earlier && (
          <p className="notice">
            {t('Not exported yet and dated before this period: {what}.', { what: amounts(earlier) })}{' '}
            <button type="button" className="link" disabled={busy} onClick={() => setPeriod({ ...period, from: earlier.since ?? period.from })}>
              {t('Include them')}
            </button>
          </p>
        )}
      </form>
      {preview.error && <LoadError error={preview.error} loading={preview.loading} onRetry={preview.reload} />}
      {list.error && <LoadError error={list.error} loading={list.loading} onRetry={list.reload} stale={list.data !== null} />}
      {list.data?.length === 0 && <p className="empty">{t('No exports yet.')}</p>}
      {list.data && list.data.length > 0 && (
        <section className="card">
          <table className="plain">
            <thead>
              <tr>
                <th>{t('Export', {}, 'noun')}</th>
                <th>{t('Period')}</th>
                <th>{t('Contents')}</th>
                <th>{t('Created')}</th>
                <th>{t('Files')}</th>
                <th>
                  <span className="visually-hidden">{t('Actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {list.data.map((one) => (
                <Row
                  key={one.number}
                  one={one}
                  contents={amounts(one)}
                  busy={busy}
                  isReturning={returning === one.number}
                  onFile={(file) => void get(one.number, file)}
                  onAsk={(asked) => setReturning(asked ? one.number : null)}
                  onReturn={() =>
                    void run(async () => {
                      await api.takeBackAccountingExport(one.number);
                      return t('Export {number} is taken back: what was in it can be exported again.', { number: one.number });
                    })
                  }
                />
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}

interface RowProps {
  one: AccountingExport;
  contents: string;
  busy: boolean;
  isReturning: boolean;
  onFile: (file: AccountingFile) => void;
  onAsk: (asked: boolean) => void;
  onReturn: () => void;
}

function Row({ one, contents, busy, isReturning, onFile, onAsk, onReturn }: RowProps) {
  const files: [AccountingFile, string][] = [
    ['invoices.csv', t('Invoices')],
    ['invoice-lines.csv', t('Lines')],
    ['payments.csv', t('Payments')],
  ];
  return (
    <>
      <tr>
        <td>{one.number}</td>
        <td>{`${formatDate(one.from)} – ${formatDate(one.to)}`}</td>
        <td>{contents}</td>
        <td>{[formatDateTime(one.created_date), one.created_by].filter(Boolean).join(' · ')}</td>
        <td className="export-files">
          {files.map(([file, label]) => (
            <button key={file} type="button" className="link" aria-label={t('{file} of export {number}', { file: label, number: one.number })} onClick={() => onFile(file)}>
              {label}
            </button>
          ))}
        </td>
        <td>
          <button type="button" disabled={busy || isReturning} aria-label={t('Take back export {number}…', { number: one.number })} onClick={() => onAsk(true)}>
            {t('Take back…')}
          </button>
        </td>
      </tr>
      {isReturning && (
        <tr>
          <td colSpan={6}>
            <div className="form-actions">
              <span>{t('Take back export {number}? Do it only if its files were not loaded into accounting: CRM will export the same invoices and payments again.', { number: one.number })}</span>
              <button type="button" className="danger" autoFocus disabled={busy} onClick={onReturn}>
                {t('Take back')}
              </button>
              <button type="button" disabled={busy} onClick={() => onAsk(false)}>
                {t('Cancel')}
              </button>
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
