import { describe, expect, it } from 'vitest';

import type { PageBlock, PageTab, RecordPageLayout, SectionBlock, TabsBlock } from '../api';
import { insertionIndex, keyOf, moveBlockByKey, moveTabBefore, withKeys, type Box } from './layoutDrag';
import { placeFieldBefore } from './layouts';
import { editSections, regionBlocks } from './page';

const section = (label: string, fields: string[] = []): SectionBlock => ({
  type: 'section',
  label,
  columns: 2,
  visibility: null,
  fields: fields.map((field) => ({ field, visibility: null })),
});
const tab = (id: string, blocks: PageTab['blocks']): PageTab => ({
  id,
  label: id,
  visibility: null,
  blocks,
});
const tabs = (items: PageTab[]): TabsBlock => ({
  type: 'tabs',
  default: null,
  tabs: items,
});

function keyed(page: RecordPageLayout): RecordPageLayout {
  let n = 0;
  return withKeys(page, () => (n += 1));
}

/** Страница одной строкой: `main: A {info: B | more: } C / side: D`. */
function text(page: RecordPageLayout): string {
  const content = (b: PageBlock): string =>
    b.type === 'section'
      ? b.label
      : b.type === 'tabs'
        ? `{${b.tabs.map((t) => `${t.id}: ${t.blocks.map(content).join(' ')}`).join(' | ')}}`
        : b.type === 'history'
          ? 'History'
          : b.type === 'timeline'
            ? 'Timeline'
            : b.object;
  return (['header', 'main', 'side'] as const)
    .filter((r) => page.regions[r])
    .map((r) => `${r}: ${regionBlocks(page, r).map(content).join(' ')}`)
    .join(' / ');
}

/** Ключ секции или вкладки по подписи / id. */
function keyFor(page: RecordPageLayout, name: string): number {
  for (const region of ['header', 'main', 'side'] as const) {
    for (const block of regionBlocks(page, region)) {
      if (block.type === 'section' && block.label === name) return keyOf(block);
      if (block.type !== 'tabs') continue;
      for (const t of block.tabs) {
        if (t.id === name) return keyOf(t);
        for (const inner of t.blocks) if (inner.type === 'section' && inner.label === name) return keyOf(inner);
      }
    }
  }
  throw new Error(`no ${name}`);
}

const PAGE = keyed({
  template: 'main_side',
  regions: {
    main: [section('A'), tabs([tab('info', [section('B')]), tab('more', [])]), section('C')],
    side: [section('D')],
  },
});
const tabsKey = keyOf(regionBlocks(PAGE, 'main')[1]!);

describe('moveBlockByKey', () => {
  it('moves a block before another one in its region and to the end', () => {
    expect(text(moveBlockByKey(PAGE, keyFor(PAGE, 'C'), { region: 'main' }, keyFor(PAGE, 'A')))).toBe(
      'main: C A {info: B | more: } / side: D',
    );
    expect(text(moveBlockByKey(PAGE, keyFor(PAGE, 'A'), { region: 'main' }, null))).toBe(
      'main: {info: B | more: } C A / side: D',
    );
  });

  it('moves a block between regions and into and out of tabs', () => {
    expect(text(moveBlockByKey(PAGE, keyFor(PAGE, 'D'), { tab: keyFor(PAGE, 'more') }, null))).toBe(
      'main: A {info: B | more: D} C / side: ',
    );
    expect(text(moveBlockByKey(PAGE, keyFor(PAGE, 'B'), { region: 'side' }, keyFor(PAGE, 'D')))).toBe(
      'main: A {info:  | more: } C / side: B D',
    );
    // Блок перед набором вкладок, стоящим после него: индексы сдвигаются, ключи — нет.
    expect(text(moveBlockByKey(PAGE, keyFor(PAGE, 'A'), { tab: keyFor(PAGE, 'info') }, keyFor(PAGE, 'B')))).toBe(
      'main: {info: A B | more: } C / side: D',
    );
  });

  it('moves a tab set only between regions', () => {
    expect(moveBlockByKey(PAGE, tabsKey, { tab: keyFor(PAGE, 'more') }, null)).toBe(PAGE);
    expect(text(moveBlockByKey(PAGE, tabsKey, { region: 'side' }, null))).toBe(
      'main: A C / side: D {info: B | more: }',
    );
  });

  it('keeps the page when nothing changes or the target is gone', () => {
    const a = keyFor(PAGE, 'A');
    expect(moveBlockByKey(PAGE, a, { region: 'main' }, a)).toBe(PAGE);
    expect(moveBlockByKey(PAGE, a, { tab: 999 }, null)).toBe(PAGE);
    expect(moveBlockByKey(PAGE, 999, { region: 'main' }, null)).toBe(PAGE);
    expect(moveBlockByKey(PAGE, a, { region: 'header' }, null)).toBe(PAGE);
  });
});

describe('moveTabBefore', () => {
  it('reorders the tabs of a set', () => {
    expect(text(moveTabBefore(PAGE, 'main', 1, 1, 0))).toBe('main: A {more:  | info: B} C / side: D');
    expect(text(moveTabBefore(PAGE, 'main', 1, 0, null))).toBe('main: A {more:  | info: B} C / side: D');
    expect(moveTabBefore(PAGE, 'main', 1, 0, 0)).toBe(PAGE);
    expect(moveTabBefore(PAGE, 'main', 1, 0, 1)).toBe(PAGE);
    expect(moveTabBefore(PAGE, 'main', 0, 0, null)).toBe(PAGE);
  });
});

describe('placeFieldBefore', () => {
  const page = keyed({
    template: 'one_column',
    regions: { main: [section('A', ['name', 'phone']), section('B', ['fax'])] },
  });
  const fields = (p: RecordPageLayout) =>
    regionBlocks(p, 'main')
      .map((b) => (b.type === 'section' ? `${b.label}: ${b.fields.map((f) => f.field).join(' ')}` : ''))
      .join(' / ');

  it('puts a field before another, at the end or into another section with its conditions', () => {
    const at = (name: string, s: number, before: string | null) =>
      fields(editSections(page, (l) => placeFieldBefore(l, name, s, before)));
    expect(at('phone', 0, 'name')).toBe('A: phone name / B: fax');
    expect(at('name', 0, null)).toBe('A: phone name / B: fax');
    expect(at('name', 1, 'fax')).toBe('A: phone / B: name fax');
    expect(at('website', 1, null)).toBe('A: name phone / B: fax website');
    const added = editSections(page, (l) => placeFieldBefore(l, 'website', 1, null));
    expect((regionBlocks(added, 'main')[1] as SectionBlock).fields[1]).toEqual({ field: 'website', visibility: null });
    expect(at('name', 0, 'name')).toBe('A: name phone / B: fax');
    const filter = { conditions: [{ field: 'phone', op: 'empty' as const }] };
    const hidden = editSections(page, (l) => ({
      ...l,
      sections: l.sections.map((s, i) =>
        i === 0
          ? {
              ...s,
              fields: [s.fields[0]!, { field: 'phone', visibility: filter }],
            }
          : s,
      ),
    }));
    const moved = editSections(hidden, (l) => placeFieldBefore(l, 'phone', 1, null));
    const b = regionBlocks(moved, 'main')[1] as SectionBlock;
    expect(b.fields[1]).toEqual({ field: 'phone', visibility: filter });
  });
});

describe('insertionIndex', () => {
  const box = (left: number, top: number): Box => ({
    left,
    top,
    width: 100,
    height: 40,
  });

  it('in a column, splits each item at the middle', () => {
    const column = [box(0, 0), box(0, 50), box(0, 100)];
    expect(insertionIndex(column, 50, 10, 'column')).toBe(0);
    expect(insertionIndex(column, 50, 30, 'column')).toBe(1);
    expect(insertionIndex(column, 50, 139, 'column')).toBeNull();
  });

  it('in a grid, goes by rows and then by the left or right half', () => {
    const grid = [box(0, 0), box(110, 0), box(0, 50), box(110, 50)];
    expect(insertionIndex(grid, 120, 20, 'grid')).toBe(1);
    expect(insertionIndex(grid, 190, 20, 'grid')).toBe(2);
    expect(insertionIndex(grid, 30, 45, 'grid')).toBe(2);
    expect(insertionIndex(grid, 200, 80, 'grid')).toBeNull();
    expect(insertionIndex([], 0, 0, 'grid')).toBeNull();
  });
});
