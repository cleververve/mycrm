import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router-dom';

import { api, ApiError } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { t } from '../lib/i18n';
import { USER_OBJECT } from '../lib/access';

const MIN_LENGTH = 8;

/** Администратор задаёт пароль пользователю (маршрут `/o/app_user/:id/password`). */
export function SetUserPassword() {
  const { id = '' } = useParams();
  const user = useAsync((signal) => api.getRecord(USER_OBJECT, id, signal), [id]);
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<{ field: string | null; message: string } | null>(null);
  const back = `/o/${USER_OBJECT}/${id}`;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setDone(false);
    if ([...password].length < MIN_LENGTH) {
      setError({ field: 'password', message: t('Use at least {count, plural, one {# character} other {# characters}}', { count: MIN_LENGTH }) });
      return;
    }
    if (password !== repeat) {
      setError({ field: 'repeat', message: t('The passwords do not match') });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.setUserPassword(id, password);
      setPassword('');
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

  if (user.error) {
    return (
      <div className="page">
        <ErrorBanner error={user.error} />
      </div>
    );
  }
  if (!user.data) return <p className="empty">{t('Loading…')}</p>;

  const field = (inputId: string, name: string, label: string, value: string, set: (value: string) => void) => (
    <div className="field">
      <label htmlFor={inputId}>{label}</label>
      <input
        id={inputId}
        type="password"
        value={value}
        autoComplete="new-password"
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
    <div className="page narrow">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={back}>
            {user.data.name}
          </Link>
          <h1>{t('Set password')}</h1>
        </div>
      </header>
      <form className="card" onSubmit={submit}>
        {error && error.field === null && <ErrorBanner error={error.message} />}
        {done && (
          <p className="notice" role="status">
            {t('Password set. {name} has to sign in again with it.', { name: String(user.data.name) })}
          </p>
        )}
        {field('user-password', 'password', t('New password'), password, setPassword)}
        {field('user-password-repeat', 'repeat', t('Repeat new password'), repeat, setRepeat)}
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            {t('Set password')}
          </button>
          <Link className="button" to={back}>
            {t('Back')}
          </Link>
        </div>
      </form>
    </div>
  );
}
