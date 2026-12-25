const PATHS: Record<string, string> = {
  event: 'M7 3v2H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2V3h-2v2H9V3H7Zm-2 7h14v9H5v-9Z',
  call: 'M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1.02L6.6 10.8Z',
  task: 'M9 16.2 4.8 12l-1.4 1.4L9 19 21 7l-1.4-1.4L9 16.2Z',
  // Незавершённая задача: пустой флажок. Галочка рядом с ней читалась бы как «сделано».
  todo: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm0 2v14h14V5H5Z',
  email: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm8 7.2L5.5 7h13L12 12.2ZM5 9v8h14V9l-7 5.6L5 9Z',
  chat: 'M4 4h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H9l-5 4v-4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z',
};
/** Знак вида, для которого своего рисунка нет. */
const OTHER = 'M12 5a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z';

/** Знак вида активности; `icon` — из вида, рисунок незнакомого — точка. */
export function ActivityIcon({ icon }: { icon: string }) {
  return (
    <span className={`activity-icon activity-icon-${icon in PATHS ? icon : 'other'}`} aria-hidden="true">
      <svg viewBox="0 0 24 24" width="14" height="14">
        <path fill="currentColor" d={PATHS[icon] ?? OTHER} />
      </svg>
    </span>
  );
}
