// @vitest-environment jsdom
// Правило проверки с недописанным условием сохранилось бы без него и отказывало бы чаще, чем задумано.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import type { ValidationRule, ValidationRuleInput } from '../api';
import { testField, testInvoice } from '../test/describe';
import { closingWarns } from '../test/dom';
import { RulePage } from './RulePage';

const mocks = vi.hoisted(() => ({ describe: vi.fn(), listRules: vi.fn(), names: vi.fn(), replaceRule: vi.fn() }));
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

it('is not saved while a condition has no value', async () => {
  mocks.describe.mockResolvedValue(testInvoice([testField('stage', 'text', { label: 'Stage' }), testField('code', 'text', { label: 'Code' })]));
  mocks.listRules.mockResolvedValue([RULE]);
  mocks.names.mockResolvedValue({});
  mocks.replaceRule.mockImplementation(async (_o: string, _id: string, body: ValidationRuleInput) => ({ ...RULE, ...body }));
  render(<RouterProvider router={createMemoryRouter([{ path: '/setup/:object/rules/:id', element: <RulePage /> }], { initialEntries: ['/setup/invoice/rules/V1'] })} />);
  const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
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
