// Переводы, которые ведёт администратор (docs/translations.md): виды, выгрузка и загрузка файлом. Без React.
import type { TranslationChange, TranslationItem, TranslationKind } from '../api';
import { detectDelimiter, escapeFormula, parseCsv, toCsv } from './csv';
import { t } from './i18n';

export const LANGUAGES_PATH = '/languages';
export const LABELS_PATH = '/custom-labels';
export const languagePath = (code: string) => `${LANGUAGES_PATH}/${encodeURIComponent(code)}`;

/** Виды в порядке выбора. */
export const KINDS: readonly { value: TranslationKind; label: string }[] = [
  { value: 'object', label: t('Objects') },
  { value: 'field', label: t('Fields') },
  { value: 'value', label: t('Picklist values') },
  { value: 'section', label: t('Form sections and tabs') },
  { value: 'app', label: t('Apps') },
  { value: 'activity', label: t('Activity types') },
  { value: 'rule', label: t('Validation rule messages') },
  { value: 'template', label: t('Document templates') },
  { value: 'label', label: t('Custom labels') },
  { value: 'record', label: t('Products and what they consist of') },
  { value: 'interface', label: t('Texts of CRM pages') },
  { value: 'message', label: t('Messages of CRM') },
  { value: 'document', label: t('Words of documents') },
];

/** Чем строка файла узнаётся при загрузке. */
export const itemKey = (item: Pick<TranslationItem, 'kind' | 'owner' | 'part'>) => JSON.stringify([item.kind, item.owner, item.part]);

const COLUMNS = ['kind', 'owner', 'part', 'where', 'source', 'translation'] as const;

/** Файл для переводчика: он заполняет последнюю колонку. */
export function itemsToCsv(items: TranslationItem[]): string {
  const rows = items.map((item) => [item.kind, item.owner, item.part, item.place, item.source, item.text ?? item.shipped ?? ''].map(escapeFormula));
  return toCsv([[...COLUMNS], ...rows]);
}

/**
 * Что изменить по файлу: строки с переводом, которого ещё нет. Пустой перевод ничего не меняет — его просто ещё не написали. Колонки `where`
 * и `source` — для человека. Ошибка — исключением с текстом для пользователя.
 */
export function changesFromCsv(text: string, known: readonly TranslationItem[]): { changes: TranslationChange[]; unknown: number; outdated: number } {
  const [header = [], ...records] = parseCsv(text, detectDelimiter(text));
  const find = (name: string) => header.findIndex((cell) => cell.trim().toLowerCase() === name);
  const at = Object.fromEntries(COLUMNS.map((name) => [name, find(name)])) as Record<(typeof COLUMNS)[number], number>;
  const missing = (['kind', 'owner', 'part', 'translation'] as const).filter((name) => at[name] === -1);
  if (missing.length > 0) throw new Error(t('The file has no column “{name}”. Download a file here and fill in its last column.', { name: missing[0]! }));
  const items = new Map(known.map((item) => [itemKey(item), item]));
  const read = (record: string[], index: number) => (record[index] ?? '').replace(/^'(?=[=+\-@\t\r])/, '');
  const changes: TranslationChange[] = [];
  let unknown = 0;
  let outdated = 0;
  for (const record of records) {
    const change = { kind: read(record, at.kind) as TranslationKind, owner: read(record, at.owner), part: read(record, at.part) };
    const translation = read(record, at.translation).trim();
    if (translation === '') continue;
    const item = items.get(itemKey(change));
    if (!item) unknown += 1;
    // Пока переводили, текст изменили: перевод прежнего текста выдал бы себя за новый.
    else if (at.source !== -1 && plain(read(record, at.source)) !== plain(item.source)) outdated += 1;
    else if (plain(translation) !== plain(item.text ?? item.shipped ?? '')) changes.push({ ...change, text: translation });
  }
  return { changes, unknown, outdated };
}

/** Excel меняет переводы строк. */
const plain = (text: string) => text.replaceAll('\r\n', '\n').trim();
