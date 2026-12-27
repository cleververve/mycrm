import { useState } from 'react';
import { useParams } from 'react-router-dom';

import {
  api,
  type NameMap,
  type ObjectDescribe,
  type RecordPageLayout,
  type SavedLayout,
} from '../api';
import { AddSelect } from '../components/AddSelect';
import { ErrorBanner } from '../components/ErrorBanner';
import { HistoryEditor } from '../components/HistoryEditor';
import { PageEditor, type OtherBlock, type PageItem } from '../components/PageEditor';
import { RelatedListEditor } from '../components/RelatedListEditor';
import { TimelineEditor } from '../components/TimelineEditor';
import { useAsync } from '../hooks';
import { known, t } from '../lib/i18n';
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
  if (loaded.data?.describe.name !== object) return <p className="empty">{t('Loading…')}</p>;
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
    tag: field.read_only ? t('Read only') : null,
    wide: field.type === 'textarea',
    offered: fields.includes(field),
  }));

  const blockName = (block: OtherBlock) => {
    if (block.type === 'history') return historyTitle(block);
    if (block.type === 'timeline') return timelineTitle(block);
    const child = childObjects.get(block.object);
    return child ? listTitle(block, describe, child) : block.object;
  };

  const blockEditor = (block: OtherBlock, onChange: (patch: object) => void) => {
    const common = { fields, names, onNames, onChange };
    if (block.type === 'history') return <HistoryEditor block={block} tracked={tracked} {...common} />;
    if (block.type === 'timeline')
      return <TimelineEditor block={block} describe={describe} childObjects={childObjects} {...common} />;
    const child = childObjects.get(block.object);
    if (!child) return <p className="hint">{t('This relationship is no longer available.')}</p>;
    return <RelatedListEditor describe={describe} child={child} item={block} {...common} />;
  };

  /** Список ещё не размещённой связи или History, лента. */
  const addButtons = (page: RecordPageLayout, place: string, insert: (block: OtherBlock) => void) => {
    const unusedLists = unused(page);
    const historyAddable = canAddHistory(page);
    return (
      <>
        {(unusedLists.length > 0 || historyAddable) && (
          <AddSelect
            label={t('Add a related list to {place}', { place })}
            onAdd={(value) => {
              if (value === HISTORY_OPTION) {
                insert(newHistoryBlock());
                return;
              }
              const relationship = unusedLists.find((r) => `${r.object}.${r.field}` === value);
              if (relationship) insert(asListBlock(standardList(relationship)));
            }}
          >
            <option value="">{t('+ Related list…')}</option>
            {unusedLists.map((relationship) => {
              const child = childObjects.get(relationship.object);
              const value = `${relationship.object}.${relationship.field}`;
              return (
                <option key={value} value={value}>
                  {child ? listTitle({ ...relationship, label: null }, describe, child) : value}
                </option>
              );
            })}
            {historyAddable && <option value={HISTORY_OPTION}>{known(HISTORY_TITLE)}</option>}
          </AddSelect>
        )}
        {canAddTimeline(page) && hasActivities(describe) && (
          <button
            type="button"
            aria-label={t('Add an activity timeline to {place}', { place })}
            onClick={() => insert(newTimelineBlock())}
          >
            {t('+ Activity timeline')}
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
              {t(
                'Required and not on the form: {fields}. {count, plural, one {A new record cannot be saved without it, unless a trigger fills it in.} other {A new record cannot be saved without them, unless a trigger fills them in.}}',
                { fields: missing.map((f) => f.label).join(', '), count: missing.length },
              )}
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
                ? t('Every related list is on the form.')
                : t('Related lists not on the form: {lists}. Add them with “+ Related list” in a region or a tab.', {
                    lists: [
                      ...unusedLists.map((r) => {
                        const child = childObjects.get(r.object);
                        return child ? listTitle({ ...r, label: null }, describe, child) : `${r.object}.${r.field}`;
                      }),
                      ...(historyAddable ? [known(HISTORY_TITLE)] : []),
                    ].join(', '),
                  })}{' '}
              {t('A list for a new relationship is added next to the last related list by itself.')}
            </p>
          )
    );
  };

  return (
    <PageEditor
      crumb={{ to: `/setup/${object}`, label: describe.label }}
      title={t('Record form')}
      words={FORM_WORDS}
      texts={{
        standard: tracked
          ? t(
              'This object uses the standard form: a Details tab with every field, in the order the fields were created, and a Related tab with every related list, and the History list.',
            )
          : t(
              'This object uses the standard form: a Details tab with every field, in the order the fields were created, and a Related tab with every related list.',
            ),
        intro: t(
          'The form decides which fields and related lists a record page shows, where, in which order and when. Conditions are checked against the record as it is being edited, so fields, sections and tabs appear and disappear as the user types. A hidden field keeps its value: visibility tidies the form up, it does not protect data.',
        ),
        reset: t('Reset to standard…'),
        resetConfirm: t('Reset'),
        resetQuestion: t('Go back to the standard form? The layout, sections, tabs, related lists and conditions set up here will be lost.'),
        resetDone: t('The object uses the standard form again.'),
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
        name: blockName,
        kind: (block) =>
          block.type === 'related_list' ? t('Related list') : block.type === 'history' ? known(HISTORY_TITLE) : t('Activity timeline'),
        editor: blockEditor,
        add: addButtons,
      }}
      paletteWarning={paletteWarning}
      paletteFooter={paletteFooter}
    />
  );
}
