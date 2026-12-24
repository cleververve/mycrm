import { useState, type FormEvent } from 'react';

import { api, type CurrentUser } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';

interface Props {
  onSignedIn: (me: CurrentUser) => void;
  /** Чей сеанс кончился: вход показан поверх открытого приложения. */
  expired?: CurrentUser;
}

export function Login({ onSignedIn, expired }: Props) {
  const [username, setUsername] = useState(expired?.username ?? '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onSignedIn(await api.login(username, password));
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setPassword('');
      setBusy(false);
    }
  };

  return (
    <main className="login" {...(expired && { role: 'dialog', 'aria-modal': true, 'aria-labelledby': 'login-title' })}>
      <form className="card" onSubmit={submit}>
        <h1 id="login-title">{expired ? 'Sign in again' : 'mycrm'}</h1>
        {expired && <p className="hint">Your session has ended. Sign in as {expired.username} to go on where you stopped: what you have not saved is still there.</p>}
        <ErrorBanner error={error} />
        <div className="field">
          <label htmlFor="login-username">Username</label>
          <input
            id="login-username"
            type="text"
            value={username}
            autoComplete="username"
            autoCapitalize="none"
            autoFocus={!expired}
            required
            onChange={(e) => setUsername(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="login-password">Password</label>
          <input
            id="login-password"
            type="password"
            value={password}
            autoComplete="current-password"
            autoFocus={expired !== undefined}
            required
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        <div className="form-actions">
          <button type="submit" className="primary" disabled={busy}>
            Sign in
          </button>
        </div>
      </form>
    </main>
  );
}
