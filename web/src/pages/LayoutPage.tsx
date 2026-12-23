import { useRef, useState, type CSSProperties } from 'react';
import { Link, useParams } from 'react-router-dom';

import {
  api,
  type FieldMeta,
  type HistoryBlock,
  type ListFilter,
  type NameMap,
  type ObjectDescribe,
  type PageBlock,
  type PageRegion,
  type PageTemplate,
  type RecordPageLayout,
  type RelatedListBlock,
  type SavedLayout,
  type SectionBlock,
  type TabsBlock,
  type TimelineBlock,
} from '../api';
import { ConditionsEditor } from '../components/ConditionsEditor';
import { ErrorBanner } from '../components/ErrorBanner';
import { TimelineEditor } from '../components/TimelineEditor';
import { HistoryEditor } from '../components/HistoryEditor';
import { DragHandle, LayoutDrag, dragMark, type DragItem, type Drop } from '../components/LayoutDrag';
import { RelatedListEditor } from '../components/RelatedListEditor';
import { useAsync } from '../hooks';
import { formatDateTime } from '../lib/fields';
import { hasActivities, newTimelineBlock, timelineTitle } from '../lib/timeline';
import { HISTORY_TITLE, historyTitle, newHistoryBlock, tracksHistory } from '../lib/history';
import { keyOf, moveBlockByKey, moveTabBefore, withKeys } from '../lib/layoutDrag';
import {
  COLUMN_CHOICES,
  describeVisibility,
  missingRequired,
  moveField,
  newSection,
  patchSection,
  placeField,
  placeFieldBefore,
  placeableFields,
  removeField,
  setFieldVisibility,
  unplacedFields,
} from '../lib/layouts';
import {
  MAX_TABS,
  MAX_TAB_SETS,
  REGION_LABELS,
  TEMPLATES,
  addTab,
  asListBlock,
  asSectionBlock,
  canAddHistory,
  canAddTimeline,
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
  pageLists,
  pageProblem,
  pageRecordIds,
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
  standardPage,
  templateRegions,
  withoutUnknown,
  type Container,
} from '../lib/page';
import { listTitle, standardList, unusedRelationships } from '../lib/relatedLists';

/** Настройка формы записи объекта (маршрут `/setup/:object/form`). */
export function LayoutPage() {
  const { object = '' } = useParams();
  const loaded = useAsync(
    async (signal) => {
      const [describe, saved] = await Promise.all([api.describe(object, signal), api.getLayout(object, signal)]);
      // Колонки и порядок связанных списков выбираются из полей дочерних объектов.
      const childNames = [...new Set(describe.child_relationships.map((r) => r.object))];
      const [names, ...described] = await Promise.all([
        api.names(pageRecordIds(saved?.page ?? standardPage(describe), describe.fields), signal),
        ...childNames.map((name) => api.describe(name, signal)),
      ]);
      return { describe, saved, names, childObjects: new Map(described.map((d) => [d.name, d])) };
    },
    [object],
  );

  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (loaded.data?.describe.name !== object) return <p className="empty">Loading…</p>;
  const { describe, saved, names, childObjects } = loaded.data;
  return <LayoutEditor key={object} describe={describe} saved={saved} names={names} childObjects={childObjects} />;
}

const columnsStyle = (columns: number) => ({ '--columns': columns }) as CSSProperties;

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** Значение History в «+ Related list»: у списков связей в значении всегда точка, у него — нет. */
const HISTORY_OPTION = 'history';

interface EditorProps {
  describe: ObjectDescribe;
  saved: SavedLayout | null;
  names: NameMap;
  /** Описания объектов, записи которых ссылаются на этот. */
  childObjects: Map<string, ObjectDescribe>;
}

function LayoutEditor({ describe, saved: loadedSaved, names: loadedNames, childObjects }: EditorProps) {
  const object = describe.name;
  const [saved, setSaved] = useState(loadedSaved);
  // С чем сравнивается то, что на экране: настроенная страница либо стандартная.
  const base = withoutUnknown(saved?.page ?? standardPage(describe), describe);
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
  const [names, setNames] = useState(loadedNames);
  const [busy, setBusy] = useState(false);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const fields = placeableFields(describe);
  const byName = new Map(describe.fields.map((f) => [f.name, f]));
  const sections = pageSections(page);
  const layout = { sections };
  const sectionIndex = new Map(sections.map((s, i) => [keyOf(s), i]));
  const dirty = !samePage(page, base);
  const problem = pageProblem(page);
  const unplaced = unplacedFields(describe, layout);
  const missing = missingRequired(describe, layout);
  const unusedLists = unusedRelationships(describe, pageLists(page));
  const tracked = tracksHistory(describe.fields);
  const historyAddable = canAddHistory(page);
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
    const placed = pageContent(page);
    return sections.map((s, i) => {
      const at = placed.find((p) => p.block === s);
      const label = s.label.trim() || `Section ${i + 1}`;
      return at ? `${label} (${containerLabel(at.container)})` : label;
    });
  })();

  const change = (next: RecordPageLayout) => {
    if (next === page) return;
    setPage(withKeys(next, fresh));
    setNotice(null);
    setError(null);
  };
  /** Заменяет страницу в редакторе целиком: после сохранения, сброса или отмены правок. */
  const restart = (next: RecordPageLayout) => {
    setPage(withKeys(next, fresh));
    setOpen(null);
    setConfirmingReset(false);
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
    void run(async () => {
      const next = await api.replaceLayout(object, { page: savedPage(page) });
      setSaved(next);
      restart(withoutUnknown(next.page, describe));
      setNotice('The form is saved.');
    });
  };
  const reset = () =>
    run(async () => {
      await api.deleteLayout(object);
      setSaved(null);
      restart(standardPage(describe));
      setNotice('The object uses the standard form again.');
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
        `${count(moved, 'block')} from the regions this layout does not have ${moved === 1 ? 'was' : 'were'} moved to the end of Main.`,
      );
    }
  };

  const visibility = (id: string, label: string, filter: ListFilter | null, set: (next: ListFilter | null) => void) => (
    <>
      <button
        type="button"
        className="link"
        aria-expanded={open === id}
        aria-label={`Visibility of ${label}: ${describeVisibility(filter, fields, names)}`}
        onClick={() => setOpen(open === id ? null : id)}
      >
        {describeVisibility(filter, fields, names)}
      </button>
      {open === id && (
        <ConditionsEditor
          id={`visibility-${id}`}
          fields={fields}
          value={filter}
          names={names}
          onNames={(more) => setNames((current) => ({ ...current, ...more }))}
          onChange={set}
        />
      )}
    </>
  );

  const tile = (section: SectionBlock, at: number, field: FieldMeta, filter: ListFilter | null, index: number) => {
    const id = `f:${field.name}`;
    const [earlier, later] = section.columns > 1 ? ['←', '→'] : ['↑', '↓'];
    const drag: DragItem = { kind: 'field', name: field.name, label: field.label, placed: true };
    return (
      <div
        className={`layout-tile${field.type === 'textarea' || open === id ? ' wide' : ''}`}
        key={field.name}
        data-drag-field={field.name}
        {...dragMark(drag)}
      >
        <div className="layout-tile-head">
          <DragHandle item={drag} />
          <span className="layout-tile-label">
            {field.label}
            {field.required && !field.read_only && (
              <span className="required" title="Required">
                {' '}
                *
              </span>
            )}
          </span>
          {field.read_only && <span className="tag">Read only</span>}
          <span className="layout-moves">
            <button
              type="button"
              aria-label={`Move ${field.label} earlier`}
              disabled={index === 0}
              onClick={() => change(editSections(page, (l) => moveField(l, field.name, -1)))}
            >
              {earlier}
            </button>
            <button
              type="button"
              aria-label={`Move ${field.label} later`}
              disabled={index === section.fields.length - 1}
              onClick={() => change(editSections(page, (l) => moveField(l, field.name, 1)))}
            >
              {later}
            </button>
            <button
              type="button"
              aria-label={`Remove ${field.label} from the form`}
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
              aria-label={`Section of ${field.label}`}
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
          {visibility(id, field.label, filter, (next) =>
            change(editSections(page, (l) => setFieldVisibility(l, field.name, next))),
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
            aria-label="Section name"
            value={section.label}
            maxLength={80}
            onChange={(e) => patch({ label: e.target.value })}
          />
          <select
            aria-label="Columns"
            value={section.columns}
            onChange={(e) => patch({ columns: Number(e.target.value) })}
          >
            {COLUMN_CHOICES.map((n) => (
              <option key={n} value={n}>
                {n === 1 ? '1 column' : `${n} columns`}
              </option>
            ))}
          </select>
        </div>
        <div className="layout-section-visibility">
          {visibility(id, `section ${section.label}`, section.visibility, (next) => patch({ visibility: next }))}
        </div>
        {section.fields.length === 0 ? (
          <p className="hint" data-field-area>
            No fields here yet. Drag them here, move them here from another section or add them from “Not on the
            form”.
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

  const listEditor = (container: Container, index: number, block: RelatedListBlock) => {
    const child = childObjects.get(block.object);
    if (!child) return <p className="hint">This relationship is no longer available.</p>;
    return (
      <RelatedListEditor
        describe={describe}
        child={child}
        item={block}
        fields={fields}
        names={names}
        onNames={(more) => setNames((current) => ({ ...current, ...more }))}
        onChange={(patch) => change(patchBlock(page, container, index, (b) => ({ ...b, ...patch }) as PageBlock))}
      />
    );
  };

  const historyEditor = (container: Container, index: number, block: HistoryBlock) => (
    <HistoryEditor
      block={block}
      tracked={tracked}
      fields={fields}
      names={names}
      onNames={(more) => setNames((current) => ({ ...current, ...more }))}
      onChange={(patch) => change(patchBlock(page, container, index, (b) => ({ ...b, ...patch }) as PageBlock))}
    />
  );

  const timelineEditor = (container: Container, index: number, block: TimelineBlock) => (
    <TimelineEditor
      block={block}
      describe={describe}
      childObjects={childObjects}
      fields={fields}
      names={names}
      onNames={(more) => setNames((current) => ({ ...current, ...more }))}
      onChange={(patch) => change(patchBlock(page, container, index, (b) => ({ ...b, ...patch }) as PageBlock))}
    />
  );

  const blockTitle = (block: PageBlock) => {
    if (block.type === 'section') return `section ${block.label.trim() || 'without a name'}`;
    if (block.type === 'tabs') return `tab set ${block.tabs.map((t) => t.label.trim()).join(', ')}`;
    if (block.type === 'history') return `related list ${historyTitle(block)}`;
    if (block.type === 'timeline') return `timeline ${timelineTitle(block)}`;
    const child = childObjects.get(block.object);
    return `related list ${child ? listTitle(block, describe, child) : block.object}`;
  };

  /**
   * Что можно добавить в контейнер: секцию, список ещё не размещённой связи или History, ленту,
   * в область — набор вкладок.
   */
  const addBar = (container: Container) => {
    const place = containerLabel(container);
    const inRegion = container.set === undefined;
    return (
      <div className="layout-add">
        <button
          type="button"
          aria-label={`Add a section to ${place}`}
          onClick={() => change(insertBlock(page, container, asSectionBlock(newSection(layout))))}
        >
          + Section
        </button>
        {(unusedLists.length > 0 || historyAddable) && (
          <select
            aria-label={`Add a related list to ${place}`}
            value=""
            onChange={(e) => {
              if (e.target.value === HISTORY_OPTION) {
                change(insertBlock(page, container, newHistoryBlock()));
                return;
              }
              const relationship = unusedLists.find((r) => `${r.object}.${r.field}` === e.target.value);
              if (relationship) change(insertBlock(page, container, asListBlock(standardList(relationship))));
            }}
          >
            <option value="">+ Related list…</option>
            {unusedLists.map((relationship) => {
              const child = childObjects.get(relationship.object);
              const value = `${relationship.object}.${relationship.field}`;
              return (
                <option key={value} value={value}>
                  {child ? listTitle({ ...relationship, label: null }, describe, child) : value}
                </option>
              );
            })}
            {historyAddable && <option value={HISTORY_OPTION}>{HISTORY_TITLE}</option>}
          </select>
        )}
        {canAddTimeline(page) && hasActivities(describe) && (
          <button
            type="button"
            aria-label={`Add an activity timeline to ${place}`}
            onClick={() => change(insertBlock(page, container, newTimelineBlock()))}
          >
            + Activity timeline
          </button>
        )}
        {inRegion && (
          <button
            type="button"
            aria-label={`Add a tab set to ${place}`}
            disabled={pageTabSets(page).length >= MAX_TAB_SETS}
            title={pageTabSets(page).length >= MAX_TAB_SETS ? `A form has at most ${MAX_TAB_SETS} tab sets` : undefined}
            onClick={() => change(insertBlock(page, container, newTabSet(page)))}
          >
            + Tab set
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
      setNotice(
        `The blocks of the tab “${tab.label.trim()}” were moved to ${
          neighbour ? `the tab “${neighbour.label.trim()}”` : `${REGION_LABELS[region]}, where the tab set stood`
        }.`,
      );
    }
  };

  const tabsEditor = (region: PageRegion, set: number, block: TabsBlock) => (
    <div className="layout-tabs" data-tabset={`${region}:${set}`}>
      {block.tabs.map((tab, t) => {
        const container = { region, set, tab: t };
        const id = `t:${keyOf(tab)}`;
        const label = `Tab ${tab.label.trim() || t + 1}`;
        const drag: DragItem = { kind: 'tab', key: keyOf(tab), label, region, set, index: t };
        return (
          <div
            className="layout-tab"
            key={keyOf(tab)}
            role="group"
            aria-label={`Tab ${tab.label}`}
            data-drop-tab={keyOf(tab)}
            {...dragMark(drag)}
          >
            <div className="layout-section-head">
              {block.tabs.length > 1 && <DragHandle item={drag} />}
              <input
                type="text"
                aria-label="Tab name"
                value={tab.label}
                maxLength={80}
                onChange={(e) => change(renameTab(page, region, set, t, e.target.value, fixedIds))}
              />
              <span className="tag" title={`A link can open this tab with ?tab=${tab.id}`}>
                {tab.id}
              </span>
              <label className="layout-check">
                <input
                  type="checkbox"
                  checked={block.default === tab.id}
                  onChange={(e) => change(setDefaultTab(page, region, set, e.target.checked ? tab.id : null))}
                />
                Default
              </label>
              <span className="layout-moves">
                <button
                  type="button"
                  aria-label={`Move tab ${tab.label} earlier`}
                  disabled={t === 0}
                  onClick={() => change(moveTab(page, region, set, t, -1))}
                >
                  ←
                </button>
                <button
                  type="button"
                  aria-label={`Move tab ${tab.label} later`}
                  disabled={t === block.tabs.length - 1}
                  onClick={() => change(moveTab(page, region, set, t, 1))}
                >
                  →
                </button>
                <button
                  type="button"
                  aria-label={`Remove tab ${tab.label}`}
                  title={tab.blocks.length > 0 ? 'Its blocks move to the tab next to it' : undefined}
                  onClick={() => {
                    removeTabOf(region, set, block, t);
                    setOpen(null);
                  }}
                >
                  ×
                </button>
              </span>
            </div>
            <div className="layout-section-visibility">
              {visibility(id, `tab ${tab.label}`, tab.visibility, (next) =>
                change(setTabVisibility(page, region, set, t, next)),
              )}
            </div>
            {tab.blocks.length === 0 && (
              <p className="hint warning" data-drop-empty>
                This tab is empty: add a section or a related list to it, or remove it.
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
          aria-label={`Add a tab to tab set ${block.tabs.map((t) => t.label.trim()).join(', ')}`}
          disabled={block.tabs.length >= MAX_TABS}
          title={block.tabs.length >= MAX_TABS ? `A tab set has at most ${MAX_TABS} tabs` : undefined}
          onClick={() => change(addTab(page, region, set))}
        >
          + Tab
        </button>
        <span className="hint">
          {block.default === null
            ? 'Opens on the first tab the record shows.'
            : 'Opens on the default tab, or on the first one the record shows if the default one is hidden.'}
        </span>
      </div>
    </div>
  );

  function blockEditor(container: Container, block: PageBlock, index: number, total: number) {
    const title = blockTitle(block);
    const targets = containers.filter(
      (c) => !sameContainer(c.container, container) && (block.type !== 'tabs' || c.container.set === undefined),
    );
    const only = topBlocks === 1 && container.set === undefined;
    const label = title.charAt(0).toUpperCase() + title.slice(1);
    const drag: DragItem = { kind: 'block', key: keyOf(block), label, tabs: block.type === 'tabs' };
    // В секцию бросают поля: их сетка берёт число колонок секции.
    const fieldDrop = block.type === 'section' ? { 'data-drop-section': keyOf(block), 'data-columns': block.columns } : {};
    return (
      <div
        className={`layout-block layout-block-${block.type}`}
        key={keyOf(block)}
        role="group"
        aria-label={title}
        data-block-key={keyOf(block)}
        {...fieldDrop}
        {...dragMark(drag)}
      >
        <div className="layout-block-bar">
          <DragHandle item={drag} />
          <span className="layout-block-kind">
            {block.type === 'section'
              ? 'Section'
              : block.type === 'related_list'
                ? 'Related list'
                : block.type === 'history'
                  ? HISTORY_TITLE
                  : block.type === 'timeline'
                    ? 'Activity timeline'
                    : 'Tab set'}
          </span>
          {targets.length > 0 && (
            <select
              aria-label={`Move ${title} to`}
              value=""
              onChange={(e) => {
                const to = parseContainerKey(e.target.value);
                if (to) change(moveBlockTo(page, container, index, to));
              }}
            >
              <option value="">Move to…</option>
              {targets.map((c) => (
                <option key={containerKey(c.container)} value={containerKey(c.container)}>
                  {c.label}
                </option>
              ))}
            </select>
          )}
          <span className="layout-moves">
            <button
              type="button"
              aria-label={`Move ${title} up`}
              disabled={index === 0}
              onClick={() => change(moveBlock(page, container, index, -1))}
            >
              ↑
            </button>
            <button
              type="button"
              aria-label={`Move ${title} down`}
              disabled={index === total - 1}
              onClick={() => change(moveBlock(page, container, index, 1))}
            >
              ↓
            </button>
            <button
              type="button"
              aria-label={`Remove ${title}`}
              title={only ? 'A form needs at least one block' : undefined}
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
        {block.type === 'related_list' && listEditor(container, index, block)}
        {block.type === 'history' && historyEditor(container, index, block)}
        {block.type === 'timeline' && timelineEditor(container, index, block)}
        {block.type === 'tabs' && tabsEditor(container.region, index, block)}
      </div>
    );
  }

  return (
    <div className="page layout-editor">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to={`/setup/${object}`}>
            {describe.label}
          </Link>
          <h1>Record form</h1>
        </div>
        {confirmingReset ? (
          <div className="actions">
            <span className="hint">
              Go back to the standard form? The layout, sections, tabs, related lists and conditions set up here will be
              lost.
            </span>
            <button type="button" className="danger" disabled={busy} onClick={reset}>
              Reset
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmingReset(false)}>
              Keep
            </button>
          </div>
        ) : (
          <div className="actions">
            <button type="button" className="primary" disabled={busy || !dirty} onClick={save}>
              {busy ? 'Saving…' : 'Save'}
            </button>
            {dirty && (
              <button type="button" disabled={busy} onClick={() => restart(base)}>
                Discard changes
              </button>
            )}
            {saved && (
              <button type="button" disabled={busy} onClick={() => setConfirmingReset(true)}>
                Reset to standard…
              </button>
            )}
          </div>
        )}
      </header>

      <p className="notice" role="status">
        {notice ??
          (dirty
            ? 'There are unsaved changes.'
            : saved
              ? `Customized form, last changed ${formatDateTime(saved.last_modified_date)}${
                  saved.last_modified_by ? ` by ${saved.last_modified_by}` : ''
                }.`
              : `This object uses the standard form: a Details tab with every field, in the order the fields were created, and a Related tab with every related list${
                  tracked ? ', and the History list' : ''
                }.`)}
      </p>
      <ErrorBanner error={error} />
      {dirty && problem && <p className="hint warning">Cannot be saved yet: {problem}.</p>}
      <p className="hint">
        The form decides which fields and related lists a record page shows, where, in which order and when. Conditions
        are checked against the record as it is being edited, so fields, sections and tabs appear and disappear as the
        user types. A hidden field keeps its value: visibility tidies the form up, it does not protect data.
      </p>

      <section className="card layout-templates" aria-label="Layout">
        <h2>Layout</h2>
        <div className="layout-template-list" role="radiogroup" aria-label="Layout">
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
          On a narrow screen the regions stand one under another: header, main, side. An empty region is not shown.
        </p>
      </section>

      <LayoutDrag onDrop={applyDrop}>
        {templateRegions(page.template).map((region) => {
          const container = { region };
          const blocks = regionBlocks(page, region);
          return (
            <section
              className="card layout-region"
              key={region}
              aria-label={`${REGION_LABELS[region]} region`}
              data-drop-region={region}
            >
              <h2>{REGION_LABELS[region]}</h2>
              {blocks.length === 0 && (
                <p className="hint" data-drop-empty>
                  Nothing here yet: the region is not shown.
                </p>
              )}
              {blocks.map((block, index) => blockEditor(container, block, index, blocks.length))}
              {addBar(container)}
            </section>
          );
        })}

        <section className="card layout-palette" aria-label="Not on the form" data-drop-palette>
          <h2>Not on the form</h2>
          {missing.length > 0 && (
            <p className="hint warning" role="alert">
              Required and not on the form: {missing.map((f) => f.label).join(', ')}. A new record cannot be saved without{' '}
              {missing.length === 1 ? 'it' : 'them'}, unless a trigger fills {missing.length === 1 ? 'it' : 'them'} in.
            </p>
          )}
          {unplaced.length === 0 ? (
            <p className="hint">Every field is on the form.</p>
          ) : sections.length === 0 ? (
            <p className="hint">
              Fields not on the form: {unplaced.map((f) => f.label).join(', ')}. Add a section to put them on the form.
            </p>
          ) : (
            <>
              {sections.length > 1 && (
                <p className="hint">
                  <label>
                    Add to section{' '}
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
                        aria-label={`Add ${field.label} to the form`}
                        onClick={() => change(editSections(page, (l) => placeField(l, field.name, target)))}
                      >
                        + {field.label}
                        {field.required && !field.read_only && <span className="required"> *</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {(describe.child_relationships.length > 0 || historyAddable) && (
            <p className="hint" data-palette-lists>
              {unusedLists.length === 0 && !historyAddable
                ? 'Every related list is on the form.'
                : `Related lists not on the form: ${[
                    ...unusedLists.map((r) => {
                      const child = childObjects.get(r.object);
                      return child ? listTitle({ ...r, label: null }, describe, child) : `${r.object}.${r.field}`;
                    }),
                    ...(historyAddable ? [HISTORY_TITLE] : []),
                  ].join(', ')}. Add them with “+ Related list” in a region or a tab.`}{' '}
              A list for a new relationship is added next to the last related list by itself.
            </p>
          )}
        </section>
      </LayoutDrag>
    </div>
  );
}
