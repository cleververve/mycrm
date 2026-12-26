import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import type { GridFilterInputValueProps } from '@cleververve/datagrid';

import { t } from '../lib/i18n';

interface Option {
  value: string;
  label: string;
}

/** Значения колонки: `valueOptions` грида — строки или пары «значение — подпись». */
function columnOptions(props: GridFilterInputValueProps): Option[] {
  const column = props.apiRef.current.getColumn(props.item.field);
  const raw = typeof column?.valueOptions === 'function' ? column.valueOptions({ field: props.item.field }) : column?.valueOptions;
  return (raw ?? []).map((option: unknown) => {
    if (typeof option === 'object' && option !== null && 'value' in option) {
      const { value, label } = option as { value: unknown; label?: unknown };
      return { value: String(value), label: String(label ?? value) };
    }
    return { value: String(option), label: String(option) };
  });
}

/** Подпись кнопки: название колонки и, если что-то выбрано, сколько. */
export function enumButtonText(title: string, chosen: number): string {
  return `${title}${chosen > 0 ? ` (${chosen})` : ''} ▾`;
}

/**
 * Ячейка строки фильтров для перечисления, как в orgbench: кнопка «<Колонка> ▾» и
 * всплывающий список значений на флажках. Флажок применяется сразу; ничего не
 * выбрано — условия нет. Список закрывается щелчком мимо, прокруткой, изменением
 * размера окна и Escape.
 */
export function EnumFilterInput(props: GridFilterInputValueProps & { tabIndex?: number }) {
  const { item, applyValue, apiRef, disabled } = props;
  const column = apiRef.current.getColumn(item.field);
  const title = column?.headerName ?? item.field;
  const chosen = Array.isArray(item.value) ? item.value.map(String) : [];
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<{ top: number; left: number; minWidth: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const popupId = useId();
  const options = open ? columnOptions(props) : [];

  const close = (returnFocus: boolean) => {
    setOpen(false);
    setPlace(null);
    if (returnFocus) buttonRef.current?.focus();
  };

  useLayoutEffect(() => {
    if (!open || !buttonRef.current) return;
    const box = buttonRef.current.getBoundingClientRect();
    setPlace({ top: box.bottom + 2, left: box.left, minWidth: box.width });
  }, [open]);

  // Список появляется после замера кнопки — фокус на первый флажок тогда же.
  const placed = place !== null;
  useEffect(() => {
    if (placed) popupRef.current?.querySelector('input')?.focus();
  }, [placed]);

  useEffect(() => {
    if (!open) return;
    const inside = (target: EventTarget | null) =>
      target instanceof Node && (popupRef.current?.contains(target) || buttonRef.current?.contains(target));
    const onPointer = (event: PointerEvent) => {
      if (!inside(event.target)) close(false);
    };
    // Закрывает только прокрутка, сдвинувшая кнопку: свою прокрутку грид делает и сам —
    // доводит до ячейки в фокусе, поджимает список, когда строк стало меньше.
    const onScroll = (event: Event) => {
      const box = buttonRef.current?.getBoundingClientRect();
      if (inside(event.target) || !box || !place) return;
      if (Math.abs(box.bottom + 2 - place.top) > 1 || Math.abs(box.left - place.left) > 1) close(false);
    };
    const onResize = () => close(false);
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open, place]);

  const toggle = (value: string) => {
    const set = new Set(chosen);
    if (set.has(value)) set.delete(value);
    else set.add(value);
    // Порядок — как в списке значений; выбранное, которого в списке уже нет, — в конце.
    const known = columnOptions(props).map((o) => o.value);
    const next = [...known.filter((v) => set.has(v)), ...[...set].filter((v) => !known.includes(v))];
    applyValue({ ...item, value: next.length > 0 ? next : undefined });
  };

  const unknown = chosen.filter((v) => !options.some((o) => o.value === v)).map((v) => ({ value: v, label: v }));

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="enum-filter-button"
        tabIndex={props.tabIndex}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popupId : undefined}
        aria-label={chosen.length > 0 ? t('Filter {field}: {count} chosen', { field: title, count: chosen.length }) : t('Filter {field}', { field: title })}
        onClick={() => (open ? close(false) : setOpen(true))}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && open) {
            event.stopPropagation();
            close(true);
          }
          // Фокус уходит с кнопки дальше, а не в список (в пустом списке ему некуда).
          if (event.key === 'Tab' && open) close(false);
        }}
      >
        {enumButtonText(title, chosen.length)}
      </button>
      {open &&
        place &&
        createPortal(
          <div
            ref={popupRef}
            id={popupId}
            className="enum-filter-popup"
            role="dialog"
            aria-label={t('Filter {field}', { field: title })}
            style={{ top: place.top, left: place.left, minWidth: place.minWidth }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                close(true);
              }
              // Список — в конце страницы: Tab за его края вёл бы в адресную строку. Фокус
              // возвращается на кнопку, следующий Tab идёт дальше по таблице.
              if (event.key === 'Tab') {
                const boxes = [...(popupRef.current?.querySelectorAll('input') ?? [])];
                const edge = event.shiftKey ? boxes[0] : boxes[boxes.length - 1];
                if (boxes.length === 0 || document.activeElement === edge) {
                  event.preventDefault();
                  close(true);
                }
              }
            }}
            onBlur={(event) => {
              // Фокус ушёл на другой элемент страницы (щелчок мимо закрывает и так).
              const to = event.relatedTarget;
              if (!(to instanceof Node) || popupRef.current?.contains(to) || buttonRef.current?.contains(to)) return;
              close(false);
            }}
          >
            {options.length + unknown.length === 0 && <p className="hint">{t('No values.')}</p>}
            {[...options, ...unknown].map((option) => (
              <label key={option.value} className="enum-filter-option">
                <input type="checkbox" checked={chosen.includes(option.value)} onChange={() => toggle(option.value)} />
                <span>{option.label}</span>
              </label>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
