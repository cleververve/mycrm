import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';

interface IconMenuProps {
  /** Имя кнопки и меню, оно же подсказка. */
  label: string;
  icon: ReactNode;
  /** Содержимое меню: пункты с ролью `menuitem…`; `close` закрывает меню и возвращает фокус на кнопку. */
  children: (close: () => void) => ReactNode;
  buttonRef?: RefObject<HTMLButtonElement | null>;
  /** Пояснение вместо меню: пока оно есть, кнопка показывает его и не открывается. */
  busy?: string | null;
}

/**
 * Кнопка-иконка с меню: действия, которые нужны реже кнопок рядом. Стрелки только переводят фокус,
 * выбор — Enter или пробел.
 */
export function IconMenu({ label, icon, children, buttonRef, busy = null }: IconMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const ownRef = useRef<HTMLButtonElement | null>(null);
  const button = buttonRef ?? ownRef;
  const menuId = useId();
  const items = () => [...(rootRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };

  useEffect(() => {
    if (!open) return;
    (rootRef.current?.querySelector<HTMLElement>('[aria-checked="true"]') ?? items()[0])?.focus();
    const onPointer = (event: PointerEvent) => {
      if (!(event.target instanceof Node && rootRef.current?.contains(event.target))) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer, true);
    return () => document.removeEventListener('pointerdown', onPointer, true);
  }, [open]);

  return (
    <div className="icon-menu" ref={rootRef}>
      <button
        ref={button}
        type="button"
        className="icon-button"
        aria-label={busy ?? label}
        title={busy ?? label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-disabled={busy !== null || undefined}
        onClick={() => {
          if (busy === null) setOpen(!open);
        }}
      >
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          {icon}
        </svg>
        {busy}
      </button>
      {open && (
        <div
          id={menuId}
          className="icon-menu-items"
          role="menu"
          aria-label={label}
          onKeyDown={(event) => {
            if (event.key === 'Escape') close();
            // Tab уходит из меню дальше по странице, меню закрывается.
            if (event.key === 'Tab') setOpen(false);
            // Кнопку пробел нажимает сам, ссылку — нет.
            if (event.key === ' ' && event.target instanceof HTMLAnchorElement) {
              event.preventDefault();
              event.target.click();
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              const all = items();
              const at = all.indexOf(document.activeElement as HTMLElement);
              const step = event.key === 'ArrowDown' ? 1 : -1;
              all[(at + step + all.length) % all.length]?.focus();
            }
          }}
        >
          {children(close)}
        </div>
      )}
    </div>
  );
}
