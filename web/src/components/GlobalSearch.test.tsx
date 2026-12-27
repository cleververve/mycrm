// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { GlobalSearch } from './GlobalSearch';

const search = vi.hoisted(() => vi.fn());
vi.mock('../api', () => ({ api: { search } }));

afterEach(cleanup);

it('asks for suggestions from three letters in a row and leaves shorter queries to Enter', async () => {
  search.mockImplementation((q: string) =>
    Promise.resolve({ q, groups: [{ object: 'account', label: 'Accounts', total: 1, records: [{ id: '1', name: 'Acme', match: null }] }] }),
  );
  render(
    <MemoryRouter>
      <GlobalSearch />
    </MemoryRouter>,
  );
  const box = screen.getByRole('combobox');
  const type = (value: string) => fireEvent.change(box, { target: { value } });

  type('ac');
  expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Show all results for “ac”']);
  expect(screen.getByRole('status').textContent).toBe('');
  // Дольше задержки перед запросом: его и потом нет.
  await new Promise((done) => setTimeout(done, 400));
  expect(search).not.toHaveBeenCalled();

  type('acm');
  expect(screen.getByRole('status').textContent).toBe('Searching…');
  await waitFor(() => expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['Acme', 'Show all results for “acm”']));
  expect(search.mock.calls.map(([q]) => q as string)).toEqual(['acm']);
});
