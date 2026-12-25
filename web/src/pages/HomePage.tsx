import { useMemo, useRef, useState, type CSSProperties } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';

import { api, type HomeLayout, type HomeSection } from '../api';
import { useObjects } from '../App';
import { DashboardTile, useTileSource } from '../components/DashboardTile';
import { CurrencySelect, useAskedCurrency } from '../components/ReportCurrency';
import { ErrorBanner } from '../components/ErrorBanner';
import { PageLayout, type TabSetView } from '../components/PageLayout';
import { useAsync } from '../hooks';
import { isAdminObject } from '../lib/access';
import { APPS_PATH, HOME_PATH } from '../lib/apps';
import { homeSetupPath } from '../lib/home';
import { activeTab, parseTabParam, templateRegions, withOpenedTabs, withTab } from '../lib/page';
import { REPORTS_PATH } from '../lib/reports';

/** Параметр адреса с открытыми вкладками, как у карточки записи. */
const TAB_PARAM = 'tab';

/** Домашняя страница открытого приложения (docs/home-page.md): нет её вкладки — первая из остальных. */
export function HomePage() {
  const { app, menu } = useObjects();
  const first = menu[0];
  if (first && menu.every((item) => item.path !== HOME_PATH)) return <Navigate to={first.path} replace />;
  // key: от страницы прежнего приложения ничего не остаётся.
  return <Home key={app?.id} />;
}

function Home() {
  const { objects, me, app, menu } = useObjects();
  const id = app?.id ?? null;
  const loads = useRef(0);
  // Номер загрузки — он же номер пересчёта: графики считаются заново уже по перечитанной странице.
  const { data, error, loading, reload } = useAsync(async (signal) => {
    const answer = await api.home(id, signal);
    loads.current += 1;
    return { ...answer, version: loads.current };
  }, [id]);
  // Не удалось обновить — на экране остаётся то, что было.
  const last = useRef(data);
  if (data) last.current = data;
  const shown = data ?? last.current;
  if (shown?.page) {
    return <HomeView page={shown.page} common={shown.common} version={shown.version} error={error} loading={loading} onRefresh={reload} />;
  }
  if (error) {
    return (
      <div className="page">
        <ErrorBanner error={error} />
        <button type="button" className="button" disabled={loading} onClick={reload}>
          Try again
        </button>
      </div>
    );
  }
  if (!data) return <p className="empty">Loading…</p>;
  if (me?.is_admin) return <NoHome />;
  const mine = objects.filter((o) => !isAdminObject(o.name)).map((o) => `/o/${o.name}`);
  // В приложении без записей — другая его вкладка: в чужой список из него не уводим.
  const other = app ? menu.find((item) => item.path !== HOME_PATH) : undefined;
  const first = (menu.find((item) => mine.includes(item.path)) ?? other)?.path ?? mine[0];
  if (first) return <Navigate to={first} replace />;
  return (
    <p className="empty">
      You do not have access to any records yet. Ask an administrator to give you a role, then reload the page.
    </p>
  );
}

/** Администратору — как её завести: остальные здесь видят первую вкладку с записями. */
function NoHome() {
  const { app } = useObjects();
  return (
    <div className="page">
      <header className="page-header">
        <h1>Home</h1>
        <Link className="button primary" to={homeSetupPath(app?.id ?? null)}>
          Set up the home page
        </Link>
      </header>
      <section className="card">
        <h2>There is nothing to show here yet</h2>
        <p>The home page is made of charts, and a chart is a report everyone can see:</p>
        <ol>
          <li>
            Make a chart in <Link to={REPORTS_PATH}>Reports</Link> and save it as shared.
          </li>
          <li>
            Put it on <Link to={homeSetupPath(app?.id ?? null)}>{app ? `the home page of ${app.label}` : 'the common home page'}</Link>.
          </li>
        </ol>
        {app && (
          <p>
            Or set up <Link to={homeSetupPath(null)}>the common home page</Link>: it is shown in every app without its own. The tabs are chosen in{' '}
            <Link to={APPS_PATH}>Apps</Link>.
          </p>
        )}
        <p className="hint">Until then people without administrator rights start with the first tab with records.</p>
      </section>
    </div>
  );
}

interface ViewProps {
  page: HomeLayout;
  /** Показана общая страница, а не своя страница приложения. */
  common: boolean;
  version: number;
  /** Почему страницу не удалось обновить. */
  error: Error | null;
  loading: boolean;
  onRefresh: () => void;
}

function HomeView({ page, common, version, error, loading, onRefresh }: ViewProps) {
  const { me, app } = useObjects();
  const [currency, setCurrency] = useAskedCurrency();
  const source = useTileSource(version, currency);
  const [searchParams, setSearchParams] = useSearchParams();
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set());

  const { regions, sets } = useMemo(() => {
    const tabSets: (TabSetView<HomeSection> & { default: string | null })[] = [];
    const shown = templateRegions(page.template).flatMap((region) => {
      const blocks = (page.regions[region] ?? []).map((block) => {
        if (block.type === 'section') return block;
        const set = { ...block, index: tabSets.length };
        tabSets.push(set);
        return set;
      });
      return blocks.length > 0 ? [{ region, blocks }] : [];
    });
    return { regions: shown, sets: tabSets };
  }, [page]);

  const requested = parseTabParam(searchParams.get(TAB_PARAM));
  const opened = (index: number) => {
    const set = sets[index];
    return set ? activeTab(set, requested) : null;
  };
  // Графики вкладки считаются, когда её откроют, и остаются на странице.
  const kept = withOpenedTabs(
    visited,
    sets.map((set) => opened(set.index)),
  );
  if (kept !== visited) setVisited(kept);

  const select = (index: number, id: string) =>
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set(TAB_PARAM, withTab(parseTabParam(current.get(TAB_PARAM)), sets[index] ?? { tabs: [] }, id));
        return next;
      },
      { replace: true },
    );

  return (
    <div className="page dashboard-page">
      <header className="page-header">
        <h1>Home</h1>
        <div className="actions">
          <CurrencySelect own={me?.currency} company={me?.company_currency} asked={currency} onChange={setCurrency} />
          <button type="button" disabled={loading} onClick={onRefresh}>
            Refresh
          </button>
          {me?.is_admin && (
            <Link className="button" to={homeSetupPath(common ? null : (app?.id ?? null))}>
              {common && app ? 'Edit common page' : 'Edit page'}
            </Link>
          )}
          {me?.is_admin && common && app && (
            <Link className="button" to={homeSetupPath(app.id)}>
              Own page for {app.label}
            </Link>
          )}
        </div>
      </header>
      <ErrorBanner error={error} />
      <PageLayout
        template={page.template}
        regions={regions}
        opened={opened}
        kept={kept}
        onSelect={select}
        emptyTab="Nothing to show on this tab."
      >
        {(section) => (
          <section className="home-section" key={section.charts[0]?.report_id} aria-label={section.label}>
            <h2>{section.label}</h2>
            <div className="dashboard" style={{ '--columns': section.columns } as CSSProperties}>
              {section.charts.map((chart) => (
                <DashboardTile key={chart.report_id} tile={{ ...chart, width: 1 }} source={source} version={version} />
              ))}
            </div>
          </section>
        )}
      </PageLayout>
    </div>
  );
}
