import { useEffect, useMemo, useRef, useState } from 'react';

import { api, type Board, type BoardCounts, type NameMap } from '../api';
import { useObjects } from '../App';
import { ConditionsEditor } from '../components/ConditionsEditor';
import { ErrorBanner } from '../components/ErrorBanner';
import { FilterChips, ListHeader, ListNotices } from '../components/ListParts';
import { ListSettings } from '../components/ListSettings';
import { onDemand } from '../components/onDemand';
import { ViewBar } from '../components/ViewBar';
import { useAsync, useDebounced } from '../hooks';
import { CLOSED_DAYS, MAX_CARD_FIELDS, cardFields, columnFields, hiddenText, laneFields, type Person } from '../lib/board';
import { currencyColumns } from '../lib/currencies';
import { NO_FILTER, filterKey, filterRecordIds, parseFilterParam } from '../lib/filters';
import { t } from '../lib/i18n';
import { canSort, isRelated, usableSort } from '../lib/relatedFields';
import { filterChips } from '../lib/shownFilter';
import { listQuery, viewIsGone, viewParam, viewWarnings } from '../lib/views';
import { useCsvExport, useFilterModel, useListParams, type ListPageProps } from './listState';

// Доска нужна не каждому: она грузится, когда её открыли.
const RecordBoard = onDemand(() => import('../components/RecordBoard'), 'default');

const NO_COUNTS: BoardCounts = { columns: [] };

/** Чьи дорожки показаны, даже если записей у них нет; `onPerson` — добавить ещё одну. */
export interface BoardPeople {
  people: readonly Person[];
  onPerson: (person: Person) => void;
}

/** Список записей доской (docs/board.md): отбор, представления и выгрузка — те же, что у таблицы. */
export function BoardList({ describe, fields, views, view: saved, missing, onOpenView, onViewsGone, onViewsChanged, search, onSearch, q, board, people, onPerson }: ListPageProps & BoardPeople & { board: Board }) {
  const object = describe.name;
  const { objects } = useObjects();
  const { available } = fields;
  const view = useMemo(() => ({ ...saved, sort: usableSort(saved.sort, available, objects) }), [saved, available, objects]);
  const url = useListParams(fields, view);
  // Строки под заголовками у доски нет: все условия — плашками и в редакторе.
  const { shown, filter, listed, removeChip } = useFilterModel(parseFilterParam(url.filterText, view.filter), available, 'panel', url.setFilter);
  const chips = filterChips(shown, available, []);
  const sort = usableSort(url.sort, available, objects);
  const savedView = viewParam(view);

  // Набор текста в условии — один запрос, а не на каждую букву; у поиска так же.
  const filterText = filterKey(listed);
  const settled = useDebounced(filterText, 250);
  const [used, setUsed] = useState({ filter: listed, q });
  const usedKey = filterKey(used.filter);
  // Вместе с поиском фильтр сменило «назад» или ссылка: набора нет, ждать нечего.
  if (used.q !== q || (filterText === settled && usedKey !== filterText)) setUsed({ filter: listed, q });
  const include = [...new Set(currencyColumns(describe, describe.fields.filter((f) => board.fields.includes(f.name)), available, fields.far))];
  const query = useMemo(
    () => listQuery({ view: { id: view.id }, sort, include, q, filter: used.filter }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- фильтр и колонки — по содержанию: объекты новые при каждой отрисовке
    [view.id, sort, usedKey, q, include.join()],
  );

  const [version, setVersion] = useState(0);
  const [error, setError] = useState<Error | null>(null);
  const [counts, setCounts] = useState(NO_COUNTS);
  // Представление удалили, пока доска открыта: перечень перечитывается, как у таблицы.
  const gone = viewIsGone(error, savedView);
  const onViewsGoneRef = useRef(onViewsGone);
  onViewsGoneRef.current = onViewsGone;
  useEffect(() => {
    if (gone) onViewsGoneRef.current().catch(() => undefined);
  }, [gone]);

  // --- Фильтр ---
  const [filtering, setFiltering] = useState(false);
  const [picked, setPicked] = useState<NameMap>({});
  const ids = filterRecordIds(filter, available);
  const found = useAsync((signal) => (ids.length > 0 ? api.names(ids, signal) : Promise.resolve({})), [ids.join()]);
  const names = useMemo(() => ({ ...found.data, ...picked }), [found.data, picked]);
  /** Условия, которые поставил сам редактор: сменились иначе — плашкой, кнопкой Reset — он открывается заново. */
  const edited = useRef(filterKey(filter));
  const [editor, setEditor] = useState(0);
  const shownKey = filterKey(filter);
  useEffect(() => {
    if (shownKey === edited.current) return;
    edited.current = shownKey;
    setEditor((n) => n + 1);
  }, [shownKey]);

  const { exporting, exported, exportCsv } = useCsvExport(object);
  const total = counts.columns.reduce((sum, c) => sum + c.total + c.older, 0);
  const older = counts.columns.reduce((sum, c) => sum + c.older, 0);
  const hidden = hiddenText(
    older,
    board.closed_days,
    describe.closing?.date === 'completed_at' ? null : (describe.fields.find((f) => f.name === describe.closing?.date)?.label ?? null),
  );
  const sortFields = useMemo(() => {
    const own = available.filter((f) => !isRelated(f.name) && canSort(f, objects));
    // Порядок представления может идти и по полю связанной записи: его имя должно быть видно.
    const related = available.filter((f) => isRelated(f.name) && f.name === sort.replace(/^-/, ''));
    return [...own, ...related];
  }, [available, objects, sort]);
  const { setSort } = url;
  const setSortRef = useRef(setSort);
  setSortRef.current = setSort;

  const change = (next: Partial<Board>) => {
    const column = next.column ?? board.column;
    const lane = next.lane === undefined ? board.lane : next.lane;
    url.setBoard({ ...board, ...next, lane: lane === column ? null : lane });
  };
  const columnChoices = columnFields(describe);
  const [choosing, setChoosing] = useState(false);

  return (
    <div className="page list-page board-page">
      <ListHeader
        describe={describe}
        search={search}
        onSearch={onSearch}
        exporting={exporting}
        onExport={() => void exportCsv(listQuery({ view, sort, q, filter, include: url.columns.filter(isRelated) }), url.columns.flatMap((name) => available.find((f) => f.name === name) ?? []), total)}
        settings={<ListSettings board onBoard={() => url.setBoard(null)} />}
      >
        <button type="button" aria-expanded={filtering} onClick={() => setFiltering(!filtering)}>
          {filter.conditions.length > 0 ? t('Filters ({count})', { count: filter.conditions.length }) : t('Filters')}
        </button>
      </ListHeader>
      <ListNotices missing={missing} view={view} />
      <ViewBar
        describe={describe}
        fields={fields}
        views={views}
        view={view}
        state={{ filter, sort, columns: url.columns, filterMode: url.filterMode, board }}
        onSelect={onOpenView}
        onReset={url.reset}
        onChanged={onViewsChanged}
      />
      {viewWarnings(view, available).map((text, index) => (
        <p key={index} className="hint warning">
          {text}
        </p>
      ))}
      {filtering && (
        <section className="card" aria-label={t('Filter')}>
          <ConditionsEditor
            key={editor}
            id="board-filter"
            fields={available}
            value={filter.conditions.length > 0 ? filter : null}
            names={names}
            onNames={(more) => setPicked((current) => ({ ...current, ...more }))}
            onChange={(next) => {
              const ready = next ?? NO_FILTER;
              edited.current = filterKey(ready);
              url.setFilter(ready);
            }}
            emptyHint={t('No conditions: all the records you can see.')}
            unfinishedHint={t('A condition without a field or a usable value is not applied yet.')}
            customLogic={false}
          />
        </section>
      )}
      <FilterChips chips={chips} logic={filter.logic} fields={available} names={names} onRemove={removeChip} />
      <div className="view-bar" role="group" aria-label={t('Board settings')}>
        {columnChoices.length > 1 && (
          <label>
            {t('Columns')}{' '}
            <select value={board.column} onChange={(e) => change({ column: e.target.value })}>
              {columnChoices.map((f) => (
                <option key={f.name} value={f.name}>
                  {f.label}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          {t('Lanes')}{' '}
          <select value={board.lane ?? ''} onChange={(e) => change({ lane: e.target.value || null })}>
            <option value="">{t('None')}</option>
            {laneFields(describe, board.column).map((f) => (
              <option key={f.name} value={f.name}>
                {f.label}
              </option>
            ))}
          </select>
        </label>
        {describe.closing && (
          <label>
            {t('Completed')}{' '}
            <select value={board.closed_days ?? ''} onChange={(e) => change({ closed_days: e.target.value === '' ? null : Number(e.target.value) })}>
              {[...new Set([...CLOSED_DAYS, ...(board.closed_days === null ? [] : [board.closed_days])])]
                .sort((a, b) => a - b)
                .map((days) => (
                  <option key={days} value={days}>
                    {t('{days, plural, one {Last # days} other {Last # days}}', { days })}
                  </option>
                ))}
              <option value="">{t('All')}</option>
            </select>
          </label>
        )}
        <button type="button" aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>
          {t('Card fields ({count})', { count: board.fields.length })}
        </button>
        <button type="button" onClick={() => setVersion((v) => v + 1)}>
          {t('Refresh')}
        </button>
        {hidden && <span className="hint">{hidden}</span>}
      </div>
      {choosing && (
        <fieldset className="card board-fields">
          <legend>{t('Fields on a card, after the name')}</legend>
          <div className="multi">
            {cardFields(describe).map((f) => {
              const at = board.fields.indexOf(f.name);
              return (
                <label key={f.name}>
                  <input
                    type="checkbox"
                    checked={at >= 0}
                    disabled={at < 0 && board.fields.length >= MAX_CARD_FIELDS}
                    onChange={() => change({ fields: at >= 0 ? board.fields.filter((name) => name !== f.name) : [...board.fields, f.name] })}
                  />
                  {f.label}
                </label>
              );
            })}
          </div>
          <p className="hint">{t('Up to {max}, shown in the order you choose them. Empty fields take no space, and the field of the lanes is not repeated on the cards. Save the list view to keep the choice.', { max: MAX_CARD_FIELDS })}</p>
        </fieldset>
      )}
      {exported?.notice && (
        <p className="notice" role="status">
          {exported.notice}
        </p>
      )}
      <ErrorBanner error={error ?? exported?.error ?? null} />
      <RecordBoard
        key={`${board.column}/${board.lane}`}
        describe={describe}
        board={board}
        query={query}
        version={version}
        people={people}
        onPerson={onPerson}
        laneFiltered={filter.conditions.some(({ field }) => field.split('.')[0] === board.lane)}
        sortFields={sortFields}
        onSort={(next) => setSortRef.current(next ?? view.sort)}
        onCounts={setCounts}
        onError={setError}
      />
    </div>
  );
}
