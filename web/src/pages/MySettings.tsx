import { useState } from 'react';

import { api, type CurrentUser } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { ChangePassword } from './ChangePassword';

/** Что пользователь настраивает себе сам (маршрут `/my-settings`). */
export function MySettings() {
  const { me } = useObjects();
  return (
    <div className="page narrow">
      <header className="page-header">
        <h1>My settings</h1>
      </header>
      {me && <OwnCurrency me={me} />}
      <ChangePassword />
    </div>
  );
}

function OwnCurrency({ me }: { me: CurrentUser }) {
  const { updateMe } = useObjects();
  const { data, error } = useAsync((signal) => api.currencies(signal), []);
  const [value, setValue] = useState(me.currency ?? '');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  const save = async () => {
    setBusy(true);
    setFailed(null);
    try {
      updateMe(await api.setOwnCurrency(value || null));
      setDone(true);
    } catch (e) {
      setFailed(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="card"
      aria-label="Currency"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h2>Currency</h2>
      <ErrorBanner error={failed ?? error} />
      <div className="field">
        <label htmlFor="own-currency">My currency</label>
        <select
          id="own-currency"
          value={value}
          disabled={!data}
          onChange={(e) => {
            setValue(e.target.value);
            setDone(false);
          }}
        >
          <option value="">{data ? `The company currency, ${data.company}` : 'The company currency'}</option>
          {(data?.currencies ?? []).filter((c) => c.active || c.code === me.currency).map((c) => (
            <option key={c.code} value={c.code}>
              {c.label}
            </option>
          ))}
        </select>
      </div>
      <p className="hint">The forecast shows its totals in this currency. Records keep their own currency.</p>
      <div className="form-actions">
        <button type="submit" className="primary" disabled={busy || !data || value === (me.currency ?? '')}>
          Save
        </button>
        <span className="hint" role="status">
          {done && 'Saved.'}
        </span>
      </div>
    </form>
  );
}
