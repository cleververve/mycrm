import type { RefObject } from 'react';
import { useBlocker, type Location } from 'react-router-dom';

import { useUnloadWarning } from '../hooks';

/** Страница без открытой вкладки формы: её переключение никуда не уводит. */
function pageOf({ pathname, search }: Location): string {
  const params = new URLSearchParams(search);
  params.delete('tab');
  return `${pathname}?${params.toString()}`;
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
