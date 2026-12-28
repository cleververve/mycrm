// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { ApiError, type Trigger, type TriggerInput } from '../api';
import { testField, testInvoice } from '../test/describe';
import { closingWarns } from '../test/dom';
import TriggerPage from './TriggerPage';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(), listTriggers: vi.fn(), createTrigger: vi.fn(), replaceTrigger: vi.fn(), deleteTrigger: vi.fn(), testTrigger: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const OBJECTS: never[] = [];
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: null }) }));
// Набрать в настоящем редакторе jsdom не даёт: здесь — его договор со страницей.
vi.mock('../components/CodeEditor', () => ({
  CodeEditor: ({ initial, error, onChange, onSave }: { initial: string; error: { line: number; message: string } | null; onChange: (source: string) => void; onSave: () => void }) => (
    <>
      <textarea aria-label="Code" defaultValue={initial} onChange={(e) => onChange(e.target.value)} onKeyDown={(e) => e.key === 's' && e.ctrlKey && onSave()} />
      {error && <p data-testid="code-error">{`${error.line}: ${error.message}`}</p>}
    </>
  ),
}));

const TRIGGER: Trigger = {
  id: 'T1', label: 'Phone', active: true, timing: 'before', events: ['insert', 'update'], scope: 'record', order: 5, source: 'record.code = 1;', last_modified_by: null, last_modified_date: '2026-12-01T10:00:00Z',
};
const open = async (id: string) => {
  mocks.describe.mockResolvedValue(testInvoice([testField('code', 'text', { label: 'Code of invoice' })]));
  mocks.listTriggers.mockResolvedValue([TRIGGER]);
  const router = createMemoryRouter(
    [{ path: '/setup/:object/triggers/:id', element: <TriggerPage /> }, { path: '/setup/:object', element: <p>The object</p> }],
    { initialEntries: [`/setup/invoice/triggers/${id}`] },
  );
  render(<RouterProvider router={router} />);
  await screen.findByLabelText('Code');
  return router;
};
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const click = (name: string) => fireEvent.click(button(name));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const code = () => screen.getByLabelText<HTMLTextAreaElement>('Code').value;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('a new trigger is created once, and its page becomes the page of the trigger', async () => {
  let answer: (made: Trigger) => void = () => {};
  mocks.createTrigger.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  const router = await open('new');
  expect([button('Save').disabled, closingWarns()]).toEqual([true, false]);
  type('Name', ' Totals ');
  type('Code', 'record.code = 2;');
  expect(closingWarns()).toBe(true);
  click('Save');
  expect(button('Saving…').disabled).toBe(true);
  // Ctrl+S в редакторе заблокированная кнопка не останавливает.
  fireEvent.keyDown(screen.getByLabelText('Code'), { key: 's', ctrlKey: true });
  answer({ ...TRIGGER, id: 'T2', label: 'Totals', order: 0, source: 'record.code = 2;' });
  await screen.findByRole('heading', { name: 'Totals' });
  expect(router.state.location.pathname).toBe('/setup/invoice/triggers/T2');
  const body: TriggerInput = { label: 'Totals', active: true, timing: 'before', events: ['insert', 'update'], scope: 'record', order: 0, source: 'record.code = 2;' };
  expect(mocks.createTrigger.mock.calls).toEqual([['invoice', body]]);
  expect([button('Save').disabled, closingWarns()]).toEqual([true, false]);
});

it('code that is refused stays, with the error at its line until it is changed', async () => {
  mocks.replaceTrigger.mockRejectedValue(new ApiError(400, 'invalid_script', 'Unexpected token', 'source', [], 3));
  await open('T1');
  type('Code', 'record.code = ;');
  click('Save');
  expect((await screen.findByRole('alert')).textContent).toContain('Unexpected token');
  expect(screen.getByTestId('code-error').textContent).toBe('3: Unexpected token');
  expect([code(), closingWarns()]).toEqual(['record.code = ;', true]);
  type('Code', 'record.code = 3;');
  expect(screen.queryByTestId('code-error')).toBeNull();
});

it('another kind of a new trigger brings its own sample, but never over written code', async () => {
  await open('new');
  type('Runs', 'batch');
  expect(code()).toContain('records.forEach');
  type('Code', 'mine();');
  type('Runs', 'record');
  expect(code()).toBe('mine();');
});

it('an event that is only there after the save is not kept before it', async () => {
  await open('T1');
  type('When', 'after');
  fireEvent.click(screen.getByLabelText('Undelete'));
  expect(screen.getByLabelText<HTMLInputElement>('Undelete').checked).toBe(true);
  type('When', 'before');
  const undelete = screen.getByLabelText<HTMLInputElement>('Undelete');
  expect([undelete.checked, undelete.disabled]).toEqual([false, true]);
});

it('is deleted only after a question', async () => {
  mocks.deleteTrigger.mockResolvedValue(undefined);
  await open('T1');
  click('Delete…');
  click('Cancel');
  expect(mocks.deleteTrigger).not.toHaveBeenCalled();
  click('Delete…');
  click('Delete');
  await screen.findByText('The object');
  expect(mocks.deleteTrigger.mock.calls).toEqual([['invoice', 'T1']]);
});

it('tries the code that is on the page and shows what it did', async () => {
  mocks.testTrigger.mockResolvedValue({
    error: { message: 'Too short', line: 2, field: 'code' }, log: [{ trigger: 'Phone', text: 'hello' }], changes: [{ field: 'code', from: null, to: 'A1' }],
  });
  await open('T1');
  type('Code', 'record.code = 4;');
  type('Changes, JSON', '{ "code": "A" }');
  click('Run test');
  const result = within((await screen.findByText(/Line 2: Too short/)).closest<HTMLElement>('.test-result')!);
  expect(mocks.testTrigger.mock.calls[0]).toEqual(['invoice', { id: 'T1', timing: 'before', event: 'update', scope: 'record', source: 'record.code = 4;', record_id: undefined, values: { code: 'A' } }]);
  expect(result.getByText(/Too short/).textContent).toBe('Line 2: Too short (Code of invoice)');
  expect(result.getByRole('row', { name: /Code of invoice .*A1/ })).toBeTruthy();
  expect(result.getByLabelText('Log').textContent).toBe('Phone: hello');
  expect(screen.getByTestId('code-error').textContent).toBe('2: Too short');
  expect(mocks.replaceTrigger).not.toHaveBeenCalled();
});

it('a test that did not run says why', async () => {
  mocks.testTrigger.mockRejectedValue(new Error('no network'));
  await open('T1');
  click('Run test');
  expect((await screen.findByRole('alert')).textContent).toContain('no network');
  expect(button('Run test').disabled).toBe(false);
});
