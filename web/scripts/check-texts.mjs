// Проверяет словари ../locale/<язык>/*.json (docs/translations.md):
//   node scripts/check-texts.mjs [язык [файл…]]     — все ошибки; без языка — все словари
// Им же проверяет словари src/lib/texts.test.ts.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
// Тот же разбор, что и у страницы: Node сам TypeScript не читает.
const { outputText } = ts.transpileModule(readFileSync(at('../src/lib/textShape.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
const { shape } = await import(`data:text/javascript,${encodeURIComponent(outputText)}`);

const read = (path) => JSON.parse(readFileSync(at(`../../locale/${path}`), 'utf8'));
export const FILES = ['interface', 'setup', 'messages', 'documents'];
/** Языки, у которых есть словарь. */
export const languages = () => readdirSync(at('../../locale'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);

const braces = (text) => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();
const differ = (a, b) => (a.join() === b.join() ? null : `names differ: ${a.join(', ') || 'none'} / ${b.join(', ') || 'none'}`);

/** Ошибки одного словаря, по строке на каждую. */
export function problems(language, file) {
  if (!existsSync(at(`../../locale/${language}/${file}.json`))) return [`${language}/${file}.json: no file`];
  const catalog = read(`${file}.json`);
  const words = read(`${language}/${file}.json`);
  const known = new Set(catalog);
  const wrong = [];
  const say = (key, text) => text && wrong.push(`${language}/${file}.json: ${JSON.stringify(key)}: ${text}`);
  const bare = (key) => key.slice(key.indexOf('|') + 1);
  for (const key of catalog) if (!(key in words)) say(key, 'not translated');
  const needed = new Intl.PluralRules(language).resolvedOptions().pluralCategories;
  for (const [key, text] of Object.entries(words)) {
    // У названия бывает перевод для одного места: `quote.status|Draft`.
    if (!known.has(key) && !(file === 'setup' && known.has(bare(key)))) say(key, 'not in the catalog');
    else if (typeof text !== 'string' || text.trim() === '') say(key, 'empty');
    else {
      if (/^\s/.test(bare(key)) !== /^\s/.test(text)) say(key, 'the space at the start differs');
      if (file !== 'interface') say(key, differ(braces(key), braces(text)));
      else {
        try {
          const [was, now] = [shape(bare(key)), shape(text)];
          say(key, differ(was.names, now.names));
          for (const { forms } of now.plurals) say(key, needed.filter((form) => !forms.includes(form)).map((form) => `no plural form “${form}”`).join(', '));
        } catch (e) {
          say(key, e.message);
        }
      }
    }
  }
  return wrong;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [language, ...files] = process.argv.slice(2);
  const wrong = (language ? [language] : languages()).flatMap((one) => (files.length ? files : FILES).flatMap((file) => problems(one, file)));
  console.log(wrong.slice(0, 60).join('\n') || 'ok');
  if (wrong.length > 60) console.log(`… ${wrong.length} problems in all`);
  process.exitCode = wrong.length ? 1 : 0;
}
