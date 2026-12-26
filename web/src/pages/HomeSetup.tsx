import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { api, ApiError, type AppSetup, type Report, type SavedHome } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { PageEditor, type PageItem } from '../components/PageEditor';
import { useAsync } from '../hooks';
import { APPS_PATH } from '../lib/apps';
import { parseGoal } from '../lib/dashboards';
import { rich, t } from '../lib/i18n';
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

/** Настройка домашней страницы — общей или приложения (маршрут `/home/setup?app=Id`): тот же редактор, что у формы записи, в секциях — графики. */
export function HomeSetup() {
  const [params] = useSearchParams();
  const id = params.get('app');
  const { data, error } = useAsync(async (signal) => {
    const [saved, reports, app] = await Promise.all([api.homeSetup(id, signal), api.reports(signal), id === null ? null : api.app(id, signal)]);
    return { id, saved, reports, app };
  }, [id]);
  if (error) return <ErrorBanner error={error} />;
  if (!data || data.id !== id) return <p className="empty">{t('Loading…')}</p>;
  return <HomeEditor key={id} app={data.app} saved={data.saved} reports={data.reports} />;
}

interface Props {
  /** Чья страница; `null` — общая. */
  app: AppSetup | null;
  saved: SavedHome | null;
  reports: Report[];
}

function HomeEditor({ app, saved: loaded, reports }: Props) {
  const id = app?.id ?? null;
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
      label: c.report?.label ?? t('Unavailable report'),
      tag: c.report?.shared ? t('Not available') : t('Personal: not shown'),
      offered: false,
    })),
  ];
  const charts = new Map([...shared, ...standing.flatMap((c) => c.report ?? [])].map((r) => [r.id, r.definition?.chart]));
  const labelOf = (id: string) => items.find((item) => item.name === id)?.label ?? t('a report');

  return (
    <>
      {app && !app.tabs.some((tab) => tab.type === 'page' && tab.name === 'home') && (
        <p className="card" role="note">
          {rich('Nobody will see this page: {app} has no Home tab. Add it to <link>the tabs of the app</link>.', {
            app: app.label,
            link: (text) => <Link to={`${APPS_PATH}/${app.id}`}>{text}</Link>,
          })}
        </p>
      )}
      <PageEditor
        crumb={app ? { to: `${APPS_PATH}/${app.id}`, label: app.label } : { to: APPS_PATH, label: t('Apps') }}
        title={app ? t('Home page of {name}', { name: app.label }) : t('Common home page')}
        words={HOME_WORDS}
        texts={{
          standard: app
            ? t('This app has no home page of its own yet: it shows the common one.')
            : t('There is no common home page yet: without it an app opens with its first tab with records.'),
          intro: [
            app ? t('What people see on the Home tab of this app.') : t('What people see on the Home tab of every app without a page of its own.'),
            t(
              'A chart is a shared report, calculated with the rights of the person who looks at it. Charts a person has no access to are left out for them, and so are sections and tabs left without charts.',
            ),
            app ? t('Whoever has nothing to see here gets the common page.') : t('Whoever has nothing to see here starts with the first tab with records.'),
          ].join(' '),
          reset: t('Remove the page…'),
          resetConfirm: t('Remove'),
          resetQuestion: app ? t('Remove this page? The app will show the common home page again.') : t('Remove the common home page?'),
          resetDone: t('The home page is removed.'),
        }}
        base={saved ? editorPage(saved.page) : EMPTY_HOME}
        saved={saved}
        items={items}
        onSave={async (page) => {
          const next = await api.replaceHome(id, homeInput(page, goals)).catch((e: unknown) => {
            // Сервер называет отчёт по id, а на экране — имена.
            throw e instanceof ApiError && e.field ? new Error(`${labelOf(e.field)}: ${e.message}`) : e;
          });
          setSaved(next);
          setGoals(homeGoals(next.page));
          return editorPage(next.page);
        }}
        onReset={async () => {
          await api.deleteHome(id);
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
              {t('Goal')}{' '}
              <input
                type="text"
                inputMode="decimal"
                aria-label={t('Goal of {name}', { name: item.label })}
                placeholder={t('No goal')}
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
              {rich('There are no shared reports yet. Make one in <link>Reports</link> and let everyone see it.', {
                link: (text) => <Link to={REPORTS_PATH}>{text}</Link>,
              })}
            </>
          ) : undefined
        }
      />
    </>
  );
}
