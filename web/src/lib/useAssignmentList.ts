import { useCallback, useEffect, useId, useRef, useState } from 'react';

import {
  LIST_PAGE,
  LIST_PAGE_MAX,
  afterActionError,
  firstPage,
  hasMoreRows,
  listChanged,
  loadedListApplies,
  withNextPage,
  withUpdatedRows,
  type ActionOutcome,
  type FocusTarget,
  type ListAction,
  type ListPage,
  type RowShape,
  type ShownList,
} from './assignments';

/** Перечень после ответа сервера. */
export type Update<T> = (current: T[]) => T[];

/** Чтение перечня: целиком (строки) или страницей. */
type Load<T> = (signal: AbortSignal, page: { offset: number; limit: number }) => Promise<T[] | ListPage<T>>;

const asPage = <T>(loaded: T[] | ListPage<T>): ListPage<T> =>
  Array.isArray(loaded) ? { rows: loaded, total: loaded.length } : loaded;

const toError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Ключ строки добавления в наборе занятых строк: Id с ним не совпадают. */
export const NEW_ROW = '';

/**
 * Общее у панелей-перечней карточки (lib/assignments.ts): загрузка перечня с защитой от
 * устаревшего ответа, занятые строки, запуск действия над строкой и перевод фокуса после него.
 * `source` — что читается (объект и запись карточки): другое значение — перечень читается заново;
 * `load` читает его и зовётся из эффекта с тем `source`, с каким был передан. Перечень, который
 * сервер отдаёт страницами, догружает `showMore`; `shape` узнаёт в нём пришедшую повторно строку.
 */
export function useAssignmentList<T>(source: string, load: Load<T>, shape?: Pick<RowShape<T>, 'key'>) {
  /** Показанная часть перечня; `null` — ещё не загружен или не загрузился. */
  const [shown, setShown] = useState<ShownList<T> | null>(null);
  /** То же без ожидания рендера: догрузка берёт отсюда место следующей страницы сразу после действия. */
  const shownRef = useRef(shown);
  const show = useCallback((next: ShownList<T> | null) => {
    shownRef.current = next;
    setShown(next);
  }, []);
  /** Между страницами перечень изменили в другом месте. */
  const [changed, setChanged] = useState(false);
  /** Догрузка «Show more»: идёт ли она и её ошибка. */
  const [more, setMore] = useState<{ busy: boolean; error: Error | null }>({ busy: false, error: null });
  const moreRequest = useRef<AbortController | null>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const [loadError, setLoadError] = useState<Error | null>(null);
  /** Растёт, когда перечень надо перечитать. */
  const [version, setVersion] = useState(0);
  /** Строки, по которым идёт запрос: их ключи и `NEW_ROW`. */
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<Error | null>(null);
  const [focusTo, setFocusTo] = useState<FocusTarget | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  /** Кнопка строки добавления (Add, Share). */
  const addButton = useRef<HTMLButtonElement>(null);
  /** Сколько действий ответило успехом: по нему видно, что чтение перечня устарело. */
  const answered = useRef(0);
  /** Запросы действий без ответа: сервер мог их уже учесть, и место следующей страницы неизвестно. */
  const running = useRef(new Set<Promise<unknown>>());
  const loadRef = useRef(load);
  loadRef.current = load;
  const idBase = useId();
  const ids = {
    title: `${idBase}-title`,
    /** Поле поиска строки добавления. */
    search: `${idBase}-search`,
    problem: `${idBase}-problem`,
    remove: (key: string) => `${idBase}-remove-${key}`,
    /** Ссылка строки. */
    row: (key: string) => `${idBase}-row-${key}`,
    /** Выбор уровня строки (панель «Sharing»). */
    access: (key: string) => `${idBase}-access-${key}`,
  };

  useEffect(() => {
    const controller = new AbortController();
    const since = answered.current;
    // Пока шло чтение, ответило действие: снимок мог устареть и затёр бы его итог — читаем заново.
    const stale = () => {
      if (loadedListApplies(since, answered.current)) return false;
      setVersion((v) => v + 1);
      return true;
    };
    // Перечитывается столько, сколько было показано (в пределах страницы сервера).
    const limit = Math.min(Math.max(shownRef.current?.next ?? 0, LIST_PAGE), LIST_PAGE_MAX);
    loadRef.current(controller.signal, { offset: 0, limit }).then(
      (loaded) => {
        if (controller.signal.aborted || stale()) return;
        show(firstPage(asPage(loaded)));
        setChanged(false);
        setLoadError(null);
      },
      (e: unknown) => {
        if (controller.signal.aborted || stale()) return;
        // Перечитали, а записи карточки уже нет или она больше не видна — ошибка вместо перечня.
        show(null);
        setLoadError(toError(e));
      },
    );
    return () => {
      controller.abort();
      // Догрузка прежнего перечня к новому не относится.
      moreRequest.current?.abort();
      moreRequest.current = null;
      setMore({ busy: false, error: null });
    };
  }, [source, version, show]);

  // Нажатая кнопка (выбор уровня) на время запроса заблокирована или вовсе ушла вместе со строкой,
  // и фокус потерялся бы; он переходит туда, где с панелью продолжают работать. Недоступное
  // пропускается.
  useEffect(() => {
    if (focusTo === null) return;
    setFocusTo(null);
    let first: HTMLElement | null;
    // Пока шёл запрос, фокус перевели в другое место — там его и оставляем.
    const now = document.activeElement;
    const moved = now !== null && now !== document.body && now !== moreButton.current;
    if (focusTo === 'add') {
      first = addButton.current;
    } else if (focusTo === 'more') {
      if (moved) return;
      first = moreButton.current;
    } else if ('access' in focusTo) {
      if (moved) return;
      first = document.getElementById(ids.access(focusTo.access));
    } else if ('row' in focusTo) {
      if (moved) return;
      first = document.getElementById(ids.row(focusTo.row));
    } else {
      first = focusTo.remove === null ? null : document.getElementById(ids.remove(focusTo.remove));
    }
    const candidates = [first, document.getElementById(ids.search), headingRef.current];
    candidates.find((el) => el !== null && !el.matches(':disabled'))?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- фокус переходит один раз на каждую просьбу, а не при каждой отрисовке
  }, [focusTo]);

  /**
   * Запрос по одной строке: пока он идёт, строка заблокирована; ответ сразу меняет перечень
   * (обновлением от текущего, так что ответы подряд друг друга не затирают). Итог — `ok` или
   * что сделано с ошибкой (`afterActionError`).
   */
  const run = async (action: ListAction, row: string, request: () => Promise<Update<T>>): Promise<ActionOutcome> => {
    setPending((current) => new Set(current).add(row));
    setError(null);
    // Запрос вместе с применением ответа: догрузка, дождавшись его, видит уже новый перечень.
    const applied = (async () => {
      const update = await request();
      answered.current += 1;
      const current = shownRef.current;
      if (current !== null) show(withUpdatedRows(current, update(current.rows)));
    })();
    running.current.add(applied);
    try {
      await applied;
      return 'ok';
    } catch (e) {
      const outcome = afterActionError(action, e);
      if (outcome === 'reload') setVersion((v) => v + 1);
      else setError(toError(e));
      return outcome;
    } finally {
      running.current.delete(applied);
      setPending((current) => {
        const next = new Set(current);
        next.delete(row);
        return next;
      });
    }
  };

  /**
   * Следующая страница перечня. Ответ, во время которого шло или ответило действие, не применяется:
   * страница запрашивается снова, когда действия ответят.
   */
  const showMore = async () => {
    if (moreRequest.current !== null || shownRef.current === null) return;
    const controller = new AbortController();
    moreRequest.current = controller;
    setMore({ busy: true, error: null });
    try {
      for (;;) {
        while (running.current.size > 0) await Promise.allSettled(running.current);
        if (controller.signal.aborted || shownRef.current === null) return;
        const since = answered.current;
        const page = asPage(await loadRef.current(controller.signal, { offset: shownRef.current.next, limit: LIST_PAGE }));
        const current = shownRef.current;
        if (controller.signal.aborted || current === null) return;
        if (running.current.size > 0 || !loadedListApplies(since, answered.current)) continue;
        const key = shape?.key ?? String;
        if (listChanged(current, page)) setChanged(true);
        show(withNextPage({ key }, current, page));
        setMore({ busy: false, error: null });
        const [first] = page.rows;
        setFocusTo(first === undefined ? 'more' : { row: key(first) });
        return;
      }
    } catch (e) {
      if (controller.signal.aborted) return;
      setMore({ busy: false, error: toError(e) });
      setFocusTo('more');
    } finally {
      if (moreRequest.current === controller) moreRequest.current = null;
    }
  };

  return {
    list: shown?.rows ?? null,
    /** Сколько строк в перечне сервера и есть ли незагруженные. */
    total: shown?.total ?? 0,
    hasMore: shown !== null && hasMoreRows(shown),
    /** Перечень изменили в другом месте, пока его листали: часть строк могла не показаться. */
    changed,
    more,
    showMore: () => void showMore(),
    moreButton,
    loadError,
    error,
    pending,
    run,
    /** Перевести фокус после действия (`focusAfterAction`). */
    focus: setFocusTo,
    headingRef,
    addButton,
    ids,
  };
}
