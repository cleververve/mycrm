// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { TranslationItem } from '../api';
import { CustomLabelsPage } from './CustomLabelsPage';
import { LanguagesPage } from './LanguagesPage';
import { TranslationsPage } from './TranslationsPage';

const mocks = vi.hoisted(() => ({
  languages: vi.fn(), setCompanyLanguage: vi.fn(), saveLanguage: vi.fn(), translations: vi.fn(), saveTranslations: vi.fn(),
  customLabels: vi.fn(), saveCustomLabel: vi.fn(), deleteCustomLabel: vi.fn(),
}));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const speech = (code: string, name: string, active = true) => ({ code, name, locale: null, direction: 'ltr', active });
const LANGUAGES = { company: 'en', own: null, languages: [speech('en', 'English'), speech('da', 'Dansk'), speech('de', 'Deutsch', false)] };
const item = (part: string, more: Partial<TranslationItem> = {}): TranslationItem => ({
  kind: 'interface', owner: '', part, source: part, place: '', text: null, shipped: null, outdated: false, ...more,
});
const page = (items: TranslationItem[], total = items.length) => ({ items, total, counts: { interface: { total: 9, missing: 2, outdated: 1 } } });

beforeEach(() => {
  mocks.languages.mockResolvedValue(LANGUAGES);
  mocks.saveTranslations.mockResolvedValue({ saved: 1, removed: 0 });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const open = (path: string) => {
  const router = createMemoryRouter(
    [
      { path: '/languages', element: <LanguagesPage /> },
      { path: '/languages/:code', element: <TranslationsPage /> },
      { path: '/custom-labels', element: <CustomLabelsPage /> },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  return router;
};
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });

it('turns languages on and off, but not English and not the one of the company', async () => {
  mocks.saveLanguage.mockResolvedValue({ ...LANGUAGES, languages: LANGUAGES.languages.map((one) => ({ ...one, active: true })) });
  open('/languages');
  const german = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Deutsch is active' });
  expect([screen.getByRole<HTMLInputElement>('checkbox', { name: 'English is active' }).disabled, german.checked]).toEqual([true, false]);
  fireEvent.click(german);
  await waitFor(() => expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Deutsch is active' }).checked).toBe(true));
  expect(mocks.saveLanguage).toHaveBeenCalledWith('de', { name: 'Deutsch', locale: null, direction: 'ltr', active: true });
});

it('adds a language as inactive, and only one that is not there', async () => {
  mocks.saveLanguage.mockResolvedValue(LANGUAGES);
  open('/languages');
  const form = within(await screen.findByRole('form', { name: 'Add a language' }));
  fireEvent.change(form.getByLabelText(/^Code/), { target: { value: 'DA' } });
  fireEvent.change(form.getByLabelText(/^Its own name/), { target: { value: 'Svenska' } });
  expect([form.getByRole<HTMLButtonElement>('button', { name: 'Add' }).disabled, form.getByRole('status').textContent]).toEqual([true, 'This language is in the list already: Dansk']);
  fireEvent.change(form.getByLabelText(/^Code/), { target: { value: 'sv' } });
  fireEvent.click(form.getByRole('button', { name: 'Add' }));
  await waitFor(() => expect(mocks.saveLanguage).toHaveBeenCalledWith('sv', { name: 'Svenska', locale: null, direction: 'ltr', active: false }));
});

it('saves what was typed, keeps it through another page and asks before leaving', async () => {
  mocks.translations.mockImplementation(async (_: string, { offset }: { offset: number }) =>
    page(offset === 0 ? [item('Save', { shipped: 'Gem' }), item('Edit', { text: 'Ret', source: 'Change', outdated: true })] : [item('Last')], 51));
  const router = open('/languages/da');
  const text = await screen.findByLabelText<HTMLTextAreaElement>('Translation of “Save”');
  expect([text.value, text.placeholder]).toEqual(['', 'Gem']);
  fireEvent.change(text, { target: { value: 'Bevar' } });
  fireEvent.click(button('The translation is still right'));
  fireEvent.click(button('Next'));
  await screen.findByLabelText('Translation of “Last”');
  await router.navigate('/languages');
  await screen.findByRole('alertdialog');
  fireEvent.click(button('Keep editing'));
  fireEvent.click(button('Save 2 translations'));
  await screen.findByText('Saved.');
  expect(mocks.saveTranslations).toHaveBeenCalledWith('da', [
    { kind: 'interface', owner: '', part: 'Save', text: 'Bevar' },
    { kind: 'interface', owner: '', part: 'Edit', text: 'Ret' },
  ]);
  expect(button('Save').disabled).toBe(true);
});

it('loads a file and says what it skipped', async () => {
  mocks.translations.mockResolvedValue(page([item('Save', { shipped: 'Gem' })]));
  open('/languages/da');
  const file = await screen.findByLabelText('CSV file with translations');
  const text = 'kind,owner,part,where,source,translation\ninterface,,Save,,Save,Bevar\ninterface,,Gone,,Gone,Væk\n';
  fireEvent.change(file, { target: { files: [new File([text], 'da.csv')] } });
  await screen.findByText('1 translation is loaded. 1 row was skipped: CRM has no such text.');
  expect(mocks.saveTranslations).toHaveBeenCalledWith('da', [{ kind: 'interface', owner: '', part: 'Save', text: 'Bevar' }]);
});

it('keeps the mark of a translation that nobody touched', async () => {
  const label = { name: 'Closed', value: 'It is closed', description: null, translations: { da: { text: 'Lukket', outdated: true } } };
  mocks.customLabels.mockResolvedValue([label]);
  mocks.saveCustomLabel.mockResolvedValue([{ ...label, value: 'It is shut' }]);
  open('/custom-labels');
  await screen.findByText('Translated into all languages. The text has changed since it was translated: Dansk.');
  fireEvent.click(button('Edit Closed'));
  fireEvent.change(screen.getByLabelText('Text'), { target: { value: 'It is shut' } });
  fireEvent.click(button('Save'));
  await screen.findByText('Saved.');
  expect(mocks.saveCustomLabel).toHaveBeenCalledWith('Closed', { value: 'It is shut', description: null, translations: {} });
});

it('returns to the pages that are left, and keeps the choice made while saving', async () => {
  let left = 51;
  mocks.translations.mockImplementation(async (_: string, { offset, state }: { offset: number; state: string }) =>
    page(offset >= left ? [] : [item(state === 'own' ? 'Own' : offset === 0 ? 'First' : 'Last')], left));
  open('/languages/da');
  await screen.findByLabelText('Translation of “First”');
  fireEvent.click(button('Next'));
  fireEvent.change(await screen.findByLabelText('Translation of “Last”'), { target: { value: 'Sidste' } });
  left = 50;
  fireEvent.click(button('Save 1 translation'));
  await screen.findByLabelText('Translation of “First”');
  let finish = () => {};
  mocks.saveTranslations.mockImplementation(() => new Promise((resolve) => (finish = () => resolve({ saved: 1, removed: 0 }))));
  fireEvent.change(screen.getByLabelText('Translation of “First”'), { target: { value: 'Første' } });
  fireEvent.click(button('Save 1 translation'));
  fireEvent.change(screen.getByLabelText('Which translations'), { target: { value: 'own' } });
  await screen.findByLabelText('Translation of “Own”');
  finish();
  await screen.findByText('Saved.');
  await screen.findByLabelText('Translation of “Own”');
  expect(screen.queryByLabelText('Translation of “First”')).toBeNull();
});

it('offers only the texts of pages in English', async () => {
  mocks.translations.mockImplementation(async (_: string, { offset }: { offset: number }) => page(offset === 0 ? [item('Save')] : [], 1));
  open('/languages/en');
  const kinds = await screen.findByLabelText<HTMLSelectElement>('What to translate');
  expect([...kinds.options].map((o) => o.value)).toEqual(['', 'interface']);
});

it('says how many translations of a file are saved when the rest is refused', async () => {
  const many = Array.from({ length: 5001 }, (_, n) => item(`Text ${n}`));
  mocks.translations.mockResolvedValue(page(many.slice(0, 1)));
  open('/languages/da');
  const file = await screen.findByLabelText('CSV file with translations');
  mocks.translations.mockResolvedValue(page(many));
  mocks.saveTranslations.mockResolvedValueOnce({ saved: 5000, removed: 0 }).mockRejectedValueOnce(new Error('No luck'));
  const text = ['kind,owner,part,where,source,translation', ...many.map((m) => `interface,,${m.part},,${m.part},x`)].join('\n');
  mocks.translations.mockResolvedValueOnce(page(many)).mockResolvedValue(page(many.slice(0, 1)));
  fireEvent.change(file, { target: { files: [new File([text], 'da.csv')] } });
  await screen.findByText('Saved before the error: 5000. No luck');
});
