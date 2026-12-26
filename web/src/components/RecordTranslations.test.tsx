// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { RecordTranslations } from './RecordTranslations';
import { UnsavedPage } from './UnsavedPage.testing';

const mocks = vi.hoisted(() => ({ recordTranslations: vi.fn(), saveRecordTranslations: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const DATA = {
  columns: [{ name: 'name', label: 'Name', source: 'Chair' }, { name: 'description', label: 'Description', source: null }],
  languages: [{ code: 'da', name: 'Dansk' }, { code: 'pl', name: 'Polski' }],
  texts: { da: { name: { text: 'Stol', outdated: false } } },
};

it('translates the filled fields one language at a time', async () => {
  mocks.recordTranslations.mockResolvedValue(DATA);
  mocks.saveRecordTranslations.mockResolvedValue({ ...DATA, texts: { ...DATA.texts, pl: { name: { text: 'Krzesło', outdated: false } } } });
  const element = <UnsavedPage><RecordTranslations object="product" id="1" canEdit version="1" /></UnsavedPage>;
  render(<RouterProvider router={createMemoryRouter([{ path: '/', element }])} />);
  const language = await screen.findByLabelText<HTMLSelectElement>('Language');
  expect([...language.options].map((o) => o.textContent)).toEqual(['Dansk ✓', 'Polski']);
  expect([screen.getByLabelText<HTMLTextAreaElement>('Name').value, screen.queryByLabelText('Description')]).toEqual(['Stol', null]);
  fireEvent.change(language, { target: { value: 'pl' } });
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Krzesło' } });
  // Набранное для одного языка не должно достаться другому.
  expect([language.disabled, screen.getByTestId('unsaved').textContent]).toEqual([true, 'the translation']);
  fireEvent.click(screen.getByRole('button', { name: 'Save translation' }));
  await waitFor(() => expect(language.disabled).toBe(false));
  expect(mocks.saveRecordTranslations).toHaveBeenCalledWith('product', '1', 'pl', { name: 'Krzesło' });
});
