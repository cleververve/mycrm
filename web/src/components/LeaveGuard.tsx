import { createContext, useContext, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useBlocker, type Location } from 'react-router-dom';

import { useUnloadWarning } from '../hooks';
import { t } from '../lib/i18n';

/** Страница без открытой вкладки формы: её переключение никуда не уводит. */
function pageOf({ pathname, search }: Location): string {
  const params = new URLSearchParams(search);
  params.delete('tab');
  return `${pathname}?${params.toString()}`;
}

/** Карточка записи: ей панели говорят о своём несохранённом, а она о нём переспрашивает и держит Edit и Delete. */
export interface UnsavedPanels {
  report: (what: string, dirty: boolean) => void;
  /** Перед своим переходом — к записи, которую панель создала: её набранное сохранено, а о чужом спросят. */
  leave: (what: string) => void;
}
export const UnsavedContext = createContext<UnsavedPanels | null>(null);

/** Для карточки: чьё несохранённое на ней есть и что дать панелям. */
export function useUnsavedPanels(leaving: RefObject<boolean>): { unsaved: readonly string[]; panels: UnsavedPanels } {
  const [unsaved, setUnsaved] = useState<readonly string[]>([]);
  const panels = useMemo<UnsavedPanels>(() => {
    let now: readonly string[] = [];
    const report = (what: string, dirty: boolean) => {
      now = dirty ? [...now, what] : now.filter((one) => one !== what);
      setUnsaved(now);
    };
    return {
      report,
      leave: (what) => {
        report(what, false);
        leaving.current = now.length === 0;
      },
    };
  }, [leaving]);
  return { unsaved, panels };
}

/** Несохранённое панели; `what` — что сохранить, с артиклем: «the lines». Возвращает карточку, если панель стоит на ней. */
export function useUnsaved(what: string, dirty: boolean): UnsavedPanels | null {
  const page = useContext(UnsavedContext);
  const report = page?.report;
  useEffect(() => {
    if (!dirty || !report) return;
    report(what, true);
    return () => report(what, false);
  }, [what, dirty, report]);
  return page;
}

interface Props {
  question?: string;
  /** Что под угрозой, если не набранное, и как остаться. */
  title?: string;
  stay?: string;
  /** Свой переход — после сохранения или отмены — не переспрашивает. */
  leaving?: RefObject<boolean>;
}

/**
 * Не даёт молча уйти от несохранённого: переспрашивает и при переходе, и при закрытии вкладки.
 * Ставится, только пока несохранённое есть: роутер слушает одного такого сторожа на страницу — последнего,
 * и сторож, которому нечего беречь, отпустил бы переход за всех.
 */
export function LeaveGuard({ question = t('Leave without saving?'), title = t('Unsaved changes'), stay = t('Keep editing'), leaving }: Props) {
  useUnloadWarning(true);
  /** Откуда уходили: остались — фокус возвращается туда. */
  const from = useRef<Element | null>(null);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    const blocked = leaving?.current !== true && pageOf(currentLocation) !== pageOf(nextLocation);
    if (blocked) from.current = document.activeElement;
    return blocked;
  });
  if (blocker.state !== 'blocked') return null;
  return (
    <div className="card leave-question" role="alertdialog" aria-label={title}>
      <span>{question}</span>
      <button type="button" className="danger" onClick={() => blocker.proceed()}>
        {t('Leave')}
      </button>
      <button
        type="button"
        autoFocus
        onClick={() => {
          if (from.current instanceof HTMLElement) from.current.focus();
          blocker.reset();
        }}
      >
        {stay}
      </button>
    </div>
  );
}
