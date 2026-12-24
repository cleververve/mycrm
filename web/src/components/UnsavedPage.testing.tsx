import type { ReactNode } from 'react';
import { useRef } from 'react';

import { LeaveGuard, UnsavedContext, useUnsavedPanels } from './LeaveGuard';

/** Карточка записи для тестов панелей: переспрашивает об их несохранённом, как настоящая. */
export function UnsavedPage({ children }: { children: ReactNode }) {
  const leaving = useRef(false);
  const { unsaved, panels } = useUnsavedPanels(leaving);
  return (
    <UnsavedContext value={panels}>
      <p data-testid="unsaved">{unsaved.join()}</p>
      {unsaved.length > 0 && <LeaveGuard leaving={leaving} />}
      {children}
    </UnsavedContext>
  );
}
