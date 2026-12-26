import { useState } from 'react';

import type { FieldMeta, NameMap, ObjectDescribe, RelatedListItem } from '../api';
import { useObjects } from '../App';
import { t } from '../lib/i18n';
import { describeVisibility } from '../lib/layouts';
import {
  ROW_CHOICES,
  addColumn,
  addableColumns,
  isDescending,
  listColumns,
  listKey,
  listTitle,
  moveColumn,
  removeColumn,
  sortBy,
  sortChoices,
  sortField,
} from '../lib/relatedLists';
import { ConditionsEditor } from './ConditionsEditor';

/** Что в списке можно поменять. */
export type ListChange = Partial<Pick<RelatedListItem, 'label' | 'columns' | 'sort' | 'rows' | 'visibility'>>;

interface Props {
  describe: ObjectDescribe;
  /** Описание дочернего объекта списка. */
  child: ObjectDescribe;
  item: RelatedListItem;
  /** Поля главной записи, по которым ставятся условия видимости. */
  fields: FieldMeta[];
  names: NameMap;
  onNames: (names: NameMap) => void;
  onChange: (change: ListChange) => void;
}

/**
 * Один связанный список в редакторе формы: заголовок, колонки, порядок, число
 * строк и условия видимости. Где список стоит и куда его перенести, решает блок
 * страницы вокруг него.
 */
export function RelatedListEditor({ describe, child, item, fields, names, onNames, onChange: patch }: Props) {
  const { objects } = useObjects();
  /** Открыты ли условия видимости. */
  const [open, setOpen] = useState(false);
  const key = listKey(item);
  const defaultTitle = listTitle({ ...item, label: null }, describe, child);
  const title = listTitle(item, describe, child);
  const relationship = describe.child_relationships.find((r) => listKey(r) === key);
  const linkLabel = child.fields.find((f) => f.name === item.field)?.label ?? item.field;
  const columns = listColumns(item, child);
  const addable = addableColumns(item, child);
  const sorted = sortField(item.sort);
  const sortable = sortChoices(child, objects);
  const sortOptions = sortable.some((f) => f.name === sorted)
    ? sortable
    : [...child.fields.filter((f) => f.name === sorted), ...sortable];
  const rowOptions = ROW_CHOICES.includes(item.rows) ? ROW_CHOICES : [...ROW_CHOICES, item.rows].sort((a, b) => a - b);
  const visibility = describeVisibility(item.visibility, fields, names);
  return (
    <div className="layout-list" role="group" aria-label={t('Related list {title}', { title })}>
      <div className="layout-list-head">
        <input
          type="text"
          aria-label={t('Title of related list {title}', { title: defaultTitle })}
          placeholder={defaultTitle}
          value={item.label ?? ''}
          maxLength={80}
          onChange={(e) => patch({ label: e.target.value === '' ? null : e.target.value })}
        />
        <span className="hint">
          {relationship?.type === 'masterdetail'
            ? t('{object} records by “{field}” (master-detail)', { object: child.label, field: linkLabel })
            : t('{object} records by “{field}” (lookup)', { object: child.label, field: linkLabel })}
        </span>
      </div>
      <div className="layout-list-row">
        <span className="layout-list-caption">{t('Columns')}</span>
        {columns.map((column, at) => (
          <span className="layout-chip" key={column.name}>
            <span>{column.label}</span>
            <button
              type="button"
              aria-label={t('Move column {column} of {title} earlier', { column: column.label, title })}
              disabled={at === 0}
              onClick={() => patch({ columns: moveColumn(item, child, column.name, -1) })}
            >
              ←
            </button>
            <button
              type="button"
              aria-label={t('Move column {column} of {title} later', { column: column.label, title })}
              disabled={at === columns.length - 1}
              onClick={() => patch({ columns: moveColumn(item, child, column.name, 1) })}
            >
              →
            </button>
            <button
              type="button"
              aria-label={t('Remove column {column} from {title}', { column: column.label, title })}
              // Name ведёт на карточку записи: без него в список не войти.
              disabled={column.name === 'name'}
              title={column.name === 'name' ? t('Name opens the record, so it stays') : undefined}
              onClick={() => patch({ columns: removeColumn(item, child, column.name) })}
            >
              ×
            </button>
          </span>
        ))}
        {addable.length > 0 && (
          <select
            aria-label={t('Add a column to {title}', { title })}
            value=""
            onChange={(e) => e.target.value && patch({ columns: addColumn(item, child, e.target.value) })}
          >
            <option value="">{t('Add column…')}</option>
            {addable.map((f) => (
              <option key={f.name} value={f.name}>
                {f.label}
              </option>
            ))}
          </select>
        )}
        {item.columns === null ? (
          <span className="tag">{t('Standard columns')}</span>
        ) : (
          <button type="button" className="link" onClick={() => patch({ columns: null })}>
            {t('Back to standard columns')}
          </button>
        )}
      </div>
      <div className="layout-list-row">
        <label>
          <span className="layout-list-caption">{t('Sort by')}</span>
          <select
            aria-label={t('Sort field of {title}', { title })}
            value={sorted}
            onChange={(e) => patch({ sort: sortBy(e.target.value, isDescending(item.sort)) })}
          >
            {sortOptions.map((f) => (
              <option key={f.name} value={f.name}>
                {f.label}
              </option>
            ))}
          </select>
        </label>
        <select
          aria-label={t('Sort direction of {title}', { title })}
          value={isDescending(item.sort) ? 'desc' : 'asc'}
          onChange={(e) => patch({ sort: sortBy(sorted, e.target.value === 'desc') })}
        >
          <option value="asc">{t('Ascending')}</option>
          <option value="desc">{t('Descending')}</option>
        </select>
        <label>
          <span className="layout-list-caption">{t('Rows')}</span>
          <select
            aria-label={t('Rows of {title}', { title })}
            value={item.rows}
            onChange={(e) => patch({ rows: Number(e.target.value) })}
          >
            {rowOptions.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="layout-list-row">
        <button
          type="button"
          className="link"
          aria-expanded={open}
          aria-label={t('Visibility of related list {title}: {visibility}', { title, visibility })}
          onClick={() => setOpen(!open)}
        >
          {visibility}
        </button>
        {open && (
          <ConditionsEditor
            id={`visibility-l:${key}`}
            fields={fields}
            value={item.visibility}
            names={names}
            onNames={onNames}
            onChange={(next) => patch({ visibility: next })}
          />
        )}
      </div>
    </div>
  );
}
