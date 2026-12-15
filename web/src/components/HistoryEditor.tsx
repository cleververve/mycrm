import { useState } from 'react';

import type { FieldMeta, HistoryBlock, NameMap } from '../api';
import { HISTORY_TITLE, historyTitle } from '../lib/history';
import { describeVisibility } from '../lib/layouts';
import { ROW_CHOICES } from '../lib/relatedLists';
import { ConditionsEditor } from './ConditionsEditor';

/** Что в блоке History можно поменять. */
export type HistoryChange = Partial<Pick<HistoryBlock, 'label' | 'rows' | 'visibility'>>;

interface Props {
  block: HistoryBlock;
  /** Отслеживается ли сейчас хоть одно поле объекта. */
  tracked: boolean;
  /** Поля записи, по которым ставятся условия видимости. */
  fields: FieldMeta[];
  names: NameMap;
  onNames: (names: NameMap) => void;
  onChange: (change: HistoryChange) => void;
}

/**
 * Блок History в редакторе формы: заголовок, число строк и условия видимости.
 * Где он стоит и куда его перенести, решает блок страницы вокруг него, как у
 * связанного списка.
 */
export function HistoryEditor({ block, tracked, fields, names, onNames, onChange: patch }: Props) {
  const [open, setOpen] = useState(false);
  const title = historyTitle(block);
  const rowOptions = ROW_CHOICES.includes(block.rows) ? ROW_CHOICES : [...ROW_CHOICES, block.rows].sort((a, b) => a - b);
  const visibility = describeVisibility(block.visibility, fields, names);
  return (
    <div className="layout-list" role="group" aria-label={`Related list ${title}`} data-history-editor>
      <div className="layout-list-head">
        <input
          type="text"
          aria-label={`Title of related list ${HISTORY_TITLE}`}
          placeholder={HISTORY_TITLE}
          value={block.label ?? ''}
          maxLength={80}
          onChange={(e) => patch({ label: e.target.value === '' ? null : e.target.value })}
        />
        <span className="hint">Who changed the record, when, and the values before and after, newest first</span>
      </div>
      {!tracked && (
        <p className="hint warning">
          No field of this object tracks history now: the list shows the history recorded before. Switch on “Track
          history” in a field’s settings to record more.
        </p>
      )}
      <div className="layout-list-row">
        <label>
          <span className="layout-list-caption">Rows</span>
          <select aria-label={`Rows of ${title}`} value={block.rows} onChange={(e) => patch({ rows: Number(e.target.value) })}>
            {rowOptions.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
        <span className="hint">“Show more” on the record page loads as many more.</span>
      </div>
      <div className="layout-list-row">
        <button
          type="button"
          className="link"
          aria-expanded={open}
          aria-label={`Visibility of related list ${title}: ${visibility}`}
          onClick={() => setOpen(!open)}
        >
          {visibility}
        </button>
        {open && (
          <ConditionsEditor
            id="visibility-history"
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
