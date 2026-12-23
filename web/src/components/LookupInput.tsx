import { useEffect, useRef, useState } from 'react';

import { api, ApiError, type ListFilter, type RecordData } from '../api';
import { useDebounced } from '../hooks';
import { emptyText, fetchLimit, suggestions } from '../lib/lookup';

interface Props {
  id: string;
  /** Объект, среди записей которого идёт поиск. */
  object: string;
  /** Id выбранной записи или пустая строка. */
  value: string;
  /** Название выбранной записи, если оно известно. */
  displayName: string | undefined;
  invalid: boolean;
  onChange: (id: string, name: string) => void;
  /** Подпись для скринридера, когда у поля нет своего `<label>` (редактор в ячейке списка). */
  label?: string;
  /** Id элемента с сообщением об ошибке. */
  describedBy?: string;
  /** Id записей, которых не предлагать: выбрать их нельзя (уже в перечне, владелец и т. п.). */
  exclude?: readonly string[];
  /** Условия, которым должны отвечать предлагаемые записи. */
  filter?: ListFilter;
}

/** Выбор записи для lookup-поля: поиск по названию с выпадающим списком. */
export function LookupInput({ id, object, value, displayName, invalid, onChange, label, describedBy, exclude, filter }: Props) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState<RecordData[]>([]);
  /** Объект и запрос, на которые отвечают `results`: ответ другого объекта не свежий. */
  const [resultsFor, setResultsFor] = useState<{ object: string; query: string } | null>(null);
  /** Объект, для которого набран `query`: сменился — набранное относится к другому поиску. */
  const [queryObject, setQueryObject] = useState(object);
  const [active, setActive] = useState(0);
  const [failed, setFailed] = useState<string | null>(null);
  const debounced = useDebounced(query, 200);
  const inputRef = useRef<HTMLInputElement>(null);
  const limit = fetchLimit(exclude);
  // Условия сравниваются по содержанию: объект у родителя новый на каждый рендер.
  const conditions = JSON.stringify(filter);

  // Объект сменился (родитель переключил вид получателя): набранный текст относился к прежнему
  // объекту — сбрасывается. Подсказки прежнего объекта отсекает `resultsFor`, пара (объект, запрос).
  if (queryObject !== object) {
    setQueryObject(object);
    setQuery('');
    setActive(0);
    setFailed(null);
  }

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const asked = debounced.trim();
    api.listRecords(object, { q: asked, limit, ...(conditions && { filter: JSON.parse(conditions) as ListFilter }) }, controller.signal).then(
      (list) => {
        // Ответ отменённого запроса — того же объекта и текста, но пришедший позже нового, — не
        // затирает новый, как бы ни вёл себя транспорт.
        if (controller.signal.aborted) return;
        // Ответ на прежний объект или запрос, пришедший после смены, не показывается: см. `fresh`.
        setResults(list.records);
        setResultsFor({ object, query: asked });
        setActive(0);
        setFailed(null);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        // Нет прав на объект — об этом стоит сказать прямо, а не «поиск не удался».
        setFailed(error instanceof ApiError && error.status === 403 ? 'You do not have access to these records' : 'Search failed');
      },
    );
    return () => controller.abort();
  }, [open, object, debounced, limit, conditions]);

  if (value !== '') {
    return (
      <div
        className={`lookup-chip${invalid ? ' invalid' : ''}`}
        role={label === undefined ? undefined : 'group'}
        aria-label={label}
        aria-describedby={describedBy}
      >
        <span>{displayName ?? value}</span>
        <button
          type="button"
          aria-label="Clear"
          onClick={() => {
            onChange('', '');
            setQuery('');
            // Поле поиска появится после перерисовки.
            setTimeout(() => inputRef.current?.focus(), 0);
          }}
        >
          ×
        </button>
      </div>
    );
  }

  // Пока ответ на набранный текст и объект не пришёл, прежний список не показываем:
  // иначе Enter выбрал бы запись из результатов старого запроса.
  const fresh = resultsFor !== null && resultsFor.object === object && resultsFor.query === query.trim();
  // Исключённые отбрасываются при показе: то, что исключили после ответа, пропадает сразу.
  const shown = fresh ? suggestions(results, exclude) : [];

  const choose = (record: RecordData) => {
    onChange(record.id, record.name);
    setOpen(false);
    setQuery('');
  };

  return (
    <div className="lookup">
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        aria-label={label}
        aria-describedby={describedBy}
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-invalid={invalid}
        autoComplete="off"
        placeholder="Search…"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
            setActive((i) => Math.min(i + 1, shown.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((i) => Math.max(i - 1, 0));
          } else if (e.key === 'Enter') {
            // Enter в поиске выбирает запись и никогда не отправляет форму.
            e.preventDefault();
            // Удержанный Enter, пришедший с кнопки (фокус вернулся в поиск), ничего не выбирает.
            if (e.repeat) return;
            const record = open ? shown[active] : undefined;
            if (record) choose(record);
          } else if (e.key === 'Escape' && open) {
            // Закрывается только список, а не панель, в которой стоит поле.
            e.stopPropagation();
            setOpen(false);
          }
        }}
      />
      {open && (
        <ul className="lookup-list" id={`${id}-list`} role="listbox">
          {failed && <li className="lookup-empty">{failed}</li>}
          {!failed && !fresh && <li className="lookup-empty">Searching…</li>}
          {!failed && fresh && shown.length === 0 && <li className="lookup-empty">{emptyText(results, limit)}</li>}
          {!failed &&
            shown.map((record, index) => (
              <li
                key={record.id}
                role="option"
                aria-selected={index === active}
                className={index === active ? 'active' : undefined}
                // mousedown раньше blur поля: иначе список закроется до выбора.
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(record);
                }}
                onMouseEnter={() => setActive(index)}
              >
                {record.name}
              </li>
            ))}
        </ul>
      )}
    </div>
  );
}
