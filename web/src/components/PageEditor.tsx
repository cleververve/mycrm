// Редактор настраиваемой страницы — формы записи и домашней (docs/layout-drag.md): шаблон, области, секции, вкладки,
// перетаскивание и палитра того, чего на странице нет. Что стоит в секциях и какие ещё есть блоки, решает страница.

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Link, useBlocker } from 'react-router-dom';

import type {
  FieldMeta,
  ListFilter,
  NameMap,
  PageBlock,
  PageRegion,
  PageTemplate,
  RecordPageLayout,
  SectionBlock,
  TabContentBlock,
  TabsBlock,
} from '../api';
import { useUnloadWarning } from '../hooks';
import { formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import { keyOf, moveBlockByKey, moveTabBefore, withKeys } from '../lib/layoutDrag';
import {
  COLUMN_CHOICES,
  describeVisibility,
  moveField,
  newSection,
  patchSection,
  placeField,
  placeFieldBefore,
  placedNames,
  removeField,
  setFieldVisibility,
} from '../lib/layouts';
import {
  MAX_TABS,
  MAX_TAB_SETS,
  REGION_LABELS,
  TEMPLATES,
  addTab,
  asSectionBlock,
  changeTemplate,
  containerKey,
  editSections,
  insertBlock,
  moveBlock,
  moveBlockTo,
  moveTab,
  newTabSet,
  pageContainers,
  pageContent,
  pageProblem,
  pageSections,
  pageTabSets,
  pageTabs,
  parseContainerKey,
  patchBlock,
  regionBlocks,
  removeBlock,
  removeTab,
  renameTab,
  sameContainer,
  samePage,
  savedPage,
  setDefaultTab,
  setTabVisibility,
  templateRegions,
  type Container,
  type PageWords,
} from '../lib/page';
import { AddSelect } from './AddSelect';
import { ErrorBanner } from './ErrorBanner';
import { DragHandle, LayoutDrag, dragMark, type DragItem, type Drop } from './LayoutDrag';
import { UnfinishedVisibility, VisibilityConditions, type UnfinishedConditions } from './VisibilityConditions';

/** То, что стоит в секциях: поле формы или график. */
export interface PageItem {
  name: string;
  label: string;
  required?: boolean;
  /** Пометка на плитке. */
  tag?: string | null;
  /** Плитка во всю ширину секции. */
  wide?: boolean;
  /** Предлагается ли в палитре. */
  offered: boolean;
}

/** Блоки, кроме секций и вкладок: у формы записи — списки, история, лента. */
export type OtherBlock = Exclude<TabContentBlock, SectionBlock>;

interface Props {
  crumb: { to: string; label: string };
  title: string;
  words: PageWords;
  texts: {
    /** Что действует, пока страницу не настроили. */
    standard: string;
    intro: string;
    reset: string;
    resetConfirm: string;
    resetQuestion: string;
    resetDone: string;
  };
  /** С чем сравнивается то, что на экране: настроенная страница либо стандартная. */
  base: RecordPageLayout;
  /** Кто и когда настроил; `null` — страница стандартная. */
  saved: { last_modified_by: string | null; last_modified_date: string } | null;
  items: PageItem[];
  /** Сохраняет страницу и отдаёт ту, что теперь действует. */
  onSave: (page: RecordPageLayout) => Promise<RecordPageLayout>;
  /** Возвращает стандартную страницу и отдаёт её. */
  onReset: () => Promise<RecordPageLayout>;
  /** Поля для условий видимости; без них условий нет. */
  conditions?: { fields: FieldMeta[]; names: NameMap; onNames: (more: NameMap) => void };
  blocks?: {
    /** Название списка, истории или ленты, без слова о виде блока. */
    name: (block: OtherBlock) => string;
    kind: (block: OtherBlock) => string;
    editor: (block: OtherBlock, patch: (change: object) => void) => ReactNode;
    /** Кнопки добавления в контейнер с подписью `place`. */
    add: (page: RecordPageLayout, place: string, insert: (block: OtherBlock) => void) => ReactNode;
  };
  /** Настройки, которые страница держит при содержимом секций сама. */
  extra?: { changed: (page: RecordPageLayout) => boolean; problem?: (page: RecordPageLayout) => string | null; onDiscard: () => void };
  /** Настройка на плитке; о каждой правке в ней сообщает `touched`. */
  itemFoot?: (item: PageItem, touched: () => void) => ReactNode;
  paletteWarning?: (page: RecordPageLayout) => ReactNode;
  paletteFooter?: (page: RecordPageLayout) => ReactNode;
  /** Что сказать, когда предложить нечего; без него — «всё на странице». */
  noItems?: ReactNode;
}

const columnsStyle = (columns: number) => ({ '--columns': columns }) as CSSProperties;

/** Всё, что говорится о блоке: вид блока — часть фразы, словом его не подставить. */
interface BlockPhrases {
  /** Имя группы блока, со строчной буквы. */
  group: string;
  /** Подпись под указателем при перетаскивании. */
  label: string;
  drag: string;
  moveTo: string;
  up: string;
  down: string;
  remove: string;
}

const sectionPhrases = (name: string): BlockPhrases => ({
  group: t('section {name}', { name }),
  label: t('Section {name}', { name }),
  drag: t('Drag Section {name}', { name }),
  moveTo: t('Move section {name} to', { name }),
  up: t('Move section {name} up', { name }),
  down: t('Move section {name} down', { name }),
  remove: t('Remove section {name}', { name }),
});

const unnamedSectionPhrases = (): BlockPhrases => ({
  group: t('section without a name'),
  label: t('Section without a name'),
  drag: t('Drag Section without a name'),
  moveTo: t('Move section without a name to'),
  up: t('Move section without a name up'),
  down: t('Move section without a name down'),
  remove: t('Remove section without a name'),
});

const tabSetPhrases = (name: string): BlockPhrases => ({
  group: t('tab set {name}', { name }),
  label: t('Tab set {name}', { name }),
  drag: t('Drag Tab set {name}', { name }),
  moveTo: t('Move tab set {name} to', { name }),
  up: t('Move tab set {name} up', { name }),
  down: t('Move tab set {name} down', { name }),
  remove: t('Remove tab set {name}', { name }),
});

const listPhrases = (name: string): BlockPhrases => ({
  group: t('related list {name}', { name }),
  label: t('Related list {name}', { name }),
  drag: t('Drag Related list {name}', { name }),
  moveTo: t('Move related list {name} to', { name }),
  up: t('Move related list {name} up', { name }),
  down: t('Move related list {name} down', { name }),
  remove: t('Remove related list {name}', { name }),
});

const timelinePhrases = (name: string): BlockPhrases => ({
  group: t('timeline {name}', { name }),
  label: t('Timeline {name}', { name }),
  drag: t('Drag Timeline {name}', { name }),
  moveTo: t('Move timeline {name} to', { name }),
  up: t('Move timeline {name} up', { name }),
  down: t('Move timeline {name} down', { name }),
  remove: t('Remove timeline {name}', { name }),
});

/** Куда уехали блоки убранной вкладки, когда соседней не осталось. */
const MOVED_TO_REGION: Record<PageRegion, (from: string) => string> = {
  header: (from) => t('The blocks of the tab “{from}” were moved to Header, where the tab set stood.', { from }),
  main: (from) => t('The blocks of the tab “{from}” were moved to Main, where the tab set stood.', { from }),
  side: (from) => t('The blocks of the tab “{from}” were moved to Side, where the tab set stood.', { from }),
};

const REGION_ARIA: Record<PageRegion, () => string> = {
  header: () => t('Header region'),
  main: () => t('Main region'),
  side: () => t('Side region'),
};

export function PageEditor({
  crumb,
  title,
  words,
  texts,
  base,
  saved,
  items,
  onSave,
  onReset,
  conditions,
  blocks,
  extra,
  itemFoot,
  paletteWarning,
  paletteFooter,
  noItems,
}: Props) {
  const lastKey = useRef(0);
  const fresh = () => {
    lastKey.current += 1;
    return lastKey.current;
  };
  const [page, setPage] = useState<RecordPageLayout>(() => withKeys(base, fresh));
  /** Чьи условия видимости открыты: `s:<ключ секции>`, `t:<ключ вкладки>` или `f:<поле>`. */
  const [open, setOpen] = useState<string | null>(null);
  /** Секция, в которую встают поля, добавляемые на форму. */
  const [targetKey, setTargetKey] = useState<number | null>(null);
  /** Недописанные условия видимости по id редактора. */
  const [drafts, setDrafts] = useState<Record<string, UnfinishedConditions | null>>({});
  const report = useCallback(
    (id: string, draft: UnfinishedConditions | null) => setDrafts((current) => ((current[id] ?? null) === draft ? current : { ...current, [id]: draft })),
    [],
  );
  const unfinished = useMemo(() => ({ drafts, report }), [drafts, report]);
  const unfinishedRow = Object.values(drafts).find((draft) => draft !== null)?.row ?? null;
  const [busy, setBusy] = useState(false);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /** Домашняя страница с графиками, а не форма с полями. */
  const home = words.page === 'page';
  const byName = new Map(items.map((item) => [item.name, item]));
  const sections = pageSections(page);
  const layout = { sections };
  const sectionIndex = new Map(sections.map((s, i) => [keyOf(s), i]));
  const dirty = !samePage(page, base) || extra?.changed(page) === true || unfinishedRow !== null;
  const problem = pageProblem(page, words) ?? extra?.problem?.(page) ?? null;
  const placed = placedNames(layout);
  const unplaced = items.filter((item) => item.offered && !placed.has(item.name));
  const containers = pageContainers(page);
  const containerLabel = (c: Container) =>
    containers.find((other) => sameContainer(other.container, c))?.label ?? REGION_LABELS[c.region];
  // Id вкладок действующей страницы: на них могут вести адреса, поэтому при переименовании они не меняются.
  const fixedIds = new Set(pageTabs(base).map((t) => t.id));
  const topBlocks = templateRegions(page.template).flatMap((r) => regionBlocks(page, r)).length;
  const target = Math.max(
    0,
    sections.findIndex((s) => keyOf(s) === targetKey),
  );
  const sectionNames = (() => {
    const content = pageContent(page);
    return sections.map((s, i) => {
      const at = content.find((p) => p.block === s);
      const label = s.label.trim() || t('Section {number}', { number: i + 1 });
      return at ? `${label} (${containerLabel(at.container)})` : label;
    });
  })();

  useUnloadWarning(dirty);
  const blocker = useBlocker(dirty);
  // Сохранили, не ответив на вопрос об уходе: терять больше нечего.
  useEffect(() => {
    if (!dirty && blocker.state === 'blocked') blocker.reset();
  }, [dirty, blocker]);

  /** Прежнее сообщение — уже не о том, что на экране. */
  const touched = () => {
    setNotice(null);
    setError(null);
  };
  const change = (next: RecordPageLayout) => {
    // Ответ на сохранение заменяет черновик: правка, сделанная за это время, пропала бы.
    if (next === page || busy) return;
    setPage(withKeys(next, fresh));
    touched();
  };
  /** Заменяет страницу в редакторе целиком: после сохранения, сброса или отмены правок. */
  const restart = (next: RecordPageLayout) => {
    setPage(withKeys(next, fresh));
    setDrafts({});
    setOpen(null);
    setConfirmingReset(false);
  };
  const discard = () => {
    extra?.onDiscard();
    restart(base);
  };
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setBusy(false);
    }
  };

  const save = () => {
    if (problem) {
      setError(new Error(problem));
      return;
    }
    if (unfinishedRow !== null) {
      setError(new Error(t('Visibility condition {number} has no usable value: finish it or remove it.', { number: unfinishedRow })));
      return;
    }
    void run(async () => {
      restart(await onSave(savedPage(page)));
      setNotice(home ? t('The page is saved.') : t('The form is saved.'));
    });
  };
  const reset = () =>
    run(async () => {
      restart(await onReset());
      setNotice(texts.resetDone);
    });

  /** Перетаскивание: поле в секцию или с формы, блок в область или вкладку, вкладка в наборе. */
  const applyDrop = (item: DragItem, drop: Drop) => {
    if (item.kind === 'field' && drop.kind === 'remove') {
      change(editSections(page, (l) => removeField(l, item.name)));
      if (open === `f:${item.name}`) setOpen(null);
    } else if (item.kind === 'field' && drop.kind === 'field') {
      const index = sectionIndex.get(drop.section);
      if (index !== undefined) change(editSections(page, (l) => placeFieldBefore(l, item.name, index, drop.before)));
    } else if (item.kind === 'block' && drop.kind === 'block') {
      change(moveBlockByKey(page, item.key, drop.target, drop.before));
    } else if (item.kind === 'tab' && drop.kind === 'tab') {
      change(moveTabBefore(page, item.region, item.set, item.index, drop.before));
    }
  };

  const chooseTemplate = (template: PageTemplate) => {
    const { page: next, moved } = changeTemplate(page, template);
    change(next);
    if (moved > 0) {
      setNotice(
        t(
          '{count, plural, one {# block from the regions this layout does not have was moved to the end of Main.} other {# blocks from the regions this layout does not have were moved to the end of Main.}}',
          { count: moved },
        ),
      );
    }
  };

  const visibility = (
    id: string,
    label: (visibility: string) => string,
    filter: ListFilter | null,
    set: (next: ListFilter | null) => void,
  ) => conditions && (
    <>
      <button
        type="button"
        className="link"
        aria-expanded={open === id}
        aria-label={label(describeVisibility(filter, conditions.fields, conditions.names))}
        onClick={() => setOpen(open === id ? null : id)}
      >
        {describeVisibility(filter, conditions.fields, conditions.names)}
      </button>
      <VisibilityConditions
        open={open === id}
        id={`visibility-${id}`}
        fields={conditions.fields}
        value={filter}
        names={conditions.names}
        onNames={conditions.onNames}
        onChange={set}
      />
    </>
  );

  const tile = (section: SectionBlock, at: number, field: PageItem, filter: ListFilter | null, index: number) => {
    const id = `f:${field.name}`;
    const [earlier, later] = section.columns > 1 ? ['←', '→'] : ['↑', '↓'];
    const drag: DragItem = { kind: 'field', name: field.name, label: field.label, placed: true };
    return (
      <div
        className={`layout-tile${field.wide || open === id ? ' wide' : ''}`}
        key={field.name}
        data-drag-field={field.name}
        {...dragMark(drag)}
      >
        <div className="layout-tile-head">
          <DragHandle item={drag} />
          <span className="layout-tile-label">
            {field.label}
            {field.required && (
              <span className="required" title={t('Required')}>
                {' '}
                *
              </span>
            )}
          </span>
          {field.tag && <span className="tag">{field.tag}</span>}
          <span className="layout-moves">
            <button
              type="button"
              aria-label={t('Move {name} earlier', { name: field.label })}
              disabled={index === 0}
              onClick={() => change(editSections(page, (l) => moveField(l, field.name, -1)))}
            >
              {earlier}
            </button>
            <button
              type="button"
              aria-label={t('Move {name} later', { name: field.label })}
              disabled={index === section.fields.length - 1}
              onClick={() => change(editSections(page, (l) => moveField(l, field.name, 1)))}
            >
              {later}
            </button>
            <button
              type="button"
              aria-label={t(home ? 'Remove {name} from the page' : 'Remove {name} from the form', { name: field.label })}
              onClick={() => {
                change(editSections(page, (l) => removeField(l, field.name)));
                if (open === id) setOpen(null);
              }}
            >
              ×
            </button>
          </span>
        </div>
        <div className="layout-tile-foot">
          {sections.length > 1 && (
            <select
              aria-label={t('Section of {name}', { name: field.label })}
              value={at}
              onChange={(e) => change(editSections(page, (l) => placeField(l, field.name, Number(e.target.value))))}
            >
              {sections.map((s, i) => (
                <option key={keyOf(s)} value={i}>
                  {sectionNames[i]}
                </option>
              ))}
            </select>
          )}
          {itemFoot?.(field, touched)}
          {visibility(
            id,
            (shown) => t('Visibility of {name}: {visibility}', { name: field.label, visibility: shown }),
            filter,
            (next) => change(editSections(page, (l) => setFieldVisibility(l, field.name, next))),
          )}
        </div>
      </div>
    );
  };

  const sectionEditor = (section: SectionBlock) => {
    const at = sectionIndex.get(keyOf(section)) ?? 0;
    const id = `s:${keyOf(section)}`;
    const patch = (edit: Parameters<typeof patchSection>[2]) =>
      change(editSections(page, (l) => patchSection(l, at, edit)));
    return (
      <>
        <div className="layout-section-head">
          <input
            type="text"
            aria-label={t('Section name')}
            value={section.label}
            maxLength={80}
            onChange={(e) => patch({ label: e.target.value })}
          />
          <select
            aria-label={t('Columns')}
            value={section.columns}
            onChange={(e) => patch({ columns: Number(e.target.value) })}
          >
            {COLUMN_CHOICES.map((n) => (
              <option key={n} value={n}>
                {t('{count, plural, one {# column} other {# columns}}', { count: n })}
              </option>
            ))}
          </select>
        </div>
        <div className="layout-section-visibility">
          {visibility(
            id,
            (shown) => t('Visibility of section {name}: {visibility}', { name: section.label, visibility: shown }),
            section.visibility,
            (next) => patch({ visibility: next }),
          )}
        </div>
        {section.fields.length === 0 ? (
          <p className="hint" data-field-area>
            {home
              ? t('No charts here yet. Drag them here, move them here from another section or add them from “Not on the page”.')
              : t('No fields here yet. Drag them here, move them here from another section or add them from “Not on the form”.')}
          </p>
        ) : (
          <div className="fields columns" style={columnsStyle(section.columns)} data-field-area>
            {section.fields.map((item, index) => {
              const field = byName.get(item.field);
              return field ? tile(section, at, field, item.visibility, index) : null;
            })}
          </div>
        )}
      </>
    );
  };

  const tabNames = (block: TabsBlock) => block.tabs.map((tab) => tab.label.trim()).join(', ');

  const blockPhrases = (block: PageBlock): BlockPhrases => {
    if (block.type === 'section') {
      const name = block.label.trim();
      return name ? sectionPhrases(name) : unnamedSectionPhrases();
    }
    if (block.type === 'tabs') return tabSetPhrases(tabNames(block));
    const name = blocks?.name(block) ?? block.type;
    return block.type === 'timeline' ? timelinePhrases(name) : listPhrases(name);
  };

  /** Что можно добавить в контейнер: секцию, другой блок страницы, в область — набор вкладок. */
  const addBar = (container: Container) => {
    const place = containerLabel(container);
    const inRegion = container.set === undefined;
    return (
      <div className="layout-add">
        <button
          type="button"
          aria-label={t('Add a section to {place}', { place })}
          onClick={() => change(insertBlock(page, container, asSectionBlock(newSection(layout))))}
        >
          {t('+ Section')}
        </button>
        {blocks?.add(page, place, (block) => change(insertBlock(page, container, block)))}
        {inRegion && (
          <button
            type="button"
            aria-label={t('Add a tab set to {place}', { place })}
            disabled={pageTabSets(page).length >= MAX_TAB_SETS}
            title={
              pageTabSets(page).length >= MAX_TAB_SETS
                ? t(
                    home
                      ? 'A page has at most {count, plural, one {# tab set} other {# tab sets}}'
                      : 'A form has at most {count, plural, one {# tab set} other {# tab sets}}',
                    { count: MAX_TAB_SETS },
                  )
                : undefined
            }
            onClick={() => change(insertBlock(page, container, newTabSet(page)))}
          >
            {t('+ Tab set')}
          </button>
        )}
      </div>
    );
  };

  const removeTabOf = (region: PageRegion, set: number, block: TabsBlock, index: number) => {
    const tab = block.tabs[index];
    if (!tab) return;
    change(removeTab(page, region, set, index));
    if (tab.blocks.length > 0) {
      const neighbour = block.tabs[index > 0 ? index - 1 : index + 1];
      const from = tab.label.trim();
      setNotice(
        neighbour
          ? t('The blocks of the tab “{from}” were moved to the tab “{to}”.', { from, to: neighbour.label.trim() })
          : MOVED_TO_REGION[region](from),
      );
    }
  };

  const tabsEditor = (region: PageRegion, set: number, block: TabsBlock) => (
    <div className="layout-tabs" data-tabset={`${region}:${set}`}>
      {block.tabs.map((tab, at) => {
        const container = { region, set, tab: at };
        const id = `t:${keyOf(tab)}`;
        const name = tab.label.trim();
        const label = name ? t('Tab {name}', { name }) : t('Tab {number}', { number: at + 1 });
        const hint = name ? t('Drag Tab {name}', { name }) : t('Drag Tab {number}', { number: at + 1 });
        const drag: DragItem = { kind: 'tab', key: keyOf(tab), label, hint, region, set, index: at };
        return (
          <div
            className="layout-tab"
            key={keyOf(tab)}
            role="group"
            aria-label={t('Tab {name}', { name: tab.label })}
            data-drop-tab={keyOf(tab)}
            {...dragMark(drag)}
          >
            <div className="layout-section-head">
              {block.tabs.length > 1 && <DragHandle item={drag} />}
              <input
                type="text"
                aria-label={t('Tab name')}
                value={tab.label}
                maxLength={80}
                onChange={(e) => change(renameTab(page, region, set, at, e.target.value, fixedIds))}
              />
              <span className="tag" title={t('A link can open this tab with ?tab={id}', { id: tab.id })}>
                {tab.id}
              </span>
              <label className="layout-check">
                <input
                  type="checkbox"
                  checked={block.default === tab.id}
                  onChange={(e) => change(setDefaultTab(page, region, set, e.target.checked ? tab.id : null))}
                />
                {t('Default')}
              </label>
              <span className="layout-moves">
                <button
                  type="button"
                  aria-label={t('Move tab {name} earlier', { name: tab.label })}
                  disabled={at === 0}
                  onClick={() => change(moveTab(page, region, set, at, -1))}
                >
                  ←
                </button>
                <button
                  type="button"
                  aria-label={t('Move tab {name} later', { name: tab.label })}
                  disabled={at === block.tabs.length - 1}
                  onClick={() => change(moveTab(page, region, set, at, 1))}
                >
                  →
                </button>
                <button
                  type="button"
                  aria-label={t('Remove tab {name}', { name: tab.label })}
                  title={tab.blocks.length > 0 ? t('Its blocks move to the tab next to it') : undefined}
                  onClick={() => {
                    removeTabOf(region, set, block, at);
                    setOpen(null);
                  }}
                >
                  ×
                </button>
              </span>
            </div>
            <div className="layout-section-visibility">
              {visibility(
                id,
                (shown) => t('Visibility of tab {name}: {visibility}', { name: tab.label, visibility: shown }),
                tab.visibility,
                (next) => change(setTabVisibility(page, region, set, at, next)),
              )}
            </div>
            {tab.blocks.length === 0 && (
              <p className="hint warning" data-drop-empty>
                {words.lists
                  ? t('This tab is empty: add a section or a related list to it, or remove it.')
                  : t('This tab is empty: add a section to it, or remove it.')}
              </p>
            )}
            {tab.blocks.map((inner, i) => blockEditor(container, inner, i, tab.blocks.length))}
            {addBar(container)}
          </div>
        );
      })}
      <div className="layout-add">
        <button
          type="button"
          aria-label={t('Add a tab to tab set {name}', { name: tabNames(block) })}
          disabled={block.tabs.length >= MAX_TABS}
          title={
            block.tabs.length >= MAX_TABS
              ? t('A tab set has at most {count, plural, one {# tab} other {# tabs}}', { count: MAX_TABS })
              : undefined
          }
          onClick={() => change(addTab(page, region, set))}
        >
          {t('+ Tab')}
        </button>
        <span className="hint">
          {block.default === null
            ? conditions
              ? t('Opens on the first tab the record shows.')
              : t('Opens on the first tab.')
            : conditions
              ? t('Opens on the default tab, or on the first one the record shows if the default one is hidden.')
              : t('Opens on the default tab, or on the first one if the default one is hidden.')}
        </span>
      </div>
    </div>
  );

  function blockEditor(container: Container, block: PageBlock, index: number, total: number) {
    const phrases = blockPhrases(block);
    const targets = containers.filter(
      (c) => !sameContainer(c.container, container) && (block.type !== 'tabs' || c.container.set === undefined),
    );
    const only = topBlocks === 1 && container.set === undefined;
    const drag: DragItem = { kind: 'block', key: keyOf(block), label: phrases.label, hint: phrases.drag, tabs: block.type === 'tabs' };
    // В секцию бросают поля: их сетка берёт число колонок секции.
    const fieldDrop = block.type === 'section' ? { 'data-drop-section': keyOf(block), 'data-columns': block.columns } : {};
    return (
      <div
        className={`layout-block layout-block-${block.type}`}
        key={keyOf(block)}
        role="group"
        aria-label={phrases.group}
        data-block-key={keyOf(block)}
        {...fieldDrop}
        {...dragMark(drag)}
      >
        <div className="layout-block-bar">
          <DragHandle item={drag} />
          <span className="layout-block-kind">
            {block.type === 'section' ? t('Section') : block.type === 'tabs' ? t('Tab set') : blocks?.kind(block)}
          </span>
          {targets.length > 0 && (
            <AddSelect
              label={phrases.moveTo}
              action={t('Move')}
              onAdd={(value) => {
                const to = parseContainerKey(value);
                if (to) change(moveBlockTo(page, container, index, to));
              }}
            >
              <option value="">{t('Move to…')}</option>
              {targets.map((c) => (
                <option key={containerKey(c.container)} value={containerKey(c.container)}>
                  {c.label}
                </option>
              ))}
            </AddSelect>
          )}
          <span className="layout-moves">
            <button
              type="button"
              aria-label={phrases.up}
              disabled={index === 0}
              onClick={() => change(moveBlock(page, container, index, -1))}
            >
              ↑
            </button>
            <button
              type="button"
              aria-label={phrases.down}
              disabled={index === total - 1}
              onClick={() => change(moveBlock(page, container, index, 1))}
            >
              ↓
            </button>
            <button
              type="button"
              aria-label={phrases.remove}
              title={only ? (home ? t('A page needs at least one block') : t('A form needs at least one block')) : undefined}
              disabled={only}
              onClick={() => {
                change(removeBlock(page, container, index));
                setOpen(null);
              }}
            >
              ×
            </button>
          </span>
        </div>
        {block.type === 'section' && sectionEditor(block)}
        {block.type === 'tabs' && tabsEditor(container.region, index, block)}
        {block.type !== 'section' &&
          block.type !== 'tabs' &&
          blocks?.editor(block, (patch) =>
            change(patchBlock(page, container, index, (b) => ({ ...b, ...patch }) as PageBlock)),
          )}
      </div>
    );
  }

  /** Кто и когда настроил — целой фразой на каждый вид страницы. */
  const lastChanged = ({ last_modified_by: name, last_modified_date }: NonNullable<Props['saved']>) => {
    const date = formatDateTime(last_modified_date);
    if (home) {
      return name ? t('Customized page, last changed {date} by {name}.', { date, name }) : t('Customized page, last changed {date}.', { date });
    }
    return name ? t('Customized form, last changed {date} by {name}.', { date, name }) : t('Customized form, last changed {date}.', { date });
  };

  return (
    <div className="page layout-editor">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={crumb.to}>
            {crumb.label}
          </Link>
          <h1>{title}</h1>
        </div>
        {confirmingReset ? (
          <div className="actions">
            <span className="hint">
              {texts.resetQuestion}
            </span>
            <button type="button" className="danger" disabled={busy} onClick={reset}>
              {texts.resetConfirm}
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmingReset(false)}>
              {t('Keep')}
            </button>
          </div>
        ) : (
          <div className="actions">
            <button type="button" className="primary" disabled={busy || !dirty} onClick={save}>
              {busy ? t('Saving…') : t('Save')}
            </button>
            {dirty && (
              <button type="button" disabled={busy} onClick={discard}>
                {t('Discard changes')}
              </button>
            )}
            {saved && (
              <button type="button" disabled={busy} onClick={() => setConfirmingReset(true)}>
                {texts.reset}
              </button>
            )}
          </div>
        )}
      </header>

      <p className="notice" role="status">
        {notice ??
          (dirty ? t('There are unsaved changes.') : saved ? lastChanged(saved) : texts.standard)}
      </p>
      {dirty && blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label={t('Unsaved changes')}>
          <span>{home ? t('The page has unsaved changes.') : t('The form has unsaved changes.')}</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            {t('Stay')}
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            {t('Discard them')}
          </button>
        </div>
      )}
      <ErrorBanner error={error} />
      {dirty && problem && <p className="hint warning">{t('Cannot be saved yet: {problem}.', { problem })}</p>}
      <p className="hint">{texts.intro}</p>

      <UnfinishedVisibility value={unfinished}>
      <fieldset className="report-settings" disabled={busy}>
        <section className="card layout-templates" aria-label={t('Layout')}>
          <h2>{t('Layout')}</h2>
          <div className="layout-template-list" role="radiogroup" aria-label={t('Layout')}>
            {TEMPLATES.map((template) => (
              <label
                className={`layout-template${page.template === template.value ? ' selected' : ''}`}
                key={template.value}
              >
                <input
                  type="radio"
                  name="layout-template"
                  value={template.value}
                  checked={page.template === template.value}
                  onChange={() => chooseTemplate(template.value)}
                />
                <span className={`layout-scheme scheme-${template.value}`} aria-hidden="true">
                  {template.regions.map((region) => (
                    <span key={region} className={`scheme-region-${region}`} />
                  ))}
                </span>
                <span>{template.label}</span>
              </label>
            ))}
          </div>
          <p className="hint">
            {t('On a narrow screen the regions stand one under another: header, main, side. An empty region is not shown.')}
          </p>
        </section>

        <LayoutDrag onDrop={applyDrop}>
          {templateRegions(page.template).map((region) => {
            const container = { region };
            const placedBlocks = regionBlocks(page, region);
            return (
              <section
                className="card layout-region"
                key={region}
                aria-label={REGION_ARIA[region]()}
                data-drop-region={region}
              >
                <h2>{REGION_LABELS[region]}</h2>
                {placedBlocks.length === 0 && (
                  <p className="hint" data-drop-empty>
                    {t('Nothing here yet: the region is not shown.')}
                  </p>
                )}
                {placedBlocks.map((block, index) => blockEditor(container, block, index, placedBlocks.length))}
                {addBar(container)}
              </section>
            );
          })}

          <section className="card layout-palette" aria-label={home ? t('Not on the page') : t('Not on the form')} data-drop-palette>
            <h2>{home ? t('Not on the page') : t('Not on the form')}</h2>
            {paletteWarning?.(page)}
            {unplaced.length === 0 ? (
              <p className="hint">{noItems ?? (home ? t('Every chart is on the page.') : t('Every field is on the form.'))}</p>
            ) : sections.length === 0 ? (
              <p className="hint">
                {t(
                  home
                    ? 'Charts not on the page: {names}. Add a section to put them on the page.'
                    : 'Fields not on the form: {names}. Add a section to put them on the form.',
                  { names: unplaced.map((f) => f.label).join(', ') },
                )}
              </p>
            ) : (
              <>
                {sections.length > 1 && (
                  <p className="hint">
                    <label>
                      {t('Add to section')}{' '}
                      <select value={target} onChange={(e) => setTargetKey(keyOf(sections[Number(e.target.value)] ?? {}))}>
                        {sections.map((s, i) => (
                          <option key={keyOf(s)} value={i}>
                            {sectionNames[i]}
                          </option>
                        ))}
                      </select>
                    </label>
                  </p>
                )}
                <ul className="layout-palette-list">
                  {unplaced.map((field) => {
                    const drag: DragItem = { kind: 'field', name: field.name, label: field.label, placed: false };
                    return (
                      <li key={field.name} {...dragMark(drag)}>
                        <DragHandle item={drag} />
                        <button
                          type="button"
                          aria-label={t(home ? 'Add {name} to the page' : 'Add {name} to the form', { name: field.label })}
                          onClick={() => change(editSections(page, (l) => placeField(l, field.name, target)))}
                        >
                          + {field.label}
                          {field.required && <span className="required"> *</span>}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
            {paletteFooter?.(page)}
          </section>
        </LayoutDrag>
      </fieldset>
      </UnfinishedVisibility>
    </div>
  );
}
