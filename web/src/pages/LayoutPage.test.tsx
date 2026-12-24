// @vitest-environment jsdom
// Редактор формы записи: общий `PageEditor` вместе со своими для записи списками, историей и условиями.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LayoutInput, ObjectDescribe, RecordPageLayout, SavedLayout } from '../api';
import { testField, testInvoice } from '../test/describe';
import { LayoutPage } from './LayoutPage';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  getLayout: vi.fn(),
  names: vi.fn(),
  replaceLayout: vi.fn(),
  deleteLayout: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const LINE: ObjectDescribe = { ...testInvoice([testField('name', 'text', { label: 'Name' })]), name: 'line', label: 'Line' };
const INVOICE: ObjectDescribe = {
  ...testInvoice([
    testField('code', 'text', { label: 'Code', required: true }),
    testField('stage', 'text', { label: 'Stage' }),
    testField('total', 'decimal', { label: 'Total', read_only: true }),
  ]),
  child_relationships: [{ object: 'line', field: 'invoice_id' }] as ObjectDescribe['child_relationships'],
};
const PAGE: RecordPageLayout = {
  template: 'one_column',
  regions: {
    main: [
      { type: 'section', label: 'Main facts', columns: 1, visibility: null, fields: [{ field: 'code', visibility: null }, { field: 'total', visibility: null }] },
      { type: 'section', label: 'More', columns: 1, visibility: null, fields: [] },
    ],
  },
};
const saved = (page: RecordPageLayout): SavedLayout => ({ page, last_modified_by: 'Ann', last_modified_date: '2026-12-01T10:00:00Z' });

beforeEach(() => {
  mocks.describe.mockImplementation(async (name: string) => (name === 'line' ? LINE : INVOICE));
  mocks.getLayout.mockResolvedValue(saved(PAGE));
  mocks.names.mockResolvedValue({});
  mocks.replaceLayout.mockImplementation(async (_: string, body: LayoutInput) => saved(body.page));
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

async function open() {
  render(<RouterProvider router={createMemoryRouter([{ path: '/setup/:object/form', element: <LayoutPage /> }], { initialEntries: ['/setup/invoice/form'] })} />);
  await screen.findByRole('heading', { name: 'Record form' });
}
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const choose = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const palette = () => within(screen.getByRole('region', { name: 'Not on the form' }));

describe('LayoutPage', () => {
  it('places fields, lists and history, and saves them', async () => {
    await open();
    expect(screen.getByText(/Customized form, last changed .* by Ann/)).toBeTruthy();
    expect(screen.getByText('Read only')).toBeTruthy();
    click('Remove Code from the form');
    expect(palette().getByRole('alert').textContent).toContain('Required and not on the form: Code');
    click('Add Stage to the form');
    choose('Section of Stage', '1');
    expect(palette().getByText(/Related lists not on the form/).textContent).toContain('History');
    choose('Add a related list to Main', 'line.invoice_id');
    choose('Add a related list to Main', 'history');
    choose('Title of related list History', 'Changes');
    expect(palette().getByText(/Every related list is on the form/)).toBeTruthy();
    click('Save');
    await screen.findByText('The form is saved.');
    expect(mocks.replaceLayout).toHaveBeenCalledWith('invoice', {
      page: {
        template: 'one_column',
        regions: {
          main: [
            { type: 'section', label: 'Main facts', columns: 1, visibility: null, fields: [{ field: 'total', visibility: null }] },
            { type: 'section', label: 'More', columns: 1, visibility: null, fields: [{ field: 'stage', visibility: null }] },
            expect.objectContaining({ type: 'related_list', object: 'line', field: 'invoice_id' }),
            expect.objectContaining({ type: 'history', label: 'Changes' }),
          ],
        },
      },
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
  });

  it('keeps conditions, tabs and the standard form', async () => {
    await open();
    click('Visibility of Code: Always shown');
    expect(screen.getByRole('button', { name: 'Visibility of Code: Always shown' }).getAttribute('aria-expanded')).toBe('true');
    click('Add a tab set to Main');
    expect(screen.getByText(/Cannot be saved yet: Tab “New Tab” is empty: add a section or a related list to it/)).toBeTruthy();
    expect(screen.getByText('Opens on the first tab the record shows.')).toBeTruthy();
    click('Discard changes');
    expect(screen.queryByText(/Cannot be saved yet/)).toBeNull();
    click('Reset to standard…');
    click('Reset to standard');
    await screen.findByText('The object uses the standard form again.');
    expect(mocks.deleteLayout).toHaveBeenCalledWith('invoice');
    await waitFor(() => expect(screen.getByRole('group', { name: 'Tab Details' })).toBeTruthy());
  });
});
