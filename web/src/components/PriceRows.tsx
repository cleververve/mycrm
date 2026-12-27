import { useRef, useState } from 'react';

import type { FieldMeta, PriceRow } from '../api';
import { decodeCsv, downloadCsv } from '../lib/csv';
import { isReference } from '../lib/fields';
import { t } from '../lib/i18n';
import { keyText, rowsFromCsv, rowsToCsv, type RowColumn } from '../lib/priceRules';

/** Строк на экране: таблица бывает на тысячи строк, их правят файлом. */
const PAGE = 100;

interface Props {
  /** Поля колонок по порядку. */
  fields: (FieldMeta | undefined)[];
  /** Все поля, по чьим подписям узнают колонки файла. */
  known: FieldMeta[];
  keys: string[];
  rows: PriceRow[];
  names: Record<string, string>;
  /** Записи, которых по имени не найти. */
  byId: string[];
  /** Над порогом: «Quantity from»; `null` — порога у таблицы нет. */
  fromLabel: string | null;
  /** `null` — таблица из одних ключей. */
  valueLabel: string | null;
  /** Поле, которое ставит значение: список выбирают, а не набирают. */
  valueField?: FieldMeta | undefined;
  /** Как таблица читается; по умолчанию — как у правила цены. */
  hint?: string;
  fileName: string;
  disabled: boolean;
  onChange: (rows: PriceRow[]) => void;
}

/** Строки таблицы правила: правка на месте, загрузка и выгрузка CSV. */
export function PriceRows({ fields, known, keys, rows, names, byId, fromLabel, valueLabel, valueField, hint, fileName, disabled, onChange }: Props) {
  const columns: RowColumn[] = [...(fromLabel === null ? [] : ['from' as const]), ...(valueLabel === null ? [] : ['value' as const])];
  const [page, setPage] = useState(0);
  const [failed, setFailed] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const current = Math.min(page, pages - 1);
  const start = current * PAGE;

  const patch = (index: number, change: Partial<PriceRow>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...change } : row)));
  const add = () => {
    onChange([...rows, { keys: keys.map(() => ''), from: '', value: '' }]);
    setPage(Math.floor(rows.length / PAGE));
  };
  const load = async (chosen: File | undefined) => {
    if (!chosen) return;
    setFailed(null);
    try {
      const next = rowsFromCsv(decodeCsv(await chosen.arrayBuffer(), 'auto').text, keys, known, columns, !valueField || valueField.type === 'decimal' || valueField.type === 'integer');
      onChange(next);
      setPage(0);
      setStatus(t('{count, plural, one {# rows} other {# rows}} read from {file}. Save the rule to keep them.', { count: next.length, file: chosen.name }));
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    } finally {
      // Тот же файл после правки выбирают ещё раз.
      if (file.current) file.current.value = '';
    }
  };

  return (
    <div className="price-rows">
      <table className="plain">
        <thead>
          <tr>
            <th aria-label={t('Row')} />
            {keys.map((key, i) => (
              <th key={key}>{fields[i]?.label ?? key}</th>
            ))}
            {fromLabel !== null && <th>{fromLabel}</th>}
            {valueLabel !== null && <th>{valueLabel}</th>}
            <th aria-label={t('Actions')} />
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={keys.length + columns.length + 2} className="hint">
                {t('No rows: the rule does nothing yet.')}
              </td>
            </tr>
          )}
          {rows.slice(start, start + PAGE).map((row, offset) => {
            const index = start + offset;
            return (
              <tr key={index}>
                <td className="hint">{index + 1}</td>
                {keys.map((key, i) => (
                  <td key={key}>
                    <KeyInput
                      field={fields[i]}
                      label={t('{column}, row {number}', { column: fields[i]?.label ?? key, number: index + 1 })}
                      value={keyText(row.keys[i] ?? '', names)}
                      disabled={disabled}
                      onChange={(text) => patch(index, { keys: keys.map((_, n) => (n === i ? text : (row.keys[n] ?? ''))) })}
                    />
                  </td>
                ))}
                {fromLabel !== null && (
                  <td>
                    <input
                      type="text"
                      inputMode="decimal"
                      aria-label={t('{column}, row {number}', { column: fromLabel, number: index + 1 })}
                      placeholder="0"
                      disabled={disabled}
                      value={row.from}
                      onChange={(e) => patch(index, { from: e.target.value })}
                    />
                  </td>
                )}
                {valueLabel !== null && (
                  <td>
                    {valueField ? (
                      <KeyInput
                        field={valueField}
                        label={t('{column}, row {number}', { column: valueLabel, number: index + 1 })}
                        empty=""
                        value={row.value}
                        disabled={disabled}
                        onChange={(value) => patch(index, { value })}
                      />
                    ) : (
                      <input
                        type="text"
                        inputMode="decimal"
                        aria-label={t('{column}, row {number}', { column: valueLabel, number: index + 1 })}
                        disabled={disabled}
                        value={row.value}
                        onChange={(e) => patch(index, { value: e.target.value })}
                      />
                    )}
                  </td>
                )}
                <td className="row-actions">
                  <button
                    type="button"
                    disabled={disabled}
                    aria-label={t('Remove row {number}', { number: index + 1 })}
                    onClick={() => onChange(rows.filter((_, n) => n !== index))}
                  >
                    ×
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="form-actions">
        <button type="button" disabled={disabled} onClick={add}>
          {t('Add row')}
        </button>
        <label className="button">
          {t('Load CSV…')}
          <input
            ref={file}
            className="visually-hidden"
            type="file"
            accept=".csv,text/csv"
            disabled={disabled}
            onChange={(e) => void load(e.target.files?.[0])}
          />
        </label>
        <button type="button" onClick={() => downloadCsv(fileName, rowsToCsv(keys, rows, names, byId, columns))}>
          {t('Download CSV')}
        </button>
        {pages > 1 && (
          <>
            <button type="button" disabled={current === 0} onClick={() => setPage(current - 1)}>
              {t('Previous')}
            </button>
            <span className="hint">
              {t('Rows {first}–{last} of {total}', { first: start + 1, last: Math.min(start + PAGE, rows.length), total: rows.length })}
            </span>
            <button type="button" disabled={current === pages - 1} onClick={() => setPage(current + 1)}>
              {t('Next')}
            </button>
          </>
        )}
      </div>
      {failed && (
        <div className="field-error" role="alert">
          {failed}
        </div>
      )}
      <p className="hint" role="status">
        {status}
      </p>
      <p className="hint">
        {t('An empty cell means any value.')}{' '}
        {hint ?? t('The row with the most matching cells wins, then the highest “from” that is reached.')}{' '}
        {t('A file has the columns {columns} and replaces all rows.', { columns: [...keys, ...columns].join(', ') })}
      </p>
    </div>
  );
}

interface KeyProps {
  field: FieldMeta | undefined;
  label: string;
  value: string;
  disabled: boolean;
  /** Что значит пустое. */
  empty?: string;
  onChange: (text: string) => void;
}

export function KeyInput({ field, label, value, disabled, empty = t('Any', {}, 'value'), onChange }: KeyProps) {
  const options =
    field?.type === 'picklist'
      ? (field.picklist_values ?? []).map((v) => v.value)
      : field?.type === 'checkbox'
        ? ['true', 'false']
        : null;
  if (options) {
    return (
      <select aria-label={label} disabled={disabled} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{empty}</option>
        {/* Значение из файла, которого в списке нет, видно: сохранить его не даст сервер. */}
        {value !== '' && !options.includes(value) && <option value={value}>{value}</option>}
        {options.map((option) => (
          <option key={option} value={option}>
            {field?.type === 'checkbox' ? (option === 'true' ? t('Yes') : t('No')) : option}
          </option>
        ))}
      </select>
    );
  }
  return (
    <input
      type="text"
      inputMode={field?.type === 'integer' || field?.type === 'decimal' ? 'decimal' : undefined}
      aria-label={label}
      placeholder={empty !== '' && field && isReference(field) ? t('{empty} (name or id)', { empty }) : empty}
      disabled={disabled}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
