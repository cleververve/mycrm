import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';

import type { FieldMeta, ListFilter, ListView, NameMap, ObjectDescribe } from '../api';
import { EXPORT_LIMIT } from '../lib/csvExport';
import { describeCondition } from '../lib/filters';
import { t } from '../lib/i18n';
import type { Chip } from '../lib/shownFilter';
import { IconMenu } from './IconMenu';

/** Стрелки вверх и вниз: из CRM и в CRM. */
const ARROWS = <path d="M8 20V4M4 8l4-4 4 4M16 4v16M12 16l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />;

interface HeaderProps {
  describe: ObjectDescribe;
  search: string;
  onSearch: (text: string) => void;
  /** Выгрузка идёт: сколько записей получено из скольких. */
  exporting: { done: number; total: number } | null;
  onExport: () => void;
  /** Кнопки отбора этой страницы. */
  children: ReactNode;
  settings: ReactNode;
}

/** Заголовок списка: название, поиск, действия. Общий у таблицы и доски. */
export function ListHeader({ describe, search, onSearch, exporting, onExport, children, settings }: HeaderProps) {
  const object = describe.name;
  return (
    <header className="page-header">
      <h1>{describe.label}</h1>
      <input
        type="search"
        className="search"
        placeholder={t('Search by name…')}
        aria-label={t('Search by name')}
        value={search}
        onChange={(e) => onSearch(e.target.value)}
      />
      {describe.permissions.create && (
        <Link className="button primary" to={`/o/${object}/new`}>
          {t('New')}
        </Link>
      )}
      {children}
      <div className="icon-menus">
        <IconMenu
          label={t('Export and import')}
          icon={ARROWS}
          busy={
            !exporting
              ? null
              : exporting.total > 0
                ? t('Exporting {percent}%…', { percent: Math.round((exporting.done / Math.min(exporting.total, EXPORT_LIMIT)) * 100) })
                : t('Exporting…')
          }
        >
          {(close) => (
            <>
              <button
                type="button"
                role="menuitem"
                className="icon-menu-item"
                onClick={() => {
                  close();
                  onExport();
                }}
              >
                {t('Export')}
              </button>
              {(describe.permissions.create || describe.permissions.edit) && (
                <Link role="menuitem" className="icon-menu-item" to={`/o/${object}/import`}>
                  {t('Import')}
                </Link>
              )}
            </>
          )}
        </IconMenu>
        {settings}
      </div>
    </header>
  );
}

/** С чем сюда привели и почему открыто не то представление. */
export function ListNotices({ missing, view }: { missing: boolean; view: ListView }) {
  /** Что стало с записью, карточка которой была открыта. */
  const arrival = useLocation().state as { notice?: string; binned?: boolean } | null;
  return (
    <>
      {arrival?.notice && (
        <p className="notice" role="status">
          {arrival.notice}
          {arrival.binned && (
            <>
              {' '}
              <Link to="/recycle-bin">{t('Open the recycle bin')}</Link>
            </>
          )}
        </p>
      )}
      {missing && (
        <p className="notice" role="status">
          {t('This list view was deleted or belongs to another user. Showing “{name}” instead.', { name: view.label })}
        </p>
      )}
    </>
  );
}

interface ChipsProps {
  chips: Chip[];
  logic: ListFilter['logic'];
  fields: FieldMeta[];
  names: NameMap;
  onRemove: (chip: Chip) => void;
}

/** Условия фильтра плашками. */
export function FilterChips({ chips, logic, fields, names, onRemove }: ChipsProps) {
  if (chips.length === 0) return null;
  return (
    <ul className="filter-chips" aria-label={t('Active filters')}>
      {chips.map((chip, index) => {
        const text = describeCondition(chip.condition, fields, names);
        return (
          <li key={chip.key}>
            {index > 0 && <span className="filter-logic">{logic === 'or' ? t('or') : t('and')}</span>}
            <span className="filter-chip">
              {text}
              <button type="button" aria-label={t('Remove filter: {filter}', { filter: text })} onClick={() => onRemove(chip)}>
                ×
              </button>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
