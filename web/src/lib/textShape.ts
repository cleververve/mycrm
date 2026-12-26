// Разметка текстов интерфейса: подстановки `{name}`, формы числа `{count, plural, one {…} other {…}}`, теги `<link>…</link>`.
// Без импортов: этим же модулем словари проверяет `scripts/check-texts.mjs`.

export type Node = string | { name: string } | { plural: string; forms: Record<string, Node[]> } | { tag: string; inside: Node[] } | '#';

/** Разбирает текст; на незакрытой скобке, теге и неизвестном виде подстановки — ошибка. */
export function parse(source: string): Node[] {
  let at = 0;
  const fail = (): never => {
    throw new Error(`cannot read "${source}" at ${at + 1}`);
  };
  const nodes = (until: 'end' | '}' | string, plural: boolean): Node[] => {
    const found: Node[] = [];
    let run = '';
    const flush = () => {
      if (run) found.push(run);
      run = '';
    };
    for (;;) {
      if (at >= source.length) {
        if (until !== 'end') fail();
        break;
      }
      const ch = source[at]!;
      const tag = /^<(\/?)([a-z]+)>/.exec(source.slice(at));
      if (ch === '}') {
        if (until !== '}') fail();
        break;
      } else if (tag) {
        if (tag[1]) {
          if (until !== `</${tag[2]}>`) fail();
          at += tag[0].length;
          break;
        }
        flush();
        at += tag[0].length;
        found.push({ tag: tag[2]!, inside: nodes(`</${tag[2]}>`, plural) });
      } else if (ch === '{') {
        flush();
        found.push(placeholder());
      } else if (ch === '#' && plural) {
        flush();
        found.push('#');
        at += 1;
      } else {
        run += ch;
        at += 1;
      }
    }
    flush();
    return found;
  };
  const placeholder = (): Node => {
    const simple = /^\{([A-Za-z_]\w*)\}/.exec(source.slice(at));
    if (simple) {
      at += simple[0].length;
      return { name: simple[1]! };
    }
    const head = /^\{([A-Za-z_]\w*),\s*plural,\s*/.exec(source.slice(at));
    if (!head) return fail();
    at += head[0].length;
    const forms: Record<string, Node[]> = {};
    for (;;) {
      const next = /^\s*(=\d+|zero|one|two|few|many|other)\s*\{/.exec(source.slice(at));
      if (!next) break;
      at += next[0].length;
      forms[next[1]!] = nodes('}', true);
      at += 1;
    }
    const end = /^\s*\}/.exec(source.slice(at));
    if (!end || !forms.other) return fail();
    at += end[0].length;
    return { plural: head[1]!, forms };
  };
  return nodes('end', false);
}

/** Имена подстановок и тегов и формы числа: у перевода они те же, что у исходного (проверка словарей). */
export function shape(source: string): { names: string[]; plurals: { name: string; forms: string[] }[] } {
  const names = new Set<string>();
  const found: { name: string; forms: string[] }[] = [];
  const visit = (node: Node) => {
    if (typeof node === 'string') return;
    if ('name' in node) names.add(node.name);
    else if ('tag' in node) {
      names.add(`<${node.tag}>`);
      node.inside.forEach(visit);
    } else {
      names.add(node.plural);
      found.push({ name: node.plural, forms: Object.keys(node.forms) });
      Object.values(node.forms).flat().forEach(visit);
    }
  };
  parse(source).forEach(visit);
  return { names: [...names].sort(), plurals: found };
}
