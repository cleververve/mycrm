import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

import { api, ApiError, type ListFilter, type RecordData } from '../api';
import { useDebounced } from '../hooks';
import { t } from '../lib/i18n';
import { emptyText, fetchLimit, suggestions, UNCHOSEN } from '../lib/lookup';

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
  /** Подпись поля, у которого `<label>` свой: выбранную запись и её кнопку он не называет. */
  fieldLabel?: string;
  /** Id элемента с сообщением об ошибке. */
  describedBy?: string;
  /** Id записей, которых не предлагать: выбрать их нельзя (уже в перечне, владелец и т. п.). */
  exclude?: readonly string[];
  /** Условия, которым должны отвечать предлагаемые записи. */
  filter?: ListFilter;
  /** Набранное раньше, если поле появилось заново, и сообщение о каждой перемене набранного. */
  typed?: string;
  onTyped?: (text: string) => void;
}

/** Сколько места списку нужно, пока он не упёрся в край окна; то же число — в `.lookup-list`. */
const LIST_HEIGHT = 260;

/**
 * Ставит список к полю поверх всей страницы: карточка с прокруткой его бы обрезала. В панели фильтров
 * таблицы он раздвигает панель сам (styles.css), а браузер без `popover` показывает его по-старому.
 */
function useListPlace(input: RefObject<HTMLInputElement | null>, list: RefObject<HTMLUListElement | null>, open: boolean) {
  useLayoutEffect(() => {
    const popup = list.current;
    if (!open || !popup?.showPopover || popup.closest('.dg-panel')) return;
    popup.popover = 'manual';
    popup.showPopover();
    let frame = 0;
    let last = '';
    // Каждый кадр: сдвинуть поле может не только прокрутка, но и всё, что появилось или исчезло выше него.
    const place = () => {
      frame = requestAnimationFrame(place);
      const field = input.current?.getBoundingClientRect();
      const now = field && [field.left, field.top, field.width, field.height, window.innerHeight].join();
      if (!field || !now || now === last) return;
      last = now;
      const below = window.innerHeight - field.bottom - 8;
      const above = field.top - 8;
      const up = below < LIST_HEIGHT && above > below;
      popup.style.left = `${field.left}px`;
      popup.style.width = `${field.width}px`;
      popup.style.maxHeight = `${Math.min(LIST_HEIGHT, Math.max(up ? above : below, 60))}px`;
      popup.style.top = up ? 'auto' : `${field.bottom + 2}px`;
      popup.style.bottom = up ? `${window.innerHeight - field.top + 2}px` : 'auto';
    };
    place();
    return () => cancelAnimationFrame(frame);
  }, [input, list, open]);
}

/** Выбор записи для lookup-поля: поиск по названию с выпадающим списком. */
export function LookupInput({ id, object, value, displayName, invalid, onChange, label, fieldLabel, describedBy, exclude, filter, typed: before = '', onTyped }: Props) {
  const [query, setQuery] = useState(before);
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState<RecordData[]>([]);
  /** Объект и запрос, на которые отвечают `results`: ответ другого объекта не свежий. */
  const [resultsFor, setResultsFor] = useState<{ object: string; query: string } | null>(null);
  /** Объект, для которого набран `query`: сменился — набранное относится к другому поиску. */
  const [queryObject, setQueryObject] = useState(object);
  const [active, setActive] = useState(0);
  const [failed, setFailed] = useState<string | null>(null);
  const debounced = useDebounced(query, 200);
  /** Из поля ушли, набрав текст и не выбрав записи: в форму он не попал, и об этом надо сказать. */
  const [unchosen, setUnchosen] = useState(before.trim() !== '');
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  /** Строку выбрали стрелками: тогда её прокручивают в видимую часть списка. */
  const keyboardMove = useRef(false);
  const optionId = (index: number) => `${id}-option-${index}`;
  useEffect(() => {
    if (!keyboardMove.current) return;
    keyboardMove.current = false;
    document.getElementById(`${id}-option-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [id, active]);
  useListPlace(inputRef, listRef, open);
  const limit = fetchLimit(exclude);
  // Условия сравниваются по содержанию: объект у родителя новый на каждый рендер.
  const conditions = JSON.stringify(filter);

  // Объект сменился (родитель переключил вид получателя): набранный текст относился к прежнему
  // объекту — сбрасывается. Подсказки прежнего объекта отсекает `resultsFor`, пара (объект, запрос).
  if (queryObject !== object) {
    setQueryObject(object);
    setQuery('');
    setUnchosen(false);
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
        setFailed(error instanceof ApiError && error.status === 403 ? t('You do not have access to these records') : t('Search failed'));
      },
    );
    return () => controller.abort();
  }, [open, object, debounced, limit, conditions]);

  const type = (text: string) => {
    setQuery(text);
    onTyped?.(text);
  };
  const typed = query.trim() !== '';

  // Сообщение сдвигает то, что ниже поля: пока кнопка мыши нажата, щелчок ушёл бы мимо цели.
  const pressed = useRef(false);
  const left = useRef(false);
  useEffect(() => {
    if (!typed) return;
    const press = () => (pressed.current = true);
    const release = () => {
      pressed.current = false;
      // Щелчок приходит сразу за отпусканием.
      if (left.current) setTimeout(() => left.current && setUnchosen(true), 0);
    };
    document.addEventListener('pointerdown', press, true);
    document.addEventListener('pointerup', release, true);
    document.addEventListener('pointercancel', release, true);
    return () => {
      pressed.current = false;
      left.current = false;
      document.removeEventListener('pointerdown', press, true);
      document.removeEventListener('pointerup', release, true);
      document.removeEventListener('pointercancel', release, true);
    };
  }, [typed]);

  if (value !== '') {
    const caption = label ?? fieldLabel;
    return (
      <div
        id={id}
        className={`lookup-chip${invalid ? ' invalid' : ''}`}
        role={caption === undefined ? undefined : 'group'}
        aria-label={caption}
        aria-describedby={describedBy}
      >
        <span>{displayName ?? value}</span>
        <button
          type="button"
          aria-label={caption === undefined ? t('Clear') : t('Clear {field}', { field: caption })}
          onClick={() => {
            onChange('', '');
            type('');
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
    onChange(record.id, record._shown_name ?? record.name);
    setOpen(false);
    setUnchosen(false);
    type('');
  };
  /** Что вместо подсказок; `null` — они есть. */
  const status = failed ?? (!fresh ? t('Searching…') : shown.length === 0 ? emptyText(results, limit) : null);
  const complaint = unchosen && !invalid && label === undefined ? `${id}-unchosen` : undefined;

  return (
    <div className="lookup">
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        aria-label={label}
        aria-describedby={[describedBy, complaint].filter(Boolean).join(' ') || undefined}
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={open && !failed && shown[active] ? optionId(active) : undefined}
        aria-invalid={invalid || unchosen}
        autoComplete="off"
        placeholder={t('Search…')}
        value={query}
        onChange={(e) => {
          type(e.target.value);
          setUnchosen(false);
          setOpen(true);
        }}
        onFocus={() => {
          left.current = false;
          setOpen(true);
        }}
        onBlur={() => {
          setOpen(false);
          left.current = typed;
          if (!pressed.current) setUnchosen(typed);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
            keyboardMove.current = true;
            setActive((i) => Math.max(Math.min(i + 1, shown.length - 1), 0));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            keyboardMove.current = true;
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
      <div className="visually-hidden" role="status">
        {open ? status : ''}
      </div>
      {open && (
        <ul ref={listRef} className="lookup-list" id={`${id}-list`} role="listbox">
          {status !== null && <li className="lookup-empty">{status}</li>}
          {!failed &&
            shown.map((record, index) => (
              <li
                key={record.id}
                id={optionId(index)}
                role="option"
                aria-selected={index === active}
                className={index === active ? 'active' : undefined}
                // mousedown раньше blur поля: иначе список закроется до выбора.
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(record);
                }}
                // Не mouseenter: прокрутка стрелками сдвигает строки под неподвижным указателем.
                onMouseMove={() => setActive(index)}
              >
                {record._shown_name ?? record.name}
              </li>
            ))}
        </ul>
      )}
      {complaint && (
        <div className="field-error" id={complaint}>
          {UNCHOSEN}
        </div>
      )}
    </div>
  );
}
