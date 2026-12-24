import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api, ApiError, type Report, type SavedHome } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { PageEditor, type PageItem } from '../components/PageEditor';
import { useAsync } from '../hooks';
import { parseGoal } from '../lib/dashboards';
import {
  EMPTY_HOME,
  HOME_WORDS,
  editorPage,
  goalsChanged,
  homeCharts,
  homeGoals,
  homeInput,
  homeProblem,
  type Goals,
} from '../lib/home';
import { REPORTS_PATH } from '../lib/reports';

/** Настройка домашней страницы (маршрут `/home/setup`): тот же редактор, что у формы записи, в секциях — графики. */
export function HomeSetup() {
  const { data, error } = useAsync(async (signal) => {
    const [saved, reports] = await Promise.all([api.homeSetup(signal), api.reports(signal)]);
    return { saved, reports };
  }, []);
  if (error) return <ErrorBanner error={error} />;
  if (!data) return <p className="empty">Loading…</p>;
  return <HomeEditor saved={data.saved} reports={data.reports} />;
}

function HomeEditor({ saved: loaded, reports }: { saved: SavedHome | null; reports: Report[] }) {
  const [saved, setSaved] = useState(loaded);
  const savedGoals = homeGoals(saved?.page ?? null);
  const [goals, setGoals] = useState<Goals>(savedGoals);

  // Показать можно только общий отчёт. Тот, что стоит на странице и общим быть перестал, остаётся с пометкой.
  const shared = reports.filter((r) => r.shared && r.available);
  const standing = (saved ? homeCharts(saved.page) : []).filter((c) => !shared.some((r) => r.id === c.report_id));
  const items: PageItem[] = [
    ...shared.map((r) => ({ name: r.id, label: r.label, offered: true })),
    ...standing.map((c) => ({
      name: c.report_id,
      label: c.report?.label ?? 'Unavailable report',
      tag: c.report?.shared ? 'Not available' : 'Personal: not shown',
      offered: false,
    })),
  ];
  const charts = new Map([...shared, ...standing.flatMap((c) => c.report ?? [])].map((r) => [r.id, r.definition?.chart]));
  const labelOf = (id: string) => items.find((item) => item.name === id)?.label ?? 'a report';

  return (
    <PageEditor
      crumb={{ to: '/setup', label: 'Object Manager' }}
      title="Home page"
      words={{ ...HOME_WORDS, item: 'chart' }}
      texts={{
        customized: 'Customized page',
        standard: 'There is no home page yet: the application opens with the first object of the menu.',
        intro:
          'Everyone starts here. A chart is a shared report, calculated with the rights of the person who looks at it. Charts a person has no access to are left out for them, and so are sections and tabs left without charts. Whoever has nothing to see here starts with the first object of the menu.',
        reset: 'Remove the page',
        resetConfirm: 'Remove',
        resetQuestion: 'Remove the home page? The application will open with the first object of the menu again.',
        resetDone: 'The home page is removed.',
      }}
      base={saved ? editorPage(saved.page) : EMPTY_HOME}
      saved={saved}
      items={items}
      onSave={async (page) => {
        const next = await api.replaceHome(homeInput(page, goals)).catch((e: unknown) => {
          // Сервер называет отчёт по id, а на экране — имена.
          throw e instanceof ApiError && e.field ? new Error(`${labelOf(e.field)}: ${e.message}`) : e;
        });
        setSaved(next);
        setGoals(homeGoals(next.page));
        return editorPage(next.page);
      }}
      onReset={async () => {
        await api.deleteHome();
        setSaved(null);
        setGoals({});
        return EMPTY_HOME;
      }}
      extra={{
        changed: (page) => goalsChanged(page, goals, savedGoals),
        problem: (page) => homeProblem(page, goals, labelOf),
        onDiscard: () => setGoals(savedGoals),
      }}
      itemFoot={(item, touched) =>
        charts.get(item.name) === 'number' && (
          <label className="home-goal">
            Goal{' '}
            <input
              type="text"
              inputMode="decimal"
              aria-label={`Goal of ${item.label}`}
              placeholder="No goal"
              value={goals[item.name] ?? ''}
              aria-invalid={parseGoal(goals[item.name] ?? '') === undefined}
              onChange={(e) => {
                setGoals((current) => ({ ...current, [item.name]: e.target.value }));
                touched();
              }}
            />
          </label>
        )
      }
      noItems={
        shared.length === 0 ? (
          <>
            There are no shared reports yet. Make one in <Link to={REPORTS_PATH}>Reports</Link> and let everyone see it.
          </>
        ) : undefined
      }
    />
  );
}
