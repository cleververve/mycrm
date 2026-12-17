import { useEffect, useId, useRef, useState } from 'react';

import {
  afterActionError,
  loadedListApplies,
  type ActionOutcome,
  type FocusTarget,
  type ListAction,
} from './assignments';

/** Перечень после ответа сервера. */
export type Update<T> = (current: T[]) => T[];

const toError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Ключ строки добавления в наборе занятых строк: Id с ним не совпадают. */
export const NEW_ROW = '';

/**
 * Общее у панелей-перечней карточки (lib/assignments.ts): загрузка перечня с защитой от
 * устаревшего ответа, занятые строки, запуск действия над строкой и перевод фокуса после него.
 * `source` — что читается (объект и запись карточки): другое значение — перечень читается заново;
 * `load` читает его и зовётся из эффекта с тем `source`, с каким был передан.
 */
export function useAssignmentList<T>(source: string, load: (signal: AbortSignal) => Promise<T[]>) {
  /** Перечень; `null` — ещё не загружен или не загрузился. */
  const [list, setList] = useState<T[] | null>(null);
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
  const loadRef = useRef(load);
  loadRef.current = load;
  const idBase = useId();
  const ids = {
    title: `${idBase}-title`,
    /** Поле поиска строки добавления. */
    search: `${idBase}-search`,
    problem: `${idBase}-problem`,
    remove: (key: string) => `${idBase}-remove-${key}`,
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
    loadRef.current(controller.signal).then(
      (loaded) => {
        if (controller.signal.aborted || stale()) return;
        setList(loaded);
        setLoadError(null);
      },
      (e: unknown) => {
        if (controller.signal.aborted || stale()) return;
        // Перечитали, а записи карточки уже нет или она больше не видна — ошибка вместо перечня.
        setList(null);
        setLoadError(toError(e));
      },
    );
    return () => controller.abort();
  }, [source, version]);

  // Нажатая кнопка (выбор уровня) на время запроса заблокирована или вовсе ушла вместе со строкой,
  // и фокус потерялся бы; он переходит туда, где с панелью продолжают работать. Недоступное
  // пропускается.
  useEffect(() => {
    if (focusTo === null) return;
    setFocusTo(null);
    let first: HTMLElement | null;
    if (focusTo === 'add') {
      first = addButton.current;
    } else if ('access' in focusTo) {
      // Пока уровень сохранялся, фокус перевели в другое место — там его и оставляем.
      const now = document.activeElement;
      if (now !== null && now !== document.body) return;
      first = document.getElementById(ids.access(focusTo.access));
    } else {
      first = focusTo.remove === null ? null : document.getElementById(ids.remove(focusTo.remove));
    }
    const candidates = [first, document.getElementById(ids.search), headingRef.current];
    candidates.find((el) => el !== null && !el.matches(':disabled'))?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTo]);

  /**
   * Запрос по одной строке: пока он идёт, строка заблокирована; ответ сразу меняет перечень
   * (обновлением от текущего, так что ответы подряд друг друга не затирают). Итог — `ok` или
   * что сделано с ошибкой (`afterActionError`).
   */
  const run = async (action: ListAction, row: string, request: () => Promise<Update<T>>): Promise<ActionOutcome> => {
    setPending((current) => new Set(current).add(row));
    setError(null);
    try {
      const update = await request();
      answered.current += 1;
      setList((current) => current && update(current));
      return 'ok';
    } catch (e) {
      const outcome = afterActionError(action, e);
      if (outcome === 'reload') setVersion((v) => v + 1);
      else setError(toError(e));
      return outcome;
    } finally {
      setPending((current) => {
        const next = new Set(current);
        next.delete(row);
        return next;
      });
    }
  };

  return {
    list,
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
