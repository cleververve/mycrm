import { useState, type FormEvent } from 'react';

import { api, ApiError } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { t } from '../lib/i18n';

const MIN_LENGTH = 8;

/** Карточка «Password» на странице своих настроек. */
export function ChangePassword() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<{ field: string | null; message: string } | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setDone(false);
    if ([...next].length < MIN_LENGTH) {
      setError({ field: 'new_password', message: t('Use at least {count, plural, one {# character} other {# characters}}', { count: MIN_LENGTH }) });
      return;
    }
    if (next !== repeat) {
      setError({ field: 'repeat', message: t('The passwords do not match') });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.changePassword(current, next);
      setCurrent('');
      setNext('');
      setRepeat('');
      setDone(true);
    } catch (e) {
      setError({
        field: e instanceof ApiError ? e.field : null,
        message: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setBusy(false);
    }
  };

  const field = (
    id: string,
    name: string,
    label: string,
    value: string,
    set: (value: string) => void,
    autoComplete: string,
  ) => (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="password"
        value={value}
        autoComplete={autoComplete}
        required
        aria-invalid={error?.field === name || undefined}
        onChange={(e) => {
          set(e.target.value);
          if (error?.field === name) setError(null);
        }}
      />
      {error?.field === name && <div className="field-error">{error.message}</div>}
    </div>
  );

  return (
      <form className="card" onSubmit={submit} aria-label={t('Password')}>
        <h2>{t('Password')}</h2>
        {error && error.field === null && <ErrorBanner error={error.message} />}
        {done && (
          <p className="notice" role="status">
            {t('Password changed. Your other sessions were signed out.')}
          </p>
        )}
        {field('password-current', 'current_password', t('Current password'), current, setCurrent, 'current-password')}
        {field('password-new', 'new_password', t('New password'), next, setNext, 'new-password')}
        {field('password-repeat', 'repeat', t('Repeat new password'), repeat, setRepeat, 'new-password')}
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            {t('Change password')}
          </button>
        </div>
      </form>
  );
}
