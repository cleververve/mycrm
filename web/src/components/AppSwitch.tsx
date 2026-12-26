import { useEffect, useId, useRef, useState } from 'react';

import type { AppInfo } from '../api';
import { ALL_ITEMS } from '../lib/apps';
import { t } from '../lib/i18n';

interface Props {
  apps: AppInfo[];
  /** Id открытого приложения или `ALL_ITEMS`. */
  current: string;
  onOpen: (id: string) => void;
}

/**
 * Переключатель приложений. Меню, а не `<select>`: в том стрелка сразу выбирает, и путь до нужного приложения открывал бы
 * все по дороге.
 */
export function AppSwitch({ apps, current, onOpen }: Props) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const items = [...apps.map(({ id, label }) => ({ id, label })), { id: ALL_ITEMS, label: t('All items') }];
  const label = items.find((item) => item.id === current)?.label;

  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node && root.current?.contains(event.target))) setOpen(false);
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [open]);

  return (
    <div
      className="app-switch"
      ref={root}
      onKeyDown={(event) => {
        if (!open) return;
        const all = [...(root.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? [])];
        const at = all.indexOf(document.activeElement as HTMLElement);
        const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[event.key];
        if (to !== undefined) {
          event.preventDefault();
          all[(to + all.length) % all.length]?.focus();
        }
        if (event.key === 'Tab') setOpen(false);
        if (event.key === 'Escape') {
          setOpen(false);
          button.current?.focus();
        }
      }}
    >
      <button
        ref={button}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={t('App: {name}', { name: label ?? '' })}
        onClick={() => setOpen(!open)}
      >
        <span>{label}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div id={menuId} role="menu" aria-label={t('Apps')}>
          {items.map((item) => (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={item.id === current}
              key={item.id}
              onClick={() => {
                setOpen(false);
                button.current?.focus();
                onOpen(item.id);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
