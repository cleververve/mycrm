import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  Kanban,
  useKanbanApiRef,
  type KanbanCardMoveParams,
  type KanbanColumnDef,
  type KanbanLaneDef,
  type KanbanProps,
} from '@cleververve/datagrid/kanban';
import '@cleververve/datagrid/kanban/style.css';

import { ApiError, api, type Board, type BoardCounts, type FieldMeta, type ListQuery, type NameMap, type ObjectDescribe, type RecordData } from '../api';
import { useObjects } from '../App';
import { acceptQuestion, looksAccepted, notAcceptedText, wouldAccept } from '../lib/acceptance';
import { isOverdue, peoplePlaces, picklistPlaces, placeId, placeValue, type Place } from '../lib/board';
import { allowedPicklistValues, clashingFields, describeFor, formatValue, isReference, lookupIds, withSeen, type FormValues } from '../lib/fields';
import { localDay } from '../lib/periods';
import { isUncertain } from '../lib/uncertain';
import { ActivityIcon } from './ActivityIcon';

const PAGE = 50;
/** Больше названий за один запрос сервер не отдаёт. */
const NAMES = 500;

interface ColumnState {
  total: number;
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
  /** Поля, по которым можно упорядочить карточки; `sort` — как в `query`. */
  sortFields: FieldMeta[];
  onSort: (sort: string | null) => void;
  /** Ответ сервера на загрузку: сколько завершённых записей не показано. */
  onCounts: (counts: BoardCounts) => void;
  /** Текст отказа над доской; `null` — убрать. */
  onError: (error: Error | null) => void;
}

/** Список записей доской (docs/board.md). При смене объекта или полей колонок и дорожек нужен новый `key`. */
export default function RecordBoard({ describe, board, query, version, sortFields, onSort, onCounts, onError }: Props) {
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
  const loadNames = useCallback(async (records: RecordData[], more: (string | null)[], signal?: AbortSignal) => {
    const ids = [...new Set([...lookupIds(linked, records), ...more.filter((id) => id !== null)])].filter((id) => !asked.current.has(id));
    for (let at = 0; at < ids.length; at += NAMES) {
      const part = ids.slice(at, at + NAMES);
      const found = await api.names(part, signal);
      for (const id of part) asked.current.add(id);
      setNames((current) => ({ ...current, ...found }));
    }
  }, [linked]);

  // --- Загрузка ---
  useEffect(() => {
    const controller = new AbortController();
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
      setState({ cards, lanes, columns: Object.fromEntries(filled.map(({ value }, index) => [placeId(value), { total: lists[index]!.total }])) });
      setLoading(false);
      onCounts(counts);
      if (!keepError.current) onError(null);
      keepError.current = false;
    })().catch((error: unknown) => {
      if (signal.aborted) return;
      setLoading(false);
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
      return peoplePlaces(state.lanes.filter(({ total }) => total > 0).map(({ value }) => value), me, (id) => names[id]?.name ?? null);
    }
    return picklistPlaces(laneField, (value) => state.lanes.some((l) => l.value === value && l.total > 0));
  }, [laneField, state.lanes, me, names]);
  const lanes = useMemo<KanbanLaneDef[] | undefined>(
    () => (laneField ? lanePlaces.map((place) => ({ ...place, id: placeId(place.value), total: state.lanes.find((l) => l.value === place.value)?.total ?? 0 })) : undefined),
    [laneField, lanePlaces, state.lanes],
  );

  const onColumnLoadMore = useCallback(
    async ({ columnId: id }: { columnId: string }) => {
      const place = columnPlaces.find((p) => placeId(p.value) === id);
      if (!place) return;
      const patch = (change: Partial<ColumnState>) =>
        setState((s) => ({ ...s, columns: { ...s.columns, [id]: { total: 0, ...s.columns[id], ...change } } }));
      patch({ loading: true, error: null });
      try {
        const list = await api.listColumn(object, { field: by, value: place.value }, closedDays, { ...query, limit: PAGE, offset: loaded[id] ?? 0, access: true });
        await loadNames(list.records, []);
        setState((s) => {
          // Карточка, которую успели перенести сюда или отсюда, уже есть на доске: своя версия новее.
          const known = new Set(s.cards.map((card) => card.id));
          return {
            ...s,
            cards: [...s.cards, ...list.records.filter((card) => !known.has(card.id))],
            columns: { ...s.columns, [id]: { total: list.total, loading: false, error: null } },
          };
        });
      } catch (error) {
        patch({ loading: false, error: (error as Error).message });
      }
    },
    [object, by, query, closedDays, columnPlaces, loaded, loadNames],
  );

  // --- Перенос ---
  /** Вопрос перед тем, что нельзя отменить: перенос ждёт ответа. */
  const [question, setQuestion] = useState<{ text: string; answer: (yes: boolean) => void } | null>(null);
  const processCardMove = useCallback(
    async ({ card, from, to, toValues }: KanbanCardMoveParams<RecordData>) => {
      onError(null);
      setNotice(null);
      const changes: Record<string, unknown> = {
        ...(to.columnId === from.columnId ? {} : { [by]: toValues.column }),
        ...(lane === null || to.laneId === from.laneId ? {} : { [lane]: toValues.lane }),
      };
      if (wouldAccept(describe, card, changes)) {
        const yes = await new Promise<boolean>((answer) => setQuestion({ text: acceptQuestion(1), answer }));
        setQuestion(null);
        if (!yes) throw new Cancelled('Nothing is changed.');
      }
      const saved = await api.updateRecord(object, card.id, withSeen(changes, card));
      const next: RecordData = { ...card, ...saved };
      const gone = next._access?.read === false;
      // Триггер мог поставить людей, чьих имён на доске ещё нет; без имени карточка всё равно верна.
      if (!gone) await loadNames([next], []).catch(() => undefined);
      setState((s) => {
        const at = placeId(placeValue(next, by)); // и другое значение тоже
        const moved = (id: string, step: number, all: BoardState['columns']) => ({
          ...all,
          [id]: { ...all[id], total: Math.max((all[id]?.total ?? 0) + step, 0) },
        });
        const left = moved(placeId(placeValue(card, by)), -1, s.columns);
        const without = lane === null ? s.lanes : shifted(s.lanes, placeValue(card, lane), -1);
        return {
          cards: gone ? s.cards.filter((c) => c.id !== next.id) : s.cards.map((c) => (c.id === next.id ? next : c)),
          columns: gone ? left : moved(at, 1, left),
          lanes: gone || lane === null ? without : shifted(without, placeValue(next, lane), 1),
        };
      });
      if (gone) setNotice(`“${card.name}” is saved. You no longer have access to it.`);
      else if (by in changes && looksAccepted(describe, next)) setNotice(notAcceptedText(next));
      // Загрузка, начатая до сохранения, вернула бы карточку на прежнее место.
      if (loadingRef.current) reload();
      return next;
    },
    [object, by, lane, describe, onError, loadNames, reload],
  );
  const onProcessCardMoveError = useCallback(
    (error: unknown) => {
      if (error instanceof Cancelled) return;
      onError(error as Error);
      // Ответ не дошёл — запись могла и сохраниться; запись поменяли раньше — показать, какой она стала.
      if (isUncertain(error as Error) || (error instanceof ApiError && clashingFields(error) !== null)) {
        keepError.current = true;
        reload();
      }
    },
    [onError, reload],
  );

  const writable = useMemo(() => {
    const fields = describeFor(describe, 'edit').fields;
    const open = (name: string | null) => describe.permissions.edit && fields.some((f) => f.name === name && !f.read_only);
    return { column: open(by), lane: open(lane) };
  }, [describe, by, lane]);
  const isCardDraggable = useCallback(
    (card: RecordData) => (writable.column || writable.lane) && card._access?.edit === true,
    [writable],
  );
  /** Можно ли поставить `field` этой записи такое значение: зависимый список — только доступные при управляющем поле. */
  const fits = useCallback(
    (field: FieldMeta, card: RecordData, id: string) => {
      if (id === 'none') return !field.required;
      return isReference(field) || allowedPicklistValues(field, card as FormValues, describe.fields).some(({ value }) => placeId(value) === id);
    },
    [describe],
  );
  const isValidCardMove = useCallback<NonNullable<KanbanProps<RecordData>['isValidCardMove']>>(
    ({ card, from, to }) =>
      (to.columnId === from.columnId || (writable.column && fits(columnField, card, to.columnId))) &&
      (to.laneId === from.laneId || (laneField !== undefined && writable.lane && fits(laneField, card, to.laneId ?? 'none'))),
    [writable, fits, columnField, laneField],
  );
  const getCardColumnValue = useCallback((card: RecordData) => placeValue(card, by), [by]);
  const getCardLaneValue = useCallback((card: RecordData) => (lane === null ? null : placeValue(card, lane)), [lane]);

  // --- Карточка и меню «Move to…» ---
  const [moving, setMoving] = useState<RecordData | null>(null);
  const today = localDay(new Date());
  const shownFields = useMemo(() => board.fields.flatMap((name) => byName.get(name) ?? []), [board.fields, byName]);
  const renderCard = useCallback<KanbanProps<RecordData>['renderCard']>(
    ({ card }) => (
      <CardContent describe={describe} card={card} fields={shownFields} names={names} today={today} onMove={isCardDraggable(card) ? setMoving : null} />
    ),
    [describe, shownFields, names, today, isCardDraggable],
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
          onProcessCardMoveError={onProcessCardMoveError}
          colorScheme="auto"
          aria-label={`${describe.label} by ${columnField.label}`}
        />
      </div>
      {moving && (
        <MoveDialog
          card={moving}
          column={{ label: columnField.label, places: columnPlaces, now: placeId(placeValue(moving, by)), open: writable.column, fits: (id) => fits(columnField, moving, id) }}
          lane={laneField && lane !== null ? { label: laneField.label, places: lanePlaces, now: placeId(placeValue(moving, lane)), open: writable.lane, fits: (id) => fits(laneField, moving, id) } : null}
          onMove={(columnId, laneId) => moveTo(moving, columnId, laneId)}
          onClose={() => setMoving(null)}
        />
      )}
      {question && (
        <Modal label="Accept the quote" onClose={() => question.answer(false)}>
          <p>{question.text}</p>
          <div className="form-actions">
            <button type="button" className="primary" onClick={() => question.answer(true)}>
              Accept
            </button>
            <button type="button" autoFocus onClick={() => question.answer(false)}>
              Cancel
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

/** Окно поверх страницы: Escape закрывает, фокус из него не уходит — это делает браузер. */
function Modal({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement | null>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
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
  fits: (id: string) => boolean;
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
  const [columnId, setColumnId] = useState(column.now);
  const [laneId, setLaneId] = useState(lane?.now);
  const choice = (axis: Axis, value: string | undefined, change: (id: string) => void) => (
    <label className="field">
      <span>{axis.label}</span>
      <select value={value} disabled={!axis.open} onChange={(e) => change(e.target.value)}>
        {axis.places
          .filter((place) => placeId(place.value) === axis.now || (!place.inactive && axis.fits(placeId(place.value))))
          .map((place) => (
            <option key={placeId(place.value)} value={placeId(place.value)}>
              {place.label || 'No value'}
            </option>
          ))}
        {/* Дорожка за пределом: её место на доске — «Other». */}
        {!axis.places.some((place) => placeId(place.value) === axis.now) && <option value={axis.now}>As it is</option>}
      </select>
    </label>
  );
  return (
    <Modal label={`Move “${card.name}”`} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onMove(columnId, laneId === lane?.now ? undefined : laneId);
        }}
      >
        <h2>Move “{card.name}”</h2>
        {choice(column, columnId, setColumnId)}
        {lane && choice(lane, laneId, setLaneId)}
        <div className="form-actions">
          <button type="submit" className="primary" disabled={columnId === column.now && laneId === lane?.now}>
            Move
          </button>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Значки задачи: приоритет виден, не читая карточку. */
const PRIORITY_ICONS: Record<string, string> = { High: '▲', Normal: '=', Low: '▼' };

/** Значок вместо строки «подпись: значение»; `null` — у такого поля или значения его нет. */
function fieldIcon(object: string, field: FieldMeta, value: unknown): ReactNode {
  if (object !== 'task' || typeof value !== 'string') return null;
  const label = `${field.label}: ${formatValue(field, value)}`;
  if (field.name === 'type' && (value === 'Task' || value === 'Call')) {
    return (
      <span role="img" aria-label={label} title={label}>
        <ActivityIcon icon={value === 'Task' ? 'task' : 'call'} />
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
  /** `null` — карточку этому человеку не двигать. */
  onMove: ((card: RecordData) => void) | null;
}

function CardContent({ describe, card, fields, names, today, onMove }: CardProps) {
  const icons: ReactNode[] = [];
  const lines: ReactNode[] = [];
  let number: string | null = null;
  for (const field of fields) {
    const value = card[field.name];
    // Незаполненное и «нет» у флажка места на карточке не занимают.
    if (value === null || value === undefined || value === '' || value === false || (Array.isArray(value) && value.length === 0)) continue;
    const icon = fieldIcon(describe.name, field, value);
    if (icon) {
      icons.push(<span key={field.name}>{icon}</span>);
    } else if (field.name === 'number') {
      number = String(value);
    } else {
      const overdue = isOverdue(describe, field, card, today);
      lines.push(
        <div key={field.name} className={overdue ? 'board-overdue' : undefined}>
          <dt>{field.label}</dt>
          <dd>
            {isReference(field) ? (names[String(value)]?.name ?? 'Not available') : formatValue(field, value)}
            {overdue && ' (overdue)'}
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
          <button type="button" className="board-card-move" aria-label={`Move “${card.name}” to…`} title="Move to…" aria-haspopup="dialog" onClick={() => onMove(card)}>
            ⋯
          </button>
        )}
      </div>
      <Link to={`/o/${describe.name}/${card.id}`}>{card.name}</Link>
      {lines.length > 0 && <dl>{lines}</dl>}
    </div>
  );
}
