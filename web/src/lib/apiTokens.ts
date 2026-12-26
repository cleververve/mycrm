import type { ApiToken } from '../api';
import { formatDateTime } from './fields';
import { t } from './i18n';

// Токены программ на карточке пользователя (docs/program-access.md): тексты и сроки панели «API tokens».

export const TOKENS_HINT =
  t('A program that sends a token works with records as this user, with the rights of this user. It cannot change the setup.');
export const COPY_NOW = t('Copy the token now: it will not be shown again. Whoever has it can do what this user can.');
export const NO_TOKENS = t('No programs sign in as this user.');
export const REVOKE_QUESTION = t('Programs that use it will stop working at once.');
export const NO_END_HINT = t('This token will work until you revoke it.');
export const SYSTEM_USER_HINT = t('The system user cannot have API tokens.');
export const INACTIVE_USER_HINT = t('This user is not active: the tokens do not work, and new ones cannot be created.');

export const MAX_TOKEN_NAME = 80;

const days = (count: number) => t('{count, plural, one {# day} other {# days}}', { count });
const withoutEnd = () => t('Never', {}, 'expiry');

/** Срок нового токена в днях; пусто — бессрочный. */
export const EXPIRY_OPTIONS = [
  { value: '30', label: days(30) },
  { value: '90', label: days(90) },
  { value: '365', label: days(365) },
  { value: '', label: withoutEnd() },
];
export const DEFAULT_EXPIRY = '365';

export const expiryDays = (value: string): number | null => (value === '' ? null : Number(value));

export function expiryLabel(token: Pick<ApiToken, 'expires_at'>, now: number): string {
  if (token.expires_at === null) return withoutEnd();
  const date = formatDateTime(token.expires_at);
  return Date.parse(token.expires_at) <= now ? t('Expired {date}', { date }) : date;
}

export const lastUsedLabel = (token: Pick<ApiToken, 'last_used_at'>): string =>
  token.last_used_at === null ? t('Never', {}, 'last use') : formatDateTime(token.last_used_at);
