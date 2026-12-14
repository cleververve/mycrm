// Перетаскивание в редакторе формы записи (docs/layout-drag.md): ключи блоков и вкладок,
// перестановка по ключам и место вставки по положению указателя. Без React и DOM.

import type { PageBlock, PageRegion, RecordPageLayout } from '../api';
import { insertBlock, regionBlocks, removeBlock, templateRegions, type Container } from './page';

/**
 * Ключ блока или вкладки в редакторе: переживает перестановки, переименования
 * и переезды в другой контейнер. На сервер не уходит (`savedPage`).
 */
type Keyed = { key?: number };
export const keyOf = (item: object) => (item as Keyed).key ?? 0;

/** Ставит ключ каждому блоку и каждой вкладке, у которых его ещё нет. */
export function withKeys(page: RecordPageLayout, next: () => number): RecordPageLayout {
  const keyed = <T extends object>(item: T): T => ((item as Keyed).key === undefined ? { ...item, key: next() } : item);
  const regions: RecordPageLayout['regions'] = {};
  for (const region of Object.keys(page.regions) as PageRegion[]) {
    regions[region] = regionBlocks(page, region).map((block) => {
      const own = keyed(block);
      if (own.type !== 'tabs') return own;
      return {
        ...own,
        tabs: own.tabs.map((tab) => {
          const keyedTab = keyed(tab);
          return { ...keyedTab, blocks: keyedTab.blocks.map(keyed) };
        }),
      };
    });
  }
  return { ...page, regions };
}

/** Куда бросают блок: в область или во вкладку (по ключу вкладки). */
export type BlockTarget = { region: PageRegion } | { tab: number };

interface Found {
  block: PageBlock;
  container: Container;
  index: number;
}

/** Где стоит блок с ключом `key`. */
function findBlock(page: RecordPageLayout, key: number): Found | null {
  for (const region of templateRegions(page.template)) {
    for (const [index, block] of regionBlocks(page, region).entries()) {
      if (keyOf(block) === key) return { block, container: { region }, index };
      if (block.type !== 'tabs') continue;
      for (const [tab, t] of block.tabs.entries()) {
        const inner = t.blocks.findIndex((b) => keyOf(b) === key);
        if (inner >= 0)
          return {
            block: t.blocks[inner]!,
            container: { region, set: index, tab },
            index: inner,
          };
      }
    }
  }
  return null;
}

/** Контейнер цели на странице: область или вкладка с ключом. */
function findContainer(page: RecordPageLayout, target: BlockTarget): Container | null {
  if ('region' in target)
    return templateRegions(page.template).includes(target.region) ? { region: target.region } : null;
  for (const region of templateRegions(page.template)) {
    for (const [set, block] of regionBlocks(page, region).entries()) {
      if (block.type !== 'tabs') continue;
      const tab = block.tabs.findIndex((t) => keyOf(t) === target.tab);
      if (tab >= 0) return { region, set, tab };
    }
  }
  return null;
}

const blocksOf = (page: RecordPageLayout, c: Container): PageBlock[] => {
  const region = regionBlocks(page, c.region);
  if (c.set === undefined) return region;
  const set = region[c.set];
  return set?.type === 'tabs' ? (set.tabs[c.tab ?? 0]?.blocks ?? []) : [];
};

/**
 * Переносит блок с ключом `key` в цель перед блоком `before` (`null` — в конец). Набор
 * вкладок во вкладку не встаёт; что поставить нельзя — страница прежняя.
 */
export function moveBlockByKey(
  page: RecordPageLayout,
  key: number,
  target: BlockTarget,
  before: number | null,
): RecordPageLayout {
  if (before === key) return page;
  const from = findBlock(page, key);
  if (!from) return page;
  if (from.block.type === 'tabs' && 'tab' in target) return page;
  const removed = removeBlock(page, from.container, from.index);
  const to = findContainer(removed, target);
  if (!to) return page;
  const blocks = blocksOf(removed, to);
  const at = before === null ? -1 : blocks.findIndex((b) => keyOf(b) === before);
  const inserted = insertBlock(removed, to, from.block, at < 0 ? blocks.length : at);
  return inserted === removed ? page : inserted;
}

/** Ставит вкладку `index` набора перед вкладкой `before` того же набора (`null` — в конец). */
export function moveTabBefore(
  page: RecordPageLayout,
  region: PageRegion,
  set: number,
  index: number,
  before: number | null,
): RecordPageLayout {
  const blocks = regionBlocks(page, region);
  const block = blocks[set];
  if (block?.type !== 'tabs' || !block.tabs[index] || before === index) return page;
  const moved = block.tabs[index];
  const tabs = block.tabs.filter((_, i) => i !== index);
  const anchor = before === null ? -1 : tabs.indexOf(block.tabs[before]!);
  tabs.splice(anchor < 0 ? tabs.length : anchor, 0, moved);
  if (tabs.every((t, i) => t === block.tabs[i])) return page;
  return {
    ...page,
    regions: {
      ...page.regions,
      [region]: blocks.map((b, i) => (i === set ? { ...block, tabs } : b)),
    },
  };
}

/** Прямоугольник на экране. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Перед каким элементом встать, если отпустить в точке `x, y`; `null` — после последнего.
 * Элементы — в порядке чтения. В столбец (`flow: 'column'`) решает верхняя или нижняя
 * половина элемента; в сетке (`'grid'`) — ряд и левая или правая половина в ряду.
 */
export function insertionIndex(boxes: readonly Box[], x: number, y: number, flow: 'column' | 'grid'): number | null {
  const index = boxes.findIndex((b) => {
    if (flow === 'column') return y < b.top + b.height / 2;
    if (y < b.top) return true;
    return y <= b.top + b.height && x < b.left + b.width / 2;
  });
  return index < 0 ? null : index;
}
