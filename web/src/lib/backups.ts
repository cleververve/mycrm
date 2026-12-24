import type { BackupState } from '../api';

/** Что сказать администратору; `null` — всё в порядке. */
export function backupWarning({ problem, last }: BackupState): string | null {
  if (problem === null) return null;
  const newest = last === null ? 'There are no copies yet.' : `The newest copy was made on ${new Date(last * 1000).toLocaleDateString('en-CA')}.`;
  const what = problem === 'failed' ? 'The last daily backup of the database failed.' : 'Daily backups of the database are not being made.';
  return `${what} ${newest} On the server, run: systemctl --user status mycrm-backup`;
}
