// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import type { WaitingApproval } from '../api';
import { Approvals } from './Approvals';

const mocks = vi.hoisted(() => ({ waitingApprovals: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const WAITING: WaitingApproval = {
  request: 'P1', object: 'quote', object_label: 'Quote', record_id: 'Q1', record_name: 'Q-0001', process: 'Big discounts', level: 1, level_label: 'Director',
  submitted_by: { id: 'U1', name: 'Ann Lee' }, submitted_date: '2026-12-01T10:00:00Z', comment: 'Please hurry',
};
const open = () => render(<MemoryRouter><Approvals /></MemoryRouter>);
const cells = () => [...document.querySelectorAll('tbody tr')].map((row) => [...row.children].map((cell) => cell.textContent));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('leads to the records that wait for a decision', async () => {
  mocks.waitingApprovals.mockResolvedValue([WAITING, { ...WAITING, request: 'P2', record_id: 'Q2', record_name: 'Q-0002', submitted_by: null, comment: null }]);
  open();
  expect((await screen.findByRole('link', { name: 'Q-0001' })).getAttribute('href')).toBe('/o/quote/Q1');
  const rows = cells();
  expect(rows[0]!.filter((_, n) => n !== 4)).toEqual(['Q-0001', 'Quote', 'DirectorBig discounts', 'Ann Lee', 'Please hurry']);
  expect(rows[0]![4]).toContain('2026');
  expect(rows[1]![3]).toBe('deleted user');
});

it('says that nothing is waiting only when the server said so', async () => {
  mocks.waitingApprovals.mockResolvedValue([]);
  open();
  expect(screen.queryByText('Nothing is waiting for your decision.')).toBeNull();
  await screen.findByText('Nothing is waiting for your decision.');
  cleanup();
  mocks.waitingApprovals.mockRejectedValue(new Error('no network'));
  open();
  expect((await screen.findByRole('alert')).textContent).toContain('no network');
  expect(screen.queryByText('Nothing is waiting for your decision.')).toBeNull();
  expect(screen.queryByText('Loading…')).toBeNull();
});
