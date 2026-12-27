// @vitest-environment jsdom
// Блок ленты в редакторе формы и страница «View All» (docs/activities.md, MC-42). Сервер подменён на
// уровне `../api`; сама лента — Timeline.test.tsx.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ObjectDescribe, TimelineBlock, TimelineInfo } from '../api';
import { TimelinePage } from '../pages/TimelinePage';
import { testField } from '../test/describe';
import { TimelineEditor } from './TimelineEditor';
import { UnfinishedVisibility } from './VisibilityConditions';

const mocks = vi.hoisted(() => ({ timelineInfo: vi.fn(), describe: vi.fn(), getLayout: vi.fn(), getRecord: vi.fn(), timeline: vi.fn(), names: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
vi.mock('../App', () => ({ useObjects: () => ({ objects: [], me: null, reload: () => {} }) }));

const c = (object: string) => ({ object, field: 'account_id' });
const INFO: TimelineInfo = { kinds: [], rollup: [c('contact'), c('lead'), c('quote')], default_rollup: [c('contact'), c('quote')], filter: null };
const object = (name: string, label: string) => ({ name, label, fields: [], child_relationships: [] }) as unknown as ObjectDescribe;
const ACCOUNT = object('account', 'Accounts');
const BLOCK: TimelineBlock = { type: 'timeline', label: null, rollup: null, visibility: null };

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('TimelineEditor', () => {
  it('chooses whose activities to gather, and goes back to the standard set', async () => {
    mocks.timelineInfo.mockResolvedValue(INFO);
    let block = BLOCK;
    function Editor() {
      const [current, setCurrent] = useState(BLOCK);
      block = current;
      return (
        <TimelineEditor
          block={current}
          describe={ACCOUNT}
          childObjects={new Map([['contact', object('contact', 'Contacts')], ['lead', object('lead', 'Leads')]])}
          fields={[]}
          names={{}}
          onNames={() => {}}
          onChange={(patch) => setCurrent((b) => ({ ...b, ...patch }))}
        />
      );
    }
    render(<Editor />);
    const contacts = await screen.findByLabelText<HTMLInputElement>('Contacts');
    const checked = () => screen.getAllByRole<HTMLInputElement>('checkbox').map((i) => i.checked);
    expect(checked()).toEqual([true, false, true]);
    // Описания объекта нет — связь названа своим именем.
    expect(screen.getByLabelText('quote.account_id')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Use the standard set' })).toBeNull();
    fireEvent.click(contacts);
    expect(block.rollup).toEqual([c('quote')]);
    fireEvent.click(screen.getByLabelText('quote.account_id'));
    expect(block.rollup).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Use the standard set' }));
    expect(block.rollup).toBeNull();
    fireEvent.change(screen.getByLabelText('Title of the activity timeline'), { target: { value: 'Story' } });
    expect(block.label).toBe('Story');
  });
});

it('tells the page about an unfinished visibility condition', async () => {
  mocks.timelineInfo.mockResolvedValue(INFO);
  const report = vi.fn();
  render(
    <UnfinishedVisibility value={{ drafts: {}, report }}>
      <TimelineEditor block={BLOCK} describe={ACCOUNT} childObjects={new Map()} fields={[testField('name', 'text')]} names={{}} onNames={() => {}} onChange={() => {}} />
    </UnfinishedVisibility>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /^Visibility of the timeline/ }));
  fireEvent.change(screen.getByLabelText('Field'), { target: { value: 'name' } });
  expect(report).toHaveBeenLastCalledWith('visibility-timeline', expect.objectContaining({ row: 1 }));
});

describe('TimelinePage', () => {
  it('gathers what the block of the form gathers', async () => {
    const kind = { key: 'task', label: 'Task', icon: 'task', object: 'task', date_field: 'd', end_field: null, done_field: null, done_date_field: null, link_field: null, create: false, defaults: {}, completion: null };
    mocks.timelineInfo.mockResolvedValue({ ...INFO, kinds: [kind] });
    mocks.describe.mockResolvedValue(ACCOUNT);
    mocks.getRecord.mockResolvedValue({ id: 'A1', name: 'Acme' });
    mocks.names.mockResolvedValue({});
    mocks.timeline.mockResolvedValue({ rows: [], next: null });
    const tabs = { type: 'tabs', default: null, tabs: [{ id: 'a', label: 'A', visibility: null, blocks: [{ ...BLOCK, label: 'Story', rollup: [c('lead')] }] }] };
    mocks.getLayout.mockResolvedValue({ page: { template: 'one_column', regions: { main: [tabs] } } });
    render(<RouterProvider router={createMemoryRouter([{ path: '/o/:object/:id/timeline', element: <TimelinePage /> }], { initialEntries: ['/o/account/A1/timeline'] })} />);
    expect(await screen.findByRole('heading', { name: 'Story' })).toBeTruthy();
    await waitFor(() => expect(mocks.timeline).toHaveBeenCalledTimes(2));
    expect(mocks.timeline.mock.calls[0]?.[2]).toMatchObject({ rollup: [c('lead')], limit: 50 });
    expect(screen.queryByRole('link', { name: 'View All' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Acme' }).getAttribute('href')).toBe('/o/account/A1');
  });
});
