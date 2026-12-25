import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';

import type { FieldMeta, ListFilter, ListView, NameMap, ObjectDescribe } from '../api';
import { EXPORT_LIMIT } from '../lib/csvExport';
import { describeCondition } from '../lib/filters';
import type { Chip } from '../lib/shownFilter';

interface HeaderProps {
  describe: ObjectDescribe;
  search: string;
  onSearch: (text: string) => void;
  /** Выгрузка идёт: сколько записей получено из скольких. */
  exporting: { done: number; total: number } | null;
  onExport: () => void;
  /** На экране доска. */
  board: boolean;
  /** Перейти к доске или обратно к таблице; `null` — раскладывать записи не по чему. */
  onBoard: (() => void) | null;
  /** Кнопки отбора этой страницы. */
  children: ReactNode;
  settings?: ReactNode;
}

/** Заголовок списка: название, поиск, «таблица или доска», действия. Общий у таблицы и доски. */
export function ListHeader({ describe, search, onSearch, exporting, onExport, board, onBoard, children, settings }: HeaderProps) {
  const object = describe.name;
  return (
    <header className="page-header">
      <h1>{describe.label}</h1>
      <input
        type="search"
        className="search"
        placeholder="Search by name…"
        aria-label="Search by name"
        value={search}
        onChange={(e) => onSearch(e.target.value)}
      />
      {onBoard && (
        <div className="list-kind" role="group" aria-label="Show as">
          <button type="button" aria-pressed={!board} onClick={board ? onBoard : undefined}>
            Table
          </button>
          <button type="button" aria-pressed={board} onClick={board ? undefined : onBoard}>
            Board
          </button>
        </div>
      )}
      {children}
      <button type="button" disabled={exporting !== null} onClick={onExport}>
        {exporting
          ? `Exporting${exporting.total > 0 ? ` ${Math.round((exporting.done / Math.min(exporting.total, EXPORT_LIMIT)) * 100)}%` : ''}…`
          : 'Export'}
      </button>
      {(describe.permissions.create || describe.permissions.edit) && (
        <Link className="button" to={`/o/${object}/import`}>
          Import
        </Link>
      )}
      {describe.permissions.create && (
        <Link className="button primary" to={`/o/${object}/new`}>
          New
        </Link>
      )}
      {settings}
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
              <Link to="/recycle-bin">Open the recycle bin</Link>
            </>
          )}
        </p>
      )}
      {missing && (
        <p className="notice" role="status">
          This list view was deleted or belongs to another user. Showing “{view.label}” instead.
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
    <ul className="filter-chips" aria-label="Active filters">
      {chips.map((chip, index) => {
        const text = describeCondition(chip.condition, fields, names);
        return (
          <li key={chip.key}>
            {index > 0 && <span className="filter-logic">{logic ?? 'and'}</span>}
            <span className="filter-chip">
              {text}
              <button type="button" aria-label={`Remove filter: ${text}`} onClick={() => onRemove(chip)}>
                ×
              </button>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
