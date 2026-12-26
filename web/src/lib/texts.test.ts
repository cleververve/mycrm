import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// @ts-expect-error — скрипты без типов
import { FILES, languages, problems } from '../../scripts/check-texts.mjs';
// @ts-expect-error
import { catalog, collect } from '../../scripts/texts.mjs';
import setupFiles from './setupFiles.json';

const { texts, left, wrong } = collect() as { texts: Map<string, string[]>; left: string[]; wrong: string[] };

describe('the texts of the pages', () => {
  it('go through t() on every page but those of setup', () => {
    expect(left.filter((line) => !setupFiles.includes(line.slice(0, line.indexOf(':'))))).toEqual([]);
  });

  it('are literals: a computed text cannot be collected', () => {
    expect(wrong).toEqual([]);
  });

  it('are all in the catalog: node scripts/texts.mjs', () => {
    expect(JSON.parse(readFileSync(catalog as string, 'utf8'))).toEqual([...texts.keys()].sort());
  });
});

describe.each(languages() as string[])('the dictionary %s', (language) => {
  it.each(FILES as string[])('%s translates every text with its names and plural forms', (file) => {
    expect(problems(language, file)).toEqual([]);
  });
});
