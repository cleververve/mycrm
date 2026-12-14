import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { api } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { sharingLabel } from '../lib/access';
import { suggestApiName } from '../lib/fields';

/** Менеджер объектов: список объектов и создание нового. */
export function Setup() {
  const { objects, reload } = useObjects();
  const navigate = useNavigate();
  const [label, setLabel] = useState('');
  const [name, setName] = useState('');
  const [nameEdited, setNameEdited] = useState(false);
  const [autoNumber, setAutoNumber] = useState(false);
  const [owner, setOwner] = useState(true);
  const [format, setFormat] = useState('A-{0000}');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const apiName = nameEdited ? name : suggestApiName(label);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const created = await api.createObject({
        name: apiName,
        label: label.trim(),
        owner,
        ...(autoNumber ? { name_format: format } : {}),
      });
      reload();
      navigate(`/setup/${created.name}`);
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setSaving(false);
    }
  };

  return (
    <div className="page">
      <header className="page-header">
        <h1>Object Manager</h1>
      </header>

      <section className="card">
        <h2>Objects</h2>
        <table className="plain">
          <thead>
            <tr>
              <th>Label</th>
              <th>API name</th>
              <th>Id prefix</th>
              <th>Name</th>
              <th>Records of other users</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {objects.map((o) => (
              <tr key={o.name}>
                <td>
                  <Link to={`/setup/${o.name}`}>{o.label}</Link>
                </td>
                <td>
                  <code>{o.name}</code>
                </td>
                <td>
                  <code>{o.key_prefix}</code>
                </td>
                <td>{o.name_format ? `Auto number ${o.name_format}` : 'Text'}</td>
                <td>{sharingLabel(o)}</td>
                <td>{!o.custom && <span className="tag">Standard</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="card">
        <h2>New object</h2>
        <p className="hint">
          Only administrators see a new object until a <Link to="/o/role">role</Link> is given access to it.
        </p>
        <ErrorBanner error={error} />
        <form onSubmit={create} className="fields">
          <div className="field">
            <label htmlFor="object-label">Label</label>
            <input id="object-label" value={label} required onChange={(e) => setLabel(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="object-name">API name</label>
            <input
              id="object-name"
              value={apiName}
              required
              pattern="[a-z][a-z0-9_]*"
              onChange={(e) => {
                setName(e.target.value);
                setNameEdited(true);
              }}
            />
            <div className="hint">Lowercase letters, digits and underscores. Cannot be changed later.</div>
          </div>
          <div className="field">
            <label htmlFor="object-autonumber">
              <input
                id="object-autonumber"
                type="checkbox"
                checked={autoNumber}
                onChange={(e) => setAutoNumber(e.target.checked)}
              />{' '}
              Number records automatically
            </label>
            <div className="hint">Otherwise the record name is typed in by the user.</div>
          </div>
          <div className="field">
            <label htmlFor="object-owner">
              <input
                id="object-owner"
                type="checkbox"
                checked={owner}
                onChange={(e) => setOwner(e.target.checked)}
              />{' '}
              Records have an owner
            </label>
            <div className="hint">
              Needed to hide records from other users. Switch it off for details of another object: they follow their
              master record.
            </div>
          </div>
          {autoNumber && (
            <div className="field">
              <label htmlFor="object-format">Name format</label>
              <input id="object-format" value={format} required onChange={(e) => setFormat(e.target.value)} />
              <div className="hint">
                <code>{'{0000}'}</code> is replaced by the number, padded with zeros.
              </div>
            </div>
          )}
          <div className="form-actions wide">
            <button type="submit" className="primary" disabled={saving || label.trim() === ''}>
              Create object
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
