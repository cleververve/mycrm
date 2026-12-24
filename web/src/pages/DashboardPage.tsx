import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom';

import { api, type Dashboard, type FieldMeta, type Report } from '../api';
import { useObjects } from '../App';
import { DashboardTile, type TileSource } from '../components/DashboardTile';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync, useUnloadWarning } from '../hooks';
import {
  AT_ONCE,
  DASHBOARDS_PATH,
  MAX_ITEMS,
  NEW_DASHBOARD,
  WIDTHS,
  draftOf,
  hasGoal,
  isChanged,
  movedTile,
  parseGoal,
  queue,
  tileOf,
  toInput,
  type DashboardDraft,
  type Tile,
} from '../lib/dashboards';
import { loadReportFields } from '../lib/reportFields';
import { REPORTS_PATH } from '../lib/reports';

const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Дашборд: плитки отчётов; правка — на этой же странице. */
export function DashboardPage() {
  const { id = NEW_DASHBOARD } = useParams();
  const isNew = id === NEW_DASHBOARD;
  const { data, error, setData } = useAsync((signal) => (isNew ? Promise.resolve(null) : api.dashboard(id, signal)), [id]);
  // Страница одна на все дашборды: до ответа в `data` лежит прежний.
  const saved = !isNew && data?.id === id ? data : null;
  if (error) return <ErrorBanner error={error} />;
  if (!isNew && !saved) return <p className="empty">Loading…</p>;
  return <DashboardView key={id} saved={saved} onSaved={setData} />;
}

function DashboardView({ saved, onSaved }: { saved: Dashboard | null; onSaved: (dashboard: Dashboard) => void }) {
  const navigate = useNavigate();
  const { objects } = useObjects();
  const [draft, setDraft] = useState<DashboardDraft>(() => draftOf(saved));
  const [editing, setEditing] = useState(saved === null);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const changed = editing && isChanged(draft, saved);

  /** Уход после сохранения или удаления не переспрашивает. */
  const leaving = useRef(false);
  useUnloadWarning(changed);
  const blocker = useBlocker(() => changed && !leaving.current);
  // Сохранили, не ответив на вопрос об уходе: терять больше нечего.
  useEffect(() => {
    if (!changed && blocker.state === 'blocked') blocker.reset();
  }, [changed, blocker]);

  /** Ответ, пришедший после ухода, страницу не меняет и никуда не ведёт. */
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  const [calculations] = useState(() => queue(AT_ONCE));
  const source = useMemo<TileSource>(() => {
    const fields = new Map<string, Promise<FieldMeta[]>>();
    return {
      run: calculations,
      fields: (object) => {
        const known = fields.get(object) ?? loadReportFields(object, objects);
        fields.set(object, known);
        // Неудача — не ответ на все следующие пересчёты.
        known.catch(() => fields.delete(object));
        return known;
      },
    };
    // Пересчёт перечитывает и поля.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [objects, calculations, version]);

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(asError(e));
    } finally {
      setBusy(false);
    }
  };

  /** Перечитывает и сам дашборд: отчёты на нём могли измениться. */
  const refresh = () =>
    run(async () => {
      if (!saved) return;
      const next = await api.dashboard(saved.id);
      if (!shown.current) return;
      onSaved(next);
      setDraft(draftOf(next, draft.tiles));
      setVersion((v) => v + 1);
    });

  const save = () =>
    run(async () => {
      const wrong = draft.tiles.find((tile) => tile.goal !== null && parseGoal(tile.goal) === undefined);
      if (wrong) throw new Error(`The goal of “${wrong.report?.label ?? 'a report'}” must be a number greater than 0, such as 50000 or 0.5, without commas between thousands.`);
      const body = toInput(draft);
      if (!saved) {
        const next = await api.createDashboard(body);
        if (!shown.current) return;
        leaving.current = true;
        navigate(`${DASHBOARDS_PATH}/${next.id}`, { replace: true });
        return;
      }
      const next = await api.replaceDashboard(saved.id, body);
      if (!shown.current) return;
      onSaved(next);
      setDraft(draftOf(next, draft.tiles));
      setConfirmingDelete(false);
      setEditing(false);
    });

  const remove = () =>
    run(async () => {
      if (!saved) return;
      await api.deleteDashboard(saved.id);
      if (!shown.current) return;
      leaving.current = true;
      navigate(DASHBOARDS_PATH);
    });

  const cancel = () => {
    if (!saved) {
      leaving.current = true;
      return navigate(DASHBOARDS_PATH);
    }
    setDraft(draftOf(saved, draft.tiles));
    setError(null);
    setConfirmingDelete(false);
    setEditing(false);
  };

  return (
    <div className="page dashboard-page">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={DASHBOARDS_PATH}>
            Dashboards
          </Link>
          <h1>{saved ? saved.label : 'New dashboard'}</h1>
        </div>
        {!editing && (
          <button type="button" disabled={busy} onClick={refresh}>
            Refresh
          </button>
        )}
        {!editing && saved?.editable && (
          <button type="button" disabled={busy} onClick={() => setEditing(true)}>
            Edit
          </button>
        )}
        {editing && saved && !confirmingDelete && (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            Delete…
          </button>
        )}
        {editing && confirmingDelete && (
          <>
            <span className="hint">{saved?.shared ? 'Delete this dashboard for everyone?' : 'Delete this dashboard?'}</span>
            <button type="button" className="danger" disabled={busy} onClick={remove}>
              Delete
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              Keep
            </button>
          </>
        )}
        {editing && (
          <>
            <button type="button" disabled={busy} onClick={cancel}>
              Cancel
            </button>
            <button type="button" className="primary" disabled={busy || !changed} onClick={save}>
              {busy ? 'Saving…' : 'Save'}
            </button>
          </>
        )}
      </header>
      {changed && blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label="Unsaved changes">
          <span>The dashboard has unsaved changes.</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            Stay
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            Discard them
          </button>
        </div>
      )}
      <ErrorBanner error={error} />
      {editing && (
        // Ответ на сохранение заменяет черновик: правка, сделанная за это время, пропала бы.
        <fieldset className="report-settings" disabled={busy}>
          <DashboardSettings draft={draft} onChange={setDraft} />
        </fieldset>
      )}
      {draft.tiles.length === 0 ? (
        <p className="empty">{editing ? 'Add the first report above.' : 'There are no reports on this dashboard.'}</p>
      ) : (
        <div className="dashboard">
          {draft.tiles.map((tile) => (
            <DashboardTile key={tile.id} tile={tile} source={source} version={version} />
          ))}
        </div>
      )}
    </div>
  );
}

function DashboardSettings({ draft, onChange }: { draft: DashboardDraft; onChange: (draft: DashboardDraft) => void }) {
  const { me } = useObjects();
  const { data: reports, error } = useAsync((signal) => api.reports(signal), []);
  const { tiles } = draft;
  const setTiles = (next: Tile[]) => onChange({ ...draft, tiles: next });
  const patch = (index: number, change: Partial<Tile>) => setTiles(tiles.map((t, i) => (i === index ? { ...t, ...change } : t)));
  const add = (report: Report | undefined) => report && setTiles([...tiles, tileOf(report)]);
  // На общий дашборд сервер принимает только общие отчёты.
  const offered = (reports ?? []).filter((r) => r.available && (r.shared || !draft.shared));
  const personal = draft.shared ? tiles.filter((t) => t.report && !t.report.shared) : [];
  const full = tiles.length >= MAX_ITEMS;

  return (
    <section className="card" aria-label="Settings">
      <ErrorBanner error={error} />
      <div className="fields">
        <div className="field">
          <label htmlFor="dashboard-label">Name</label>
          <input id="dashboard-label" value={draft.label} maxLength={80} onChange={(e) => onChange({ ...draft, label: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="dashboard-add">Add a report</label>
          <select id="dashboard-add" value="" disabled={!reports || full} onChange={(e) => add(offered.find((r) => r.id === e.target.value))}>
            <option value="">— Report —</option>
            {offered.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
                {r.shared ? '' : ' (personal)'}
              </option>
            ))}
          </select>
          {full && <p className="hint">A dashboard has at most {MAX_ITEMS} reports.</p>}
          {reports && offered.length === 0 && (
            <p className="hint">
              {draft.shared ? 'There are no shared reports yet. ' : 'There are no reports yet. '}
              <Link to={REPORTS_PATH}>Reports</Link>
            </p>
          )}
        </div>
        {me?.is_admin && (
          <div className="field">
            <label htmlFor="dashboard-shared">
              <input
                id="dashboard-shared"
                type="checkbox"
                checked={draft.shared}
                onChange={(e) => onChange({ ...draft, shared: e.target.checked })}
              />{' '}
              Everyone sees this dashboard
            </label>
            {personal.length > 0 && (
              <p className="hint warning">
                Personal reports cannot be on it: {personal.map((t) => t.report?.label).join(', ')}. Share them or remove them.
              </p>
            )}
          </div>
        )}
      </div>
      {tiles.length > 0 && (
        <table className="plain">
          <thead>
            <tr>
              <th>Order</th>
              <th>Report</th>
              <th>Width</th>
              <th>Goal</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {tiles.map((tile, index) => {
              const name = tile.report?.label ?? `report ${index + 1}`;
              const wrong = tile.goal !== null && parseGoal(tile.goal) === undefined;
              return (
                <tr key={tile.id}>
                  <td className="rule-order">
                    <button
                      type="button"
                      aria-label={`Move ${name} up`}
                      // Не `disabled`: у выключенной кнопки пропал бы фокус, и двигать дальше было бы нечем.
                      aria-disabled={index === 0}
                      onClick={() => index > 0 && setTiles(movedTile(tiles, index, -1))}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label={`Move ${name} down`}
                      aria-disabled={index === tiles.length - 1}
                      onClick={() => index < tiles.length - 1 && setTiles(movedTile(tiles, index, 1))}
                    >
                      ↓
                    </button>
                  </td>
                  <td>{tile.report?.label ?? 'Unavailable report'}</td>
                  <td>
                    <select
                      aria-label={`Width of ${name}`}
                      value={tile.width}
                      onChange={(e) => patch(index, { width: WIDTHS.find((w) => String(w.value) === e.target.value)!.value })}
                    >
                      {WIDTHS.map((w) => (
                        <option key={w.value} value={w.value}>
                          {w.label}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    {hasGoal(tile) && (
                      <input
                        aria-label={`Goal of ${name}`}
                        inputMode="decimal"
                        placeholder="No goal"
                        value={tile.goal ?? ''}
                        aria-invalid={wrong}
                        onChange={(e) => patch(index, { goal: e.target.value === '' ? null : e.target.value })}
                      />
                    )}
                  </td>
                  <td>
                    <button type="button" aria-label={`Remove ${name}`} onClick={() => setTiles(tiles.filter((_, i) => i !== index))}>
                      Remove
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
