import type { BackupState } from '../api';
import { t } from './i18n';

/** Что сказать администратору; `null` — всё в порядке. */
export function backupWarning({ problem, last }: BackupState): string | null {
  if (problem === null) return null;
  const newest = last === null ? t('There are no copies yet.') : t('The newest copy was made on {date}.', { date: new Date(last * 1000).toLocaleDateString('en-CA') });
  const what = problem === 'failed' ? t('The last daily backup of the database failed.') : t('Daily backups of the database are not being made.');
  const check = t('On the server, run: {command}', { command: 'systemctl --user status mycrm-backup' });
  return `${what} ${newest} ${check}`;
}
