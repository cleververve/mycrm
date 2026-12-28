import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  KANBAN_RU_RU_LOCALE_TEXT,
  Kanban,
  useKanbanApiRef,
  type KanbanCardMoveParams,
  type KanbanColumnDef,
  type KanbanLaneDef,
  type KanbanProps,
} from '@cleververve/datagrid/kanban';
import '@cleververve/datagrid/kanban/style.css';

import { ApiError, api, type Board, type BoardCounts, type FieldMeta, type ListFilter, type ListQuery, type NameMap, type ObjectDescribe, type RecordData } from '../api';
import { useObjects } from '../App';
import { acceptQuestion, daysText, looksAccepted, notAcceptedText, wouldAccept } from '../lib/acceptance';
import { fitsField, isOverdue, moveChanges, peoplePlaces, picklistPlaces, placeId, placeIdValue, placeValue, type Person, type Place } from '../lib/board';
import { columnCurrency } from '../lib/currencies';
import { clashingFields, describeFor, formatValue, isReference, lookupIds, withSeen } from '../lib/fields';
import { t } from '../lib/i18n';
import { kanbanLocaleText } from '../lib/gridLocale';
import { localDay } from '../lib/periods';
import { isUncertain } from '../lib/uncertain';
import { ActivityIcon } from './ActivityIcon';
import { LookupInput } from './LookupInput';
import { Money } from './Money';

const LOCALE_TEXT = kanbanLocaleText(KANBAN_RU_RU_LOCALE_TEXT);
const PAGE = 50;
/** Больше названий за один запрос сервер не отдаёт. */
const NAMES = 500;
/** Столько дорожек сервер считает; о прочих известно только то, что загружено. */
const MAX_LANES = 50;

interface ColumnState {
  total: number;
  /** Сколько первых записей колонки уже получено: карточек на доске может быть и больше — перенесённые. */
  fetched: number;
  loading?: boolean;
  error?: string | null;
}

/** Карточки и числа меняются вместе: доска сверяет `total` с `cards` одного рендера. */
interface BoardState {
  cards: RecordData[];
  columns: Record<string, ColumnState>;
  lanes: { value: string | null; total: number }[];
}

const EMPTY: BoardState = { cards: [], columns: {}, lanes: [] };

/** Человек передумал: сообщать не о чем. */
class Cancelled extends Error {}

const cardLabel = (card: RecordData) => card.name;

/** Число дорожки после переноса; дорожки человека, у которого записей не было, в ответе сервера нет. */
function shifted(lanes: BoardState['lanes'], value: string | null, step: number): BoardState['lanes'] {
  if (!lanes.some((lane) => lane.value === value)) return step > 0 ? [...lanes, { value, total: step }] : lanes;
  return lanes.map((lane) => (lane.value === value ? { value, total: Math.max(lane.total + step, 0) } : lane));
}

interface Props {
  describe: ObjectDescribe;
  board: Board;
  /** Тот же отбор и порядок, что у таблицы; ссылка должна быть постоянной. */
  query: ListQuery;
  /** Растёт, когда доску просят перечитать. */
  version: number;
  /** Чьи дорожки показаны, даже если записей у них нет; `onPerson` — добавить ещё одну. */
  people: readonly Person[];
  onPerson: (person: Person) => void;
  /** Есть ли в отборе условие на поле дорожек: перенесённая карточка может под него не подойти. */
  laneFiltered: boolean;
  /** Поля, по которым можно упорядочить карточки; `sort` — как в `query`. */
  sortFields: FieldMeta[];
  onSort: (sort: string | null) => void;
  /** Ответ сервера на загрузку: сколько завершённых записей не показано. */
  onCounts: (counts: BoardCounts) => void;
  /** Текст отказа над доской; `null` — убрать. */
  onError: (error: Error | null) => void;
}

/** Список записей доской (docs/board.md). При смене объекта или полей колонок и дорожек нужен новый `key`. */
export default function RecordBoard({ describe, board, query, version, people, onPerson, laneFiltered, sortFields, onSort, onCounts, onError }: Props) {
  const { me } = useObjects();
  const object = describe.name;
  const { column: by, lane, closed_days: closedDays } = board;
  const apiRef = useKanbanApiRef<RecordData>();
  const byName = useMemo(() => new Map(describe.fields.map((f) => [f.name, f])), [describe]);
  const columnField = byName.get(by)!;
  const laneField = lane === null ? undefined : byName.get(lane);
  const [state, setState] = useState<BoardState>(EMPTY);
  const [names, setNames] = useState<NameMap>({});
  const [loading, setLoading] = useState(true);
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const [again, setAgain] = useState(0);
  const reload = useCallback(() => setAgain((n) => n + 1), []);
  /** Доска перечитывается из-за отказа: его текст остаётся и после загрузки. */
  const keepError = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);

  // --- Названия связанных записей: владельцы карточек и дорожек, ссылки на карточке ---
  const linked = useMemo(
    () => [...board.fields, ...(lane === null ? [] : [lane])].flatMap((name) => byName.get(name) ?? []).filter(isReference),
    [board.fields, lane, byName],
  );
  const asked = useRef(new Set<string>());
  const linkedRef = useRef(linked);
  linkedRef.current = linked;
  const loadNames = useCallback(async (records: RecordData[], more: (string | null)[], signal?: AbortSignal) => {
    const ids = [...new Set([...lookupIds(linkedRef.current, records), ...more.filter((id) => id !== null)])].filter((id) => !asked.current.has(id));
    for (let at = 0; at < ids.length; at += NAMES) {
      const part = ids.slice(at, at + NAMES);
      const found = await api.names(part, signal);
      for (const id of part) asked.current.add(id);
      setNames((current) => ({ ...current, ...found }));
    }
  }, []);
  // На карточку добавили поле-ссылку: карточки те же, не хватает только имён.
  const cardsRef = useRef(state.cards);
  cardsRef.current = state.cards;
  useEffect(() => void loadNames(cardsRef.current, []).catch(() => undefined), [linked, loadNames]);

  // --- Загрузка ---
  /** Нынешняя загрузка: с новой обрываются и догрузки колонок прежнего отбора. */
  const current = useRef(new AbortController());
  /** Не удалась: на экране карточки прежнего отбора, дописывать к ним нельзя. */
  const failed = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    setLoading(true);
    void (async () => {
      const counts = await api.countColumns(object, { column: by, lane, closed_days: closedDays }, query, signal);
      const filled = counts.columns.filter(({ total }) => total > 0);
      const lists = await Promise.all(
        filled.map(({ value }) => api.listColumn(object, { field: by, value }, closedDays, { ...query, limit: PAGE, offset: 0, access: true }, signal)),
      );
      const cards = lists.flatMap((list) => list.records);
      const lanes = counts.lanes ?? [];
      await loadNames(cards, laneField && isReference(laneField) ? lanes.map(({ value }) => value) : [], signal);
      if (signal.aborted) return;
      setState({ cards, lanes, columns: Object.fromEntries(filled.map(({ value }, index) => [placeId(value), { total: lists[index]!.total, fetched: lists[index]!.records.length }])) });
      setLoading(false);
      failed.current = false;
      onCounts(counts);
      if (!keepError.current) onError(null);
      keepError.current = false;
    })().catch((error: unknown) => {
      if (signal.aborted) return;
      setLoading(false);
      failed.current = true;
      keepError.current = false;
      onError(error as Error);
    });
    return () => controller.abort();
  }, [object, by, lane, laneField, closedDays, query, version, again, loadNames, onCounts, onError]);

  // --- Колонки и дорожки ---
  const loaded = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const card of state.cards) {
      const id = placeId(placeValue(card, by));
      counts[id] = (counts[id] ?? 0) + 1;
    }
    return counts;
  }, [state.cards, by]);
  const columnPlaces = useMemo(
    () => picklistPlaces(columnField, (value) => (state.columns[placeId(value)]?.total ?? 0) > 0),
    [columnField, state.columns],
  );
  const columns = useMemo<KanbanColumnDef[]>(
    () =>
      columnPlaces.map((place) => {
        const id = placeId(place.value);
        const { total = 0, loading: busy, error } = state.columns[id] ?? {};
        return { ...place, id, total, hasMore: total > (loaded[id] ?? 0), loading: busy, error };
      }),
    [columnPlaces, state.columns, loaded],
  );
  const lanePlaces = useMemo<Place[]>(() => {
    if (!laneField) return [];
    if (isReference(laneField)) {
      return peoplePlaces(state.lanes.filter(({ total }) => total > 0).map(({ value }) => value), me, (id) => names[id]?.name ?? null, people);
    }
    return picklistPlaces(laneField, (value) => state.lanes.some((l) => l.value === value && l.total > 0));
  }, [laneField, state.lanes, me, names, people]);
  const lanes = useMemo<KanbanLaneDef[] | undefined>(
    () => (laneField ? lanePlaces.map((place) => ({ ...place, id: placeId(place.value), total: state.lanes.find((l) => l.value === place.value)?.total ?? (state.lanes.length < MAX_LANES ? 0 : undefined) })) : undefined),
    [laneField, lanePlaces, state.lanes],
  );

  /** Когда карточку переносили в последний раз; бесконечность — перенос ещё сохраняется. */
  const saves = useRef({ count: 0, last: new Map<string, number>() });
  const onColumnLoadMore = useCallback(
    async ({ columnId: id }: { columnId: string }) => {
      const place = columnPlaces.find((p) => placeId(p.value) === id);
      if (failed.current) return reload();
      if (!place || loadingRef.current) return;
      const since = saves.current.count;
      const patch = (change: Partial<ColumnState>) =>
        setState((s) => ({ ...s, columns: { ...s.columns, [id]: { total: 0, fetched: 0, ...s.columns[id], ...change } } }));
      const { signal } = current.current;
      const offset = state.columns[id]?.fetched ?? 0;
      patch({ loading: true, error: null });
      try {
        const list = await api.listColumn(object, { field: by, value: place.value }, closedDays, { ...query, limit: PAGE, offset, access: true }, signal);
        await loadNames(list.records, [], signal);
        if (signal.aborted) return patch({ loading: false });
        // Дошли до конца, а карточек всё ещё меньше: список за это время сдвинулся — следующая догрузка идёт с начала.
        const fetched = offset + list.records.length;
        // Карточка уже есть на доске: её перенёс сюда другой человек — верна версия сервера, или только что сам смотрящий — верна своя.
        const own = new Set(list.records.filter((card) => (saves.current.last.get(card.id) ?? 0) > since).map((card) => card.id));
        setState((s) => {
          const known = new Map(s.cards.map((card) => [card.id, card]));
          const fresh = new Map(list.records.filter((card) => known.has(card.id) && !own.has(card.id)).map((card) => [card.id, card]));
          const columns = { ...s.columns };
          let { lanes } = s;
          for (const [cardId, card] of fresh) {
            const was = known.get(cardId)!;
            const from = placeId(placeValue(was, by));
            const left = columns[from];
            if (from !== id && left) columns[from] = { ...left, total: Math.max(left.total - 1, 0), fetched: Math.max(left.fetched - 1, 0) };
            if (lane !== null && placeValue(was, lane) !== placeValue(card, lane)) lanes = shifted(shifted(lanes, placeValue(was, lane), -1), placeValue(card, lane), 1);
          }
          columns[id] = { total: list.total, fetched: fetched >= list.total ? 0 : fetched, loading: false, error: null };
          return {
            cards: [...s.cards.map((card) => fresh.get(card.id) ?? card), ...list.records.filter((card) => !known.has(card.id))],
            columns,
            lanes,
          };
        });
      } catch (error) {
        patch({ loading: false, error: signal.aborted ? null : (error as Error).message });
      }
    },
    [object, by, lane, query, closedDays, columnPlaces, state.columns, loadNames, reload],
  );

  // --- Перенос ---
  /** Вопрос перед тем, что нельзя отменить: перенос ждёт ответа. */
  const [question, setQuestion] = useState<{ text: string; answer: (yes: boolean) => void } | null>(null);
  /** Карточка, с которой вопрос забрал фокус: после переноса или отказа его возвращают, если человек не занялся другим. */
  const refocus = useRef<string | null>(null);
  const giveFocusBack = useCallback(
    (id: string, canceled = false) => {
      if (refocus.current !== id) return;
      refocus.current = null;
      const active = document.activeElement;
      // Отмена — ответ на вопрос, заняться другим человек не успел: фокус на окне или на карточке, которых сейчас не станет.
      if (canceled || active === null || active === document.body) apiRef.current?.focusCard(id);
    },
    [apiRef],
  );
  const processCardMove = useCallback(
    async ({ card, from, to, toValues }: KanbanCardMoveParams<RecordData>) => {
      onError(null);
      setNotice(null);
      const { changes, cleared } = moveChanges(describe, card, {
        ...(to.columnId === from.columnId ? {} : { [by]: toValues.column }),
        ...(lane === null || to.laneId === from.laneId ? {} : { [lane]: toValues.lane }),
      });
      if (wouldAccept(describe, card, changes)) {
        refocus.current = card.id;
        const yes = await new Promise<boolean>((answer) => setQuestion({ text: acceptQuestion(1) + daysText([card], localDay(new Date())), answer }));
        setQuestion(null);
        if (!yes) throw new Cancelled(t('Nothing is changed.'));
      }
      const load = current.current;
      const { last } = saves.current;
      last.set(card.id, Infinity);
      const saved = await api.updateRecord(object, card.id, withSeen(changes, card)).finally(() => last.set(card.id, ++saves.current.count));
      const next: RecordData = { ...card, ...saved };
      const gone = next._access?.read === false;
      // Триггер мог поставить людей, чьих имён на доске ещё нет; без имени карточка всё равно верна.
      if (!gone) await loadNames([next], []).catch(() => undefined);
      setState((s) => {
        const at = placeId(placeValue(next, by)); // и другое значение тоже
        const moved = (id: string, step: number, all: BoardState['columns']) => {
          const { total = 0, fetched = 0, ...rest } = all[id] ?? {};
          // Ушла одна из полученных — следующие сдвинулись на её место.
          return { ...all, [id]: { ...rest, total: Math.max(total + step, 0), fetched: Math.max(fetched + Math.min(step, 0), 0) } };
        };
        const left = moved(placeId(placeValue(card, by)), -1, s.columns);
        const without = lane === null ? s.lanes : shifted(s.lanes, placeValue(card, lane), -1);
        return {
          cards: gone ? s.cards.filter((c) => c.id !== next.id) : s.cards.map((c) => (c.id === next.id ? next : c)),
          columns: gone ? left : moved(at, 1, left),
          lanes: gone || lane === null ? without : shifted(without, placeValue(next, lane), 1),
        };
      });
      if (gone) setNotice(t('“{name}” is saved. You no longer have access to it.', { name: card.name }));
      else if (by in changes && looksAccepted(describe, next)) setNotice(notAcceptedText(next));
      else if (cleared.length > 0) setNotice(t('“{name}” is moved. Cleared, because the value does not fit the new one: {fields}.', { name: card.name, fields: cleared.join(', ') }));
      // Загрузка, начатая до сохранения, вернула бы карточку на прежнее место, а прошедшая за это время могла её уже сосчитать.
      if (loadingRef.current || load !== current.current) reload();
      return next;
    },
    [object, by, lane, describe, onError, loadNames, reload],
  );
  const onProcessCardMoveError = useCallback(
    (error: unknown, { cardId }: KanbanCardMoveParams<RecordData>) => {
      giveFocusBack(String(cardId), error instanceof Cancelled);
      if (error instanceof Cancelled) return;
      onError(error as Error);
      if (loadingRef.current) keepError.current = true;
      // Ответ не дошёл — запись могла и сохраниться; запись поменяли раньше — показать, какой она стала.
      if (isUncertain(error as Error) || (error instanceof ApiError && clashingFields(error) !== null)) {
        keepError.current = true;
        reload();
      }
    },
    [onError, reload, giveFocusBack],
  );

  const onCardMove = useCallback(({ cardId }: KanbanCardMoveParams<RecordData>) => giveFocusBack(String(cardId)), [giveFocusBack]);

  const writable = useMemo(() => {
    const fields = describeFor(describe, 'edit').fields;
    const open = (name: string | null) => describe.permissions.edit && fields.some((f) => f.name === name && !f.read_only);
    return { column: open(by), lane: open(lane) };
  }, [describe, by, lane]);
  const isCardDraggable = useCallback(
    (card: RecordData) => (writable.column || writable.lane) && card._access?.edit === true,
    [writable],
  );
  /** Можно ли поставить запись на это место: колонка и дорожка могут зависеть друг от друга, поэтому сверяются новые значения. */
  const fits = useCallback(
    (field: FieldMeta, card: RecordData, columnId: string, laneId: string | undefined) => {
      const target = { ...card, [by]: placeIdValue(columnId), ...(lane === null || laneId === undefined ? {} : { [lane]: placeIdValue(laneId) }) };
      return fitsField(describe, field, target, placeValue(target, field.name));
    },
    [describe, by, lane],
  );
  const isValidCardMove = useCallback<NonNullable<KanbanProps<RecordData>['isValidCardMove']>>(
    ({ card, from, to }) =>
      (to.columnId === from.columnId || (writable.column && fits(columnField, card, to.columnId, to.laneId))) &&
      (to.laneId === from.laneId || (laneField !== undefined && writable.lane && fits(laneField, card, to.columnId, to.laneId))),
    [writable, fits, columnField, laneField],
  );
  const getCardColumnValue = useCallback((card: RecordData) => placeValue(card, by), [by]);
  const getCardLaneValue = useCallback((card: RecordData) => (lane === null ? null : placeValue(card, lane)), [lane]);

  // --- Карточка и меню «Move to…» ---
  const [moving, setMoving] = useState<RecordData | null>(null);
  const today = localDay(new Date());
  const company = me?.company_currency;
  const shownFields = useMemo(() => board.fields.flatMap((name) => byName.get(name) ?? []), [board.fields, byName]);
  const renderCard = useCallback<KanbanProps<RecordData>['renderCard']>(
    ({ card }) => {
      // Дорожка уже подписана этим значением. В служебной «Other» значения разные — там поле остаётся.
      const said = lane !== null && lanePlaces.some((place) => place.value === placeValue(card, lane));
      const fields = said ? shownFields.filter((f) => f.name !== lane) : shownFields;
      return <CardContent describe={describe} card={card} fields={fields} names={names} today={today} company={company} onMove={isCardDraggable(card) ? setMoving : null} />;
    },
    [describe, shownFields, lane, lanePlaces, names, today, company, isCardDraggable],
  );
  const moveTo = (card: RecordData, columnId: string, laneId: string | undefined) => {
    setMoving(null);
    // После закрытия окна: оно возвращает фокус на кнопку карточки, которая вот-вот переедет.
    queueMicrotask(() => {
      void apiRef.current?.moveCard(card.id, { columnId, laneId });
      apiRef.current?.focusCard(card.id);
    });
  };

  const { sort = 'name' } = query;
  const sortModel = useMemo(() => [{ field: sort.replace(/^-/, ''), sort: sort.startsWith('-') ? ('desc' as const) : ('asc' as const) }], [sort]);
  const sortOptions = useMemo(() => sortFields.map(({ name, label }) => ({ field: name, label })), [sortFields]);

  return (
    <>
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      {laneField && isReference(laneField) && writable.lane && (
        <AddPerson
          onChoose={(person) => {
            const known = lanePlaces.some((place) => place.value === person.id);
            if (!known) onPerson(person);
            const said = known ? t('{name} already has a lane.', { name: person.name }) : t('{name} has a lane now. It stays until you leave this page.', { name: person.name });
            setNotice(laneFiltered ? `${said} ${t('This list is filtered by {field}: a card you move there may no longer match the filter and leave the board.', { field: laneField.label })}` : said);
          }}
        />
      )}
      <div className="board-box">
        <Kanban<RecordData>
          apiRef={apiRef}
          cards={state.cards}
          columns={columns}
          lanes={lanes}
          getCardColumnValue={getCardColumnValue}
          getCardLaneValue={getCardLaneValue}
          getCardLabel={cardLabel}
          renderCard={renderCard}
          loading={loading}
          sortingMode="server"
          sortOptions={sortOptions}
          sortModel={sortModel}
          onSortModelChange={([next]) => onSort(next ? `${next.sort === 'desc' ? '-' : ''}${next.field}` : null)}
          onColumnLoadMore={onColumnLoadMore}
          isCardDraggable={isCardDraggable}
          isValidCardMove={isValidCardMove}
          processCardMove={processCardMove}
          onCardMove={onCardMove}
          onProcessCardMoveError={onProcessCardMoveError}
          colorScheme="auto"
          localeText={LOCALE_TEXT}
          aria-label={t('{object} by {field}', { object: describe.label, field: columnField.label })}
        />
      </div>
      {moving && (
        <MoveDialog
          card={moving}
          column={{ label: columnField.label, places: columnPlaces, now: placeId(placeValue(moving, by)), open: writable.column, fits: (columnId, laneId) => fits(columnField, moving, columnId, laneId) }}
          lane={laneField && lane !== null ? { label: laneField.label, places: lanePlaces, now: placeId(placeValue(moving, lane)), open: writable.lane, fits: (columnId, laneId) => fits(laneField, moving, columnId, laneId) } : null}
          onMove={(columnId, laneId) => moveTo(moving, columnId, laneId)}
          onClose={() => setMoving(null)}
        />
      )}
      {question && (
        <Modal label={t('Accept the quote')} onClose={() => question.answer(false)}>
          <p>{question.text}</p>
          <div className="form-actions">
            <button type="button" className="primary" onClick={() => question.answer(true)}>
              {t('Accept')}
            </button>
            <button type="button" data-first-focus onClick={() => question.answer(false)}>
              {t('Cancel')}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

const ACTIVE: ListFilter = { conditions: [{ field: 'is_active', op: 'eq', value: true }] };

/** Дорожка человеку, у которого на доске ничего нет: кнопка, за ней — поиск по пользователям. */
function AddPerson({ onChoose }: { onChoose: (person: Person) => void }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLSpanElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    if (open) box.current?.querySelector('input')?.focus();
  }, [open]);
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  return (
    <div className="view-bar board-person">
      <button ref={button} type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t('Add a person’s lane…')}
      </button>
      {open && (
        <span ref={box} onKeyDown={(e) => e.key === 'Escape' && close()}>
          <LookupInput
            id={id}
            object="app_user"
            value=""
            displayName={undefined}
            invalid={false}
            label={t('Whose lane to add')}
            filter={ACTIVE}
            onChange={(chosen, name) => {
              onChoose({ id: chosen, name });
              close();
            }}
          />
        </span>
      )}
    </div>
  );
}

/** Окно поверх страницы: Escape закрывает, фокус из него не уходит — это делает браузер. */
function Modal({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement | null>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    // `autoFocus` здесь не годится: React ставит фокус раньше, чем окно открыто, а окно затем отдаёт его первой кнопке.
    dialog?.querySelector<HTMLElement>('[data-first-focus]')?.focus();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className="card board-dialog"
      aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      {children}
    </dialog>
  );
}

interface Axis {
  label: string;
  places: Place[];
  now: string;
  /** Вправе ли человек менять это поле. */
  open: boolean;
  fits: (columnId: string, laneId: string | undefined) => boolean;
}

interface MoveProps {
  card: RecordData;
  column: Axis;
  lane: Axis | null;
  onMove: (columnId: string, laneId: string | undefined) => void;
  onClose: () => void;
}

/** «Move to…»: то же, что перенос мышью, — для пальца и для далёких колонок. */
function MoveDialog({ card, column, lane, onMove, onClose }: MoveProps) {
  const [chosenColumn, setColumnId] = useState(column.now);
  const [chosenLane, setLaneId] = useState(lane?.now);
  // Зависимый список: выбранное там могло закрыть выбранное здесь, тогда место — прежнее.
  const laneId = lane && chosenLane !== lane.now && !lane.fits(chosenColumn, chosenLane) ? lane.now : chosenLane;
  const columnId = chosenColumn !== column.now && !column.fits(chosenColumn, laneId) ? column.now : chosenColumn;
  const choice = (axis: Axis, value: string | undefined, fits: (id: string) => boolean, change: (id: string) => void) => (
    <label className="field">
      <span>{axis.label}</span>
      <select value={value} disabled={!axis.open} onChange={(e) => change(e.target.value)}>
        {axis.places
          .filter((place) => placeId(place.value) === axis.now || (!place.inactive && fits(placeId(place.value))))
          .map((place) => (
            <option key={placeId(place.value)} value={placeId(place.value)}>
              {place.label || t('No value')}
            </option>
          ))}
        {/* Дорожка за пределом: её место на доске — «Other». */}
        {!axis.places.some((place) => placeId(place.value) === axis.now) && <option value={axis.now}>{t('As it is')}</option>}
      </select>
    </label>
  );
  return (
    <Modal label={t('Move “{name}”', { name: card.name })} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onMove(columnId, laneId === lane?.now ? undefined : laneId);
        }}
      >
        <h2>{t('Move “{name}”', { name: card.name })}</h2>
        {choice(column, columnId, (id) => column.fits(id, laneId), setColumnId)}
        {lane && choice(lane, laneId, (id) => lane.fits(columnId, id), setLaneId)}
        <div className="form-actions">
          <button type="submit" className="primary" disabled={columnId === column.now && laneId === lane?.now}>
            {t('Move')}
          </button>
          <button type="button" onClick={onClose}>
            {t('Cancel')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Значки задачи: приоритет виден, не читая карточку. */
const PRIORITY_ICONS: Record<string, string> = { High: '▲', Normal: '=', Low: '▼' };

/** Значок вместо строки «подпись: значение»; `null` — у такого поля или значения его нет. */
function fieldIcon(object: string, field: FieldMeta, value: unknown, closed: boolean): ReactNode {
  if (object !== 'task' || typeof value !== 'string') return null;
  const label = `${field.label}: ${formatValue(field, value)}`;
  if (field.name === 'type' && (value === 'Task' || value === 'Call')) {
    const text = closed ? t('{label}, completed', { label }) : label;
    return (
      <span role="img" aria-label={text} title={text}>
        <ActivityIcon icon={value === 'Call' ? 'call' : closed ? 'task' : 'todo'} />
      </span>
    );
  }
  const mark = field.name === 'priority' ? PRIORITY_ICONS[value] : undefined;
  return mark ? (
    <span role="img" aria-label={label} title={label} className={`board-priority board-priority-${value.toLowerCase()}`}>
      {mark}
    </span>
  ) : null;
}

interface CardProps {
  describe: ObjectDescribe;
  card: RecordData;
  fields: FieldMeta[];
  names: NameMap;
  today: string;
  /** Валюта компании. */
  company: string | undefined;
  /** `null` — карточку этому человеку не двигать. */
  onMove: ((card: RecordData) => void) | null;
}

function CardContent({ describe, card, fields, names, today, company, onMove }: CardProps) {
  const icons: ReactNode[] = [];
  const lines: ReactNode[] = [];
  let number: string | null = null;
  for (const field of fields) {
    const value = card[field.name];
    // Незаполненное и «нет» у флажка места на карточке не занимают.
    if (value === null || value === undefined || value === '' || value === false || (Array.isArray(value) && value.length === 0)) continue;
    const icon = fieldIcon(describe.name, field, value, card.is_closed === true);
    if (icon) {
      icons.push(<span key={field.name}>{icon}</span>);
    } else if (field.name === 'number') {
      number = String(value);
    } else {
      const overdue = isOverdue(describe, field, card, today);
      const currency = columnCurrency(describe, field, card, company);
      lines.push(
        <div key={field.name} className={overdue ? 'board-overdue' : undefined}>
          <dt>{field.label}</dt>
          <dd>
            {isReference(field) ? (names[String(value)]?.name ?? t('Not available')) : <Money text={formatValue(field, value, undefined, currency)} currency={currency} />}
            {overdue && ` ${t('(overdue)')}`}
          </dd>
        </div>,
      );
    }
  }
  return (
    <div className="board-card">
      <div className="board-card-top">
        {icons}
        {number !== null && <span className="board-card-number">{number}</span>}
        {onMove && (
          <button type="button" className="board-card-move" aria-label={t('Move “{name}” to…', { name: card.name })} title={t('Move to…')} aria-haspopup="dialog" onClick={() => onMove(card)}>
            ⋯
          </button>
        )}
      </div>
      <Link to={`/o/${describe.name}/${card.id}`}>{card.name}</Link>
      {lines.length > 0 && <dl>{lines}</dl>}
    </div>
  );
}
