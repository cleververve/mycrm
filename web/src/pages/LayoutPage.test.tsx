// @vitest-environment jsdom
// Редактор формы записи: общий `PageEditor` вместе со своими для записи списками, историей и условиями.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LayoutInput, ObjectDescribe, RecordPageLayout, SavedLayout } from '../api';
import { testField, testInvoice } from '../test/describe';
import { addFrom } from '../test/dom';
import { LayoutPage } from './LayoutPage';

const mocks = vi.hoisted(() => ({
  describe: vi.fn(),
  getLayout: vi.fn(),
  names: vi.fn(),
  replaceLayout: vi.fn(),
  deleteLayout: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const LINE: ObjectDescribe = { ...testInvoice([testField('name', 'text', { label: 'Name' }), testField('total', 'decimal', { label: 'Total' })]), name: 'line', label: 'Line' };
const INVOICE: ObjectDescribe = {
  ...testInvoice([
    testField('id', 'id', { label: 'Record id', system: true, read_only: true }),
    testField('notes', 'textarea', { label: 'Notes' }),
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
  const router = createMemoryRouter(
    [
      { path: '/setup/:object/form', element: <LayoutPage /> },
      { path: '/', element: <p>Elsewhere</p> },
    ],
    { initialEntries: ['/setup/invoice/form'] },
  );
  render(<RouterProvider router={router} />);
  await screen.findByRole('heading', { name: 'Record form' });
  return router;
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
    expect(palette().queryByText('+ Record id')).toBeNull();
    click('Add Notes to the form');
    expect(document.querySelector('[data-drag-field=notes]')!.className).toContain('wide');
    click('Remove Notes from the form');
    click('Add Stage to the form');
    choose('Section of Stage', '1');
    expect(palette().getByText(/Related lists not on the form/).textContent).toContain('History');
    addFrom(screen.getByLabelText('Add a related list to Main', { selector: 'select' }), 'line.invoice_id');
    addFrom(screen.getByLabelText('Add a related list to Main', { selector: 'select' }), 'history');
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

  it('moves a block to another region with a button', async () => {
    await open();
    fireEvent.click(screen.getByRole('radio', { name: 'Main and side' }));
    addFrom(screen.getByLabelText('Move section More to', { selector: 'select' }), 'side');
    expect(within(screen.getByRole('region', { name: 'Side region' })).getByRole('group', { name: 'section More' })).toBeTruthy();
  });

  it('adds a column to a related list with a button', async () => {
    await open();
    addFrom(screen.getByLabelText('Add a related list to Main', { selector: 'select' }), 'line.invoice_id');
    click('Remove column Total from Line');
    addFrom(screen.getByLabelText('Add a column to Line', { selector: 'select' }), 'total');
    expect(screen.getByRole('button', { name: 'Remove column Total from Line' })).toBeTruthy();
  });

  it('is not saved while a visibility condition has no value', async () => {
    await open();
    addFrom(screen.getByLabelText('Add a related list to Main', { selector: 'select' }), 'line.invoice_id');
    addFrom(screen.getByLabelText('Add a related list to Main', { selector: 'select' }), 'history');
    click('Save');
    await waitFor(() => expect(mocks.replaceLayout).toHaveBeenCalledTimes(1));
    await screen.findByText('The form is saved.');
    for (const block of ['section Main facts', 'Code', 'related list Line', 'related list History']) {
      const toggle = `Visibility of ${block}: Always shown`;
      click(toggle);
      const condition = () => within(screen.getByRole('group', { name: 'Condition 1' }));
      fireEvent.change(condition().getByLabelText('Field'), { target: { value: 'stage' } });
      expect(screen.getByText('There are unsaved changes.')).toBeTruthy();
      click('Save');
      expect(screen.getByText('Visibility condition 1 has no usable value: finish it or remove it.')).toBeTruthy();
      // Закрытый редактор недописанное помнит, и страница его ждёт.
      click(toggle);
      expect(screen.getByText('A condition with a field needs a value.')).toBeTruthy();
      expect(screen.getByText('There are unsaved changes.')).toBeTruthy();
      click(toggle);
      expect(condition().getByLabelText<HTMLSelectElement>('Field').value).toBe('stage');
      click('Remove condition 1');
      click(toggle);
      expect(screen.getByText(/Customized form, last changed/)).toBeTruthy();
    }
    expect(mocks.replaceLayout).toHaveBeenCalledTimes(1);
  });

  it('keeps an unfinished visibility condition when its block moves, and drops it with the block', async () => {
    await open();
    fireEvent.click(screen.getByRole('radio', { name: 'Main and side' }));
    addFrom(screen.getByLabelText('Add a related list to Main', { selector: 'select' }), 'history');
    const toggle = 'Visibility of related list History: Always shown';
    const draft = () => {
      click(toggle);
      fireEvent.change(screen.getByLabelText('Field'), { target: { value: 'stage' } });
    };
    draft();
    addFrom(screen.getByLabelText('Move related list History to', { selector: 'select' }), 'side');
    click('Save');
    expect(screen.getByText(/^Visibility condition 1 has no usable value/)).toBeTruthy();
    click(toggle);
    expect(screen.getByLabelText<HTMLSelectElement>('Field').value).toBe('stage');
    click('Remove related list History');
    addFrom(screen.getByLabelText('Add a related list to Main', { selector: 'select' }), 'history');
    expect(screen.queryByText('A condition with a field needs a value.')).toBeNull();
    draft();
    click('Discard changes');
    expect(screen.queryByText('There are unsaved changes.')).toBeNull();
    addFrom(screen.getByLabelText('Add a related list to Main', { selector: 'select' }), 'history');
    click(toggle);
    expect(screen.getByLabelText<HTMLSelectElement>('Field').value).toBe('');
  });

  it('asks before unsaved changes are lost', async () => {
    const router = await open();
    click('Remove Code from the form');
    await act(() => router.navigate('/'));
    expect(screen.getByRole('alertdialog').textContent).toContain('The form has unsaved changes.');
    click('Discard them');
    await screen.findByText('Elsewhere');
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
    click('Reset');
    await screen.findByText('The object uses the standard form again.');
    expect(mocks.deleteLayout).toHaveBeenCalledWith('invoice');
    await waitFor(() => expect(screen.getByRole('group', { name: 'Tab Details' })).toBeTruthy());
  });
});
