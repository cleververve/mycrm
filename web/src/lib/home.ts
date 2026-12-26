// Домашняя страница (MC-47, docs/home-page.md): перевод между страницей сервера, где в секциях графики, и страницей
// общего редактора (`components/PageEditor.tsx`), где в секциях поля. Поле здесь — id отчёта. Без React.

import type {
  HomeChart,
  HomeChartInput,
  HomeLayout,
  HomeSection,
  HomeTabs,
  PageBlock,
  PageRegion,
  RecordPageLayout,
  SectionBlock,
} from '../api';
import { MAX_ITEMS, parseGoal } from './dashboards';
import { t } from './i18n';
import { pageSections, type PageWords } from './page';

export const HOME_SETUP_PATH = '/home/setup';
/** Настройка домашней страницы приложения; `null` — общей. */
export const homeSetupPath = (app: string | null) => (app === null ? HOME_SETUP_PATH : `${HOME_SETUP_PATH}?app=${encodeURIComponent(app)}`);
export const HOME_WORDS: PageWords = { page: 'page', lists: false };

/** Цели показателей, как набраны, по id отчёта. */
export type Goals = Readonly<Record<string, string>>;

/** Страница, с которой начинает редактор, пока ничего не настроено. */
export const EMPTY_HOME: RecordPageLayout = {
  template: 'one_column',
  regions: { main: [{ type: 'section', label: t('Overview'), columns: 2, visibility: null, fields: [] }] },
};

const mapRegions = <A, B>(regions: Partial<Record<PageRegion, A[]>>, change: (block: A) => B) =>
  Object.fromEntries(Object.entries(regions).map(([region, blocks]) => [region, blocks.map(change)])) as Partial<
    Record<PageRegion, B[]>
  >;

export function editorPage(home: HomeLayout): RecordPageLayout {
  const section = ({ label, columns, charts }: HomeSection): SectionBlock => ({
    type: 'section',
    label,
    columns,
    visibility: null,
    fields: charts.map((chart) => ({ field: chart.report_id, visibility: null })),
  });
  return {
    template: home.template,
    regions: mapRegions(home.regions, (block): PageBlock =>
      block.type === 'section'
        ? section(block)
        : {
            ...block,
            tabs: block.tabs.map((tab) => ({ ...tab, visibility: null, blocks: tab.blocks.map(section) })),
          },
    ),
  };
}

/** Страница редактора в том виде, в каком её ждёт сервер. */
export function homeInput(page: RecordPageLayout, goals: Goals): HomeLayout<HomeChartInput> {
  const sections = (blocks: PageBlock[]): HomeSection<HomeChartInput>[] =>
    blocks.flatMap((block) =>
      block.type === 'section'
        ? [
            {
              type: 'section',
              label: block.label,
              columns: block.columns,
              charts: block.fields.map(({ field }) => ({ report_id: field, goal: parseGoal(goals[field] ?? '') ?? null })),
            },
          ]
        : [],
    );
  const regions: HomeLayout<HomeChartInput>['regions'] = {};
  for (const [region, blocks] of Object.entries(page.regions) as [PageRegion, PageBlock[]][]) {
    regions[region] = blocks.flatMap((block): (HomeSection<HomeChartInput> | HomeTabs<HomeChartInput>)[] =>
      block.type === 'tabs'
        ? [
            {
              type: 'tabs',
              default: block.default,
              tabs: block.tabs.map(({ id, label, blocks: inner }) => ({ id, label, blocks: sections(inner) })),
            },
          ]
        : sections([block]),
    );
  }
  return { template: page.template, regions };
}

/** Все графики страницы по порядку. */
export function homeCharts(home: HomeLayout): HomeChart[] {
  return Object.values(home.regions)
    .flat()
    .flatMap((block) => (block.type === 'section' ? [block] : block.tabs.flatMap((tab) => tab.blocks)))
    .flatMap((section) => section.charts);
}

export const homeGoals = (home: HomeLayout | null): Goals =>
  Object.fromEntries((home ? homeCharts(home) : []).flatMap((c) => (c.goal === null ? [] : [[c.report_id, c.goal]])));

const placed = (page: RecordPageLayout) => pageSections(page).flatMap((s) => s.fields.map((f) => f.field));

/** Что, кроме общих проверок страницы, мешает её сохранить. */
export function homeProblem(page: RecordPageLayout, goals: Goals, labelOf: (id: string) => string): string | null {
  const charts = placed(page);
  if (charts.length > MAX_ITEMS) return t('The page has at most {count, plural, one {# chart} other {# charts}}', { count: MAX_ITEMS });
  const wrong = charts.find((id) => parseGoal(goals[id] ?? '') === undefined);
  return wrong === undefined
    ? null
    : t('The goal of “{name}” must be a number greater than 0, such as 50000 or 0.5, without commas between thousands', { name: labelOf(wrong) });
}

/** Изменились ли цели графиков страницы; `50000` и `50 000` — одна и та же. */
export function goalsChanged(page: RecordPageLayout, goals: Goals, saved: Goals): boolean {
  const value = (text: string | undefined) => {
    const parsed = parseGoal(text ?? '');
    return parsed === undefined ? text : parsed;
  };
  return placed(page).some((id) => value(goals[id]) !== value(saved[id]));
}
