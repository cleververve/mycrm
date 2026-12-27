import { ApiError } from '../api';
import { t } from './i18n';

/** Неизвестно, выполнил ли сервер запрос: ответ не дошёл. */
export function isUncertain(error: Error): boolean {
  // `flows_busy` — отказ до записи: флоу до сохранения заняты.
  return !(error instanceof ApiError) || (error.status >= 500 && error.code !== 'flows_busy');
}

/** Запрос, который нельзя повторять не глядя: второй раз он записал бы то же самое ещё раз. `look` — предложение, где проверить. */
export function uncertainError(what: string, look: string): Error {
  return new Error(`${t('The answer did not arrive, so this may be recorded already: {what}.', { what })} ${look}`);
}
