import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';

import { api, ApiError, type FormulaInput, type RevealedField } from './api';

export interface AsyncState<T> {
  /** Последние успешно загруженные данные; остаются на экране, пока грузятся новые. */
  data: T | null;
  error: Error | null;
  loading: boolean;
  reload: () => void;
  /** Подменяет данные без запроса, например ответом сервера на изменение. */
  setData: (data: T) => void;
}

/** Загрузки, на которые сервер ответил «сессии нет»: ждут, пока пользователь войдёт снова. */
const waiting = new Set<() => void>();

/** Тот же пользователь вошёл снова: страница, не загрузившаяся без сеанса, загружается. */
export function retryAfterSignIn(): void {
  for (const retry of [...waiting]) retry();
}

/**
 * Загружает данные при изменении `deps`; устаревший запрос отменяется. `keep` — не удалось перечитать, а прежние данные
 * остаются вместе с ошибкой: для блока с несохранённым вводом, чьи `deps` всегда об одной и той же записи.
 */
export function useAsync<T>(load: (signal: AbortSignal) => Promise<T>, deps: readonly unknown[], { keep = false } = {}): AsyncState<T> {
  const [state, setState] = useState<{ data: T | null; error: Error | null; loading: boolean }>({
    data: null,
    error: null,
    loading: true,
  });
  const [version, setVersion] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    const controller = new AbortController();
    const retry = () => setVersion((v) => v + 1);
    setState((s) => ({ ...s, loading: true }));
    loadRef.current(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ data, error: null, loading: false });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        // Вход уже показан поверх страницы (`App`): она остаётся как была.
        if (error instanceof ApiError && error.code === 'unauthorized') return void waiting.add(retry);
        const failure = error instanceof Error ? error : new Error(String(error));
        setState((s) => ({ data: keep ? s.data : null, error: failure, loading: false }));
      },
    );
    return () => {
      controller.abort();
      waiting.delete(retry);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- зависимости называет тот, кто загружает; функция — всегда последняя
  }, [...deps, version]);

  // `loading` — сразу, а не эффектом: до него по прежним данным успели бы нажать кнопку.
  const reload = useCallback(() => {
    setState((s) => ({ ...s, loading: true }));
    setVersion((v) => v + 1);
  }, []);
  const setData = useCallback((data: T) => setState({ data, error: null, loading: false }), []);
  return { ...state, reload, setData };
}

/** Значение, которое обновляется не чаще, чем раз в `delayMs` после последнего изменения. */
export function useDebounced<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function watchVisibility(changed: () => void): () => void {
  document.addEventListener('visibilitychange', changed);
  return () => document.removeEventListener('visibilitychange', changed);
}

/** Видна ли вкладка браузера. */
export function useTabVisible(): boolean {
  return useSyncExternalStore(watchVisibility, () => document.visibilityState !== 'hidden');
}

/** Пока есть несохранённое, закрытие вкладки переспрашивает. */
export function useUnloadWarning(active: boolean): void {
  // Вместе с экраном, а не после него: увидев «Saved», вкладку закрывают без вопроса.
  useLayoutEffect(() => {
    if (!active) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [active]);
}

/** Итог проверки формулы: отказ либо поля, которые она покажет ролям, от которых они скрыты. */
export interface FormulaCheck {
  error: Error | null;
  reveals: RevealedField[];
}

/**
 * Проверяет формулу на сервере, когда её перестали менять. `checked` — итог для нынешнего текста, `null` —
 * его ещё нет; `failed` — проверить не удалось, повтор через 5 с; `run` проверяет сразу, `current` её ответа — текст с тех пор не менялся. `input: null` — проверять нечего.
 */
export function useFormulaCheck(object: string, input: FormulaInput | null) {
  const [done, setDone] = useState<(FormulaCheck & { key: string }) | null>(null);
  /** Сбой связи: он не о формуле, поэтому проверка повторяется сама. */
  const [failure, setFailure] = useState<{ key: string; error: Error } | null>(null);
  const key = JSON.stringify([object, input]);
  const latest = useRef({ key, object, input });
  latest.current = { key, object, input };

  const run = useCallback(async (): Promise<FormulaCheck & { current: boolean }> => {
    const asked = latest.current;
    if (!asked.input) return { error: null, reveals: [], current: true };
    const result: FormulaCheck = await api.checkFormula(asked.object, asked.input).then(
      (reveals) => ({ error: null, reveals }),
      (e: unknown) => ({ error: e instanceof Error ? e : new Error(String(e)), reveals: [] }),
    );
    // Пока ждали ответа, текст могли изменить: итог уже не о нём.
    const current = latest.current.key === asked.key;
    const about = result.error === null || (result.error instanceof ApiError && result.error.code === 'invalid_formula');
    if (current && about) setDone({ ...result, key: asked.key });
    if (current) setFailure(about || !result.error ? null : { key: asked.key, error: result.error });
    return { ...result, current };
  }, []);

  const checked = done?.key === key ? done : null;
  const waiting = input !== null && checked === null;
  const failed = waiting && failure?.key === key ? failure : null;
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => void run(), failed ? 5000 : 600);
    return () => clearTimeout(timer);
  }, [key, waiting, run, failed]);
  return { checked, failed: failed?.error ?? null, run };
}

/**
 * Нажатая кнопка ушла вместе со сменой `state`: фокус — на то, что пришло ей на смену, а не в начало страницы.
 * Первая отрисовка фокуса не берёт, и там, где он уже есть, он остаётся.
 */
export function useFocusAfter(state: unknown, target: () => HTMLElement | null | undefined): void {
  const before = useRef(state);
  useLayoutEffect(() => {
    if (before.current === state) return;
    before.current = state;
    const now = document.activeElement;
    const next = target();
    // Щелчок мимо полей оставляет фокус на странице вокруг них.
    if (next && (now === null || now.contains(next))) next.focus();
  });
}

const PRODUCT = 'mycrm';

/**
 * Название вкладки браузера — заголовок открытой страницы и раздел над ним: «Acme · Account · mycrm». Берётся с самой
 * страницы: заголовок у каждой свой, приходит вместе с данными и меняется при сохранении.
 */
export function usePageTitle(page: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const root = page.current;
    if (!root) return;
    const show = () => {
      const heading = root.querySelector('h1');
      const parts = [heading, heading?.parentElement?.querySelector('.crumb')].map((part) => part?.textContent.trim());
      const title = [...parts, PRODUCT].filter(Boolean).join(' · ');
      if (document.title !== title) document.title = title;
    };
    show();
    const observer = new MutationObserver(show);
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      document.title = PRODUCT;
    };
  }, [page]);
}
