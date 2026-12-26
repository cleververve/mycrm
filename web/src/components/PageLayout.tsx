// Показ настраиваемой страницы — карточки записи и домашней: области шаблона и наборы вкладок. Что стоит в блоках,
// решает страница (`children`).

import type { KeyboardEvent, ReactNode } from 'react';

import type { PageRegion, PageTemplate } from '../api';
import { language, t } from '../lib/i18n';
import { tabForKey } from '../lib/page';

/** Набор вкладок, готовый к показу: только видимые вкладки. */
export interface TabSetView<B> {
  type: 'tabs';
  index: number;
  tabs: { id: string; label: string; blocks: B[] }[];
}

type Block<B> = B | TabSetView<B>;

interface Props<B> {
  template: PageTemplate;
  /** Непустые области по порядку. */
  regions: { region: PageRegion; blocks: Block<B>[] }[];
  /** Открытая вкладка набора. */
  opened: (index: number) => string | null;
  /** Вкладки, которые уже открывали: их содержимое остаётся на странице скрытым. */
  kept: ReadonlySet<string>;
  onSelect: (index: number, id: string) => void;
  /** Сколько ошибок на вкладке, по id. */
  errors?: ReadonlyMap<string, number>;
  /** Что сказать на вкладке, где показать нечего. */
  emptyTab: string;
  children: (block: B) => ReactNode;
}

/** Id вкладки и её панели в DOM: id вкладок уникальны на всей странице. */
const tabElementId = (id: string) => `record-tab-${id}`;
const panelElementId = (id: string) => `record-tabpanel-${id}`;

const isTabSet = <B extends { type: string }>(block: Block<B>): block is TabSetView<B> => block.type === 'tabs';

export function PageLayout<B extends { type: string }>(props: Props<B>) {
  const { template, regions, children } = props;
  // Основная и боковая области встают рядом, только когда обе есть; на узком экране — друг под другом.
  const shown = new Set(regions.map((r) => r.region));
  const split = shown.has('main') && shown.has('side');
  return (
    <div className={`record-layout${split ? (template === 'header_two_columns' ? ' split-even' : ' split-wide') : ''}`}>
      {regions.map((r) => (
        <div className={`record-region record-region-${r.region}`} key={r.region}>
          {r.blocks.map((block) => (isTabSet(block) ? <TabSet {...props} key={`t${block.index}`} set={block} /> : children(block)))}
        </div>
      ))}
    </div>
  );
}

function TabSet<B extends { type: string }>({
  set,
  opened,
  kept,
  onSelect,
  errors: errorsByTab,
  emptyTab,
  children,
}: Props<B> & { set: TabSetView<B> }) {
  const current = opened(set.index);
  // Панели открытой вкладки и тех, что открывали раньше; остальные не рисуются и не грузятся.
  const panels = set.tabs.filter((tab) => tab.id === current || kept.has(tab.id));

  /** Стрелки и Home/End открывают вкладку и переводят на неё фокус. */
  const keyDown = (event: KeyboardEvent<HTMLButtonElement>, id: string) => {
    // Alt+← — «назад» браузера, с модификаторами клавиши не наши.
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const next = tabForKey(
      set.tabs.map((tab) => tab.id),
      id,
      event.key,
      language().direction === 'rtl',
    );
    if (next === null) return;
    event.preventDefault();
    if (next !== id) onSelect(set.index, next);
    document.getElementById(tabElementId(next))?.focus();
  };

  return (
    <div className="record-tabs">
      <div className="tab-strip" role="tablist">
        {set.tabs.map((tab) => {
          const selected = tab.id === current;
          const errors = selected ? 0 : (errorsByTab?.get(tab.id) ?? 0);
          return (
            <button
              type="button"
              role="tab"
              key={tab.id}
              id={tabElementId(tab.id)}
              aria-selected={selected}
              aria-controls={panels.includes(tab) ? panelElementId(tab.id) : undefined}
              // Фокус в полосе — только у открытой вкладки, по остальным ходят стрелками.
              tabIndex={selected ? 0 : -1}
              className={selected ? 'selected' : undefined}
              onClick={() => onSelect(set.index, tab.id)}
              onKeyDown={(event) => keyDown(event, tab.id)}
            >
              {tab.label}
              {errors > 0 && (
                <span
                  className="tab-error"
                  title={t('{count, plural, one {A field here has an error} other {# fields here have errors}}', { count: errors })}
                >
                  <span aria-hidden="true">!</span> {errors}
                  <span className="visually-hidden">{` ${t('{count, plural, one {error} other {errors}}', { count: errors })}`}</span>
                </span>
              )}
            </button>
          );
        })}
      </div>
      {panels.map((tab) => (
        <div
          className="tab-panel"
          role="tabpanel"
          key={tab.id}
          id={panelElementId(tab.id)}
          aria-labelledby={tabElementId(tab.id)}
          hidden={tab.id !== current}
          // Tab с полосы ведёт в содержимое, даже если в панели нечего фокусировать.
          tabIndex={0}
        >
          {tab.blocks.length === 0 ? <p className="hint">{emptyTab}</p> : tab.blocks.map(children)}
        </div>
      ))}
    </div>
  );
}
