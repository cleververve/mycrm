import { useState } from 'react';

import { api, type FieldMeta, type NameMap, type ObjectDescribe, type TimelineBlock } from '../api';
import { useAsync } from '../hooks';
import { known, t } from '../lib/i18n';
import { describeVisibility } from '../lib/layouts';
import { listTitle } from '../lib/relatedLists';
import { TIMELINE_TITLE, childKey, chosenChildren, timelineTitle, toggleChild } from '../lib/timeline';
import { ErrorBanner } from './ErrorBanner';
import { VisibilityConditions } from './VisibilityConditions';

/** Что в блоке ленты можно поменять. */
export type TimelineChange = Partial<Pick<TimelineBlock, 'label' | 'rollup' | 'visibility'>>;

interface Props {
  block: TimelineBlock;
  describe: ObjectDescribe;
  /** Описания объектов, записи которых ссылаются на этот. */
  childObjects: Map<string, ObjectDescribe>;
  fields: FieldMeta[];
  names: NameMap;
  onNames: (names: NameMap) => void;
  onChange: (change: TimelineChange) => void;
}

/** Лента активностей в редакторе формы: заголовок, чьи активности собирать и условия видимости. */
export function TimelineEditor({ block, describe, childObjects, fields, names, onNames, onChange: patch }: Props) {
  const [open, setOpen] = useState(false);
  const { data: info, error } = useAsync((signal) => api.timelineInfo(describe.name, signal), [describe.name]);
  const title = timelineTitle(block);
  const visibility = describeVisibility(block.visibility, fields, names);
  const chosen = new Set(info ? chosenChildren(block, info).map(childKey) : []);
  return (
    <div className="layout-list" role="group" aria-label={t('Timeline {title}', { title })} data-timeline-editor>
      <div className="layout-list-head">
        <input
          type="text"
          aria-label={t('Title of the activity timeline')}
          placeholder={known(TIMELINE_TITLE)}
          value={block.label ?? ''}
          maxLength={80}
          onChange={(e) => patch({ label: e.target.value === '' ? null : e.target.value })}
        />
        <span className="hint">
          {info && info.kinds.length === 0
            ? t('No activity type refers to this object yet, so the timeline is empty')
            : t('What is planned and what has been done, with buttons to add activities')}
        </span>
      </div>
      <ErrorBanner error={error} />
      {info && info.rollup.length > 0 && (
        <div className="layout-list-row" role="group" aria-label={t('Also show activities of')}>
          <span className="layout-list-caption">{t('Also show activities of')}</span>
          {info.rollup.map((child) => {
            const described = childObjects.get(child.object);
            return (
              <label key={childKey(child)}>
                <input
                  type="checkbox"
                  checked={chosen.has(childKey(child))}
                  onChange={(e) => patch({ rollup: toggleChild(block, info, child, e.target.checked) })}
                />
                {described ? listTitle({ ...child, label: null }, describe, described) : childKey(child)}
              </label>
            );
          })}
          {block.rollup !== null && (
            <button type="button" className="link" onClick={() => patch({ rollup: null })}>
              {t('Use the standard set')}
            </button>
          )}
        </div>
      )}
      <div className="layout-list-row">
        <button
          type="button"
          className="link"
          aria-expanded={open}
          aria-label={t('Visibility of the timeline {title}: {visibility}', { title, visibility })}
          onClick={() => setOpen(!open)}
        >
          {visibility}
        </button>
        {open && (
          <VisibilityConditions
            id="visibility-timeline"
            fields={fields}
            value={block.visibility}
            names={names}
            onNames={onNames}
            onChange={(next) => patch({ visibility: next })}
          />
        )}
      </div>
    </div>
  );
}
