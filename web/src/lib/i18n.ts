// Тексты интерфейса на языке пользователя (docs/translations.md).
//
// Ключ — сам английский текст: `t('Save')`. Нет перевода — показывается он же. Словарь загружается до страниц (`main.tsx`),
// поэтому `t` годится и в константах модуля; сменили язык — страница открывается заново.
import { createElement, Fragment, type ReactNode } from 'react';

/** Что сервер отвечает о языке (`GET /api/language`). */
export interface LanguageState {
  /** Код языка, например `uk`. */
  code: string;
  /** По каким правилам писать числа и даты: `uk-UA`; `null` — по настройкам браузера. */
  locale: string | null;
  direction: 'ltr' | 'rtl';
  /** Тексты интерфейса, которые перевёл или заменил администратор. */
  texts: Record<string, string>;
}

type Param = string | number;
type Node = string | { name: string } | { plural: string; forms: Record<string, Node[]> } | { tag: string; inside: Node[] } | '#';

const ENGLISH: LanguageState = { code: 'en', locale: null, direction: 'ltr', texts: {} };

let current = ENGLISH;
let dictionary = new Map<string, string>();
let plurals = new Intl.PluralRules('en');

/** Начинает показывать интерфейс на этом языке; `shipped` — словарь из поставки, правки администратора важнее. */
export function setTexts(state: LanguageState, shipped: Record<string, string> = {}): void {
  current = state;
  dictionary = new Map([...Object.entries(shipped), ...Object.entries(state.texts)].filter(([, text]) => text !== ''));
  plurals = new Intl.PluralRules(supported(state.locale ?? state.code) ?? 'en');
}

/** Язык, на котором страница показана сейчас. */
export function language(): LanguageState {
  return current;
}

/** Локаль для `Intl` и `toLocale…`; `undefined` — как в браузере. */
export function locale(): string | undefined {
  return supported(current.locale) ?? undefined;
}

/** Незнакомая браузеру локаль не должна ронять страницу. */
function supported(name: string | null): string | null {
  try {
    return name !== null && Intl.NumberFormat.supportedLocalesOf(name).length > 0 ? name : null;
  } catch {
    return null;
  }
}

/**
 * Текст на языке пользователя. Подстановки — `{name}`, число — `{count, plural, one {# record} other {# records}}`.
 * `context` различает одинаковые английские слова: `t('Open', {}, 'verb')`.
 */
export function t(text: string, params: Record<string, Param> = {}, context?: string): string {
  return parsed(translated(text, context)).map((node) => plain(node, params, null)).join('');
}

/**
 * То же, но подстановки — любые элементы, а `<b>…</b>` в тексте — функция от своего содержимого:
 * `rich('Open <link>{name}</link>', { name, link: (text) => <Link to={path}>{text}</Link> })`.
 */
export function rich(text: string, params: Record<string, ReactNode | ((inside: ReactNode) => ReactNode)>, context?: string): ReactNode {
  return elements(parsed(translated(text, context)), params, null);
}

/** Помечает текст для словаря там, где переводить его рано: в самом месте показа — `t(…)`. */
export function msg(source: string): string {
  return source;
}

/** Перевод текста, который пришёл с сервера и известен заранее (`msg(…)`); чужой возвращается как есть. */
export function known(source: string): string {
  return dictionary.get(source) ?? source;
}

/** Название посреди фразы: по-английски — со строчной буквы; у других языков свои правила, название остаётся как есть. */
export function inSentence(label: string): string {
  return current.code === 'en' ? label.toLowerCase() : label;
}

/** Перечисление по правилам языка: `a, b, and c`. */
export function list(items: readonly string[], type: 'conjunction' | 'disjunction' = 'conjunction'): string {
  return new Intl.ListFormat(locale() ?? current.code, { type }).format(items);
}

function translated(source: string, context?: string): string {
  return (context !== undefined ? dictionary.get(`${context}|${source}`) : undefined) ?? dictionary.get(source) ?? source;
}

/** Подставленное читается само по себе: латинское имя или число не переставляет слова арабского предложения. */
function isolated(value: string): string {
  return current.direction === 'rtl' ? `\u2068${value}\u2069` : value;
}

function form(node: { plural: string; forms: Record<string, Node[]> }, value: number): Node[] {
  return node.forms[`=${value}`] ?? node.forms[plurals.select(value)] ?? node.forms.other ?? [];
}

const counted = (value: number) => value.toLocaleString(locale());

function plain(node: Node, params: Record<string, Param>, count: number | null): string {
  if (node === '#') return count === null ? '#' : counted(count);
  if (typeof node === 'string') return node;
  if ('name' in node) return node.name in params ? isolated(String(params[node.name])) : `{${node.name}}`;
  if ('tag' in node) return node.inside.map((n) => plain(n, params, count)).join('');
  const value = Number(params[node.plural]);
  return form(node, value).map((n) => plain(n, params, value)).join('');
}

function elements(nodes: Node[], params: Record<string, ReactNode | ((inside: ReactNode) => ReactNode)>, count: number | null): ReactNode {
  const parts = nodes.map((node): ReactNode => {
    if (node === '#') return count === null ? '#' : counted(count);
    if (typeof node === 'string') return node;
    if ('name' in node) {
      const value = params[node.name];
      if (typeof value === 'function') return `{${node.name}}`;
      return typeof value === 'string' || typeof value === 'number' ? isolated(String(value)) : value;
    }
    if ('tag' in node) {
      const inside = elements(node.inside, params, count);
      const wrap = params[node.tag];
      return typeof wrap === 'function' ? wrap(inside) : inside;
    }
    const value = Number(params[node.plural]);
    return elements(form(node, value), params, value);
  });
  return createElement(Fragment, null, ...parts);
}

const cache = new Map<string, Node[]>();

function parsed(source: string): Node[] {
  let nodes = cache.get(source);
  if (!nodes) {
    try {
      nodes = parse(source);
    } catch {
      // Перевод с ошибкой разметки показывается как есть: пустой страницы из-за него быть не должно.
      nodes = [source];
    }
    cache.set(source, nodes);
  }
  return nodes;
}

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
