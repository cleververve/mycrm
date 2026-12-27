import { useEffect, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom';

import { api, type Dashboard, type Report } from '../api';
import { useObjects } from '../App';
import { AddSelect } from '../components/AddSelect';
import { DashboardTile, useTileSource } from '../components/DashboardTile';
import { ErrorBanner } from '../components/ErrorBanner';
import { CurrencySelect, inCurrency, useAskedCurrency } from '../components/ReportCurrency';
import { useAsync, useUnloadWarning } from '../hooks';
import {
  DASHBOARDS_PATH,
  MAX_ITEMS,
  NEW_DASHBOARD,
  WIDTHS,
  draftOf,
  hasGoal,
  isChanged,
  movedTile,
  parseGoal,
  tileOf,
  toInput,
  type DashboardDraft,
  type Tile,
} from '../lib/dashboards';
import { t } from '../lib/i18n';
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
  if (!isNew && !saved) return <p className="empty">{t('Loading…')}</p>;
  return <DashboardView key={id} saved={saved} onSaved={setData} />;
}

function DashboardView({ saved, onSaved }: { saved: Dashboard | null; onSaved: (dashboard: Dashboard) => void }) {
  const navigate = useNavigate();
  const [currency, setCurrency] = useAskedCurrency();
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
  // Выбор валюты меняет адрес, но никуда не уводит.
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => changed && !leaving.current && currentLocation.pathname !== nextLocation.pathname,
  );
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

  const source = useTileSource(version, currency);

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
      if (wrong) {
        const name = wrong.report?.label;
        throw new Error(
          name === undefined
            ? t('The goal of “a report” must be a number greater than 0, such as 50000 or 0.5, without commas between thousands.')
            : t('The goal of “{name}” must be a number greater than 0, such as 50000 or 0.5, without commas between thousands.', { name }),
        );
      }
      const body = toInput(draft);
      if (!saved) {
        const next = await api.createDashboard(body);
        if (!shown.current) return;
        leaving.current = true;
        navigate(inCurrency(`${DASHBOARDS_PATH}/${next.id}`, currency), { replace: true });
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
            {t('Dashboards')}
          </Link>
          <h1>{saved ? saved.label : t('New dashboard')}</h1>
        </div>
        <CurrencySelect own={source.own} company={source.company} asked={currency} onChange={setCurrency} />
        {!editing && (
          <button type="button" disabled={busy} onClick={refresh}>
            {t('Refresh')}
          </button>
        )}
        {!editing && saved?.editable && (
          <button type="button" disabled={busy} onClick={() => setEditing(true)}>
            {t('Edit')}
          </button>
        )}
        {editing && saved && !confirmingDelete && (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            {t('Delete…')}
          </button>
        )}
        {editing && confirmingDelete && (
          <>
            <span className="hint">{saved?.shared ? t('Delete this dashboard for everyone?') : t('Delete this dashboard?')}</span>
            <button type="button" className="danger" disabled={busy} onClick={remove}>
              {t('Delete')}
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              {t('Keep')}
            </button>
          </>
        )}
        {editing && (
          <>
            <button type="button" disabled={busy} onClick={cancel}>
              {t('Cancel')}
            </button>
            <button type="button" className="primary" disabled={busy || !changed} onClick={save}>
              {busy ? t('Saving…') : t('Save')}
            </button>
          </>
        )}
      </header>
      {changed && blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label={t('Unsaved changes')}>
          <span>{t('The dashboard has unsaved changes.')}</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            {t('Stay')}
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            {t('Discard them')}
          </button>
        </div>
      )}
      <ErrorBanner error={error} />
      {editing && (
        // Ответ на сохранение заменяет черновик: правка, сделанная за это время, пропала бы.
        <fieldset className="report-settings" disabled={busy}>
          <DashboardSettings draft={draft} company={source.company} onChange={setDraft} />
        </fieldset>
      )}
      {draft.tiles.length === 0 ? (
        <p className="empty">{editing ? t('Add the first report above.') : t('There are no reports on this dashboard.')}</p>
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

interface SettingsProps {
  draft: DashboardDraft;
  /** Валюта компании. */
  company: string | undefined;
  onChange: (draft: DashboardDraft) => void;
}

function DashboardSettings({ draft, company, onChange }: SettingsProps) {
  const { me } = useObjects();
  const { data: reports, error } = useAsync((signal) => api.reports(signal), []);
  const { tiles } = draft;
  const setTiles = (next: Tile[]) => onChange({ ...draft, tiles: next });
  const patch = (index: number, change: Partial<Tile>) => setTiles(tiles.map((tile, i) => (i === index ? { ...tile, ...change } : tile)));
  const add = (report: Report | undefined) => report && setTiles([...tiles, tileOf(report)]);
  // На общий дашборд сервер принимает только общие отчёты.
  const offered = (reports ?? []).filter((r) => r.available && (r.shared || !draft.shared));
  const personal = draft.shared ? tiles.filter((tile) => tile.report && !tile.report.shared) : [];
  const full = tiles.length >= MAX_ITEMS;

  return (
    <section className="card" aria-label={t('Settings')}>
      <ErrorBanner error={error} />
      <div className="fields">
        <div className="field">
          <label htmlFor="dashboard-label">{t('Name')}</label>
          <input id="dashboard-label" value={draft.label} maxLength={80} onChange={(e) => onChange({ ...draft, label: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="dashboard-add">{t('Add a report')}</label>
          <AddSelect id="dashboard-add" disabled={!reports || full} onAdd={(id) => add(offered.find((r) => r.id === id))}>
            <option value="">{t('— Report —')}</option>
            {offered.map((r) => (
              <option key={r.id} value={r.id}>
                {r.shared ? r.label : t('{name} (personal)', { name: r.label })}
              </option>
            ))}
          </AddSelect>
          {full && <p className="hint">{t('A dashboard has at most {count, plural, one {# report} other {# reports}}.', { count: MAX_ITEMS })}</p>}
          {reports && offered.length === 0 && (
            <p className="hint">
              {draft.shared ? t('There are no shared reports yet.') : t('There are no reports yet.')}{' '}
              <Link to={REPORTS_PATH}>{t('Reports')}</Link>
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
              {t('Everyone sees this dashboard')}
            </label>
            {personal.length > 0 && (
              <p className="hint warning">
                {t('Personal reports cannot be on it: {names}. Share them or remove them.', { names: personal.map((tile) => tile.report?.label).join(', ') })}
              </p>
            )}
          </div>
        )}
      </div>
      {tiles.length > 0 && (
        <table className="plain">
          <thead>
            <tr>
              <th>{t('Order')}</th>
              <th>{t('Report')}</th>
              <th>{t('Width')}</th>
              <th>{t('Goal')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {tiles.map((tile, index) => {
              const name = tile.report?.label ?? t('report {number}', { number: index + 1 });
              const wrong = tile.goal !== null && parseGoal(tile.goal) === undefined;
              return (
                <tr key={tile.id}>
                  <td className="rule-order">
                    <button
                      type="button"
                      aria-label={t('Move {name} up', { name })}
                      // Не `disabled`: у выключенной кнопки пропал бы фокус, и двигать дальше было бы нечем.
                      aria-disabled={index === 0}
                      onClick={() => index > 0 && setTiles(movedTile(tiles, index, -1))}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label={t('Move {name} down', { name })}
                      aria-disabled={index === tiles.length - 1}
                      onClick={() => index < tiles.length - 1 && setTiles(movedTile(tiles, index, 1))}
                    >
                      ↓
                    </button>
                  </td>
                  <td>{tile.report?.label ?? t('Unavailable report')}</td>
                  <td>
                    <select
                      aria-label={t('Width of {name}', { name })}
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
                        aria-label={t('Goal of {name}', { name })}
                        inputMode="decimal"
                        placeholder={t('No goal')}
                        value={tile.goal ?? ''}
                        aria-invalid={wrong}
                        onChange={(e) => patch(index, { goal: e.target.value === '' ? null : e.target.value })}
                      />
                    )}
                  </td>
                  <td>
                    <button type="button" aria-label={t('Remove {name}', { name })} onClick={() => setTiles(tiles.filter((_, i) => i !== index))}>
                      {t('Remove')}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {company && tiles.some(hasGoal) && <p className="hint">{t('The goal of an amount is in {company}, the company currency.', { company })}</p>}
    </section>
  );
}
