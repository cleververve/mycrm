import { useState } from 'react';
import { useParams } from 'react-router-dom';

import {
  api,
  type NameMap,
  type ObjectDescribe,
  type RecordPageLayout,
  type SavedLayout,
} from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { HistoryEditor } from '../components/HistoryEditor';
import { PageEditor, type OtherBlock, type PageItem } from '../components/PageEditor';
import { RelatedListEditor } from '../components/RelatedListEditor';
import { TimelineEditor } from '../components/TimelineEditor';
import { useAsync } from '../hooks';
import { HISTORY_TITLE, historyTitle, newHistoryBlock, tracksHistory } from '../lib/history';
import { missingRequired, placeableFields } from '../lib/layouts';
import {
  FORM_WORDS,
  asListBlock,
  canAddHistory,
  canAddTimeline,
  pageLayout,
  pageLists,
  pageRecordIds,
  standardPage,
  withoutUnknown,
} from '../lib/page';
import { listTitle, standardList, unusedRelationships } from '../lib/relatedLists';
import { hasActivities, newTimelineBlock, timelineTitle } from '../lib/timeline';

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
  const [names, setNames] = useState(loadedNames);
  const onNames = (more: NameMap) => setNames((current) => ({ ...current, ...more }));
  const fields = placeableFields(describe);
  const tracked = tracksHistory(describe.fields);
  const unused = (page: RecordPageLayout) => unusedRelationships(describe, pageLists(page));
  // Поле, которое на форму не ставят, могло оказаться на ней раньше: плитка у него есть, в палитре его нет.
  const items: PageItem[] = [...fields, ...describe.fields.filter((f) => !fields.includes(f))].map((field) => ({
    name: field.name,
    label: field.label,
    required: field.required && !field.read_only,
    tag: field.read_only ? 'Read only' : null,
    wide: field.type === 'textarea',
    offered: fields.includes(field),
  }));

  const blockTitle = (block: OtherBlock) => {
    if (block.type === 'history') return `related list ${historyTitle(block)}`;
    if (block.type === 'timeline') return `timeline ${timelineTitle(block)}`;
    const child = childObjects.get(block.object);
    return `related list ${child ? listTitle(block, describe, child) : block.object}`;
  };

  const blockEditor = (block: OtherBlock, onChange: (patch: object) => void) => {
    const common = { fields, names, onNames, onChange };
    if (block.type === 'history') return <HistoryEditor block={block} tracked={tracked} {...common} />;
    if (block.type === 'timeline')
      return <TimelineEditor block={block} describe={describe} childObjects={childObjects} {...common} />;
    const child = childObjects.get(block.object);
    if (!child) return <p className="hint">This relationship is no longer available.</p>;
    return <RelatedListEditor describe={describe} child={child} item={block} {...common} />;
  };

  /** Список ещё не размещённой связи или History, лента. */
  const addButtons = (page: RecordPageLayout, place: string, insert: (block: OtherBlock) => void) => {
    const unusedLists = unused(page);
    const historyAddable = canAddHistory(page);
    return (
      <>
        {(unusedLists.length > 0 || historyAddable) && (
          <select
            aria-label={`Add a related list to ${place}`}
            value=""
            onChange={(e) => {
              if (e.target.value === HISTORY_OPTION) {
                insert(newHistoryBlock());
                return;
              }
              const relationship = unusedLists.find((r) => `${r.object}.${r.field}` === e.target.value);
              if (relationship) insert(asListBlock(standardList(relationship)));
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
            onClick={() => insert(newTimelineBlock())}
          >
            + Activity timeline
          </button>
        )}
      </>
    );
  };

  const paletteWarning = (page: RecordPageLayout) => {
    const missing = missingRequired(describe, pageLayout(page));
    return (
missing.length > 0 && (
            <p className="hint warning" role="alert">
              Required and not on the form: {missing.map((f) => f.label).join(', ')}. A new record cannot be saved without{' '}
              {missing.length === 1 ? 'it' : 'them'}, unless a trigger fills {missing.length === 1 ? 'it' : 'them'} in.
            </p>
          )
    );
  };

  const paletteFooter = (page: RecordPageLayout) => {
    const unusedLists = unused(page);
    const historyAddable = canAddHistory(page);
    return (
(describe.child_relationships.length > 0 || historyAddable) && (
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
          )
    );
  };

  return (
    <PageEditor
      crumb={{ to: `/setup/${object}`, label: describe.label }}
      title="Record form"
      words={{ ...FORM_WORDS, item: 'field' }}
      texts={{
        customized: 'Customized form',
        standard: `This object uses the standard form: a Details tab with every field, in the order the fields were created, and a Related tab with every related list${
          tracked ? ', and the History list' : ''
        }.`,
        intro:
          'The form decides which fields and related lists a record page shows, where, in which order and when. Conditions are checked against the record as it is being edited, so fields, sections and tabs appear and disappear as the user types. A hidden field keeps its value: visibility tidies the form up, it does not protect data.',
        reset: 'Reset to standard',
        resetConfirm: 'Reset',
        resetQuestion:
          'Go back to the standard form? The layout, sections, tabs, related lists and conditions set up here will be lost.',
        resetDone: 'The object uses the standard form again.',
      }}
      base={withoutUnknown(saved?.page ?? standardPage(describe), describe)}
      saved={saved}
      items={items}
      onSave={async (page) => {
        const next = await api.replaceLayout(object, { page });
        setSaved(next);
        return withoutUnknown(next.page, describe);
      }}
      onReset={async () => {
        await api.deleteLayout(object);
        setSaved(null);
        return standardPage(describe);
      }}
      conditions={{ fields, names, onNames }}
      blocks={{
        title: blockTitle,
        kind: (block) =>
          block.type === 'related_list' ? 'Related list' : block.type === 'history' ? HISTORY_TITLE : 'Activity timeline',
        editor: blockEditor,
        add: addButtons,
      }}
      paletteWarning={paletteWarning}
      paletteFooter={paletteFooter}
    />
  );
}
