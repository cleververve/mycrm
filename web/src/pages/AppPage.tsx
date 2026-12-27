import { useEffect, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom';

import { api, ApiError, type AppAudience, type AppInput, type AppSetup, type AppTab } from '../api';
import { useObjects } from '../App';
import { AddSelect } from '../components/AddSelect';
import { ErrorBanner } from '../components/ErrorBanner';
import { LookupInput } from '../components/LookupInput';
import { useAsync, useFocusAfter, useUnloadWarning } from '../hooks';
import { ROLE_OBJECT } from '../lib/access';
import { APP_PAGES, APPS_PATH, tabKey } from '../lib/apps';
import { homeSetupPath } from '../lib/home';
import { t } from '../lib/i18n';
import { moved } from '../lib/priceRules';

const NEW = 'new';

/** Приложение, как его правят: роли — с именами. */
type Draft = Pick<AppSetup, 'label' | 'audience' | 'roles' | 'tabs'>;
const EMPTY: Draft = { label: '', audience: 'everyone', roles: [], tabs: [{ type: 'page', name: 'home' }] };
const draftOf = ({ label, audience, roles, tabs }: AppSetup): Draft => ({ label, audience, roles, tabs });
/** Роли, выбранные раньше, черновик держит: передумают — они на месте. */
const inputOf = ({ label, audience, roles, tabs }: Draft): AppInput => ({ label, audience, roles: audience === 'roles' ? roles.map((r) => r.id) : [], tabs });

/** Настройка приложения (маршрут `/apps/:id`): имя, кому видно, вкладки. */
export function AppPage() {
  const { id = NEW } = useParams();
  const loaded = useAsync(async (signal) => ({ id, app: id === NEW ? null : await api.app(id, signal) }), [id]);
  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data || loaded.data.id !== id) return <p className="empty">{t('Loading…')}</p>;
  return <AppForm key={id} loaded={loaded.data.app} />;
}

function AppForm({ loaded }: { loaded: AppSetup | null }) {
  const navigate = useNavigate();
  const { objects, reload } = useObjects();
  const [saved, setSaved] = useState(loaded);
  const [draft, setDraft] = useState<Draft>(loaded ? draftOf(loaded) : EMPTY);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  const leaving = useRef(false);
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  const body = inputOf(draft);
  const changed = JSON.stringify(body) !== JSON.stringify(inputOf(saved ? draftOf(saved) : EMPTY));
  const field = error instanceof ApiError ? error.field : null;
  useUnloadWarning(changed);
  const blocker = useBlocker(() => changed && !leaving.current);
  // Сохранили, не ответив на вопрос об уходе: терять больше нечего.
  useEffect(() => {
    if (!changed && blocker.state === 'blocked') blocker.reset();
  }, [changed, blocker]);

  const patch = (change: Partial<Draft>) => {
    setStatus('');
    setDraft((current) => ({ ...current, ...change }));
  };
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setStatus('');
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    run(async () => {
      if (body.audience === 'roles' && body.roles.length === 0) throw new Error(t('Choose a role, or let everyone see the app.'));
      const next = await (saved ? api.replaceApp(saved.id, body) : api.createApp(body));
      reload();
      // Со страницы ушли, не дождавшись, — никуда не переводим.
      if (!shown.current) return;
      setSaved(next);
      setDraft(draftOf(next));
      setStatus(t('The app is saved.'));
      if (!saved) {
        leaving.current = true;
        navigate(`${APPS_PATH}/${next.id}`, { replace: true });
      }
    });
  const remove = () =>
    run(async () => {
      await api.deleteApp(saved!.id);
      reload();
      if (!shown.current) return;
      leaving.current = true;
      navigate(APPS_PATH);
    });

  const deleteButton = useRef<HTMLButtonElement>(null);
  useFocusAfter(confirmingDelete, () => deleteButton.current);
  /** Строка убранной вкладки: фокус — на ту, что встала на её место, а после последней — на список вкладок. */
  const removedAt = useRef(0);
  const tabRows = useRef<HTMLTableSectionElement>(null);
  useFocusAfter(draft.tabs.length, () => {
    const buttons = tabRows.current?.querySelectorAll<HTMLElement>('.row-actions button');
    return buttons?.[Math.min(removedAt.current, buttons.length - 1)] ?? document.getElementById('app-add');
  });

  const labelOf = (tab: AppTab) =>
    (tab.type === 'page' ? APP_PAGES.find((p) => p.name === tab.name)?.label : objects.find((o) => o.name === tab.name)?.label) ?? tab.name;
  const taken = new Set(draft.tabs.map(tabKey));
  const offered = (tabs: AppTab[]) => tabs.filter((tab) => !taken.has(tabKey(tab)));
  const pages = offered(APP_PAGES.map((p) => ({ type: 'page', name: p.name })));
  const others = offered(objects.map((o) => ({ type: 'object', name: o.name })));
  const move = (index: number, delta: number) => {
    const to = index + delta;
    if (to < 0 || to >= draft.tabs.length) return;
    patch({ tabs: moved(draft.tabs, index, delta) });
    setStatus(t('{name} is now tab {position} of {total}', { name: labelOf(draft.tabs[index]!), position: to + 1, total: draft.tabs.length }));
  };

  return (
    <div className="page price-rules app-page">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={APPS_PATH}>
            {t('Apps')}
          </Link>
          <h1>{saved?.label ?? t('New app')}</h1>
        </div>
        <div className="actions">
          {saved?.tabs.some((tab) => tab.type === 'page' && tab.name === 'home') && (
            <Link className="button" to={homeSetupPath(saved.id)}>
              {t('Home page')}
            </Link>
          )}
          <button type="button" className="primary" disabled={busy || !changed} onClick={() => void save()}>
            {t('Save')}
          </button>
        </div>
      </header>
      <ErrorBanner error={error} />
      <p className="hint" role="status">
        {status}
      </p>
      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label={t('Unsaved changes')}>
          <span>{t('The app has unsaved changes.')}</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            {t('Stay')}
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            {t('Discard them')}
          </button>
        </div>
      )}

      <fieldset className="plain-fieldset" disabled={busy} aria-label={t('App')}>
        <section className="card fields">
          <div className="field">
            <label htmlFor="app-label">{t('Name')}</label>
            <input id="app-label" type="text" maxLength={80} value={draft.label} aria-invalid={field === 'label'} onChange={(e) => patch({ label: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="app-audience">{t('Seen by')}</label>
            <select id="app-audience" value={draft.audience} onChange={(e) => patch({ audience: e.target.value as AppAudience })}>
              <option value="everyone">{t('Everyone')}</option>
              <option value="roles">{t('Chosen roles')}</option>
              <option value="admins">{t('Administrators only')}</option>
            </select>
          </div>
          {draft.audience === 'roles' && (
            <div className="field">
              <label htmlFor="app-role">{t('Roles')}</label>
              <ul className="app-roles">
                {draft.roles.map((role) => (
                  <li key={role.id}>
                    {role.name}{' '}
                    <button type="button" aria-label={t('Remove role {name}', { name: role.name })} onClick={() => patch({ roles: draft.roles.filter((r) => r.id !== role.id) })}>
                      ×
                    </button>
                  </li>
                ))}
              </ul>
              <LookupInput
                id="app-role"
                object={ROLE_OBJECT}
                value=""
                displayName={undefined}
                exclude={draft.roles.map((r) => r.id)}
                invalid={field === 'roles'}
                onChange={(id, name) => {
                  if (id && !draft.roles.some((r) => r.id === id)) patch({ roles: [...draft.roles, { id, name }] });
                }}
              />
              <div className="hint">{t('Administrators see every app.')}</div>
            </div>
          )}
        </section>
        <section className="card">
          <h2>{t('Tabs')}</h2>
          <table className="plain app-tabs" aria-label={t('Tabs')}>
            <tbody ref={tabRows}>
              {draft.tabs.map((tab, index) => (
                <tr key={tabKey(tab)}>
                  <td className="rule-order">
                    <button type="button" aria-label={t('Move {name} up', { name: labelOf(tab) })} aria-disabled={index === 0} onClick={() => move(index, -1)}>
                      ↑
                    </button>
                    <button type="button" aria-label={t('Move {name} down', { name: labelOf(tab) })} aria-disabled={index === draft.tabs.length - 1} onClick={() => move(index, 1)}>
                      ↓
                    </button>
                  </td>
                  <td>{labelOf(tab)}</td>
                  <td className="row-actions">
                    <button
                      type="button"
                      aria-label={t('Remove {name}', { name: labelOf(tab) })}
                      onClick={() => {
                        removedAt.current = index;
                        patch({ tabs: draft.tabs.filter((t) => t !== tab) });
                      }}
                    >
                      ×
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="field">
            <label htmlFor="app-add">{t('Add a tab')}</label>
            <AddSelect
              id="app-add"
              invalid={field === 'tabs'}
              onAdd={(value) => {
                const tab = [...pages, ...others].find((t) => tabKey(t) === value);
                if (tab) patch({ tabs: [...draft.tabs, tab] });
              }}
            >
              <option value="">{t('Choose…')}</option>
              <optgroup label={t('Pages')}>
                {pages.map((tab) => (
                  <option key={tabKey(tab)} value={tabKey(tab)}>
                    {labelOf(tab)}
                  </option>
                ))}
              </optgroup>
              <optgroup label={t('Records')}>
                {others.map((tab) => (
                  <option key={tabKey(tab)} value={tabKey(tab)}>
                    {labelOf(tab)}
                  </option>
                ))}
              </optgroup>
            </AddSelect>
            <div className="hint">{t('Switching to the app opens its first tab. For a home page of its own, add the tab Home and save.')}</div>
          </div>
        </section>
      </fieldset>

      {saved && (
        <section className="card">
            {confirmingDelete ? (
              <div className="form-actions">
                <span>{t('Delete the app {name} and its home page? Records are not touched.', { name: saved.label })}</span>
                <button type="button" autoFocus onClick={() => setConfirmingDelete(false)}>
                  {t('Cancel')}
                </button>
                <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
                  {t('Delete')}
                </button>
              </div>
            ) : (
              <div className="form-actions">
              <button type="button" ref={deleteButton} onClick={() => setConfirmingDelete(true)}>
                {t('Delete the app…')}
              </button>
            </div>
            )}
        </section>
      )}
    </div>
  );
}
