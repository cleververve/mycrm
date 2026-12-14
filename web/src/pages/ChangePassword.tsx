import { useState, type FormEvent } from 'react';

import { api, ApiError } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';

const MIN_LENGTH = 8;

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
      setError({ field: 'new_password', message: `Use at least ${MIN_LENGTH} characters` });
      return;
    }
    if (next !== repeat) {
      setError({ field: 'repeat', message: 'The passwords do not match' });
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
    <div className="page narrow">
      <header className="page-header">
        <h1>Change password</h1>
      </header>
      <form className="card" onSubmit={submit}>
        {error && error.field === null && <ErrorBanner error={error.message} />}
        {done && (
          <p className="notice" role="status">
            Password changed. Your other sessions were signed out.
          </p>
        )}
        {field('password-current', 'current_password', 'Current password', current, setCurrent, 'current-password')}
        {field('password-new', 'new_password', 'New password', next, setNext, 'new-password')}
        {field('password-repeat', 'repeat', 'Repeat new password', repeat, setRepeat, 'new-password')}
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            Change password
          </button>
        </div>
      </form>
    </div>
  );
}
