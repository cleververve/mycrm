// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError, type QuoteTemplate } from '../api';
import { DocumentPdf } from '../components/DocumentPdf';
import { closingWarns } from '../test/dom';
import { QuoteTemplatePage } from './QuoteTemplatePage';
import { QuoteTemplates } from './QuoteTemplates';

const mocks = vi.hoisted(() => ({
  listQuoteTemplates: vi.fn(),
  createQuoteTemplate: vi.fn(),
  replaceQuoteTemplate: vi.fn(),
  deleteQuoteTemplate: vi.fn(),
  setQuoteTemplateLogo: vi.fn(),
  previewQuoteTemplate: vi.fn(),
  documentPdf: vi.fn(),
  listRecords: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const download = vi.hoisted(() => vi.fn());
vi.mock('../lib/csv', () => ({ download }));

const NO_REMINDERS = [1, 2, 3].map(() => ({ subject: '', body: '' }));
const template = (extra: Partial<QuoteTemplate> = {}): QuoteTemplate => ({
  id: 'T1', document: 'quote', label: 'Standard', is_default: true, seller: 'Us Ltd', terms: '', body: null, email_subject: '', email_body: '', reminders: NO_REMINDERS, has_logo: false,
  last_modified_date: '2026-12-01T10:00:00Z', last_modified_by: 'Ann', ...extra,
});
const SHORT = template({ id: 'T2', label: 'Short', is_default: false, body: '= Short', has_logo: true });

const open = (path: string) => {
  const router = createMemoryRouter(
    [{ path: '/quote-templates', element: <QuoteTemplates /> }, { path: '/quote-templates/:id', element: <QuoteTemplatePage /> }],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
};
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const pdf = { name: 'Q-1.pdf', content: new Blob(['%PDF']) };

beforeEach(() => {
  mocks.listQuoteTemplates.mockResolvedValue({ templates: [template(), SHORT], standard: '= Standard text', standard_invoice: '= Invoice text' });
  URL.createObjectURL = vi.fn(() => 'blob:preview');
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

describe('quote templates', () => {
  it('lists the templates and opens one', async () => {
    const router = open('/quote-templates');
    fireEvent.click(await screen.findByRole('link', { name: 'Short' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/quote-templates/T2'));
    expect(await screen.findByLabelText(/Text of the layout/)).toHaveProperty('value', '= Short');
  });

  it('starts an own layout from the standard one and saves it', async () => {
    open('/quote-templates/T1');
    fireEvent.click(await screen.findByLabelText('Own'));
    const text = screen.getByLabelText(/Text of the layout/);
    expect(text).toHaveProperty('value', '= Standard text');
    fireEvent.change(text, { target: { value: '= Mine' } });
    // Передумали и вернулись: набранное на месте.
    fireEvent.click(screen.getByLabelText('Standard'));
    fireEvent.click(screen.getByLabelText('Own'));
    expect(closingWarns()).toBe(true);
    mocks.replaceQuoteTemplate.mockResolvedValue(template({ body: '= Mine' }));
    click('Save');
    await waitFor(() => expect(mocks.replaceQuoteTemplate).toHaveBeenCalledWith('T1', { document: 'quote', label: 'Standard', is_default: true, seller: 'Us Ltd', terms: '', body: '= Mine', email_subject: '', email_body: '', reminders: NO_REMINDERS }));
    expect(await screen.findByText('Saved')).toBeTruthy();
    expect(closingWarns()).toBe(false);
    // Обычный шаблон не удалить и не разжаловать.
    expect(screen.queryByRole('button', { name: 'Delete…' })).toBeNull();
    expect(screen.getByLabelText('Default template')).toHaveProperty('disabled', true);
  });

  it('previews what is typed and says what is wrong with it', async () => {
    mocks.listRecords.mockResolvedValue({ records: [{ id: 'Q1', name: 'Q-1' }], total: 1 });
    open('/quote-templates/T2');
    fireEvent.change(await screen.findByLabelText('Terms'), { target: { value: 'Net 30' } });
    click('Show the PDF');
    expect(await screen.findByText(/Choose a quote/)).toBeTruthy();
    fireEvent.focus(screen.getByLabelText('Quote'));
    fireEvent.change(screen.getByLabelText('Quote'), { target: { value: 'Q' } });
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Q-1/ }));
    fireEvent.click(screen.queryByRole('option', { name: /Q-1/ }) ?? document.body);
    mocks.previewQuoteTemplate.mockResolvedValue(pdf);
    click('Show the PDF');
    expect(await screen.findByTitle('Preview of the PDF')).toHaveProperty('src', 'blob:preview');
    expect(mocks.previewQuoteTemplate).toHaveBeenCalledWith({ id: 'T2', quote_id: 'Q1', seller: 'Us Ltd', terms: 'Net 30', body: '= Short' });
    mocks.previewQuoteTemplate.mockRejectedValue(new ApiError(400, 'template_failed', 'line 3: unknown variable: foo', null));
    click('Show the PDF');
    expect(await screen.findByText(/line 3: unknown variable/)).toBeTruthy();
    expect(screen.queryByTitle('Preview of the PDF')).toBeNull();
  });

  it('makes a template of an invoice from its own standard text', async () => {
    open('/quote-templates/new');
    fireEvent.click(await screen.findByLabelText('Own'));
    fireEvent.change(screen.getByLabelText('Document'), { target: { value: 'invoice' } });
    expect(screen.getByLabelText(/Text of the layout/)).toHaveProperty('value', '= Invoice text');
    expect(screen.getByLabelText('Invoice')).toBeTruthy();
    click('Show the PDF');
    expect(await screen.findByText(/Choose an invoice/)).toBeTruthy();
    cleanup();
    open('/quote-templates/T1');
    expect(await screen.findByLabelText('Document')).toHaveProperty('disabled', true);
  });

  it('saves the logo at once and keeps the rest unsaved', async () => {
    open('/quote-templates/T2');
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Shorter' } });
    mocks.setQuoteTemplateLogo.mockResolvedValue({ ...SHORT, has_logo: false });
    click('Remove the logo');
    expect(await screen.findByText(/No logo yet/)).toBeTruthy();
    expect(mocks.setQuoteTemplateLogo).toHaveBeenCalledWith('T2', null);
    expect(screen.getByLabelText('Name')).toHaveProperty('value', 'Shorter');
    expect(closingWarns()).toBe(true);
  });
});

describe('the PDF button of a quote', () => {
  it('offers a choice only when there is one', async () => {
    mocks.documentPdf.mockResolvedValue(pdf);
    // Шаблоны счёта квоте не предлагают.
    mocks.listQuoteTemplates.mockResolvedValue({ templates: [template(), template({ id: 'T9', document: 'invoice' })] });
    const onError = vi.fn();
    render(<DocumentPdf document="quote" id="Q1" onError={onError} />);
    click('PDF');
    await waitFor(() => expect(download).toHaveBeenCalledWith('Q-1.pdf', pdf.content));
    expect(mocks.documentPdf).toHaveBeenCalledWith('quote', 'Q1', null);
    expect(screen.queryByLabelText('PDF template')).toBeNull();
  });

  it('prints with the chosen template and reports a failure', async () => {
    const onError = vi.fn();
    render(<DocumentPdf document="quote" id="Q1" onError={onError} />);
    fireEvent.change(await screen.findByLabelText('PDF template'), { target: { value: 'T2' } });
    const failure = new ApiError(400, 'template_failed', 'line 1: no', null);
    mocks.documentPdf.mockRejectedValue(failure);
    click('PDF');
    await waitFor(() => expect(onError).toHaveBeenLastCalledWith(failure));
    expect(mocks.documentPdf).toHaveBeenCalledWith('quote', 'Q1', 'T2');
    expect(await screen.findByRole('button', { name: 'PDF' })).toBeTruthy();
  });
});
