import { ApiError } from '../api';
import { withCode } from './errorCode';
import { t } from './i18n';

/** Отказы до записи: флоу до сохранения заняты; соединения с базой не досталось; документов печатается слишком много. Обрыв посреди работы — другой код, `connection_lost`. */
const NOT_STARTED = ['flows_busy', 'unavailable', 'busy'];

/** Неизвестно, выполнил ли сервер запрос: ответ не дошёл. */
export function isUncertain(error: Error): boolean {
  return !(error instanceof ApiError) || (error.status >= 500 && !NOT_STARTED.includes(error.code));
}

/** То же после прошлой попытки, о которой так и не узнали: отказ «сервер занят» о ней ничего не говорит. Прочие отказы называют своё. */
export function staysUncertain(before: boolean, error: Error): boolean {
  return isUncertain(error) || (before && (error as ApiError).status >= 500);
}

/** Запрос, который нельзя повторять не глядя: второй раз он записал бы то же самое ещё раз. `look` — предложение, где проверить. */
export function uncertainError(what: string, look: string, cause: Error): Error {
  const message = `${t('The answer did not arrive, so this may be recorded already: {what}.', { what })} ${look}`;
  return new Error(withCode(message, cause instanceof ApiError ? cause.requestId : null));
}
