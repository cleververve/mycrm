// @vitest-environment jsdom
// Исключения продукта (MC-34): сохраняется только отличие от класса.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ProductAttribute } from '../api';
import { ProductAttributes } from './ProductAttributes';
import { UnsavedPage } from './UnsavedPage.testing';

const mocks = vi.hoisted(() => ({ productAttributes: vi.fn(), updateRecord: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));

const own = { values: ['16', '32'], default: '16', required: false, read_only: false, hidden: false };
const ram: ProductAttribute = { code: 'ram', label: 'RAM', type: 'List', ...own, class: own };
const saved = vi.fn();
const checked = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).checked;

beforeEach(() => {
  mocks.productAttributes.mockResolvedValue([ram]);
  mocks.updateRecord.mockResolvedValue({});
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('product attributes', () => {
  it('saves only what differs from the class', async () => {
    render(<ProductAttributes id="P1" canEdit onSaved={saved} />);
    const save = await screen.findByRole('button', { name: 'Save attributes' });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    // Умолчание уходит вместе со своим значением, последнее значение не снять.
    fireEvent.click(screen.getByLabelText('16'));
    expect((screen.getByLabelText('Default of RAM') as HTMLSelectElement).value).toBe('');
    expect((screen.getByLabelText('32') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Required: RAM'));
    fireEvent.click(save);
    await waitFor(() =>
      expect(mocks.updateRecord).toHaveBeenCalledWith('product', 'P1', {
        attribute_overrides: { ram: { values: ['32'], default: null, required: true } },
      }),
    );
    await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  });

  it('returns to the class and keeps the edits after a refusal', async () => {
    mocks.productAttributes.mockResolvedValue([{ ...ram, hidden: true }]);
    mocks.updateRecord.mockRejectedValue(new Error('No connection'));
    render(<ProductAttributes id="P1" canEdit onSaved={saved} />);
    fireEvent.click(await screen.findByLabelText('Hidden: RAM'));
    fireEvent.click(screen.getByRole('button', { name: 'Save attributes' }));
    await screen.findByText('No connection');
    expect(mocks.updateRecord).toHaveBeenCalledWith('product', 'P1', { attribute_overrides: {} });
    expect(checked('Hidden: RAM')).toBe(false);
  });

  it('tells the card what is not saved', async () => {
    render(<RouterProvider router={createMemoryRouter([{ path: '*', element: <UnsavedPage><ProductAttributes id="P1" canEdit onSaved={saved} /></UnsavedPage> }])} />);
    fireEvent.click(await screen.findByLabelText('Hidden: RAM'));
    expect(screen.getByTestId('unsaved').textContent).toBe('the attributes');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId('unsaved').textContent).toBe('');
  });

  it('only shows to those who cannot edit', async () => {
    render(<ProductAttributes id="P1" canEdit={false} onSaved={saved} />);
    expect(((await screen.findByLabelText('Hidden: RAM')) as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Save attributes' })).toBeNull();
  });
});
