// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type ApprovalRequest, type RecordApproval as Approval, type RecordData } from '../api';
import { ApprovalsChanged } from '../lib/approvals';
import { RecordApproval } from './RecordApproval';

const mocks = vi.hoisted(() => ({
  recordApproval: vi.fn(),
  submitForApproval: vi.fn(),
  decideApproval: vi.fn(),
  recallApproval: vi.fn(),
  reassignApproval: vi.fn(),
  listRecords: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const request = (extra: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  id: 'Q1',
  process: 'Discount',
  status: 'pending',
  submitted_by: { id: 'U1', name: 'Ann' },
  submitted_date: '2026-12-01T10:00:00Z',
  comment: 'Big client',
  finished_by: null,
  finished_date: null,
  finish_comment: null,
  levels: [
    { number: 1, label: 'Head', status: 'approved', everyone: false, approver: { kind: 'user', id: 'U2', name: 'Bob' }, waiting_for: null, decisions: [{ user: { id: 'U2', name: 'Bob' }, approved: true, comment: 'Fine', date: '2026-12-02T10:00:00Z' }] },
    { number: 2, label: 'Board', status: 'pending', everyone: true, approver: { kind: 'group', id: 'G1', name: 'Directors' }, waiting_for: [{ id: 'U3', name: 'Kim' }], decisions: [] },
  ],
  ...extra,
});
const approval = (extra: Partial<Approval> = {}): Approval => ({
  status: 'Pending',
  needed: false,
  can_submit: false,
  can_recall: false,
  can_decide: false,
  can_reassign: false,
  requests: [request()],
  ...extra,
});

const recount = vi.fn();
const onChanged = vi.fn();
const RECORD = { id: 'R1', name: 'Q-1' } as RecordData;
const show = () =>
  render(
    <ApprovalsChanged.Provider value={recount}>
      <RecordApproval object="quote" record={RECORD} onChanged={onChanged} />
    </ApprovalsChanged.Provider>,
  );
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
  onChanged.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('approval of a record', () => {
  it('stays away from a record that needs no approval', async () => {
    mocks.recordApproval.mockResolvedValue(approval({ status: null, requests: [] }));
    show();
    await waitFor(() => expect(mocks.recordApproval).toHaveBeenCalled());
    await Promise.resolve();
    expect(screen.queryByRole('region', { name: 'Approval' })).toBeNull();
  });

  it('submits with a comment', async () => {
    mocks.recordApproval.mockResolvedValue(approval({ status: null, needed: true, can_submit: true, requests: [] }));
    show();
    await screen.findByText('This record needs approval.');
    click('Submit for approval');
    type('Comment for the approvers', ' Please ');
    click('Submit');
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(mocks.submitForApproval).toHaveBeenCalledWith('quote', 'R1', 'Please', true);
    expect(recount).toHaveBeenCalled();
  });

  it('shows who has decided and rejects only with a reason, on the level the user saw', async () => {
    mocks.recordApproval.mockResolvedValue(approval({ can_decide: true }));
    show();
    await screen.findByText(/waiting for Kim/);
    screen.getByText('Everyone in Directors');
    screen.getByText('Fine');
    click('Reject');
    expect((screen.getByRole('button', { name: 'Reject' }) as HTMLButtonElement).disabled).toBe(true);
    type('Why you reject it', 'Too much');
    click('Reject');
    await waitFor(() => expect(mocks.decideApproval).toHaveBeenCalledWith('Q1', { level: 2, approve: false, comment: 'Too much', ask: true }));
  });

  it('says that the request has moved on and reads the record again', async () => {
    mocks.recordApproval.mockResolvedValue(approval({ can_decide: true }));
    mocks.decideApproval.mockRejectedValue(new ApiError(409, 'approval_moved', 'this level has been decided', null));
    show();
    await screen.findByText(/waiting for Kim/);
    click('Approve');
    click('Approve');
    await screen.findByText('this level has been decided');
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    // Форма решения о прежнем уровне закрылась.
    expect(screen.queryByLabelText('Comment')).toBeNull();
  });

  it('offers to submit a record that nobody has to look at', async () => {
    mocks.recordApproval.mockResolvedValue(approval({ status: null, can_submit: true, requests: [] }));
    show();
    await screen.findByText('This record does not need approval now.');
    click('Submit for approval');
    click('Submit');
    await waitFor(() => expect(mocks.submitForApproval).toHaveBeenCalledWith('quote', 'R1', '', true));
  });

  // 409 бывает и о другом: форма закрывается, только если запрос ушёл дальше.
  it.each([400, 409])('keeps the comment when the server refuses it: %i', async (status) => {
    mocks.recordApproval.mockResolvedValue(approval({ can_recall: true }));
    mocks.recallApproval.mockRejectedValue(new ApiError(status, 'validation_failed', 'a rule says no', null));
    show();
    await screen.findByText(/waiting for Kim/);
    click('Recall');
    type('Comment', 'Mistake');
    click('Recall');
    await screen.findByText('a rule says no');
    expect((screen.getByLabelText('Comment') as HTMLTextAreaElement).value).toBe('Mistake');
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('asks before a decision accepts a quote', async () => {
    mocks.recordApproval.mockResolvedValue(approval({ can_decide: true }));
    mocks.decideApproval.mockResolvedValueOnce({ accepts: [{ id: 'R1', effective_date: '2020-01-01', valid_until: '2020-02-01' }] }).mockResolvedValueOnce({ accepts: [{ id: 'R1' }] }).mockResolvedValue({ status: 'Approved' });
    show();
    await screen.findByText(/waiting for Kim/);
    click('Approve');
    click('Approve');
    expect((await screen.findByRole('alert')).textContent).toMatch(/also accepts a quote.*valid until 2\/1\/2020 and has expired.*1\/1\/2020, which is in the past/);
    expect(document.activeElement?.textContent).toBe('Go back');
    expect([onChanged.mock.calls.length, recount.mock.calls.length]).toEqual([0, 0]);
    // Поправили комментарий — вопрос снят и сам не возвращается.
    type('Comment', 'Fine');
    type('Comment', '');
    expect(screen.queryByRole('alert')).toBeNull();
    type('Comment', 'Fine');
    click('Approve');
    await screen.findByRole('alert');
    click('Go back');
    expect([screen.queryByRole('alert'), (document.activeElement as HTMLTextAreaElement).value]).toEqual([null, 'Fine']);
    mocks.decideApproval.mockResolvedValueOnce({ accepts: [{ id: 'R1' }] });
    click('Approve');
    await screen.findByRole('alert');
    click('Approve and accept');
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(mocks.decideApproval.mock.calls.map(([, body]) => [body.comment, body.ask])).toEqual([['', true], ['Fine', true], ['Fine', true], ['Fine', false]]);
  });

  it('tells a withdrawn approval from a rejected one', async () => {
    mocks.recordApproval.mockResolvedValue(
      approval({
        status: null,
        needed: true,
        requests: [request({ status: 'withdrawn', finished_by: { id: 'U1', name: 'Ann' }, finished_date: '2026-12-03T10:00:00Z' }), request({ id: 'Q0', status: 'rejected' })],
      }),
    );
    show();
    await screen.findByText(/Withdrawn because the record was changed by Ann/);
    screen.getByText('Earlier requests (1)');
    screen.getByText('Rejected.');
  });
});
