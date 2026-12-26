// Жест перетаскивания редактора формы записи (docs/layout-drag.md). dnd-kit даёт порог
// захвата, отмену по Escape, призрак под указателем и автопрокрутку; куда встанет
// перетаскиваемое, решает разметка редактора под указателем (data-атрибуты ниже).

import { useEffect, useRef, useState, type ReactNode } from 'react';

import {
  DndContext,
  DragOverlay,
  PointerSensor,
  useDraggable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragStartEvent,
} from '@dnd-kit/core';

import type { PageRegion } from '../api';
import { t } from '../lib/i18n';
import { insertionIndex, type BlockTarget, type Box } from '../lib/layoutDrag';

/** Что тащат. */
export type DragItem =
  | { kind: 'field'; name: string; label: string; placed: boolean }
  | { kind: 'block'; key: number; label: string; hint: string; tabs: boolean }
  | {
      kind: 'tab';
      key: number;
      label: string;
      /** Подсказка ручки целой фразой: вид элемента нельзя подставить словом. */
      hint: string;
      region: PageRegion;
      set: number;
      index: number;
    };

/** Куда отпустят. */
export type Drop =
  | { kind: 'field'; section: number; before: string | null }
  | { kind: 'remove' }
  | { kind: 'block'; target: BlockTarget; before: number | null }
  | { kind: 'tab'; before: number | null };

/** Линия вставки на экране. */
type Line = Box;

const dragId = (item: DragItem) => (item.kind === 'field' ? `field:${item.name}` : `${item.kind}:${item.key}`);

/**
 * Ручка ⠿. Перетаскивание — для мыши и касания; с клавиатуры то же делают кнопки рядом,
 * поэтому ручка не в порядке обхода и скрыта от скринридера.
 */
export function DragHandle({ item }: { item: DragItem }) {
  const { listeners, setNodeRef } = useDraggable({
    id: dragId(item),
    data: item,
  });
  return (
    <span ref={setNodeRef} className="drag-handle" aria-hidden="true" title={item.kind === 'field' ? t('Drag {name}', { name: item.label }) : item.hint} {...listeners}>
      ⠿
    </span>
  );
}

const boxOf = (el: Element): Box => {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
};

const children = (el: Element, selector: string) => [...el.querySelectorAll(`:scope > ${selector}`)];

/** Линия перед элементом `before` из `items`, а без него — после последнего или в начале пустого. */
function blockLine(container: Element, items: Element[], before: number | null): Line {
  const box = boxOf(container);
  const left = box.left + 12;
  const width = box.width - 24;
  const at = before === null ? null : items[before];
  if (at) return { left, top: boxOf(at).top - 6, width, height: 3 };
  const last = items[items.length - 1];
  if (last) return { left, top: boxOf(last).top + boxOf(last).height + 3, width, height: 3 };
  // Пустая область или вкладка: линия по подсказке «пусто», а не по шапке.
  const empty = container.querySelector(':scope > [data-drop-empty]');
  const hint = empty ? boxOf(empty) : null;
  return { left, top: hint ? hint.top + hint.height / 2 : box.top + 44, width, height: 3 };
}

/** Куда встанет `item`, если отпустить в точке `x, y`; `null` — никуда. */
function dropAt(item: DragItem, x: number, y: number): { drop: Drop; line: Line | null; palette: boolean } | null {
  const stack = document.elementsFromPoint(x, y);
  if (item.kind === 'field') {
    for (const el of stack) {
      if (el instanceof HTMLElement && el.dataset.dropPalette !== undefined) {
        return item.placed ? { drop: { kind: 'remove' }, line: null, palette: true } : null;
      }
      if (!(el instanceof HTMLElement) || el.dataset.dropSection === undefined) continue;
      const tiles = [...el.querySelectorAll<HTMLElement>('[data-drag-field]')].filter(
        (t) => t.dataset.dragField !== item.name,
      );
      const area = el.querySelector('[data-field-area]') ?? el;
      // Сетка — по раскладке, а не по числу колонок секции: на узком экране колонка одна.
      const grid = getComputedStyle(area).gridTemplateColumns.split(' ').filter(Boolean).length > 1;
      const boxes = tiles.map(boxOf);
      const at = insertionIndex(boxes, x, y, grid ? 'grid' : 'column');
      const before = at === null ? null : (tiles[at]?.dataset.dragField ?? null);
      const drop: Drop = { kind: 'field', section: Number(el.dataset.dropSection), before };
      const anchor = at === null ? tiles[tiles.length - 1] : tiles[at];
      // В сетке линия — справа от предыдущей плитки, если указатель в её ряду: туда поле и встанет.
      const previous = at === null ? boxes[boxes.length - 1] : at > 0 ? boxes[at - 1] : undefined;
      const after = previous !== undefined && (at === null || (y >= previous.top && y <= previous.top + previous.height));
      let line: Line;
      if (!anchor) {
        const box = boxOf(area);
        line = { left: box.left, top: box.top + box.height / 2, width: box.width, height: 3 };
      } else if (grid) {
        const box = after ? previous! : boxOf(anchor);
        line = { left: after ? box.left + box.width + 4 : box.left - 7, top: box.top, width: 3, height: box.height };
      } else {
        const box = boxOf(anchor);
        line = {
          left: box.left,
          top: at === null ? box.top + box.height + 3 : box.top - 6,
          width: box.width,
          height: 3,
        };
      }
      return { drop, line, palette: false };
    }
    return null;
  }
  if (item.kind === 'block') {
    for (const el of stack) {
      if (!(el instanceof HTMLElement) || el.closest(`[data-block-key="${item.key}"]`)) continue;
      const tab = el.dataset.dropTab;
      const region = el.dataset.dropRegion as PageRegion | undefined;
      if (tab === undefined && region === undefined) continue;
      if (tab !== undefined && item.tabs) continue;
      const blocks = children(el, '.layout-block').filter(
        (b) => (b as HTMLElement).dataset.blockKey !== String(item.key),
      ) as HTMLElement[];
      const at = insertionIndex(blocks.map(boxOf), x, y, 'column');
      const before = at === null ? null : Number(blocks[at]?.dataset.blockKey);
      const target: BlockTarget = tab !== undefined ? { tab: Number(tab) } : { region: region! };
      return {
        drop: { kind: 'block', target, before },
        line: blockLine(el, blocks, at),
        palette: false,
      };
    }
    return null;
  }
  for (const el of stack) {
    if (!(el instanceof HTMLElement) || el.dataset.tabset === undefined) continue;
    if (el.dataset.tabset !== `${item.region}:${item.set}`) return null;
    const tabs = children(el, '.layout-tab');
    const at = insertionIndex(tabs.map(boxOf), x, y, 'column');
    return {
      drop: { kind: 'tab', before: at },
      line: blockLine(el, tabs, at),
      palette: false,
    };
  }
  return null;
}

/**
 * Автопрокрутка только у самого края окна (10% высоты; по умолчанию 20% — цель у края
 * уезжает из-под указателя) и только по вертикали: редактор в ширину не прокручивается.
 */
const AUTO_SCROLL = { threshold: { x: 0, y: 0.1 } };

/**
 * Без объявлений dnd-kit: жест — только для мыши и касания, скринридер его не видит
 * (с клавиатуры — кнопки), а объявил бы внутренние id вида «block:12».
 */
const silent = () => undefined;
const ACCESSIBILITY = {
  announcements: { onDragStart: silent, onDragMove: silent, onDragOver: silent, onDragEnd: silent, onDragCancel: silent },
  screenReaderInstructions: { draggable: '' },
};

interface LayoutDragProps {
  onDrop: (item: DragItem, drop: Drop) => void;
  children: ReactNode;
}

/** Контекст перетаскивания редактора: призрак, линия вставки, подсветка палитры. */
export function LayoutDrag({ onDrop, children: content }: LayoutDragProps) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  const [item, setItem] = useState<DragItem | null>(null);
  const [line, setLine] = useState<Line | null>(null);
  const [palette, setPalette] = useState(false);
  const pointer = useRef({ x: 0, y: 0 });
  const drop = useRef<Drop | null>(null);

  // Указатель — свой: координаты dnd-kit сдвинуты на прокрутку. Прокрутка без движения
  // указателя (автопрокрутка у края) тоже меняет то, что под ним.
  useEffect(() => {
    if (!item) return;
    const update = () => {
      const found = dropAt(item, pointer.current.x, pointer.current.y);
      drop.current = found?.drop ?? null;
      setLine(found?.line ?? null);
      setPalette(found?.palette ?? false);
    };
    const onMove = (event: PointerEvent) => {
      pointer.current = { x: event.clientX, y: event.clientY };
      update();
    };
    update();
    window.addEventListener('pointermove', onMove);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('scroll', update, true);
    };
  }, [item]);

  const finish = () => {
    setItem(null);
    setLine(null);
    setPalette(false);
    drop.current = null;
  };
  const onDragStart = (event: DragStartEvent) => {
    const start = event.activatorEvent as PointerEvent;
    pointer.current = { x: start.clientX, y: start.clientY };
    setItem(event.active.data.current as DragItem);
  };
  const onDragEnd = (event: DragEndEvent) => {
    const at = drop.current;
    const dragged = event.active.data.current as DragItem | undefined;
    finish();
    if (dragged && at) onDrop(dragged, at);
  };

  return (
    <DndContext
      sensors={sensors}
      autoScroll={AUTO_SCROLL}
      accessibility={ACCESSIBILITY}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragCancel={finish}
    >
      <div className={`layout-drag${item ? ' is-dragging' : ''}${palette ? ' palette-target' : ''}`}>
        {item && <style>{`[data-drag-id="${dragId(item)}"] { opacity: 0.45; }`}</style>}{/* not-translated: CSS */}
        {content}
      </div>
      {line && <div className="drop-line" style={line} aria-hidden="true" />}
      <DragOverlay dropAnimation={null} style={{ pointerEvents: 'none' }}>
        {item ? <div className="drag-ghost">⠿ {item.label}</div> : null}
      </DragOverlay>
    </DndContext>
  );
}

/** Атрибут для элемента, который бледнеет, пока его тащат. */
export const dragMark = (item: DragItem) => ({ 'data-drag-id': dragId(item) });
