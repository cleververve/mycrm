import type { ApiToken } from '../api';
import { formatDateTime } from './fields';

// Токены программ на карточке пользователя (docs/program-access.md): тексты и сроки панели «API tokens».

export const TOKENS_HINT =
  'A program that sends a token works with records as this user, with the rights of this user. It cannot change the setup.';
export const COPY_NOW = 'Copy the token now: it will not be shown again. Whoever has it can do what this user can.';
export const NO_TOKENS = 'No programs sign in as this user.';
export const REVOKE_QUESTION = 'Programs that use it will stop working at once.';
export const NO_END_HINT = 'This token will work until you revoke it.';
export const SYSTEM_USER_HINT = 'The system user cannot have API tokens.';
export const INACTIVE_USER_HINT = 'This user is not active: the tokens do not work, and new ones cannot be created.';

export const MAX_TOKEN_NAME = 80;

/** Срок нового токена в днях; пусто — бессрочный. */
export const EXPIRY_OPTIONS = [
  { value: '30', label: '30 days' },
  { value: '90', label: '90 days' },
  { value: '365', label: '365 days' },
  { value: '', label: 'Never' },
] as const;
export const DEFAULT_EXPIRY = '365';

export const expiryDays = (value: string): number | null => (value === '' ? null : Number(value));

export function expiryLabel(token: Pick<ApiToken, 'expires_at'>, now: number): string {
  if (token.expires_at === null) return 'Never';
  const date = formatDateTime(token.expires_at);
  return Date.parse(token.expires_at) <= now ? `Expired ${date}` : date;
}

export const lastUsedLabel = (token: Pick<ApiToken, 'last_used_at'>): string =>
  token.last_used_at === null ? 'Never' : formatDateTime(token.last_used_at);
