import { createContext, useContext, useEffect, useMemo, useState, type RefObject } from 'react';
import { useBlocker, type Location } from 'react-router-dom';

import { useUnloadWarning } from '../hooks';

/** Страница без открытой вкладки формы: её переключение никуда не уводит. */
function pageOf({ pathname, search }: Location): string {
  const params = new URLSearchParams(search);
  params.delete('tab');
  return `${pathname}?${params.toString()}`;
}

/** Карточка записи: ей панели говорят о своём несохранённом, а она о нём переспрашивает и держит Edit и Delete. */
export interface UnsavedPanels {
  report: (what: string, dirty: boolean) => void;
  /** Свой переход панели — к записи, которую она создала, — не переспрашивает. */
  leaving: RefObject<boolean>;
}
export const UnsavedContext = createContext<UnsavedPanels | null>(null);

/** Для карточки: чьё несохранённое на ней есть и что дать панелям. */
export function useUnsavedPanels(leaving: RefObject<boolean>): { unsaved: readonly string[]; panels: UnsavedPanels } {
  const [unsaved, setUnsaved] = useState<readonly string[]>([]);
  const panels = useMemo<UnsavedPanels>(
    () => ({ report: (what, dirty) => setUnsaved((all) => (dirty ? [...all, what] : all.filter((one) => one !== what))), leaving }),
    [leaving],
  );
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
  /** Свой переход — после сохранения или отмены — не переспрашивает. */
  leaving?: RefObject<boolean>;
}

/**
 * Не даёт молча уйти от несохранённого: переспрашивает и при переходе, и при закрытии вкладки.
 * Ставится, только пока несохранённое есть: роутер слушает одного такого сторожа на страницу — последнего,
 * и сторож, которому нечего беречь, отпустил бы переход за всех.
 */
export function LeaveGuard({ question = 'Leave without saving?', leaving }: Props) {
  useUnloadWarning(true);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => leaving?.current !== true && pageOf(currentLocation) !== pageOf(nextLocation),
  );
  if (blocker.state !== 'blocked') return null;
  return (
    <div className="card leave-question" role="alertdialog" aria-label="Unsaved changes">
      <span>{question}</span>
      <button type="button" className="danger" onClick={() => blocker.proceed()}>
        Leave
      </button>
      <button type="button" autoFocus onClick={() => blocker.reset()}>
        Keep editing
      </button>
    </div>
  );
}
