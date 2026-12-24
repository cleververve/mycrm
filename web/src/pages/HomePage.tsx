import { useMemo, useRef, useState, type CSSProperties } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';

import { api, type HomeLayout, type HomeSection } from '../api';
import { useObjects } from '../App';
import { DashboardTile, useTileSource } from '../components/DashboardTile';
import { ErrorBanner } from '../components/ErrorBanner';
import { PageLayout, type TabSetView } from '../components/PageLayout';
import { useAsync } from '../hooks';
import { isAdminObject } from '../lib/access';
import { HOME_SETUP_PATH } from '../lib/home';
import { activeTab, parseTabParam, templateRegions, withOpenedTabs, withTab } from '../lib/page';

/** Параметр адреса с открытыми вкладками, как у карточки записи. */
const TAB_PARAM = 'tab';

/** Стартовая страница: настроенная администратором (docs/home-page.md), а без неё — список первого объекта. */
export function HomePage() {
  const { objects } = useObjects();
  const loads = useRef(0);
  // Номер загрузки — он же номер пересчёта: графики считаются заново уже по перечитанной странице.
  const { data, error, loading, reload } = useAsync(async (signal) => {
    const page = await api.home(signal);
    loads.current += 1;
    return { page, version: loads.current };
  }, []);
  // Не удалось обновить — на экране остаётся то, что было.
  const last = useRef(data);
  if (data) last.current = data;
  const shown = data ?? last.current;
  if (shown?.page) {
    return <HomeView page={shown.page} version={shown.version} error={error} loading={loading} onRefresh={reload} />;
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
  const first = objects.find((o) => !isAdminObject(o.name));
  if (first) return <Navigate to={`/o/${first.name}`} replace />;
  return (
    <p className="empty">
      You do not have access to any records yet. Ask an administrator to give you a role, then reload the page.
    </p>
  );
}

interface ViewProps {
  page: HomeLayout;
  version: number;
  /** Почему страницу не удалось обновить. */
  error: Error | null;
  loading: boolean;
  onRefresh: () => void;
}

function HomeView({ page, version, error, loading, onRefresh }: ViewProps) {
  const { me } = useObjects();
  const source = useTileSource(version);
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
          <button type="button" disabled={loading} onClick={onRefresh}>
            Refresh
          </button>
          {me?.is_admin && (
            <Link className="button" to={HOME_SETUP_PATH}>
              Edit page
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
