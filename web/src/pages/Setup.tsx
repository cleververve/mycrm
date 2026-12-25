import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import { api, type ObjectInfo } from '../api';
import { useObjects } from '../App';
import { ErrorBanner } from '../components/ErrorBanner';
import { SetupGrid, type SetupColumn } from '../components/SetupGrid';
import { sharingLabel } from '../lib/access';
import { SALES_PLANS_PATH } from '../lib/forecast';
import { APPS_PATH } from '../lib/apps';
import { CURRENCIES_PATH } from '../lib/currencies';
import { suggestApiName } from '../lib/fields';
import { objectNameKind } from '../lib/setup';

const objectId = (o: ObjectInfo) => o.name;

const columns: SetupColumn<ObjectInfo>[] = [
  {
    field: 'label',
    headerName: 'Label',
    width: 200,
    rowHeader: true,
    hideable: false,
    renderCell: ({ row }) => <Link to={`/setup/${row.name}`}>{row.label}</Link>,
  },
  { field: 'name', headerName: 'API name', width: 180, renderCell: ({ value }) => <code>{String(value)}</code> },
  { field: 'key_prefix', headerName: 'Id prefix', width: 120, renderCell: ({ value }) => <code>{String(value)}</code> },
  {
    field: 'name_format',
    headerName: 'Name',
    width: 190,
    valueGetter: (_, row) => objectNameKind(row),
    filter: { values: (row) => [row.name_format ? 'Auto number' : 'Text'] },
  },
  {
    field: 'sharing',
    headerName: 'Records of other users',
    flex: 1,
    minWidth: 200,
    valueGetter: (_, row) => sharingLabel(row),
    filter: { values: (row) => [sharingLabel(row)] },
  },
  {
    field: 'custom',
    headerName: 'Kind',
    width: 110,
    // Поиск находит то, что видно: у своего объекта ячейка пустая.
    valueGetter: (_, row) => (row.custom ? '' : 'Standard'),
    renderCell: ({ row }) => !row.custom && <span className="tag">Standard</span>,
    filter: { values: (row) => [row.custom ? 'Custom' : 'Standard'] },
  },
];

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
        <SetupGrid<ObjectInfo>
          label="Objects"
          rows={objects}
          columns={columns}
          getRowId={objectId}
          noRowsLabel="No objects."
        />
      </section>

      <section className="card">
        <h2>Apps and home pages</h2>
        <p className="hint">
          <Link to={APPS_PATH}>Apps</Link> group the tabs of the menu by the kind of work and have home pages with charts of shared reports.
        </p>
      </section>

      <section className="card">
        <h2>Sales forecast</h2>
        <p className="hint">
          <Link to={SALES_PLANS_PATH}>Set sales plans</Link> by person and month. What a stage means for the forecast is set in{' '}
          <Link to="/setup/opportunity/fields/stage">the values of the field Stage</Link>.
        </p>
      </section>

      <section className="card">
        <h2>Currencies</h2>
        <p className="hint">
          <Link to={CURRENCIES_PATH}>Company currency and exchange rates</Link> by date.
        </p>
      </section>

      <section className="card">
        <h2>New object</h2>
        <p className="hint">
          Only administrators see a new object until a <Link to="/o/role">role</Link> is given access to it. To have it on the menu of an app, add a
          tab in <Link to={APPS_PATH}>Apps</Link>; “All items” shows it anyway.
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
