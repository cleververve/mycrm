import { useId, type RefObject } from 'react';

import type { FilterMode } from '../api';
import { t } from '../lib/i18n';
import { IconMenu } from './IconMenu';

interface Option<T> {
  value: T;
  label: string;
  hint?: string;
}

const KINDS: Option<boolean>[] = [
  { value: false, label: t('Table') },
  { value: true, label: t('Board') },
];

const MODES: Option<FilterMode>[] = [
  { value: 'row', label: t('Filter row'), hint: t('a filter under each column header') },
  { value: 'panel', label: t('Filter panel'), hint: t('conditions on any field, joined with AND or OR') },
];

const GEAR = (
  <path
    fill="currentColor"
    d="M19.14 12.94a7.07 7.07 0 0 0 0-1.88l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.63-.94l-.36-2.54a.5.5 0 0 0-.5-.42h-3.84a.5.5 0 0 0-.5.42l-.36 2.54c-.59.24-1.13.56-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.84a.5.5 0 0 0 .12.64l2.03 1.58a7.07 7.07 0 0 0 0 1.88l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.22.39.3.6.22l2.39-.96c.5.38 1.04.7 1.63.94l.36 2.54c.05.24.26.42.5.42h3.84c.24 0 .45-.18.5-.42l.36-2.54c.59-.24 1.13-.56 1.63-.94l2.39.96c.22.08.47 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2Z"
  />
);

interface GroupProps<T> {
  legend: string;
  options: Option<T>[];
  value: T;
  onPick: (value: T) => void;
}

function Group<T>({ legend, options, value, onPick }: GroupProps<T>) {
  const id = useId();
  return (
    <div className="icon-menu-group" role="group" aria-labelledby={id}>
      <div className="icon-menu-legend" id={id}>
        {legend}
      </div>
      {options.map((option) => (
        <button
          type="button"
          role="menuitemradio"
          aria-checked={value === option.value}
          className="icon-menu-item"
          key={option.label}
          onClick={() => onPick(option.value)}
        >
          <span className="icon-menu-mark" aria-hidden="true">
            {value === option.value ? '●' : '○'}
          </span>
          <span>
            {option.label}
            {option.hint && <span className="hint"> — {option.hint}</span>}
          </span>
        </button>
      ))}
    </div>
  );
}

interface ListSettingsProps {
  /** На экране доска. */
  board: boolean;
  /** Перейти к доске или обратно к таблице; `null` — раскладывать записи не по чему. */
  onBoard: (() => void) | null;
  /** Способ фильтровать таблицу; у доски он один. */
  filter?: { mode: FilterMode; onMode: (mode: FilterMode) => void };
  /** Кнопка-шестерёнка: на неё возвращается фокус после выбора и после вопроса о смене способа. */
  buttonRef?: RefObject<HTMLButtonElement | null>;
}

/** Шестерёнка списка: таблица или доска и способ фильтровать. */
export function ListSettings({ board, onBoard, filter, buttonRef }: ListSettingsProps) {
  return (
    <IconMenu label={t('List settings')} icon={GEAR} buttonRef={buttonRef}>
      {(close) => (
        <>
          {onBoard && (
            <Group
              legend={t('Show as')}
              options={KINDS}
              value={board}
              onPick={(value) => {
                close();
                if (value !== board) onBoard();
              }}
            />
          )}
          {filter && (
            <Group
              legend={t('Filter with')}
              options={MODES}
              value={filter.mode}
              onPick={(value) => {
                close();
                filter.onMode(value);
              }}
            />
          )}
        </>
      )}
    </IconMenu>
  );
}
