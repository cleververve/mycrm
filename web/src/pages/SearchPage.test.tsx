// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import type { SearchQuery, SearchResults } from '../api';
import { SearchPage } from './SearchPage';

const mocks = vi.hoisted(() => ({ search: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const record = (n: number) => ({ id: `R${n}`, name: `Acme ${n}`, match: null });
const page = (object: string, label: string, from: number, count: number, total: number): SearchResults => ({
  q: 'acme',
  groups: [{ object, label, total, records: Array.from({ length: count }, (_, n) => record(from + n)) }],
});
const open = (path: string) => {
  const router = createMemoryRouter([{ path: '/search', element: <SearchPage /> }], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
};
const group = async (label: RegExp) => within((await screen.findByRole('heading', { name: label })).closest('section')!);
/** Что спросили: слова, объект и с какой записи. */
const asked = () => (mocks.search.mock.calls as [string, SearchQuery][]).map(([q, query]) => [q, query.object, query.offset]);

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('shows what was found and adds the rest, once', async () => {
  let answer: (found: SearchResults) => void = () => {};
  mocks.search.mockResolvedValueOnce(page('account', 'Account', 1, 20, 21)).mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  open('/search?q=acme');
  const found = await group(/^Account \(21\)$/);
  expect(found.getByRole('link', { name: 'Acme 1' }).getAttribute('href')).toBe('/o/account/R1');
  fireEvent.click(found.getByRole('button', { name: 'Show more' }));
  const busy = found.getByRole<HTMLButtonElement>('button', { name: 'Loading…' });
  expect(busy.disabled).toBe(true);
  fireEvent.click(busy);
  await act(async () => answer(page('account', 'Account', 21, 1, 21)));
  await waitFor(() => expect(found.getAllByRole('link')).toHaveLength(21));
  expect(found.queryByRole('button')).toBeNull();
  expect(asked()).toEqual([['acme', undefined, undefined], ['acme', 'account', 20]]);
});

it('keeps what is shown when the rest is refused, and lets try again', async () => {
  mocks.search
    .mockResolvedValueOnce(page('account', 'Account', 1, 20, 21))
    .mockRejectedValueOnce(new Error('no network'))
    .mockResolvedValueOnce(page('account', 'Account', 21, 1, 21));
  open('/search?q=acme');
  const found = await group(/^Account/);
  fireEvent.click(found.getByRole('button', { name: 'Show more' }));
  expect((await found.findByRole('alert')).textContent).toContain('no network');
  expect(found.getAllByRole('link')).toHaveLength(20);
  fireEvent.click(found.getByRole('button', { name: 'Show more' }));
  await waitFor(() => expect(found.getAllByRole('link')).toHaveLength(21));
  expect(found.queryByRole('alert')).toBeNull();
});

it('says when nothing was found, when too little is typed and when the search failed', async () => {
  mocks.search.mockResolvedValueOnce({ q: 'nobody', groups: [] });
  const router = open('/search?q=nobody');
  await screen.findByText('No records match “nobody”.');
  await act(() => router.navigate('/search?q=a'));
  expect(screen.getByText('Type at least 2 characters in the search box above.')).toBeTruthy();
  expect(mocks.search).toHaveBeenCalledOnce();
  mocks.search.mockRejectedValueOnce(new Error('no network'));
  await act(() => router.navigate('/search?q=acme'));
  expect((await screen.findByRole('alert')).textContent).toContain('no network');
});
