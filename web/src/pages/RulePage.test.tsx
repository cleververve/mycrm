// @vitest-environment jsdom
// Правило проверки с недописанным условием сохранилось бы без него и отказывало бы чаще, чем задумано.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { ApiError, type ValidationRule, type ValidationRuleInput } from '../api';
import { testField, testInvoice } from '../test/describe';
import { closingWarns } from '../test/dom';
import { RulePage } from './RulePage';

const mocks = vi.hoisted(() => ({ describe: vi.fn(), listRules: vi.fn(), names: vi.fn(), createRule: vi.fn(), replaceRule: vi.fn(), deleteRule: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const OBJECTS: never[] = [];
vi.mock('../App', () => ({ useObjects: () => ({ objects: OBJECTS, me: null, reload: () => {} }) }));

const RULE = {
  id: 'V1', label: 'Closed', active: true, description: 'Why', message: 'No', error_field: null,
  condition: { conditions: [{ field: 'stage', op: 'eq', value: 'Won' }] },
} as unknown as ValidationRule;

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const open = (id: string) => {
  mocks.describe.mockResolvedValue(testInvoice([testField('stage', 'text', { label: 'Stage' }), testField('code', 'text', { label: 'Code' })]));
  mocks.listRules.mockResolvedValue([RULE]);
  mocks.names.mockResolvedValue({});
  const router = createMemoryRouter(
    [{ path: '/setup/:object/rules/:id', element: <RulePage /> }, { path: '/setup/:object', element: <p>The object</p> }],
    { initialEntries: [`/setup/invoice/rules/${id}`] },
  );
  render(<RouterProvider router={router} />);
  return router;
};

it('is not saved while a condition has no value', async () => {
  mocks.replaceRule.mockImplementation(async (_o: string, _id: string, body: ValidationRuleInput) => ({ ...RULE, ...body }));
  open('V1');
  fireEvent.click(await screen.findByRole('button', { name: 'Add condition' }));
  expect(closingWarns()).toBe(false);
  const second = within(screen.getByRole('group', { name: 'Condition 2' }));
  fireEvent.change(second.getByLabelText('Field'), { target: { value: 'code' } });
  expect(closingWarns()).toBe(true);
  click('Save');
  await screen.findByText('Condition 2 has no usable value: finish it or remove it.');
  expect(mocks.replaceRule).not.toHaveBeenCalled();
  fireEvent.change(second.getByLabelText('Value'), { target: { value: 'A1' } });
  click('Save');
  await waitFor(() => expect(mocks.replaceRule).toHaveBeenCalledOnce());
  expect(mocks.replaceRule.mock.calls[0]![2].condition.conditions).toHaveLength(2);
});

it('a new rule is created once, and its page becomes the page of the rule', async () => {
  let answer: (made: ValidationRule) => void = () => {};
  mocks.createRule.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  const router = open('new');
  fireEvent.change(await screen.findByLabelText('Name'), { target: { value: ' Won ' } });
  type('Error message', 'It is won');
  fireEvent.change(screen.getByLabelText('Show the message'), { target: { value: 'code' } });
  click('Save');
  const busy = screen.getByRole<HTMLButtonElement>('button', { name: 'Saving…' });
  expect(busy.disabled).toBe(true);
  fireEvent.click(busy);
  answer({ ...RULE, id: 'V2', label: 'Won' });
  await screen.findByRole('heading', { name: 'Won' });
  expect(router.state.location.pathname).toBe('/setup/invoice/rules/V2');
  expect(mocks.createRule).toHaveBeenCalledOnce();
  expect(mocks.createRule.mock.calls[0]).toEqual(['invoice', expect.objectContaining({ label: 'Won', message: 'It is won', error_field: 'code' })]);
  expect(closingWarns()).toBe(false);
});

it('a refusal points at its field and keeps the rule unsaved', async () => {
  mocks.replaceRule.mockRejectedValue(new ApiError(400, 'validation_failed', 'Enter the message', 'message'));
  open('V1');
  fireEvent.change(await screen.findByLabelText('Error message'), { target: { value: ' ' } });
  click('Save');
  expect((await screen.findByRole('alert')).textContent).toContain('Enter the message');
  expect(screen.getByLabelText('Error message').getAttribute('aria-invalid')).toBe('true');
  expect(closingWarns()).toBe(true);
});

it('is deleted only after a question', async () => {
  mocks.deleteRule.mockResolvedValue(undefined);
  open('V1');
  fireEvent.click(await screen.findByRole('button', { name: 'Delete…' }));
  click('Cancel');
  expect(mocks.deleteRule).not.toHaveBeenCalled();
  click('Delete…');
  click('Delete');
  await screen.findByText('The object');
  expect(mocks.deleteRule.mock.calls).toEqual([['invoice', 'V1']]);
});
