import { t } from './i18n';

/** Сообщение с номером запроса: по нему причину ищут в журнале сервера (docs/server-log.md). Номер есть только у поломок самого сервера. */
export function withCode(message: string, code: string | null): string {
  return code === null ? message : t('{message} (error code: {code})', { message, code });
}
