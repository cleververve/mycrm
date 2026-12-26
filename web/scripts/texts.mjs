// Собирает тексты интерфейса из исходников (docs/translations.md).
//   node scripts/texts.mjs          — записать каталог ../locale/interface.json
//   node scripts/texts.mjs --left   — напечатать тексты, которые ещё не проходят через t()
// Им же проверяет исходники и словари src/lib/texts.test.ts.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

const src = fileURLToPath(new URL('../src', import.meta.url));
export const catalog = fileURLToPath(new URL('../../locale/interface.json', import.meta.url));

/** Атрибуты, которые человек видит или слышит. */
const SPOKEN = /^(title|placeholder|aria-label|aria-description|aria-roledescription|alt|label|hint|legend|heading)$/;
const WORDS = /[A-Za-z]{2}/;
/** Не текст, а название: переводить нечего. */
const NAMES = new Set(['mycrm']);

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'test' ? [] : files(path);
    return /\.tsx?$/.test(entry.name) && !/\.(test|testing|d)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

/**
 * `texts` — всё, что переводится: `текст` или `контекст|текст`, и файлы, где он стоит; `left` — видимый текст мимо `t()`;
 * `wrong` — вызовы, из которых текст не взять.
 */
export function collect() {
  const texts = new Map();
  const left = [];
  const wrong = [];
  for (const path of files(src)) {
    const name = relative(src, path);
    if (name === 'lib/i18n.ts') continue;
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, path.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const at = (node) => `${name}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    const lines = source.text.split('\n');
    const spared = (node) => lines[source.getLineAndCharacterOfPosition(node.getStart()).line].includes('not-translated');
    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ['t', 'rich', 'msg'].includes(node.expression.text)) {
        const [text, , context] = node.arguments;
        const literals = text && branches(text);
        if (!literals) wrong.push(`${at(node)} ${node.getText().slice(0, 80)}`);
        else {
          for (const literal of literals) {
            const key = context && ts.isStringLiteralLike(context) ? `${context.text}|${literal}` : literal;
            texts.set(key, [...(texts.get(key) ?? []), name]);
          }
        }
      } else if (ts.isJsxText(node) && WORDS.test(node.text) && !NAMES.has(node.text.trim()) && !spared(node)) {
        left.push(`${at(node)} ${node.text.trim().replace(/\s+/g, ' ')}`);
      } else if (ts.isJsxAttribute(node) && SPOKEN.test(node.name.getText()) && node.initializer && !spared(node)) {
        const value = ts.isStringLiteral(node.initializer) ? [node.initializer] : raw(node.initializer.expression);
        for (const found of value) if (WORDS.test(found.text ?? found.getText())) left.push(`${at(node)} ${found.getText()}`);
      } else if (ts.isJsxExpression(node) && node.expression && !ts.isJsxAttribute(node.parent) && !spared(node)) {
        for (const found of raw(node.expression)) if (WORDS.test(found.text ?? found.getText())) left.push(`${at(found)} ${found.getText()}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { texts, left, wrong };
}

/** Литералы выражения, которое целиком из них состоит: `'a'`, `x ? 'a' : 'b'`; иначе `null`. */
function branches(node) {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isParenthesizedExpression(node)) return branches(node.expression);
  if (ts.isConditionalExpression(node)) {
    const [yes, no] = [branches(node.whenTrue), branches(node.whenFalse)];
    return yes && no && [...yes, ...no];
  }
  return null;
}

/** Литералы, которые выражение покажет сами собой: в ветвях условий, после `&&`, `??` и в сложении строк. */
function raw(node) {
  if (!node) return [];
  if (ts.isStringLiteralLike(node)) return [node];
  if (ts.isTemplateExpression(node)) return WORDS.test([node.head, ...node.templateSpans.map((s) => s.literal)].map((n) => n.text).join(' ')) ? [node] : [];
  if (ts.isParenthesizedExpression(node)) return raw(node.expression);
  if (ts.isConditionalExpression(node)) return [...raw(node.whenTrue), ...raw(node.whenFalse)];
  if (ts.isBinaryExpression(node)) {
    const kind = node.operatorToken.kind;
    if (kind === ts.SyntaxKind.AmpersandAmpersandToken) return raw(node.right);
    if ([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.PlusToken].includes(kind)) return [...raw(node.left), ...raw(node.right)];
  }
  return [];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { texts, left, wrong } = collect();
  if (process.argv.includes('--left')) {
    const only = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
    const shown = left.filter((line) => only.length === 0 || only.some((path) => line.startsWith(path)));
    console.log([...shown, `${shown.length} left`].join('\n'));
  } else {
    writeFileSync(catalog, `${JSON.stringify([...texts.keys()].sort(), null, 1)}\n`);
    console.log(`${texts.size} texts, ${left.length} left outside t()`);
  }
  if (wrong.length > 0) {
    console.error(`These calls need a literal text:\n${wrong.join('\n')}`);
    process.exitCode = 1;
  }
}
