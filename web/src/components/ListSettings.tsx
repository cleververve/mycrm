import { useEffect, useId, useRef, useState, type RefObject } from 'react';

import type { FilterMode } from '../api';
import { t } from '../lib/i18n';

const MODES: { value: FilterMode; label: string; hint: string }[] = [
  { value: 'row', label: t('Filter row'), hint: t('a filter under each column header') },
  { value: 'panel', label: t('Filter panel'), hint: t('conditions on any field, joined with AND or OR') },
];

interface ListSettingsProps {
  mode: FilterMode;
  onMode: (mode: FilterMode) => void;
  /** Кнопка-шестерёнка: на неё возвращается фокус после выбора и после вопроса о смене способа. */
  buttonRef: RefObject<HTMLButtonElement | null>;
}

/**
 * Шестерёнка списка: настройки представления, которые нужны реже кнопок рядом. Варианты —
 * пункты меню: выбор по Enter или пробелу, стрелки только переводят фокус.
 */
export function ListSettings({ mode, onMode, buttonRef }: ListSettingsProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();
  const close = () => {
    setOpen(false);
    buttonRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    rootRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus();
    const onPointer = (event: PointerEvent) => {
      if (!(event.target instanceof Node && rootRef.current?.contains(event.target))) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer, true);
    return () => document.removeEventListener('pointerdown', onPointer, true);
  }, [open]);

  return (
    <div className="list-settings" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className="icon-button"
        aria-label={t('List settings')}
        title={t('List settings')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen(!open)}
      >
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          <path
            fill="currentColor"
            d="M19.14 12.94a7.07 7.07 0 0 0 0-1.88l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.63-.94l-.36-2.54a.5.5 0 0 0-.5-.42h-3.84a.5.5 0 0 0-.5.42l-.36 2.54c-.59.24-1.13.56-1.63.94l-2.39-.96a.5.5 0 0 0-.6.22L2.71 8.84a.5.5 0 0 0 .12.64l2.03 1.58a7.07 7.07 0 0 0 0 1.88l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32c.13.22.39.3.6.22l2.39-.96c.5.38 1.04.7 1.63.94l.36 2.54c.05.24.26.42.5.42h3.84c.24 0 .45-.18.5-.42l.36-2.54c.59-.24 1.13-.56 1.63-.94l2.39.96c.22.08.47 0 .6-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2Z"
          />
        </svg>
      </button>
      {open && (
        <div
          id={menuId}
          className="list-settings-menu"
          role="menu"
          aria-label={t('List settings')}
          onKeyDown={(event) => {
            if (event.key === 'Escape') close();
            // Tab уходит из меню дальше по странице, меню закрывается.
            if (event.key === 'Tab') setOpen(false);
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const items = [...(rootRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])];
              const at = items.indexOf(document.activeElement as HTMLButtonElement);
              const step = event.key === 'ArrowDown' ? 1 : -1;
              items[(at + step + items.length) % items.length]?.focus();
            }
          }}
        >
          <div className="list-settings-group" role="group" aria-labelledby={`${menuId}-filter`}>
            <div className="list-settings-legend" id={`${menuId}-filter`}>
              {t('Filter with')}
            </div>
            {MODES.map((option) => (
              <button
                type="button"
                role="menuitemradio"
                aria-checked={mode === option.value}
                className="list-settings-item"
                key={option.value}
                onClick={() => {
                  close();
                  onMode(option.value);
                }}
              >
                <span className="list-settings-mark" aria-hidden="true">
                  {mode === option.value ? '●' : '○'}
                </span>
                <span>
                  {option.label} <span className="hint">— {option.hint}</span>
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
