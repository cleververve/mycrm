// Язык страницы: какой взять, откуда словарь и когда начать заново (docs/translations.md).
import { known, language, setTexts, type LanguageState } from './i18n';

/** Словари из поставки, по одному на язык: грузится только нужный. */
const shipped = import.meta.glob<Record<string, string>>('../../../locale/*/interface.json', { import: 'default' });

const REMEMBERED = 'mycrm.language';
const ENGLISH: LanguageState = { code: 'en', locale: null, direction: 'ltr', texts: {} };

/** Настройки, где правят сами названия: им сервер отдаёт исходные, а не перевод. */
const SOURCE_PAGES = /^\/(setup|apps|home\/setup|sales-plans|config-rules|billing-settings|currencies|quote-templates|price-rules|price-procedures|languages|custom-labels)(\/|$)/;

/** Язык для запроса к серверу; `null` — исходные названия. */
export function requestLanguage(path = typeof window === 'undefined' ? '' : window.location.pathname): string | null {
  return language().code === 'en' || SOURCE_PAGES.test(path) ? null : language().code;
}

/** Название из стандартной страницы записи: в редакторе — исходное, чтобы сохранилось оно, а не перевод. Само оно помечено `msg`. */
export const standardTitle = (source: string) => (requestLanguage() === null ? source : known(source));

/** Язык, который сервер назначил этой странице: выбран пользователем, а до входа — у компании. */
export async function askLanguage(): Promise<LanguageState | null> {
  try {
    const response = await fetch('/api/language', { signal: AbortSignal.timeout(10_000) });
    return response.ok ? ((await response.json()) as LanguageState) : null;
  } catch {
    return null;
  }
}

/** Готовит тексты до первой отрисовки. Сервер молчит — язык прошлого раза: сообщение об этом тоже нужно на нём. */
export async function startLanguage(): Promise<void> {
  const state = (await askLanguage()) ?? remembered();
  setTexts(state, await dictionary(state.code));
  try {
    localStorage.setItem(REMEMBERED, JSON.stringify({ ...state, texts: {} }));
  } catch {
    // Хранилище закрыто: язык просто не запомнится.
  }
  document.documentElement.lang = state.code;
  document.documentElement.dir = state.direction;
}

/** Открыть страницу заново, если язык пользователя не тот, на котором она показана. `true` — уже открывается. */
export async function restartInOwnLanguage(reload = () => window.location.reload()): Promise<boolean> {
  const [now, wanted] = [language(), await askLanguage()];
  if (!wanted || (wanted.code === now.code && wanted.locale === now.locale && sameTexts(wanted.texts, now.texts))) return false;
  reload();
  return true;
}

function sameTexts(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function remembered(): LanguageState {
  try {
    const saved = JSON.parse(localStorage.getItem(REMEMBERED) ?? 'null') as LanguageState | null;
    return saved && typeof saved.code === 'string' ? { ...ENGLISH, ...saved } : ENGLISH;
  } catch {
    return ENGLISH;
  }
}

async function dictionary(code: string): Promise<Record<string, string>> {
  try {
    return (await shipped[`../../../locale/${code}/interface.json`]?.()) ?? {};
  } catch {
    return {};
  }
}
