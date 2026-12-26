// Страница записи: шаблон раскладки и блоки областей. Чистая логика, без React
// и без сети. Контракт — `docs/record-page-tabs.md`.
//
// Страница — шаблон (`one_column`, `main_side`, `header_main_side`,
// `header_two_columns`) и области `header`, `main`, `side` с блоками: секция,
// связанный список, история записи (History), лента активностей (`lib/timeline.ts`), набор
// вкладок. Во вкладке — всё это, кроме вкладок. Секции и поля в них правит `lib/layouts.ts`, списки —
// `lib/relatedLists.ts`, историю — `lib/history.ts`; здесь — то, что их
// объединяет: обход, проверки, вкладки и перестановки блоков.
//
// Редактор хранит при блоках и вкладках свой ключ для React (`key`). Операции
// здесь копируют блоки целиком, поэтому ключ переживает перестановки; в то, что
// уходит на сервер (`savedPage`), он не попадает. Так же при вкладке, добавленной
// в редакторе, хранится признак `added` (см. `renameTab`).

import type {
  FieldMeta,
  HistoryBlock,
  LayoutSection,
  ListFilter,
  ObjectDescribe,
  PageBlock,
  PageRegion,
  PageTab,
  PageTemplate,
  RecordPageLayout,
  RelatedListBlock,
  RelatedListItem,
  SectionBlock,
  TabContentBlock,
  TabsBlock,
  TimelineBlock,
} from '../api';
import { conditionsKey, filterRecordIds } from './filters';
import { newHistoryBlock, storedHistory, tracksHistory } from './history';
import { msg, t } from './i18n';
import { standardTitle } from './languages';
import { defaultLayout, shownSection, type ShownSection } from './layouts';
import { listKey, standardLists, storedList } from './relatedLists';
import { TIMELINE_TITLE, newTimelineBlock, onStandardPage, storedTimeline } from './timeline';
import { matchesFilter, type VisibilityContext } from './visibility';

// --- Шаблоны и области ------------------------------------------------------------

export interface TemplateInfo {
  value: PageTemplate;
  label: string;
  regions: PageRegion[];
}

/** Шаблоны раскладки в порядке выбора. */
export const TEMPLATES: TemplateInfo[] = [
  { value: 'one_column', label: t('One column'), regions: ['main'] },
  { value: 'main_side', label: t('Main and side'), regions: ['main', 'side'] },
  {
    value: 'header_main_side',
    label: t('Header, main and side'),
    regions: ['header', 'main', 'side'],
  },
  {
    value: 'header_two_columns',
    label: t('Header and two equal columns'),
    regions: ['header', 'main', 'side'],
  },
];

export const REGION_LABELS: Record<PageRegion, string> = {
  header: t('Header'),
  main: t('Main'),
  side: t('Side'),
};

/** Порядок областей при обходе и на узком экране. */
const REGION_ORDER: PageRegion[] = ['header', 'main', 'side'];

/** Области шаблона в порядке обхода. */
export function templateRegions(template: PageTemplate): PageRegion[] {
  return TEMPLATES.find((t) => t.value === template)?.regions ?? ['main'];
}

export const templateLabel = (template: PageTemplate) => TEMPLATES.find((t) => t.value === template)?.label ?? template;

/** Блоки области; отсутствующая область пуста. */
export const regionBlocks = (page: RecordPageLayout, region: PageRegion): PageBlock[] => page.regions[region] ?? [];

// --- Пределы, как у сервера -----------------------------------------------------------

export const MAX_SECTIONS = 50;
export const MAX_LISTS = 50;
export const MAX_TAB_SETS = 10;
export const MAX_TABS = 20;
const MAX_LABEL = 80;
const MAX_COLUMNS = 3;
const MAX_ROWS = 50;
const TAB_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const TAB_ID_LENGTH = 40;

// --- Стандартная страница ---------------------------------------------------------------

export const asSectionBlock = (section: LayoutSection): SectionBlock => ({
  type: 'section',
  ...section,
});

export const asListBlock = (item: RelatedListItem): RelatedListBlock => ({
  type: 'related_list',
  ...item,
});

/**
 * Страница объекта, форму которого не настраивали: одна колонка, в ней набор
 * вкладок — Details со стандартными секциями и Related со стандартными
 * списками. Списков нет (у пользователя или у объекта без связей) — нет и Related.
 * Если у объекта отслеживается хоть одно поле, после списков стоит History: на
 * вкладке Related, а без неё — в конце `main`, как его ставит на сохранённую
 * форму сервер (`crm.set_field_history`). У лида, контакта, клиента и сделки есть вкладка
 * Activity с лентой; списков тех же активностей в Related тогда нет. `usersPanel` — см. `standardLists`.
 */
export function standardPage(describe: ObjectDescribe, usersPanel = false): RecordPageLayout {
  const tabs: PageTab[] = [
    {
      id: 'details',
      label: standardTitle(msg('Details')),
      visibility: null,
      blocks: defaultLayout(describe).sections.map(asSectionBlock),
    },
  ];
  const timeline = onStandardPage(describe);
  if (timeline) tabs.push({ id: 'activity', label: standardTitle(TIMELINE_TITLE), visibility: null, blocks: [newTimelineBlock()] });
  const lists = standardLists(describe, usersPanel).filter((l) => !timeline || !describe.activities?.includes(l.object));
  const history = tracksHistory(describe.fields) ? [newHistoryBlock()] : [];
  if (lists.length > 0)
    tabs.push({
      id: 'related',
      label: standardTitle(msg('Related')),
      visibility: null,
      blocks: [...lists.map(asListBlock), ...history],
    });
  const main: PageBlock[] = [{ type: 'tabs', default: 'details', tabs }];
  return {
    template: 'one_column',
    regions: { main: lists.length > 0 ? main : [...main, ...history] },
  };
}

// --- Обход -------------------------------------------------------------------------------

/**
 * Где стоит блок: в области либо во вкладке набора. `set` — место набора в
 * области, `tab` — место вкладки в наборе.
 */
export interface Container {
  region: PageRegion;
  set?: number;
  tab?: number;
}

/** Секция, список, история или лента на своём месте страницы. */
export interface PlacedBlock {
  block: TabContentBlock;
  container: Container;
  /** Место в контейнере. */
  index: number;
  /** Вкладка, в которой блок стоит. */
  tab: PageTab | null;
}

/**
 * Секции, списки и история страницы в порядке обхода: области header, main, side; в
 * области блоки по порядку; в наборе вкладки по порядку, во вкладке блоки по порядку.
 */
export function pageContent(page: RecordPageLayout): PlacedBlock[] {
  return REGION_ORDER.flatMap((region) =>
    regionBlocks(page, region).flatMap((block, index): PlacedBlock[] =>
      block.type === 'tabs'
        ? block.tabs.flatMap((tab, t) =>
            tab.blocks.map((inner, i) => ({
              block: inner,
              container: { region, set: index, tab: t },
              index: i,
              tab,
            })),
          )
        : [{ block, container: { region }, index, tab: null }],
    ),
  );
}

/** Секции страницы в порядке обхода: номер в этом списке — номер секции на странице. */
export function pageSections(page: RecordPageLayout): SectionBlock[] {
  return pageContent(page).flatMap(({ block }) => (block.type === 'section' ? [block] : []));
}

export function pageLists(page: RecordPageLayout): RelatedListBlock[] {
  return pageContent(page).flatMap(({ block }) => (block.type === 'related_list' ? [block] : []));
}

/** Блоки History страницы; сохранить можно не больше одного. */
export function pageHistory(page: RecordPageLayout): HistoryBlock[] {
  return pageContent(page).flatMap(({ block }) => (block.type === 'history' ? [block] : []));
}

/**
 * Предлагать ли History в «+ Related list»: его ещё нет на странице. Отмеченные поля
 * не нужны — записанная раньше история остаётся видна и после того, как флажки сняли.
 */
export const canAddHistory = (page: RecordPageLayout) => pageHistory(page).length === 0;

/** Ленты активностей страницы; сохранить можно не больше одной. */
export function pageTimelines(page: RecordPageLayout): TimelineBlock[] {
  return pageContent(page).flatMap(({ block }) => (block.type === 'timeline' ? [block] : []));
}

export const canAddTimeline = (page: RecordPageLayout) => pageTimelines(page).length === 0;

export function pageTabSets(page: RecordPageLayout): TabsBlock[] {
  return REGION_ORDER.flatMap((region) => regionBlocks(page, region).filter((b): b is TabsBlock => b.type === 'tabs'));
}

export const pageTabs = (page: RecordPageLayout): PageTab[] => pageTabSets(page).flatMap((set) => set.tabs);

/** Секции страницы в том виде, в каком их правит `lib/layouts.ts`. */
export const pageLayout = (page: RecordPageLayout): { sections: SectionBlock[] } => ({ sections: pageSections(page) });

/** Страница, в которой каждая секция, каждый список и история заменены по `change`; `null` — убрать. */
function mapContent(
  page: RecordPageLayout,
  change: (block: TabContentBlock) => TabContentBlock | null,
): RecordPageLayout {
  const each = (blocks: TabContentBlock[]) => blocks.flatMap((b) => change(b) ?? []);
  const regions: RecordPageLayout['regions'] = {};
  for (const region of Object.keys(page.regions) as PageRegion[]) {
    regions[region] = regionBlocks(page, region).flatMap((block): PageBlock[] => {
      if (block.type !== 'tabs') {
        const next = change(block);
        return next ? [next] : [];
      }
      return [
        {
          ...block,
          tabs: block.tabs.map((tab) => ({
            ...tab,
            blocks: each(tab.blocks),
          })),
        },
      ];
    });
  }
  return { ...page, regions };
}

/** Ставит секции на места секций страницы в порядке обхода: результат правки `lib/layouts.ts`. */
export function withSections(page: RecordPageLayout, sections: LayoutSection[]): RecordPageLayout {
  let at = 0;
  return mapContent(page, (block) => {
    if (block.type !== 'section') return block;
    const next = sections[at];
    at += 1;
    return next ? { ...next, type: 'section' } : block;
  });
}

/** Правка секций страницы функцией из `lib/layouts.ts`: `editSections(page, (l) => moveField(l, 'name', 1))`. */
export function editSections(
  page: RecordPageLayout,
  edit: (layout: { sections: SectionBlock[] }) => { sections: SectionBlock[] },
): RecordPageLayout {
  const before = pageLayout(page);
  const after = edit(before);
  return after === before ? page : withSections(page, after.sections);
}

/** Убирает пустые вкладки и пустые наборы; `default` на убранную вкладку — `null`. */
function withoutEmptyTabs(page: RecordPageLayout): RecordPageLayout {
  const regions: RecordPageLayout['regions'] = {};
  for (const region of Object.keys(page.regions) as PageRegion[]) {
    regions[region] = regionBlocks(page, region).flatMap((block): PageBlock[] => {
      if (block.type !== 'tabs') return [block];
      const tabs = block.tabs.filter((tab) => tab.blocks.length > 0);
      if (tabs.length === 0) return [];
      if (tabs.length === block.tabs.length) return [block];
      return [
        {
          ...block,
          tabs,
          default: tabs.some((t) => t.id === block.default) ? block.default : null,
        },
      ];
    });
  }
  return { ...page, regions };
}

/**
 * Страница без полей, которых у объекта уже нет, и без списков связей, которых
 * нет или которые не видны; вкладки и наборы, оставшиеся от этого пустыми, уходят.
 * History остаётся и тогда, когда полей с историей больше нет: прежняя история видна.
 */
export function withoutUnknown(page: RecordPageLayout, describe: ObjectDescribe): RecordPageLayout {
  const fields = new Set(describe.fields.map((f) => f.name));
  const relationships = new Set(describe.child_relationships.map(listKey));
  const known = mapContent(page, (block) => {
    if (block.type === 'related_list') return relationships.has(listKey(block)) ? block : null;
    if (block.type === 'history' || block.type === 'timeline') return block;
    return {
      ...block,
      fields: block.fields.filter((f) => fields.has(f.field)),
    };
  });
  return withoutEmptyTabs(known);
}

// --- Показ ------------------------------------------------------------------------------

export type ShownContent =
  | { type: 'section'; section: ShownSection }
  | { type: 'related_list'; list: RelatedListBlock }
  | { type: 'history'; history: HistoryBlock }
  | { type: 'timeline'; timeline: TimelineBlock };

export interface ShownTab {
  id: string;
  label: string;
  blocks: ShownContent[];
}

/** Набор вкладок, готовый к показу: только видимые вкладки. */
export interface ShownTabs {
  type: 'tabs';
  /** Номер набора на странице в порядке обхода: не меняется, когда соседние прячутся. */
  index: number;
  default: string | null;
  tabs: ShownTab[];
}

export type ShownBlock = ShownContent | ShownTabs;

export interface ShownRegion {
  region: PageRegion;
  blocks: ShownBlock[];
}

export interface ShowOptions {
  /** Поля, которые показываются; условия считаются по всем полям объекта. */
  fields?: FieldMeta[];
  /** Показывать ли связанные списки, историю и ленту: в правке их нет. */
  lists?: boolean;
}

/**
 * Что страница показывает для записи `record`: области шаблона по порядку, без
 * пустых. Секция без видимых полей не показывается, невидимая вкладка тоже;
 * набор без видимых вкладок не показывается. Видимая вкладка остаётся, даже если
 * показать в ней сейчас нечего; но когда списки не показываются (правка,
 * создание), вкладки без показанных блоков не отдаются, как невидимые.
 */
export function shownPage(
  page: RecordPageLayout,
  describe: ObjectDescribe,
  record: Record<string, unknown>,
  context: VisibilityContext,
  options: ShowOptions = {},
): ShownRegion[] {
  const visible = (filter: ListFilter | null) => matchesFilter(filter, record, describe.fields, context);
  const withLists = options.lists ?? true;
  let sectionIndex = 0;
  let setIndex = 0;
  const content = (block: TabContentBlock): ShownContent[] => {
    if (block.type === 'related_list') {
      return withLists && visible(block.visibility) ? [{ type: 'related_list', list: block }] : [];
    }
    if (block.type === 'history') {
      return withLists && visible(block.visibility) ? [{ type: 'history', history: block }] : [];
    }
    if (block.type === 'timeline') {
      return withLists && visible(block.visibility) ? [{ type: 'timeline', timeline: block }] : [];
    }
    const section = shownSection(block, sectionIndex, describe, record, context, options.fields);
    sectionIndex += 1;
    return section ? [{ type: 'section', section }] : [];
  };
  const regions = templateRegions(page.template);
  // Номера считаются по всей странице, как при обходе, а показываются только области шаблона.
  return REGION_ORDER.map((region): ShownRegion => ({
    region,
    blocks: regionBlocks(page, region).flatMap((block): ShownBlock[] => {
      if (block.type !== 'tabs') return content(block);
      const index = setIndex;
      setIndex += 1;
      // Секции невидимых вкладок тоже получают номер: номера не зависят от записи.
      const tabs = block.tabs.flatMap((tab): ShownTab[] => {
        const blocks = tab.blocks.flatMap(content);
        // Без списков (правка, создание) вкладка, где показать нечего, не нужна: править в ней нечего.
        if (!withLists && blocks.length === 0) return [];
        return visible(tab.visibility) ? [{ id: tab.id, label: tab.label, blocks }] : [];
      });
      return tabs.length > 0 ? [{ type: 'tabs', index, default: block.default, tabs }] : [];
    }),
  })).filter((r) => regions.includes(r.region) && r.blocks.length > 0);
}

// --- Активная вкладка ----------------------------------------------------------------

/** Id вкладок из параметра адреса `?tab=a,b`. */
export function parseTabParam(value: string | null): string[] {
  return (value ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '');
}

/**
 * Открытая вкладка набора: названная в адресе, если она видна, иначе вкладка
 * по умолчанию, если видна, иначе первая видимая. `null` — не видна ни одна.
 */
export function activeTab(
  set: { default: string | null; tabs: { id: string }[] },
  requested: readonly string[],
  visible: (tab: { id: string }) => boolean = () => true,
): string | null {
  const shown = set.tabs.filter(visible);
  const chosen =
    shown.find((tab) => requested.includes(tab.id)) ?? shown.find((tab) => tab.id === set.default) ?? shown[0];
  return chosen?.id ?? null;
}

/**
 * Параметр `tab` после выбора вкладки `id` набора `set`: id других вкладок
 * этого набора из него уходят, вкладки других наборов остаются.
 */
export function withTab(requested: readonly string[], set: { tabs: { id: string }[] }, id: string): string {
  const own = new Set(set.tabs.map((tab) => tab.id));
  return [...requested.filter((other) => !own.has(other)), id].join(',');
}

/**
 * Параметр `tab` после выбора вкладки `id` в наборе номер `setIndex` страницы:
 * из адреса уходят id всех вкладок этого набора, и скрытых условиями тоже,
 * иначе устаревший id вернул бы выбор, когда вкладка снова станет видна.
 */
export function selectedTabParam(
  page: RecordPageLayout,
  setIndex: number,
  requested: readonly string[],
  id: string,
): string {
  return withTab(requested, pageTabSets(page)[setIndex] ?? { tabs: [] }, id);
}

/**
 * Какую вкладку открыть клавишей `key` в полосе вкладок (шаблон WAI-ARIA Tabs):
 * ←/→ — соседнюю по кругу, Home/End — первую/последнюю. `ids` — видимые вкладки
 * набора по порядку, `current` — вкладка, на которой фокус. `null` — клавиша не
 * про вкладки (или вкладок нет). `rtl` — вкладки идут справа налево.
 */
export function tabForKey(ids: readonly string[], current: string, key: string, rtl = false): string | null {
  const count = ids.length;
  if (count === 0) return null;
  const at = ids.indexOf(current);
  switch (key) {
    case rtl ? 'ArrowLeft' : 'ArrowRight':
      return ids[at < 0 ? 0 : (at + 1) % count] ?? null;
    case rtl ? 'ArrowRight' : 'ArrowLeft':
      return ids[at < 0 ? count - 1 : (at - 1 + count) % count] ?? null;
    case 'Home':
      return ids[0] ?? null;
    case 'End':
      return ids[count - 1] ?? null;
    default:
      return null;
  }
}

/**
 * Вкладки, чьи панели карточка держит на странице: открывавшиеся раньше (`kept`)
 * и открытые сейчас (`opened`). Списки на них загружены и показываются из памяти.
 * Нового нет — возвращается тот же `kept`: по ссылке видно, что менять нечего.
 */
export function withOpenedTabs(kept: ReadonlySet<string>, opened: Iterable<string | null>): ReadonlySet<string> {
  let next: Set<string> | null = null;
  for (const id of opened) {
    if (id === null || kept.has(id) || next?.has(id)) continue;
    next ??= new Set(kept);
    next.add(id);
  }
  return next ?? kept;
}

/**
 * Сколько полей с ошибками стоит на каждой вкладке страницы, по id вкладки.
 * `fieldsOf` — поля секции, которые сейчас показаны (номер — в порядке обхода);
 * по умолчанию — все поля секции.
 */
export function tabErrors(
  page: RecordPageLayout,
  errors: readonly string[],
  fieldsOf: (section: SectionBlock, index: number) => readonly string[] = (s) => s.fields.map((f) => f.field),
): Map<string, number> {
  const wrong = new Set(errors);
  const counts = new Map<string, number>();
  let index = 0;
  for (const { block, tab } of pageContent(page)) {
    if (block.type !== 'section') continue;
    const count = fieldsOf(block, index).filter((name) => wrong.has(name)).length;
    index += 1;
    if (tab && count > 0) counts.set(tab.id, (counts.get(tab.id) ?? 0) + count);
  }
  return counts;
}

// --- Id вкладки ------------------------------------------------------------------------

/**
 * Id вкладки из подписи: `Details` → `details`, повтор → `details-2`;
 * подпись без латиницы и цифр → `tab`, `tab-2`. Буквы с диакритикой теряют её.
 */
export function tabId(label: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base =
    label
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '-')
      .replace(/^[-_]+|[-_]+$/g, '') || 'tab';
  for (let n = 1; ; n += 1) {
    const suffix = n === 1 ? '' : `-${n}`;
    const id = base.slice(0, TAB_ID_LENGTH - suffix.length).replace(/[-_]+$/, '') + suffix;
    if (!used.has(id)) return id;
  }
}

// --- Правка страницы ----------------------------------------------------------------

/** Контейнер одной строкой — для значений списка «Переместить в…». */
export const containerKey = (c: Container) => (c.set === undefined ? c.region : `${c.region}/${c.set}/${c.tab ?? 0}`);

export function parseContainerKey(key: string): Container | null {
  const [region, set, tab] = key.split('/');
  if (region !== 'header' && region !== 'main' && region !== 'side') return null;
  if (set === undefined) return { region };
  return { region, set: Number(set), tab: Number(tab) };
}

export const sameContainer = (a: Container, b: Container) => containerKey(a) === containerKey(b);

/** Набор вкладок, в котором стоит контейнер-вкладка. */
function tabSet(page: RecordPageLayout, region: PageRegion, set: number): TabsBlock | undefined {
  const block = regionBlocks(page, region)[set];
  return block?.type === 'tabs' ? block : undefined;
}

/** Блоки контейнера; `undefined` — такого контейнера нет. */
export function containerBlocks(page: RecordPageLayout, c: Container): PageBlock[] | undefined {
  if (c.set === undefined)
    return templateRegions(page.template).includes(c.region) ? regionBlocks(page, c.region) : undefined;
  return tabSet(page, c.region, c.set)?.tabs[c.tab ?? 0]?.blocks;
}

function replaceRegion(page: RecordPageLayout, region: PageRegion, blocks: PageBlock[]): RecordPageLayout {
  return { ...page, regions: { ...page.regions, [region]: blocks } };
}

function mapTabSet(
  page: RecordPageLayout,
  region: PageRegion,
  set: number,
  change: (set: TabsBlock) => TabsBlock,
): RecordPageLayout {
  const block = tabSet(page, region, set);
  if (!block) return page;
  return replaceRegion(
    page,
    region,
    regionBlocks(page, region).map((b, i) => (i === set ? change(block) : b)),
  );
}

/** Заменяет блоки контейнера. Набор вкладок во вкладку не встаёт: тогда страница прежняя. */
function setContainerBlocks(page: RecordPageLayout, c: Container, blocks: PageBlock[]): RecordPageLayout {
  if (containerBlocks(page, c) === undefined) return page;
  if (c.set === undefined) return replaceRegion(page, c.region, blocks);
  const content = blocks.filter((b): b is TabContentBlock => b.type !== 'tabs');
  if (content.length !== blocks.length) return page;
  return mapTabSet(page, c.region, c.set, (set) => ({
    ...set,
    tabs: set.tabs.map((tab, i) => (i === (c.tab ?? 0) ? { ...tab, blocks: content } : tab)),
  }));
}

/** Ставит блок в контейнер: на место `at` либо в конец. */
export function insertBlock(page: RecordPageLayout, c: Container, block: PageBlock, at?: number): RecordPageLayout {
  const blocks = containerBlocks(page, c);
  if (!blocks) return page;
  const next = [...blocks];
  next.splice(at ?? next.length, 0, block);
  return setContainerBlocks(page, c, next);
}

/** Сдвигает блок на `delta` мест внутри контейнера; за край не уходит. */
export function moveBlock(page: RecordPageLayout, c: Container, index: number, delta: number): RecordPageLayout {
  const blocks = containerBlocks(page, c);
  const moved = blocks?.[index];
  const other = blocks?.[index + delta];
  if (!blocks || moved === undefined || other === undefined) return page;
  const next = [...blocks];
  next[index] = other;
  next[index + delta] = moved;
  return setContainerBlocks(page, c, next);
}

/** Убирает блок: поля его секций и его списки уходят со страницы. */
export function removeBlock(page: RecordPageLayout, c: Container, index: number): RecordPageLayout {
  const blocks = containerBlocks(page, c);
  if (!blocks?.[index]) return page;
  return setContainerBlocks(
    page,
    c,
    blocks.filter((_, i) => i !== index),
  );
}

/** Меняет блок на месте. */
export function patchBlock(
  page: RecordPageLayout,
  c: Container,
  index: number,
  change: (block: PageBlock) => PageBlock,
): RecordPageLayout {
  const blocks = containerBlocks(page, c);
  const block = blocks?.[index];
  if (!blocks || !block) return page;
  return setContainerBlocks(
    page,
    c,
    blocks.map((b, i) => (i === index ? change(block) : b)),
  );
}

/**
 * Переносит блок в конец другого контейнера. Набор вкладок переносится только
 * в область. Сначала блок встаёт на новое место, потом уходит со старого:
 * вставка в конец области или во вкладку не сдвигает места, по которым найден старый.
 */
export function moveBlockTo(page: RecordPageLayout, from: Container, index: number, to: Container): RecordPageLayout {
  const block = containerBlocks(page, from)?.[index];
  if (!block || sameContainer(from, to)) return page;
  if (block.type === 'tabs' && to.set !== undefined) return page;
  const inserted = insertBlock(page, to, block);
  if (inserted === page) return page;
  return removeBlock(inserted, from, index);
}

/** Куда можно перенести блоки: области шаблона и вкладки всех наборов, с подписями. */
export function pageContainers(page: RecordPageLayout): { container: Container; label: string }[] {
  return templateRegions(page.template).flatMap((region) => [
    { container: { region }, label: REGION_LABELS[region] },
    ...regionBlocks(page, region).flatMap((block, set) =>
      block.type === 'tabs'
        ? block.tabs.map((tab, at) => ({
            container: { region, set, tab: at },
            label: `${REGION_LABELS[region]} › ${tab.label.trim() || t('Tab {number}', { number: at + 1 })}`,
          }))
        : [],
    ),
  ]);
}

/** Подпись новой вкладки, которой в наборе ещё нет. */
function newTabLabel(set: TabsBlock): string {
  const taken = new Set(set.tabs.map((t) => t.label.trim().toLowerCase()));
  let label = 'New Tab'; // not-translated: сохраняется в базу
  for (let n = 2; taken.has(label.toLowerCase()); n += 1) label = `New Tab ${n}`; // not-translated: сохраняется в базу
  return label;
}

/**
 * Вкладка, добавленная в редакторе и ещё не сохранённая. Признак — только для
 * редактора: в `savedPage` он не попадает, а после сохранения редактор начинает
 * со страницы сервера, где его нет.
 */
type Added = { added?: true };
const isAdded = (tab: PageTab) => (tab as Added).added === true;

/** Новая пустая вкладка: id выведен из подписи и не повторяет id других вкладок страницы. */
function newTab(page: RecordPageLayout, label: string): PageTab {
  const tab: PageTab & Added = {
    id: tabId(
      label,
      pageTabs(page).map((t) => t.id),
    ),
    label,
    visibility: null,
    blocks: [],
    added: true,
  };
  return tab;
}

/** Новый набор с одной пустой вкладкой: блоки в неё добавляет администратор. */
export function newTabSet(page: RecordPageLayout): TabsBlock {
  return { type: 'tabs', default: null, tabs: [newTab(page, 'New Tab')] }; // not-translated: сохраняется в базу
}

/** Добавляет в набор пустую вкладку в конец. */
export function addTab(page: RecordPageLayout, region: PageRegion, set: number): RecordPageLayout {
  const block = tabSet(page, region, set);
  if (!block || block.tabs.length >= MAX_TABS) return page;
  const tab = newTab(page, newTabLabel(block));
  return mapTabSet(page, region, set, (s) => ({
    ...s,
    tabs: [...s.tabs, tab],
  }));
}

/**
 * Переименовывает вкладку. Id новой вкладки следует за подписью; вкладка из
 * `fixed` (она уже есть на действующей странице, и адреса с её id могут где-то
 * лежать) свой id сохраняет. Вкладка, добавленная в редакторе, следует за
 * подписью до сохранения, даже если её id совпал с id убранной сохранённой
 * вкладки из `fixed`. Вкладка по умолчанию остаётся ею и под новым id.
 */
export function renameTab(
  page: RecordPageLayout,
  region: PageRegion,
  set: number,
  index: number,
  label: string,
  fixed: ReadonlySet<string>,
): RecordPageLayout {
  const tab = tabSet(page, region, set)?.tabs[index];
  if (!tab) return page;
  const others = pageTabs(page)
    .filter((t) => t !== tab)
    .map((t) => t.id);
  const id = fixed.has(tab.id) && !isAdded(tab) ? tab.id : tabId(label, others);
  return mapTabSet(page, region, set, (s) => ({
    ...s,
    default: s.default === tab.id ? id : s.default,
    tabs: s.tabs.map((t, i) => (i === index ? { ...t, id, label } : t)),
  }));
}

/** Задаёт условия видимости вкладки; `null` — показывать всегда. */
export function setTabVisibility(
  page: RecordPageLayout,
  region: PageRegion,
  set: number,
  index: number,
  visibility: ListFilter | null,
): RecordPageLayout {
  return mapTabSet(page, region, set, (s) => ({
    ...s,
    tabs: s.tabs.map((t, i) => (i === index ? { ...t, visibility } : t)),
  }));
}

/** Делает вкладку открытой по умолчанию; `null` — первая видимая. */
export function setDefaultTab(
  page: RecordPageLayout,
  region: PageRegion,
  set: number,
  id: string | null,
): RecordPageLayout {
  return mapTabSet(page, region, set, (s) =>
    id === null || s.tabs.some((t) => t.id === id) ? { ...s, default: id } : s,
  );
}

/** Сдвигает вкладку на `delta` мест в наборе; за край не уходит. */
export function moveTab(
  page: RecordPageLayout,
  region: PageRegion,
  set: number,
  index: number,
  delta: number,
): RecordPageLayout {
  const block = tabSet(page, region, set);
  const moved = block?.tabs[index];
  const other = block?.tabs[index + delta];
  if (!moved || !other) return page;
  return mapTabSet(page, region, set, (s) => ({
    ...s,
    tabs: s.tabs.map((t, i) => (i === index ? other : i === index + delta ? moved : t)),
  }));
}

/**
 * Убирает вкладку. Её блоки переезжают в соседнюю вкладку — в конец
 * предыдущей, а у первой вкладки в начало следующей, так что порядок обхода
 * страницы не меняется. Соседней нет — блоки встают в область на место набора,
 * а сам набор уходит. `default` на убранную вкладку становится `null`.
 */
export function removeTab(page: RecordPageLayout, region: PageRegion, set: number, index: number): RecordPageLayout {
  const block = tabSet(page, region, set);
  const tab = block?.tabs[index];
  if (!block || !tab) return page;
  if (block.tabs.length === 1) {
    const blocks = [...regionBlocks(page, region)];
    blocks.splice(set, 1, ...tab.blocks);
    return replaceRegion(page, region, blocks);
  }
  const neighbour = index > 0 ? index - 1 : index + 1;
  const tabs = block.tabs.flatMap((t, i): PageTab[] => {
    if (i === index) return [];
    if (i !== neighbour) return [t];
    return [
      {
        ...t,
        blocks: neighbour < index ? [...t.blocks, ...tab.blocks] : [...tab.blocks, ...t.blocks],
      },
    ];
  });
  return mapTabSet(page, region, set, (s) => ({
    ...s,
    tabs,
    default: s.default === tab.id ? null : s.default,
  }));
}

/**
 * Меняет шаблон. Блоки областей, которых в новом шаблоне нет, переезжают в
 * конец `main` (сначала из header, потом из side); `moved` — сколько их.
 */
export function changeTemplate(
  page: RecordPageLayout,
  template: PageTemplate,
): { page: RecordPageLayout; moved: number } {
  const regions = templateRegions(template);
  const gone = REGION_ORDER.filter((r) => !regions.includes(r)).flatMap((r) => regionBlocks(page, r));
  const next: RecordPageLayout['regions'] = {};
  for (const region of regions) next[region] = regionBlocks(page, region);
  next.main = [...(next.main ?? []), ...gone];
  return { page: { template, regions: next }, moved: gone.length };
}

// --- Проверки, как у сервера ---------------------------------------------------------

const labelLength = (label: string) => [...label.trim()].length;

/** Как называется страница в сообщениях и бывают ли на ней списки. */
export interface PageWords {
  page: string;
  lists: boolean;
}

export const FORM_WORDS: PageWords = { page: 'form', lists: true };

/** «В этом шаблоне нет такой области» — целой фразой на каждую область. */
const NO_REGION: Record<PageRegion, (layout: string) => string> = {
  header: (layout) => t('The “{layout}” layout has no Header region', { layout }),
  main: (layout) => t('The “{layout}” layout has no Main region', { layout }),
  side: (layout) => t('The “{layout}” layout has no Side region', { layout }),
};

/**
 * Что мешает сохранить страницу: сообщение либо `null`. Проверки те же, что
 * делает сервер, кроме условий видимости — их разбирает сервер.
 */
export function pageProblem(page: RecordPageLayout, words: PageWords = FORM_WORDS): string | null {
  const home = words.page === 'page';
  const regions = templateRegions(page.template);
  for (const region of Object.keys(page.regions) as PageRegion[]) {
    if (!regions.includes(region) && regionBlocks(page, region).length > 0) {
      return NO_REGION[region](templateLabel(page.template));
    }
  }
  const top = REGION_ORDER.flatMap((region) => regionBlocks(page, region));
  if (top.length === 0) {
    if (home) return t('The page needs at least one block: a section or a tab set');
    return words.lists
      ? t('The form needs at least one block: a section, a related list or a tab set')
      : t('The form needs at least one block: a section or a tab set');
  }

  const sets = pageTabSets(page);
  if (sets.length > MAX_TAB_SETS) {
    return t(
      home
        ? 'A page has at most {count, plural, one {# tab set} other {# tab sets}}'
        : 'A form has at most {count, plural, one {# tab set} other {# tab sets}}',
      { count: MAX_TAB_SETS },
    );
  }
  const ids = new Set<string>();
  let tabNumber = 0;
  for (const [s, set] of sets.entries()) {
    if (set.tabs.length === 0) return t('Tab set {number} needs at least one tab', { number: s + 1 });
    if (set.tabs.length > MAX_TABS) {
      return t('Tab set {number} has more than {count, plural, one {# tab} other {# tabs}}', { number: s + 1, count: MAX_TABS });
    }
    for (const tab of set.tabs) {
      tabNumber += 1;
      const label = tab.label.trim();
      if (label === '') return t('Tab {number} needs a name', { number: tabNumber });
      if (labelLength(label) > MAX_LABEL) {
        return t('Tab “{name}”: the name must have at most {count, plural, one {# character} other {# characters}}', {
          name: label,
          count: MAX_LABEL,
        });
      }
      if (!TAB_ID.test(tab.id)) return t('Tab “{name}”: the id “{id}” is not valid', { name: label, id: tab.id });
      if (ids.has(tab.id)) return t('Two tabs have the id “{id}”', { id: tab.id });
      ids.add(tab.id);
      if ((tab.blocks as PageBlock[]).some((b) => b.type === 'tabs'))
        return t('Tab “{name}”: tabs cannot be put inside a tab', { name: label });
      if (tab.blocks.length === 0) {
        return words.lists
          ? t('Tab “{name}” is empty: add a section or a related list to it, or remove it', { name: label })
          : t('Tab “{name}” is empty: add a section to it, or remove it', { name: label });
      }
    }
    if (set.default !== null && !set.tabs.some((t) => t.id === set.default)) {
      return t('Tab set {number}: the default tab “{id}” is not in it', { number: s + 1, id: set.default });
    }
  }

  const sections = pageSections(page);
  if (sections.length > MAX_SECTIONS) {
    return t(
      home
        ? 'A page has at most {count, plural, one {# section} other {# sections}}'
        : 'A form has at most {count, plural, one {# section} other {# sections}}',
      { count: MAX_SECTIONS },
    );
  }
  const fields = new Set<string>();
  for (const [index, section] of sections.entries()) {
    const label = section.label.trim();
    if (label === '') return t('Section {number} needs a name', { number: index + 1 });
    if (labelLength(label) > MAX_LABEL) {
      return t('Section “{name}”: the name must have at most {count, plural, one {# character} other {# characters}}', {
        name: label,
        count: MAX_LABEL,
      });
    }
    if (!(section.columns >= 1 && section.columns <= MAX_COLUMNS)) {
      return t('Section “{name}”: the number of columns must be from 1 to {max}', { name: label, max: MAX_COLUMNS });
    }
    for (const item of section.fields) {
      if (fields.has(item.field)) return t('Field “{name}” is on the form twice', { name: item.field });
      fields.add(item.field);
    }
  }

  const lists = pageLists(page);
  const history = pageHistory(page);
  // History — тоже связанный список: считается в предел.
  if (lists.length + history.length > MAX_LISTS) {
    return t('A form has at most {count, plural, one {# related list} other {# related lists}}', { count: MAX_LISTS });
  }
  const placed = new Set<string>();
  for (const item of lists) {
    const key = listKey(item);
    if (placed.has(key)) return t('Related list “{name}” is on the form twice', { name: key });
    placed.add(key);
    if (labelLength(item.label ?? '') > MAX_LABEL) {
      return t('Related list “{name}”: the title must have at most {count, plural, one {# character} other {# characters}}', {
        name: key,
        count: MAX_LABEL,
      });
    }
    if (!(Number.isInteger(item.rows) && item.rows >= 1 && item.rows <= MAX_ROWS)) {
      return t('Related list “{name}”: the number of rows must be from 1 to {max}', { name: key, max: MAX_ROWS });
    }
  }
  if (history.length > 1) return t('The History list is on the form twice');
  for (const item of history) {
    if (labelLength(item.label ?? '') > MAX_LABEL) {
      return t('The History list: the title must have at most {count, plural, one {# character} other {# characters}}', {
        count: MAX_LABEL,
      });
    }
    if (!(Number.isInteger(item.rows) && item.rows >= 1 && item.rows <= MAX_ROWS)) {
      return t('The History list: the number of rows must be from 1 to {max}', { max: MAX_ROWS });
    }
  }
  const timelines = pageTimelines(page);
  if (timelines.length > 1) return t('The activity timeline is on the form twice');
  if (timelines.some((t) => labelLength(t.label ?? '') > MAX_LABEL)) {
    return t('The activity timeline: the title must have at most {count, plural, one {# character} other {# characters}}', {
      count: MAX_LABEL,
    });
  }
  return null;
}

// --- Сохранение и сравнение ---------------------------------------------------------

const storedVisibility = (filter: ListFilter | null) => (filter && filter.conditions.length > 0 ? filter : null);

function storedContent(block: TabContentBlock): TabContentBlock {
  if (block.type === 'related_list') return asListBlock(storedList(block));
  if (block.type === 'history') return storedHistory(block);
  if (block.type === 'timeline') return storedTimeline(block);
  return {
    type: 'section',
    label: block.label.trim(),
    columns: block.columns,
    visibility: storedVisibility(block.visibility),
    fields: block.fields.map((f) => ({
      field: f.field,
      visibility: storedVisibility(f.visibility),
    })),
  };
}

/**
 * Страница в том виде, в каком её принимает и хранит сервер: без ключей
 * редактора, подписи без пробелов по краям, пустые условия — `null`, в
 * `regions` ровно области шаблона.
 */
export function savedPage(page: RecordPageLayout): RecordPageLayout {
  const regions: RecordPageLayout['regions'] = {};
  for (const region of templateRegions(page.template)) {
    regions[region] = regionBlocks(page, region).map((block): PageBlock => {
      if (block.type !== 'tabs') return storedContent(block);
      return {
        type: 'tabs',
        default: block.default,
        tabs: block.tabs.map((tab) => ({
          id: tab.id,
          label: tab.label.trim(),
          visibility: storedVisibility(tab.visibility),
          blocks: tab.blocks.map(storedContent),
        })),
      };
    });
  }
  return { template: page.template, regions };
}

/** Строка для сравнения; у условий порядок ключей в JSON базы другой, чем в нашем. */
function pageKey(page: RecordPageLayout): string {
  const saved = savedPage(page);
  return JSON.stringify(saved, (key, value: unknown) =>
    key === 'visibility' && value !== null ? conditionsKey(value as ListFilter) : value,
  );
}

/** Одинаковы ли страницы: по этому видно, есть ли несохранённые изменения. */
export function samePage(a: RecordPageLayout, b: RecordPageLayout): boolean {
  return pageKey(a) === pageKey(b);
}

/** Id записей из всех условий страницы: их названия нужны, чтобы показать условия словами. */
export function pageRecordIds(page: RecordPageLayout, fields: FieldMeta[]): string[] {
  const filters: (ListFilter | null)[] = [
    ...pageTabs(page).map((t) => t.visibility),
    ...pageContent(page).flatMap(({ block }) =>
      block.type === 'section' ? [block.visibility, ...block.fields.map((f) => f.visibility)] : [block.visibility],
    ),
  ];
  return [...new Set(filters.flatMap((filter) => (filter ? filterRecordIds(filter, fields) : [])))];
}
