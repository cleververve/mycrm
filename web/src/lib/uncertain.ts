import { ApiError } from '../api';

/** Неизвестно, выполнил ли сервер запрос: ответ не дошёл. */
export function isUncertain(error: Error): boolean {
  return !(error instanceof ApiError) || error.status >= 500;
}

/** Запрос, который нельзя повторять не глядя: второй раз он записал бы то же самое ещё раз. */
export function uncertainError(what: string, look: string): Error {
  return new Error(`The answer did not arrive, so ${what} may be recorded already. ${look} before you try again.`);
}
