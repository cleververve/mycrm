// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

import { onDemand } from './onDemand';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('shows the part when it has come', async () => {
  const Part = onDemand(async () => ({ Chart: ({ title }: { title: string }) => <p>Chart of {title}</p> }), 'Chart');
  render(<Part title="Sales" />);
  expect(screen.getByText('Loading…')).toBeTruthy();
  expect(await screen.findByText('Chart of Sales')).toBeTruthy();
});

it('says that a part of the previous version is gone, and leaves what is typed next to it', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const Gone = onDemand(() => Promise.reject<{ Chart: () => null }>(new TypeError('Failed to fetch dynamically imported module')), 'Chart');
  const page = (
    <>
      <input aria-label="Name" />
      <Gone />
    </>
  );
  const { rerender } = render(page);
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Acme' } });
  expect((await screen.findByRole('alert')).textContent).toContain('a new version was released');
  expect(screen.getByRole('button', { name: 'Reload the page' })).toBeTruthy();
  rerender(page);
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Acme');
});

it('loads a part again when its page is opened again, and shows a loaded one at once', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const load = vi.fn(async () => ({ Chart: () => <p>Chart</p> }));
  load.mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'));
  const Part = onDemand(load, 'Chart');
  render(<Part />);
  await screen.findByRole('alert');
  cleanup();
  render(<Part />);
  await screen.findByText('Chart');
  cleanup();
  render(<Part />);
  expect(screen.getByText('Chart')).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(2);
});

it('the first load has no tables, charts or code editor', () => {
  const src = join(import.meta.dirname, '..');
  const packages = new Set<string>();
  const seen = new Set<string>();
  /** Обычные `import … from`: `import()` грузит отдельно, `import type` не грузит ничего. */
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, from] of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\s(?!type\b)(?:[^';]*?\sfrom\s)?'([^']+)';/gm)) {
      const path = join(dirname(file), from!);
      const found = [`${path}.ts`, `${path}.tsx`].find(existsSync);
      if (!from!.startsWith('.')) packages.add(from!);
      else if (found) walk(found);
    }
  };
  walk(join(src, 'pages.tsx'));
  expect([...seen].map((file) => file.slice(src.length + 1))).toContain('pages/RecordPage.tsx');
  expect([...packages].sort()).toEqual(['react', 'react-dom/client', 'react-router-dom']);
});
