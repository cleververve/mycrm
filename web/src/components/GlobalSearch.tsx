import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';

import { api, type SearchResults } from '../api';
import { useDebounced } from '../hooks';
import { t } from '../lib/i18n';
import {
  SUGGEST_DELAY_MS,
  SUGGEST_LIMIT,
  canSuggest,
  enterTarget,
  isSearchable,
  matchText,
  moveActive,
  recordPath,
  searchPath,
  searchText,
  suggestRows,
} from '../lib/search';

/** Ответ подсказок и запрос, на который он пришёл; `error` — запрос не удался. */
type Answer = { for: string; results: SearchResults; error: null } | { for: string; results: null; error: string };

/**
 * Поле поиска в шапке (docs/global-search.md): при наборе от двух символов — выпадающий
 * список, последняя строка ведёт на страницу результатов, а от трёх над ней — найденное по объектам. Фокус
 * остаётся в поле, выбранная строка — `aria-activedescendant`. На странице `/search`
 * поле показывает её запрос.
 */
export function GlobalSearch() {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [answer, setAnswer] = useState<Answer | null>(null);
  // Выбранная строка и ответ, по строкам которого она выбрана: с новым ответом выбор начинается заново,
  // иначе Enter открыл бы запись, которую не выбирали.
  const [active, setActive] = useState<{ index: number; of: Answer | null } | null>(null);
  const asked = useDebounced(searchText(text), SUGGEST_DELAY_MS);
  const location = useLocation();
  const navigate = useNavigate();
  const id = useId();
  const listId = `${id}-list`;
  const optionId = (index: number) => `${id}-option-${index}`;
  const groupId = (object: string) => `${id}-group-${object}`;
  // Последний ответ: повторное открытие списка на тот же текст не спрашивает сервер заново.
  const answerRef = useRef<Answer | null>(null);
  // Выбор сделан стрелками — тогда выбранную строку прокручиваем в видимую часть списка.
  const keyboardMove = useRef(false);
  const input = useRef<HTMLInputElement>(null);

  // Страница результатов: в поле — её запрос, в том числе после «Назад» и «Вперёд».
  const pageQuery = location.pathname === '/search' ? (new URLSearchParams(location.search).get('q') ?? '') : null;
  useEffect(() => {
    if (pageQuery === null) return;
    setText(pageQuery);
    setOpen(false);
  }, [pageQuery]);

  // Смена маршрута (в том числе «Назад»/«Вперёд» при фокусе в поле) закрывает список.
  useEffect(() => {
    setOpen(false);
    setActive(null);
  }, [location.key]);

  useEffect(() => {
    if (!open || !canSuggest(asked)) return;
    if (answerRef.current?.for === asked && answerRef.current.error === null) return;
    const controller = new AbortController();
    const answered = (a: Answer) => {
      if (controller.signal.aborted) return;
      answerRef.current = a;
      setAnswer(a);
    };
    api.search(asked, { limit: SUGGEST_LIMIT }, controller.signal).then(
      (results) => answered({ for: asked, results, error: null }),
      () => answered({ for: asked, results: null, error: t('Search failed. Try again.') }),
    );
    return () => controller.abort();
  }, [open, asked]);

  // Ответ на прежний текст не показываем: пока не пришёл ответ на набранный, список ждёт.
  const query = searchText(text);
  const fresh = answer !== null && answer.for === query ? answer : null;
  const rows = suggestRows(fresh?.results ?? null);
  const shown = open && isSearchable(text);
  const current = active !== null && active.of === fresh && active.index < rows.length ? active.index : null;
  useEffect(() => {
    if (!keyboardMove.current) return;
    keyboardMove.current = false;
    if (current !== null) document.getElementById(optionId(current))?.scrollIntoView?.({ block: 'nearest' });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- прокрутка только вслед за выбором; optionId от отрисовки не зависит
  }, [current]);
  const choose = (index: number | null) => setActive(index === null ? null : { index, of: fresh });

  const close = () => {
    setOpen(false);
    setActive(null);
  };

  const go = (path: string, replace: boolean) => {
    close();
    // Набранное отправлено: на новой странице фокус — её, а не поиска.
    if (new URL(path, window.location.origin).pathname !== location.pathname) input.current?.blur();
    navigate(path, { replace });
  };

  const status = !canSuggest(query)
    ? null
    : !fresh
      ? t('Searching…')
      : fresh.error !== null
        ? fresh.error
        : rows.length === 0
          ? t('No records match “{query}”', { query })
          : null;

  // Номера строк — как в `rows`: записи групп подряд, последней — «Show all results».
  const option = (at: number, key: string, path: string, content: ReactNode, className = '') => (
    <Link
      key={key}
      to={path}
      replace={path === location.pathname + location.search}
      id={optionId(at)}
      role="option"
      tabIndex={-1}
      aria-selected={at === current}
      className={['global-search-option', className, at === current ? 'active' : ''].filter(Boolean).join(' ')}
      // mousemove, не mouseenter: прокрутка списка стрелками сдвигает строки под неподвижным указателем.
      onMouseMove={() => {
        if (at !== current) choose(at);
      }}
      onClick={close}
    >
      {content}
    </Link>
  );
  const groups = fresh?.results?.groups ?? [];
  const starts = groups.map((_, i) => groups.slice(0, i).reduce((sum, g) => sum + g.records.length, 0));

  return (
    <div className="global-search" role="search">
      <input
        ref={input}
        type="search"
        className="search"
        role="combobox"
        aria-label={t('Search records')}
        aria-expanded={shown && rows.length > 0}
        aria-controls={shown && rows.length > 0 ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={shown && current !== null ? optionId(current) : undefined}
        autoComplete="off"
        placeholder={t('Search records…')}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          choose(null);
          setOpen(true);
        }}
        onFocus={() => {
          if (isSearchable(text)) setOpen(true);
        }}
        onBlur={close}
        onKeyDown={(e) => {
          // Enter и стрелки во время набора через IME — его, а не списка.
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (!shown) {
              setOpen(true);
              return;
            }
            keyboardMove.current = true;
            choose(moveActive(current, rows.length, e.key === 'ArrowDown' ? 1 : -1));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            const path = enterTarget(rows, shown ? current : null, text);
            if (path) go(path, path === location.pathname + location.search);
          } else if (e.key === 'Escape' && shown) {
            // Иначе браузер ещё и сотрёт текст поля поиска.
            e.preventDefault();
            close();
          }
        }}
      />
      <div className="visually-hidden" role="status">
        {shown ? status : ''}
      </div>
      {shown && (
        // mousedown раньше blur поля: иначе список закроется до перехода по ссылке.
        <div className="global-search-popup" onMouseDown={(e) => e.preventDefault()}>
          {status && (
            <p className="global-search-status">{status}</p>
          )}
          {rows.length > 0 && (
            <div id={listId} role="listbox" aria-label={t('Search results')}>
              {groups.map((group, g) => (
                <div key={group.object} role="group" aria-labelledby={groupId(group.object)}>
                  <div className="global-search-group" id={groupId(group.object)}>
                    {group.label} <span className="hint">{group.total}</span>
                  </div>
                  {group.records.map((record, i) =>
                    option(
                      (starts[g] ?? 0) + i,
                      `${group.object}:${record.id}`,
                      recordPath(group.object, record.id),
                      <>
                        <span className="global-search-name">{record.name}</span>
                        {record.match && <span className="hint">{matchText(record.match)}</span>}
                      </>,
                    ),
                  )}
                </div>
              ))}
              {option(rows.length - 1, 'all', searchPath(text), <>{t('Show all results for “{query}”', { query })}</>, 'global-search-all')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
