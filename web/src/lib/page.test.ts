import { describe, expect, it } from 'vitest';

import type {
  ChildRelationship,
  FieldMeta,
  FieldType,
  HistoryBlock,
  ListFilter,
  ObjectDescribe,
  PageBlock,
  PageTab,
  RecordPageLayout,
  RelatedListBlock,
  SectionBlock,
  TabsBlock,
} from '../api';
import { moveField, placeField, setFieldVisibility } from './layouts';
import {
  activeTab,
  addTab,
  canAddHistory,
  canAddTimeline,
  changeTemplate,
  containerKey,
  editSections,
  insertBlock,
  moveBlock,
  moveBlockTo,
  moveTab,
  newTabSet,
  pageContainers,
  pageHistory,
  pageLists,
  pageProblem,
  pageRecordIds,
  pageSections,
  parseContainerKey,
  parseTabParam,
  patchBlock,
  removeBlock,
  removeTab,
  renameTab,
  samePage,
  savedPage,
  setDefaultTab,
  setTabVisibility,
  shownPage,
  pageTimelines,
  standardPage,
  tabErrors,
  tabForKey,
  tabId,
  selectedTabParam,
  withOpenedTabs,
  withTab,
  withoutUnknown,
  type ShownBlock,
} from './page';
import { newHistoryBlock } from './history';
import { moveBlockByKey, withKeys } from './layoutDrag';
import { standardList } from './relatedLists';

function field(name: string, type: FieldType = 'text', extra: Partial<FieldMeta> = {}): FieldMeta {
  return {
    name,
    label: name.charAt(0).toUpperCase() + name.slice(1),
    type,
    required: false,
    read_only: false,
    system: false,
    custom: false,
    length: null,
    precision: null,
    scale: null,
    references: null,
    controlling_field: null,
    picklist_values: null,
    dependencies: null,
    rollup: null,
    formula: null,
    default_checked: null,
    track_history: false,
    searchable: false,
    external_id: false,
    money: false,
    text_format: null,
    ...extra,
  };
}

const SYSTEM = [
  field('id', 'id', { system: true, read_only: true }),
  field('created_by_id', 'lookup', {
    system: true,
    read_only: true,
    references: 'app_user',
  }),
  field('created_date', 'datetime', { system: true, read_only: true }),
];

function object(name: string, fields: FieldMeta[], children: ChildRelationship[] = []): ObjectDescribe {
  return {
    name,
    label: name,
    key_prefix: 'a00',
    custom: false,
    name_format: null,
    sharing: 'read_write',
    permissions: {
      read: true,
      create: true,
      edit: true,
      delete: true,
      view_all: false,
      modify_all: false,
    },
    child_relationships: children,
    fields: [...SYSTEM, ...fields],
  };
}

const ACCOUNT = object(
  'account',
  [
    field('name'),
    field('industry', 'picklist'),
    field('amount', 'decimal'),
    field('owner_id', 'lookup', { references: 'app_user' }),
    field('parent_id', 'lookup', { references: 'account' }),
  ],
  [
    { object: 'contact', field: 'account_id', type: 'lookup' },
    { object: 'invoice', field: 'account_id', type: 'masterdetail' },
    { object: 'invoice', field: 'payer_id', type: 'lookup' },
  ],
);

const BANKING: ListFilter = {
  conditions: [{ field: 'industry', op: 'eq', value: 'Banking' }],
};
const BIG: ListFilter = {
  conditions: [{ field: 'amount', op: 'gte', value: 1000 }],
};

const section = (label: string, fields: string[], visibility: ListFilter | null = null): SectionBlock => ({
  type: 'section',
  label,
  columns: 2,
  visibility,
  fields: fields.map((name) => ({ field: name, visibility: null })),
});
const list = (object: string, fieldName: string, visibility: ListFilter | null = null): RelatedListBlock => ({
  type: 'related_list',
  ...standardList({ object, field: fieldName }),
  visibility,
});
const tab = (id: string, blocks: PageTab['blocks'], visibility: ListFilter | null = null): PageTab => ({
  id,
  label: id.charAt(0).toUpperCase() + id.slice(1),
  visibility,
  blocks,
});
const tabs = (items: PageTab[], byDefault: string | null = null): TabsBlock => ({
  type: 'tabs',
  default: byDefault,
  tabs: items,
});

/**
 * Страница одной строкой: `main: [Main: name] {info*: [Money: amount] | lists: [contact.account_id]}`;
 * `*` — вкладка по умолчанию.
 */
function text(page: RecordPageLayout): string {
  const content = (b: PageBlock): string => {
    if (b.type === 'section') return `[${b.label}: ${b.fields.map((f) => f.field).join(', ')}]`;
    if (b.type === 'related_list') return `[${b.object}.${b.field}]`;
    if (b.type === 'history') return `[History${b.label ? ` ${b.label}` : ''}]`;
    if (b.type === 'timeline') return `[Timeline${b.label ? ` ${b.label}` : ''}]`;
    return `{${b.tabs
      .map((t) => `${t.id}${t.id === b.default ? '*' : ''}: ${t.blocks.map(content).join(' ')}`)
      .join(' | ')}}`;
  };
  return Object.entries(page.regions)
    .map(([region, blocks]) => `${region}: ${(blocks ?? []).map(content).join(' ')}`)
    .join(' / ');
}

/** Страница с шапкой, двумя наборами вкладок и боковой областью. */
const PAGE: RecordPageLayout = {
  template: 'header_main_side',
  regions: {
    header: [section('Key', ['name'])],
    main: [
      tabs(
        [
          tab('info', [section('Main', ['industry', 'owner_id']), section('Money', ['amount'], BIG)]),
          tab('lists', [list('contact', 'account_id')], BANKING),
        ],
        'info',
      ),
      section('More', ['parent_id']),
    ],
    side: [tabs([tab('billing', [list('invoice', 'account_id')]), tab('payers', [list('invoice', 'payer_id')])])],
  },
};

describe('standard page', () => {
  it('is one column with a tab set: Details with the standard sections, Related with every list', () => {
    const page = standardPage(ACCOUNT);
    expect(page.template).toBe('one_column');
    expect(text(page)).toBe(
      'main: {details*: [Details: name, industry, amount, owner_id, parent_id] ' +
        '[System Information: created_by_id, created_date] | ' +
        'related: [contact.account_id] [invoice.account_id] [invoice.payer_id]}',
    );
    const set = page.regions.main?.[0] as TabsBlock;
    expect(set.tabs.map((t) => [t.label, t.visibility])).toEqual([
      ['Details', null],
      ['Related', null],
    ]);
    expect(pageLists(page)[0]).toEqual({
      type: 'related_list',
      ...standardList({ object: 'contact', field: 'account_id' }),
    });
    expect(pageProblem(page)).toBeNull();
  });

  it('has no Related tab when there is nothing to list: a user, an object nobody refers to', () => {
    const user = object('app_user', [field('name')], [{ object: 'account', field: 'owner_id', type: 'lookup' }]);
    expect(text(standardPage(user))).toBe(
      'main: {details*: [Details: name] [System Information: created_by_id, created_date]}',
    );
    expect(text(standardPage(object('note', [field('name')])))).toMatch(/^main: \{details\*: [^|]*\}$/);
  });

  it('shows the conversion fields of a lead on the Details tab only once it is converted', () => {
    const lead = object('lead', [field('name'), field('is_converted', 'checkbox', { read_only: true })]);
    const sections = (record: Record<string, unknown>) =>
      shownPage(standardPage(lead), lead, record, { userId: null })
        .flatMap((r) => r.blocks)
        .flatMap((b) => (b.type === 'tabs' ? b.tabs.flatMap((t) => t.blocks) : [b]))
        .map((b) => (b.type === 'section' ? b.section.label : ''));
    expect(sections({ is_converted: false })).toEqual(['Details', 'System Information']);
    expect(sections({ is_converted: true })).toEqual(['Details', 'Conversion', 'System Information']);
  });
});

describe('walking a page', () => {
  it('goes header, main, side; tab by tab inside a set', () => {
    expect(pageSections(PAGE).map((s) => s.label)).toEqual(['Key', 'Main', 'Money', 'More']);
    expect(pageLists(PAGE).map((l) => `${l.object}.${l.field}`)).toEqual([
      'contact.account_id',
      'invoice.account_id',
      'invoice.payer_id',
    ]);
    // Порядок ключей в объекте областей обходу не важен.
    const shuffled = {
      ...PAGE,
      regions: {
        side: PAGE.regions.side,
        main: PAGE.regions.main,
        header: PAGE.regions.header,
      },
    };
    expect(pageSections(shuffled).map((s) => s.label)).toEqual(['Key', 'Main', 'Money', 'More']);
  });

  it('edits fields across all sections of the page, wherever they stand', () => {
    const moved = editSections(PAGE, (l) => placeField(l, 'amount', 0));
    expect(text(moved)).toContain('header: [Key: name, amount]');
    expect(text(moved)).toContain('info*: [Main: industry, owner_id] [Money: ]');
    const reordered = editSections(PAGE, (l) => moveField(l, 'owner_id', -1));
    expect(text(reordered)).toContain('[Main: owner_id, industry]');
    const conditional = editSections(PAGE, (l) => setFieldVisibility(l, 'parent_id', BANKING));
    expect(pageSections(conditional)[3]?.fields[0]?.visibility).toEqual(BANKING);
    // Ничего не изменилось — та же страница.
    expect(editSections(PAGE, (l) => moveField(l, 'gone', 1))).toBe(PAGE);
  });

  it('drops fields and lists the object no longer has, and tabs left empty by that', () => {
    const known = object(
      'account',
      ACCOUNT.fields.filter((f) => f.name !== 'parent_id'),
      [
        { object: 'contact', field: 'account_id', type: 'lookup' },
        { object: 'invoice', field: 'payer_id', type: 'lookup' },
      ],
    );
    const page: RecordPageLayout = {
      ...PAGE,
      regions: {
        ...PAGE.regions,
        side: [
          tabs(
            [tab('billing', [list('invoice', 'account_id')]), tab('payers', [list('invoice', 'payer_id')])],
            'billing',
          ),
        ],
      },
    };
    const next = withoutUnknown(page, known);
    expect(text(next)).toBe(
      'header: [Key: name] / main: {info*: [Main: industry, owner_id] [Money: amount] | lists: [contact.account_id]} [More: ] / ' +
        'side: {payers: [invoice.payer_id]}',
    );
    expect((next.regions.side?.[0] as TabsBlock).default).toBeNull();
    // Набор, оставшийся без вкладок, уходит целиком.
    const none = object('account', ACCOUNT.fields, [{ object: 'contact', field: 'account_id', type: 'lookup' }]);
    expect(text(withoutUnknown(PAGE, none))).toMatch(/ \/ side: $/);
  });
});

describe('the activity timeline on a page', () => {
  const timeline = (label: string | null = null): PageBlock => ({ type: 'timeline', label, rollup: null, visibility: null });
  const children = [...ACCOUNT.child_relationships, { object: 'task', field: 'account_id', type: 'lookup' as const }];
  const active = { ...ACCOUNT, activities: ['event', 'task'], child_relationships: children };

  it('has its own tab on the standard page, and its activities are not listed again', () => {
    expect(text(standardPage(active))).toMatch(
      /\| activity: \[Timeline\] \| related: \[contact\.account_id\] \[invoice\.account_id\] \[invoice\.payer_id\]\}$/,
    );
    expect(pageProblem(standardPage(active))).toBeNull();
    expect((standardPage(active).regions.main?.[0] as TabsBlock).default).toBe('details');
  });

  it('is not there without activities to show or on an object that has no such tab', () => {
    expect(text(standardPage({ ...active, activities: [] }))).toMatch(/\[task\.account_id\]\}$/);
    expect(pageTimelines(standardPage({ ...active, activities: [] }))).toEqual([]);
    expect(text(standardPage({ ...active, name: 'invoice' }))).toMatch(/\[task\.account_id\]\}$/);
  });

  it('is placed once, keeps its title short and is stored without editor leftovers', () => {
    const page = (blocks: PageBlock[]): RecordPageLayout => ({ template: 'one_column', regions: { main: blocks } });
    expect(canAddTimeline(page([section('Main', ['name'])]))).toBe(true);
    expect(canAddTimeline(page([timeline()]))).toBe(false);
    expect(pageProblem(page([timeline(), timeline()]))).toBe('The activity timeline is on the form twice');
    expect(pageProblem(page([timeline('x'.repeat(81))]))).toMatch(/at most 80/);
    const edited = { ...timeline('  '), key: 7, visibility: { conditions: [] } } as unknown as PageBlock;
    expect(savedPage(page([edited])).regions.main).toEqual([timeline()]);
    expect(withoutUnknown(page([timeline()]), { ...ACCOUNT, activities: [] }).regions.main).toHaveLength(1);
  });

  it('is shown on the card by its conditions, and never while editing', () => {
    const block = { ...timeline(), visibility: BANKING } as PageBlock;
    const page: RecordPageLayout = { template: 'one_column', regions: { main: [block] } };
    const count = (industry: string, lists: boolean) => shownPage(page, ACCOUNT, { industry }, { userId: null }, { lists }).length;
    expect([count('Banking', true), count('Retail', true), count('Banking', false)]).toEqual([1, 0, 0]);
  });
});

describe('what a record page shows', () => {
  const context = { userId: null };
  const describeBlock = (b: ShownBlock): string => {
    if (b.type === 'section') return `${b.section.index} ${b.section.label}`;
    if (b.type === 'related_list') return `${b.list.object}.${b.list.field}`;
    if (b.type === 'history') return 'History';
    if (b.type === 'timeline') return 'Timeline';
    return `#${b.index} {${b.tabs.map((t) => `${t.id}: ${t.blocks.map(describeBlock).join(', ')}`).join(' | ')}}`;
  };
  const shown = (page: RecordPageLayout, record: Record<string, unknown>, options = {}) =>
    shownPage(page, ACCOUNT, record, context, options)
      .map((r) => `${r.region}: ${r.blocks.map(describeBlock).join(', ')}`)
      .join(' / ');

  it('shows tabs whose conditions are met, and keeps section numbers', () => {
    expect(shown(PAGE, { industry: 'Retail', amount: 5, name: 'A', parent_id: 'x' })).toBe(
      'header: 0 Key / main: #0 {info: 1 Main}, 3 More / side: #1 {billing: invoice.account_id | payers: invoice.payer_id}',
    );
    expect(shown(PAGE, { industry: 'Banking', amount: 5000 })).toBe(
      'header: 0 Key / main: #0 {info: 1 Main, 2 Money | lists: contact.account_id}, 3 More / ' +
        'side: #1 {billing: invoice.account_id | payers: invoice.payer_id}',
    );
  });

  it('keeps a visible tab with nothing to show, drops a set with no visible tab and an empty region', () => {
    const page: RecordPageLayout = {
      template: 'main_side',
      regions: {
        main: [tabs([tab('only', [list('contact', 'account_id')], BANKING)]), section('Main', ['name'])],
        side: [tabs([tab('money', [section('Money', ['amount'], BIG)])])],
      },
    };
    expect(shown(page, { industry: 'Retail', name: 'A', amount: 1 })).toBe('main: 0 Main / side: #1 {money: }');
    expect(shown(page, { industry: 'Banking', name: 'A', amount: 1 })).toBe(
      'main: #0 {only: contact.account_id}, 0 Main / side: #1 {money: }',
    );
  });

  it('shows lists when the record meets their conditions, and none while editing', () => {
    const page: RecordPageLayout = {
      template: 'one_column',
      regions: {
        main: [list('contact', 'account_id', BANKING), list('invoice', 'payer_id'), section('Main', ['name'])],
      },
    };
    expect(shown(page, { industry: 'Banking', name: 'A' })).toBe('main: contact.account_id, invoice.payer_id, 0 Main');
    expect(shown(page, { industry: 'Retail', name: 'A' })).toBe('main: invoice.payer_id, 0 Main');
    expect(shown(page, { industry: 'Banking', name: 'A' }, { lists: false })).toBe('main: 0 Main');
  });

  it('does not give tabs with nothing to show while lists are not shown', () => {
    const page: RecordPageLayout = {
      template: 'one_column',
      regions: {
        main: [
          tabs([tab('details', [section('Main', ['name'])]), tab('related', [list('contact', 'account_id')])]),
          tabs([tab('lists', [list('invoice', 'payer_id')])]),
        ],
      },
    };
    expect(shown(page, { name: 'A' })).toBe(
      'main: #0 {details: 0 Main | related: contact.account_id}, #1 {lists: invoice.payer_id}',
    );
    expect(shown(page, { name: 'A' }, { lists: false })).toBe('main: #0 {details: 0 Main}');
  });

  it('shows only the fields it is given and only the regions of the template', () => {
    const editable = ACCOUNT.fields.filter((f) => f.name !== 'name');
    expect(shown(PAGE, { industry: 'Retail' }, { fields: editable })).toBe(
      'main: #0 {info: 1 Main}, 3 More / side: #1 {billing: invoice.account_id | payers: invoice.payer_id}',
    );
    expect(shown({ ...PAGE, template: 'one_column' }, { industry: 'Retail' })).toBe('main: #0 {info: 1 Main}, 3 More');
  });
});

describe('the open tab', () => {
  const set = tabs([tab('a', []), tab('b', []), tab('c', [])], 'b');
  const hidden = (ids: string[]) => (t: { id: string }) => !ids.includes(t.id);

  it('is the one in the address if it is visible', () => {
    expect(activeTab(set, ['c'])).toBe('c');
    expect(activeTab(set, ['other', 'a'])).toBe('a');
    expect(activeTab(set, ['c'], hidden(['c']))).toBe('b');
  });

  it('is otherwise the default one if it is visible, otherwise the first visible one', () => {
    expect(activeTab(set, [])).toBe('b');
    expect(activeTab(set, ['gone'], hidden(['b']))).toBe('a');
    expect(activeTab(set, [], hidden(['a', 'b']))).toBe('c');
    expect(activeTab({ ...set, default: null }, [])).toBe('a');
    expect(activeTab({ ...set, default: 'gone' }, [])).toBe('a');
    expect(activeTab(set, ['a'], hidden(['a', 'b', 'c']))).toBeNull();
  });

  it('is read from and written to the address, one id per set', () => {
    expect(parseTabParam(null)).toEqual([]);
    expect(parseTabParam('a, billing,,')).toEqual(['a', 'billing']);
    expect(withTab(['a', 'billing'], set, 'c')).toBe('billing,c');
    expect(withTab([], set, 'a')).toBe('a');
    expect(withTab(['payers'], set, 'b')).toBe('payers,b');
  });

  it('drops the id of a tab hidden by its condition when another one is chosen', () => {
    const page: RecordPageLayout = {
      template: 'one_column',
      regions: {
        main: [tabs([tab('info', [], BANKING), tab('billing', []), tab('other', [])]), tabs([tab('x', [])])],
      },
    };
    // Вкладка billing сейчас скрыта и в показанный набор не входит, но её id стоит в адресе.
    expect(selectedTabParam(page, 0, ['billing', 'x'], 'other')).toBe('x,other');
    expect(selectedTabParam(page, 0, ['info'], 'other')).toBe('other');
    expect(selectedTabParam(page, 5, ['a'], 'b')).toBe('a,b');
  });
});

describe('the tab strip from the keyboard', () => {
  const ids = ['a', 'b', 'c'];

  it('opens the next or the previous tab with the arrows, round the ends', () => {
    expect(tabForKey(ids, 'a', 'ArrowRight')).toBe('b');
    expect(tabForKey(ids, 'c', 'ArrowRight')).toBe('a');
    // Справа налево соседняя вкладка — слева.
    expect([tabForKey(ids, 'a', 'ArrowLeft', true), tabForKey(ids, 'b', 'ArrowRight', true)]).toEqual(['b', 'a']);
    expect(tabForKey(ids, 'b', 'ArrowLeft')).toBe('a');
    expect(tabForKey(ids, 'a', 'ArrowLeft')).toBe('c');
    expect(tabForKey(['a'], 'a', 'ArrowRight')).toBe('a');
  });

  it('opens the first and the last tab with Home and End', () => {
    expect(tabForKey(ids, 'b', 'Home')).toBe('a');
    expect(tabForKey(ids, 'b', 'End')).toBe('c');
  });

  it('leaves other keys alone', () => {
    expect(tabForKey(ids, 'b', 'ArrowDown')).toBeNull();
    expect(tabForKey(ids, 'b', 'Enter')).toBeNull();
    expect(tabForKey(ids, 'b', 'Tab')).toBeNull();
    expect(tabForKey([], 'b', 'Home')).toBeNull();
  });

  it('starts from an end when the focused tab is not among the shown ones', () => {
    expect(tabForKey(ids, 'gone', 'ArrowRight')).toBe('a');
    expect(tabForKey(ids, 'gone', 'ArrowLeft')).toBe('c');
  });
});

describe('tab panels kept on the record page', () => {
  it('adds the tabs open now to the ones opened before', () => {
    const kept = withOpenedTabs(new Set(['a']), ['b', null, 'b']);
    expect([...kept]).toEqual(['a', 'b']);
  });

  it('gives back the same set when nothing new is open', () => {
    const before = new Set(['a', 'b']);
    expect(withOpenedTabs(before, ['b', null])).toBe(before);
    expect(withOpenedTabs(before, [])).toBe(before);
    // Прежний набор не меняется.
    withOpenedTabs(before, ['c']);
    expect([...before]).toEqual(['a', 'b']);
  });
});

describe('tabs with errors', () => {
  it('counts the fields with errors on each tab', () => {
    expect([...tabErrors(PAGE, ['amount', 'industry', 'name'])]).toEqual([['info', 2]]);
    expect([...tabErrors(PAGE, ['parent_id'])]).toEqual([]);
    expect(tabErrors(PAGE, []).size).toBe(0);
  });

  it('counts only the fields the tab shows', () => {
    // Секция Money (номер 2) сейчас спрятана.
    const shownFields = (s: SectionBlock, index: number) => (index === 2 ? [] : s.fields.map((f) => f.field));
    expect([...tabErrors(PAGE, ['amount', 'industry'], shownFields)]).toEqual([['info', 1]]);
    expect([...tabErrors(PAGE, ['amount'], shownFields)]).toEqual([]);
  });
});

describe('tab ids', () => {
  it('come from the label, in lower case with dashes', () => {
    expect(tabId('Details', [])).toBe('details');
    expect(tabId('  Key Info & Stats! ', [])).toBe('key-info-stats');
    expect(tabId('my_tab', [])).toBe('my_tab');
    expect(tabId('Détails', [])).toBe('details');
    expect(tabId('2024 Plan', [])).toBe('2024-plan');
  });

  it('get a number when taken', () => {
    expect(tabId('Details', ['details'])).toBe('details-2');
    expect(tabId('Details', ['details', 'details-2'])).toBe('details-3');
  });

  it('are "tab" when the label has no Latin letters or digits', () => {
    expect(tabId('Детали', [])).toBe('tab');
    expect(tabId('Связи', ['tab'])).toBe('tab-2');
    expect(tabId('  ', ['tab', 'tab-2'])).toBe('tab-3');
  });

  it('fit in 40 characters', () => {
    const long = 'A very long tab label that goes on and on and on';
    expect(tabId(long, [])).toBe('a-very-long-tab-label-that-goes-on-and-o');
    expect(tabId(long, ['a-very-long-tab-label-that-goes-on-and-o'])).toBe('a-very-long-tab-label-that-goes-on-and-2');
    for (const id of [tabId(long, []), tabId('a'.repeat(39) + ' b', ['x'])]) {
      expect(id).toMatch(/^[a-z0-9][a-z0-9_-]{0,39}$/);
    }
  });
});

describe('editing blocks', () => {
  const info = { region: 'main' as const, set: 0, tab: 0 };

  it('inserts, moves and removes blocks of a region or a tab', () => {
    const added = insertBlock(PAGE, { region: 'side' }, section('Notes', []));
    expect(text(added)).toMatch(/side: \{.*\} \[Notes: \]$/);
    expect(text(insertBlock(PAGE, info, list('invoice', 'payer_id'), 0))).toContain(
      'info*: [invoice.payer_id] [Main: industry, owner_id]',
    );
    expect(text(moveBlock(PAGE, info, 1, -1))).toContain('info*: [Money: amount] [Main: industry, owner_id]');
    expect(moveBlock(PAGE, info, 1, 1)).toBe(PAGE);
    expect(moveBlock(PAGE, { region: 'main' }, 0, -1)).toBe(PAGE);
    expect(text(moveBlock(PAGE, { region: 'main' }, 0, 1))).toMatch(
      /^header: \[Key: name\] \/ main: \[More: parent_id\] \{info/,
    );
    expect(text(removeBlock(PAGE, info, 0))).toContain('info*: [Money: amount] |');
    expect(removeBlock(PAGE, info, 5)).toBe(PAGE);
    // Поля убранной секции — снова не на форме.
    expect(pageSections(removeBlock(PAGE, { region: 'header' }, 0)).flatMap((s) => s.fields)).toHaveLength(4);
  });

  it('does not put a tab set inside a tab, nor into a region the template lacks', () => {
    expect(insertBlock(PAGE, info, newTabSet(PAGE))).toBe(PAGE);
    expect(insertBlock({ ...PAGE, template: 'one_column' }, { region: 'side' }, section('X', []))).toEqual({
      ...PAGE,
      template: 'one_column',
    });
    expect(insertBlock(PAGE, { region: 'main', set: 1, tab: 0 }, section('X', []))).toBe(PAGE);
  });

  it('changes a block in place', () => {
    const next = patchBlock(PAGE, { region: 'side', set: 0, tab: 1 }, 0, (b) => ({ ...b, rows: 25 }) as PageBlock);
    expect(pageLists(next)[2]?.rows).toBe(25);
    expect(pageLists(next)[1]).toBe(pageLists(PAGE)[1]);
  });

  it('moves a block to the end of another region or tab', () => {
    expect(text(moveBlockTo(PAGE, { region: 'header' }, 0, info))).toBe(
      'header:  / main: {info*: [Main: industry, owner_id] [Money: amount] [Key: name] | lists: [contact.account_id]} ' +
        '[More: parent_id] / side: {billing: [invoice.account_id] | payers: [invoice.payer_id]}',
    );
    // Из вкладки — в область, где стоит её же набор.
    expect(text(moveBlockTo(PAGE, info, 0, { region: 'main' }))).toContain(
      'main: {info*: [Money: amount] | lists: [contact.account_id]} [More: parent_id] [Main: industry, owner_id]',
    );
    // Из области — во вкладку набора, который стоит в той же области после блока.
    const before: RecordPageLayout = {
      ...PAGE,
      regions: {
        ...PAGE.regions,
        main: [section('Top', []), ...PAGE.regions.main!],
      },
    };
    expect(
      text(
        moveBlockTo(before, { region: 'main' }, 0, {
          region: 'main',
          set: 1,
          tab: 1,
        }),
      ),
    ).toContain(
      'main: {info*: [Main: industry, owner_id] [Money: amount] | lists: [contact.account_id] [Top: ]} [More: parent_id]',
    );
    // Набор вкладок — целиком в другую область, но не во вкладку.
    expect(text(moveBlockTo(PAGE, { region: 'side' }, 0, { region: 'header' }))).toMatch(
      /^header: \[Key: name\] \{billing: .*\} \/ main: .* \/ side: $/,
    );
    expect(moveBlockTo(PAGE, { region: 'side' }, 0, info)).toBe(PAGE);
    expect(moveBlockTo(PAGE, info, 0, info)).toBe(PAGE);
  });

  it('lists the places a block can go', () => {
    expect(pageContainers(PAGE).map((c) => `${containerKey(c.container)} ${c.label}`)).toEqual([
      'header Header',
      'main Main',
      'main/0/0 Main › Info',
      'main/0/1 Main › Lists',
      'side Side',
      'side/0/0 Side › Billing',
      'side/0/1 Side › Payers',
    ]);
    expect(parseContainerKey('side/0/1')).toEqual({
      region: 'side',
      set: 0,
      tab: 1,
    });
    expect(parseContainerKey('main')).toEqual({ region: 'main' });
    expect(parseContainerKey('footer')).toBeNull();
  });
});

describe('editing tabs', () => {
  const at = ['main', 0] as const;

  it('adds an empty tab with a new label and an id not used on the page', () => {
    const page = addTab(PAGE, ...at);
    // `added` — признак редактора «ещё не сохранена»; на сервер он не уходит.
    expect((page.regions.main?.[0] as TabsBlock).tabs[2]).toEqual({
      id: 'new-tab',
      label: 'New Tab',
      visibility: null,
      blocks: [],
      added: true,
    });
    const twice = addTab(page, ...at);
    expect((twice.regions.main?.[0] as TabsBlock).tabs[3]).toMatchObject({
      id: 'new-tab-2',
      label: 'New Tab 2',
    });
    expect(addTab(PAGE, 'main', 1)).toBe(PAGE);
    expect(newTabSet(twice)).toEqual({
      type: 'tabs',
      default: null,
      tabs: [
        {
          id: 'new-tab-3',
          label: 'New Tab',
          visibility: null,
          blocks: [],
          added: true,
        },
      ],
    });
    expect((savedPage(page).regions.main?.[0] as TabsBlock).tabs[2]).not.toHaveProperty('added');
  });

  it('renames a tab: a new one takes its id from the label, a saved one keeps it', () => {
    const renamed = renameTab(PAGE, ...at, 0, 'Billing', new Set());
    const set = renamed.regions.main?.[0] as TabsBlock;
    // billing уже есть в боковой области; вкладка по умолчанию остаётся ею.
    expect(set.tabs[0]).toMatchObject({ id: 'billing-2', label: 'Billing' });
    expect(set.default).toBe('billing-2');
    const kept = renameTab(PAGE, ...at, 0, 'Overview', new Set(['info']));
    expect((kept.regions.main?.[0] as TabsBlock).tabs[0]).toMatchObject({
      id: 'info',
      label: 'Overview',
    });
    // Своё id вкладке не мешает.
    expect((renameTab(PAGE, ...at, 1, 'Lists!', new Set()).regions.main?.[0] as TabsBlock).tabs[1]?.id).toBe('lists');
  });

  it('lets a new tab follow its label after its id passed through the id of a removed saved tab', () => {
    // На действующей странице есть вкладки info и lists; lists убрали, добавили новую.
    const fixed = new Set(['info', 'lists']);
    const added = addTab(removeTab(PAGE, ...at, 1), ...at);
    const typed = (page: RecordPageLayout, label: string) => renameTab(page, ...at, 1, label, fixed);
    const idOf = (page: RecordPageLayout) => (page.regions.main?.[0] as TabsBlock).tabs[1]?.id;
    // Набор подписи проходит через «Lists»: id совпадает с id убранной вкладки…
    const passed = typed(typed(added, 'List'), 'Lists');
    expect(idOf(passed)).toBe('lists');
    // …и дальше всё равно следует за подписью, не задевая id других вкладок.
    expect(idOf(typed(passed, 'Lists 2'))).toBe('lists-2');
    expect(idOf(typed(passed, 'Info'))).toBe('info-2');
    // Сохранённая вкладка свой id по-прежнему держит.
    expect(idOf(renameTab(PAGE, ...at, 1, 'Contacts', fixed))).toBe('lists');
  });

  it('sets the conditions and the default tab, and moves tabs', () => {
    const conditional = setTabVisibility(PAGE, ...at, 0, BANKING);
    expect((conditional.regions.main?.[0] as TabsBlock).tabs[0]?.visibility).toEqual(BANKING);
    expect(text(setDefaultTab(PAGE, ...at, 'lists'))).toContain('{info: [Main');
    expect(text(setDefaultTab(PAGE, ...at, 'lists'))).toContain('lists*:');
    expect((setDefaultTab(PAGE, ...at, null).regions.main?.[0] as TabsBlock).default).toBeNull();
    expect(setDefaultTab(PAGE, ...at, 'billing')).toEqual(PAGE);
    expect(text(moveTab(PAGE, ...at, 0, 1))).toContain('main: {lists: [contact.account_id] | info*:');
    expect(moveTab(PAGE, ...at, 1, 1)).toBe(PAGE);
  });

  it('moves the blocks of a removed tab to the end of the tab before it', () => {
    const next = removeTab(PAGE, 'side', 0, 1);
    expect(text(next)).toMatch(/side: \{billing: \[invoice.account_id\] \[invoice.payer_id\]\}$/);
    const three: RecordPageLayout = {
      template: 'one_column',
      regions: {
        main: [tabs([tab('a', [section('A', [])]), tab('b', [section('B', [])]), tab('c', [section('C', [])])], 'c')],
      },
    };
    expect(text(removeTab(three, 'main', 0, 1))).toBe('main: {a: [A: ] [B: ] | c*: [C: ]}');
  });

  it('moves the blocks of the first tab to the start of the next one, so the page keeps its order', () => {
    const next = removeTab(PAGE, ...at, 0);
    expect(text(next)).toContain(
      'main: {lists: [Main: industry, owner_id] [Money: amount] [contact.account_id]} [More',
    );
    expect(pageSections(next).map((s) => s.label)).toEqual(pageSections(PAGE).map((s) => s.label));
    // Вкладка по умолчанию ушла.
    expect((next.regions.main?.[0] as TabsBlock).default).toBeNull();
  });

  it('puts the blocks of the last tab where the set stood, and drops the set', () => {
    const one: RecordPageLayout = {
      template: 'one_column',
      regions: {
        main: [
          section('Top', []),
          tabs([tab('only', [section('A', []), list('contact', 'account_id')])], 'only'),
          section('End', []),
        ],
      },
    };
    expect(text(removeTab(one, 'main', 1, 0))).toBe('main: [Top: ] [A: ] [contact.account_id] [End: ]');
    const empty: RecordPageLayout = {
      template: 'one_column',
      regions: { main: [tabs([tab('only', [])]), section('End', [])] },
    };
    expect(text(removeTab(empty, 'main', 0, 0))).toBe('main: [End: ]');
    expect(removeTab(one, 'main', 0, 0)).toBe(one);
  });
});

describe('changing the template', () => {
  it('keeps the blocks of regions the new template has', () => {
    const { page, moved } = changeTemplate(PAGE, 'header_two_columns');
    expect(moved).toBe(0);
    expect(page.template).toBe('header_two_columns');
    expect(text(page)).toBe(text(PAGE));
  });

  it('moves the blocks of regions it lacks to the end of main: header first, then side', () => {
    const { page, moved } = changeTemplate(PAGE, 'one_column');
    expect(moved).toBe(2);
    expect(Object.keys(page.regions)).toEqual(['main']);
    expect(text(page)).toBe(
      'main: {info*: [Main: industry, owner_id] [Money: amount] | lists: [contact.account_id]} [More: parent_id] ' +
        '[Key: name] {billing: [invoice.account_id] | payers: [invoice.payer_id]}',
    );
    const side = changeTemplate(PAGE, 'main_side');
    expect(side.moved).toBe(1);
    expect(text(side.page)).toBe(
      'main: {info*: [Main: industry, owner_id] [Money: amount] | lists: [contact.account_id]} [More: parent_id] [Key: name] / ' +
        'side: {billing: [invoice.account_id] | payers: [invoice.payer_id]}',
    );
  });

  it('starts new regions empty', () => {
    const { page, moved } = changeTemplate(standardPage(ACCOUNT), 'header_main_side');
    expect(moved).toBe(0);
    expect(page.regions.header).toEqual([]);
    expect(page.regions.side).toEqual([]);
  });
});

describe('checks before saving', () => {
  const set = (page: RecordPageLayout) => page.regions.main?.[0] as TabsBlock;
  const withSet = (change: Partial<TabsBlock>): RecordPageLayout => ({
    ...PAGE,
    regions: {
      ...PAGE.regions,
      main: [{ ...set(PAGE), ...change }, ...PAGE.regions.main!.slice(1)],
    },
  });
  const withTab0 = (change: Partial<PageTab>) =>
    withSet({
      tabs: [{ ...set(PAGE).tabs[0]!, ...change }, set(PAGE).tabs[1]!],
    });

  it('accepts a good page', () => {
    expect(pageProblem(PAGE)).toBeNull();
  });

  it('needs at least one block, and blocks only in regions of the template', () => {
    expect(pageProblem({ template: 'main_side', regions: { main: [], side: [] } })).toMatch(/at least one block/);
    expect(pageProblem({ ...PAGE, template: 'main_side' })).toBe('The “Main and side” layout has no Header region');
  });

  it('asks for a name for every section and every tab', () => {
    const unnamed = editSections(PAGE, (l) => ({
      sections: l.sections.map((s, i) => (i === 1 ? { ...s, label: '  ' } : s)),
    }));
    expect(pageProblem(unnamed)).toBe('Section 2 needs a name');
    expect(pageProblem(withTab0({ label: ' ' }))).toBe('Tab 1 needs a name');
    expect(pageProblem(withTab0({ label: 'x'.repeat(81) }))).toMatch(/at most 80 characters/);
    expect(pageProblem(withTab0({ label: ` ${'x'.repeat(80)} ` }))).toBeNull();
  });

  it('wants valid, unique tab ids and a default from the set', () => {
    expect(pageProblem(withTab0({ id: 'Info' }))).toBe('Tab “Info”: the id “Info” is not valid');
    expect(pageProblem(withTab0({ id: '-x' }))).toMatch(/not valid/);
    expect(
      pageProblem(
        withSet({
          default: 'billing',
          tabs: [{ ...set(PAGE).tabs[0]!, id: 'billing' }, set(PAGE).tabs[1]!],
        }),
      ),
    ).toBe('Two tabs have the id “billing”');
    expect(pageProblem(withSet({ default: 'billing' }))).toBe('Tab set 1: the default tab “billing” is not in it');
    expect(pageProblem(withSet({ default: null }))).toBeNull();
  });

  it('refuses empty tabs, empty tab sets, too many tabs and tabs inside a tab', () => {
    expect(pageProblem(withTab0({ blocks: [] }))).toBe(
      'Tab “Info” is empty: add a section or a related list to it, or remove it',
    );
    expect(pageProblem(withSet({ tabs: [] }))).toBe('Tab set 1 needs at least one tab');
    const many = Array.from({ length: 21 }, (_, i) => tab(`t${i}`, [section(`S${i}`, [])]));
    expect(pageProblem({ template: 'one_column', regions: { main: [tabs(many)] } })).toBe(
      'Tab set 1 has more than 20 tabs',
    );
    const nested = withTab0({
      blocks: [tabs([tab('inner', [section('X', [])])])] as unknown as PageTab['blocks'],
    });
    expect(pageProblem(nested)).toBe('Tab “Info”: tabs cannot be put inside a tab');
  });

  it('counts sections, lists and tab sets on the whole page', () => {
    const sections = Array.from({ length: 51 }, (_, i) => section(`S${i}`, []));
    expect(pageProblem({ template: 'one_column', regions: { main: sections } })).toBe('A form has at most 50 sections');
    const lists = Array.from({ length: 51 }, (_, i) => list('child', `f${i}`));
    expect(pageProblem({ template: 'one_column', regions: { main: lists } })).toBe(
      'A form has at most 50 related lists',
    );
    const sets = Array.from({ length: 11 }, (_, i) => tabs([tab(`t${i}`, [section(`S${i}`, [])])]));
    expect(pageProblem({ template: 'one_column', regions: { main: sets } })).toBe('A form has at most 10 tab sets');
  });

  it('wants every field and every relationship once on the whole page', () => {
    const twice = insertBlock(PAGE, { region: 'side' }, section('Again', ['amount']));
    expect(pageProblem(twice)).toBe('Field “amount” is on the form twice');
    const listed = insertBlock(PAGE, { region: 'header' }, list('invoice', 'payer_id'));
    expect(pageProblem(listed)).toBe('Related list “invoice.payer_id” is on the form twice');
  });

  it('checks the settings of sections and lists', () => {
    const wide = insertBlock(PAGE, { region: 'side' }, { ...section('Wide', []), columns: 4 });
    expect(pageProblem(wide)).toBe('Section “Wide”: the number of columns must be from 1 to 3');
    const rows = insertBlock(PAGE, { region: 'side' }, { ...list('child', 'x_id'), rows: 51 });
    expect(pageProblem(rows)).toBe('Related list “child.x_id”: the number of rows must be from 1 to 50');
    const titled = insertBlock(PAGE, { region: 'side' }, { ...list('child', 'x_id'), label: 'x'.repeat(81) });
    expect(pageProblem(titled)).toMatch(/the title must have at most 80/);
  });
});

describe('saving and comparing', () => {
  it('saves exactly the regions of the template, tidied up and without what the editor keeps', () => {
    const messy: RecordPageLayout = {
      template: 'main_side',
      regions: {
        main: [
          { ...section('  Main ', ['name']), key: 3 } as SectionBlock,
          tabs([
            {
              ...tab('a', [
                {
                  ...list('contact', 'account_id'),
                  label: '  ',
                  visibility: { conditions: [] },
                },
              ]),
              label: ' A ',
              visibility: { conditions: [] },
            },
          ]),
        ],
      },
    };
    expect(savedPage(messy)).toEqual({
      template: 'main_side',
      regions: {
        main: [section('Main', ['name']), tabs([tab('a', [list('contact', 'account_id')])])],
        side: [],
      },
    });
  });

  it('tells whether anything has changed', () => {
    expect(samePage(PAGE, structuredClone(PAGE))).toBe(true);
    expect(samePage(PAGE, moveTab(PAGE, 'main', 0, 0, 1))).toBe(false);
    expect(samePage(PAGE, setDefaultTab(PAGE, 'main', 0, null))).toBe(false);
    expect(samePage(PAGE, changeTemplate(PAGE, 'header_two_columns').page)).toBe(false);
    expect(samePage(PAGE, renameTab(PAGE, 'main', 0, 0, 'Info ', new Set(['info'])))).toBe(true);
    expect(
      samePage(
        PAGE,
        patchBlock(PAGE, { region: 'header' }, 0, (b) => ({ ...b, columns: 1 }) as PageBlock),
      ),
    ).toBe(false);
    expect(
      samePage(
        PAGE,
        patchBlock(PAGE, { region: 'side', set: 0, tab: 0 }, 0, (b) => ({ ...b, label: ' ' }) as PageBlock),
      ),
    ).toBe(true);
    // База отдаёт ключи условия в другом порядке и называет связку всегда.
    const fromServer = {
      logic: 'and',
      conditions: [{ op: 'eq', value: 'Banking', field: 'industry' }],
    } as ListFilter;
    expect(samePage(PAGE, setTabVisibility(PAGE, 'main', 0, 1, fromServer))).toBe(true);
    // Условий нет — всё равно, пустым списком это записано или никак.
    expect(samePage(setTabVisibility(PAGE, 'main', 0, 0, { conditions: [] }), PAGE)).toBe(true);
    const two: ListFilter = { conditions: [{ field: 'a', op: 'empty' }, { field: 'b', op: 'empty' }] };
    const on = (filter: ListFilter) => setTabVisibility(PAGE, 'main', 0, 0, filter);
    expect(samePage(on(two), on({ conditions: [...two.conditions].reverse() }))).toBe(false);
    expect(samePage(on({ ...two, expression: '1 AND 2' }), on({ ...two, expression: '1 AND NOT 2' }))).toBe(false);
    // Пустая область и её отсутствие — одно и то же.
    expect(
      samePage(
        { template: 'main_side', regions: { main: [section('A', [])] } },
        {
          template: 'main_side',
          regions: { main: [section('A', [])], side: [] },
        },
      ),
    ).toBe(true);
  });

  it('collects the records named in conditions of sections, fields, lists and tabs', () => {
    const fields = [...ACCOUNT.fields, field('account_id', 'lookup', { references: 'account' })];
    const by = (name: string, value: string): ListFilter => ({
      conditions: [{ field: name, op: 'eq', value }],
    });
    let page = setTabVisibility(PAGE, 'side', 0, 1, by('owner_id', '005T'));
    page = editSections(page, (l) => setFieldVisibility(l, 'industry', by('parent_id', '001F')));
    page = patchBlock(
      page,
      { region: 'header' },
      0,
      (b) => ({ ...b, visibility: by('owner_id', '005S') }) as PageBlock,
    );
    page = patchBlock(
      page,
      { region: 'main', set: 0, tab: 1 },
      0,
      (b) =>
        ({
          ...b,
          visibility: {
            conditions: [{ field: 'owner_id', op: 'me' }, ...by('owner_id', '005T').conditions, ...BANKING.conditions],
          },
        }) as PageBlock,
    );
    expect(pageRecordIds(page, fields)).toEqual(['005T', '005S', '001F']);
    expect(pageRecordIds(PAGE, fields)).toEqual([]);
  });
});

describe('the History block', () => {
  const history = (extra: Partial<HistoryBlock> = {}): HistoryBlock => ({
    ...newHistoryBlock(),
    ...extra,
  });
  /** Account, у которого отслеживается телефон. */
  const tracked = (described: ObjectDescribe): ObjectDescribe => ({
    ...described,
    fields: [...described.fields, field('phone', 'text', { track_history: true })],
  });
  const info = { region: 'main' as const, set: 0, tab: 0 };

  it('is not on the standard page while no field of the object tracks history', () => {
    expect(pageHistory(standardPage(ACCOUNT))).toEqual([]);
    expect(pageHistory(standardPage(object('note', [field('name')])))).toEqual([]);
  });

  it('closes the Related tab of the standard page once a field tracks history', () => {
    const page = standardPage(tracked(ACCOUNT));
    expect(text(page)).toMatch(
      /related: \[contact\.account_id\] \[invoice\.account_id\] \[invoice\.payer_id\] \[History\]\}$/,
    );
    expect(pageHistory(page)).toEqual([{ type: 'history', label: null, rows: 10, visibility: null }]);
    expect(pageProblem(page)).toBeNull();
  });

  it('ends Main of the standard page when there is no Related tab', () => {
    const note = tracked(object('note', [field('name')]));
    expect(text(standardPage(note))).toMatch(/^main: \{details\*: [^|]*\} \[History\]$/);
    expect(pageProblem(standardPage(note))).toBeNull();
  });

  it('is offered to add while it is not on the page, even with no field tracked now', () => {
    expect(canAddHistory(PAGE)).toBe(true);
    const placed = insertBlock(PAGE, info, history());
    expect(canAddHistory(placed)).toBe(false);
    expect(canAddHistory(removeBlock(placed, info, 2))).toBe(true);
  });

  it('is inserted, moved and removed like a related list', () => {
    const added = insertBlock(PAGE, info, history(), 1);
    expect(text(added)).toContain('info*: [Main: industry, owner_id] [History] [Money: amount] |');
    expect(text(moveBlock(added, info, 1, 1))).toContain(
      'info*: [Main: industry, owner_id] [Money: amount] [History] |',
    );
    expect(text(moveBlockTo(added, info, 1, { region: 'side' }))).toMatch(/side: \{billing: .*\} \[History\]$/);
    expect(pageHistory(removeBlock(added, info, 1))).toEqual([]);
    const titled = patchBlock(added, info, 1, (b) => ({ ...b, label: 'Changes', rows: 25 }) as PageBlock);
    expect(pageHistory(titled)).toEqual([history({ label: 'Changes', rows: 25 })]);
  });

  it('is dragged by its key into a tab of another region', () => {
    let n = 0;
    const page = withKeys(insertBlock(PAGE, { region: 'header' }, history()), () => (n += 1));
    const key = (page.regions.header?.[1] as { key?: number }).key!;
    const payers = (page.regions.side?.[0] as TabsBlock).tabs[1] as {
      key?: number;
    };
    expect(text(moveBlockByKey(page, key, { tab: payers.key! }, null))).toContain(
      'payers: [invoice.payer_id] [History]}',
    );
  });

  it('stays on a page whose object no longer tracks any field, and keeps its conditions', () => {
    const page = insertBlock(PAGE, { region: 'side' }, history({ visibility: BANKING }));
    expect(pageHistory(withoutUnknown(page, ACCOUNT))).toEqual([history({ visibility: BANKING })]);
  });

  it('is shown when its conditions hold and only when lists are', () => {
    const page: RecordPageLayout = {
      template: 'one_column',
      regions: {
        main: [section('Main', ['name']), history({ visibility: BANKING })],
      },
    };
    const kinds = (record: Record<string, unknown>, options = {}) =>
      shownPage(page, ACCOUNT, record, { userId: null }, options).flatMap((r) => r.blocks.map((b) => b.type));
    expect(kinds({ industry: 'Banking' })).toEqual(['section', 'history']);
    expect(kinds({ industry: 'Retail' })).toEqual(['section']);
    expect(kinds({ industry: 'Banking' }, { lists: false })).toEqual(['section']);
  });

  it('is allowed once a page, counts as a related list and has its settings checked', () => {
    const once = insertBlock(PAGE, { region: 'header' }, history());
    expect(pageProblem(once)).toBeNull();
    expect(pageProblem(insertBlock(once, info, history()))).toBe('The History list is on the form twice');
    const lists = Array.from({ length: 50 }, (_, i) => list('child', `f${i}`));
    expect(pageProblem({ template: 'one_column', regions: { main: lists } })).toBeNull();
    expect(
      pageProblem({
        template: 'one_column',
        regions: { main: [...lists, history()] },
      }),
    ).toBe('A form has at most 50 related lists');
    expect(pageProblem(insertBlock(PAGE, info, history({ rows: 51 })))).toBe(
      'The History list: the number of rows must be from 1 to 50',
    );
    expect(pageProblem(insertBlock(PAGE, info, history({ label: 'x'.repeat(81) })))).toBe(
      'The History list: the title must have at most 80 characters',
    );
  });

  it('is saved tidied up, and its conditions name records to look up', () => {
    const messy: RecordPageLayout = {
      template: 'one_column',
      regions: {
        main: [
          section('Main', ['name']),
          {
            ...history({ label: '  ', visibility: { conditions: [] } }),
            key: 7,
          } as HistoryBlock,
        ],
      },
    };
    expect(savedPage(messy).regions.main?.[1]).toEqual(history());
    expect(savedPage(insertBlock(PAGE, info, history({ label: ' Changes ' }))).regions.main).toContainEqual(
      expect.objectContaining({
        tabs: expect.arrayContaining([
          expect.objectContaining({
            blocks: expect.arrayContaining([history({ label: 'Changes' })]),
          }),
        ]),
      }),
    );
    const owned = insertBlock(
      PAGE,
      info,
      history({
        visibility: {
          conditions: [{ field: 'parent_id', op: 'eq', value: '001000000000001' }],
        },
      }),
    );
    expect(pageRecordIds(owned, ACCOUNT.fields)).toContain('001000000000001');
    expect(
      samePage(
        owned,
        patchBlock(owned, info, 2, (b) => ({ ...b, rows: 5 }) as PageBlock),
      ),
    ).toBe(false);
  });
});
