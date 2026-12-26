// CSV: чтение файла (кодировка, разделитель, кавычки RFC 4180) и запись (docs/csv-import-export.md).
import { t } from './i18n';


export type CsvEncoding = 'auto' | 'utf-8' | 'windows-1251';
export type CsvDelimiter = ',' | ';' | '\t';

export const DELIMITERS: { value: CsvDelimiter; label: string }[] = [
  { value: ',', label: t('Comma') },
  { value: ';', label: t('Semicolon') },
  { value: '\t', label: t('Tab', {}, 'delimiter') },
];

/**
 * Текст файла. Auto — UTF-8, а если байты им не читаются, Windows-1251 (так
 * сохраняет CSV русский Excel). BOM снимается.
 */
export function decodeCsv(bytes: ArrayBuffer, encoding: CsvEncoding): { text: string; encoding: 'utf-8' | 'windows-1251' } {
  let used: 'utf-8' | 'windows-1251' = encoding === 'windows-1251' ? 'windows-1251' : 'utf-8';
  let text: string;
  try {
    text = new TextDecoder(used, { fatal: encoding === 'auto' }).decode(bytes);
  } catch {
    used = 'windows-1251';
    text = new TextDecoder(used).decode(bytes);
  }
  return { text: text.startsWith('﻿') ? text.slice(1) : text, encoding: used };
}

/** Разделитель, которого в первой строке больше всего вне кавычек; поровну или нет ни одного — запятая. */
export function detectDelimiter(text: string): CsvDelimiter {
  const counts = new Map<CsvDelimiter, number>(DELIMITERS.map((d) => [d.value, 0]));
  let quoted = false;
  for (const char of text) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && (char === '\n' || char === '\r')) break;
    else if (!quoted && counts.has(char as CsvDelimiter)) {
      counts.set(char as CsvDelimiter, (counts.get(char as CsvDelimiter) ?? 0) + 1);
    }
  }
  let best: CsvDelimiter = ',';
  for (const [delimiter, count] of counts) {
    if (count > (counts.get(best) ?? 0)) best = delimiter;
  }
  return best;
}

export class CsvError extends Error {
  constructor(
    message: string,
    /** Строка файла, как её номерует Excel: первая — 1. */
    readonly row: number,
  ) {
    super(message);
    this.name = 'CsvError';
  }
}

/**
 * Записи CSV по RFC 4180: поля в кавычках могут содержать разделитель, перевод
 * строки и кавычку (удвоенную). Перевод строки — `\n`, `\r\n` или `\r`. Пустая
 * строка файла — запись из одного пустого поля: номера записей совпадают со
 * строками Excel. Последний перевод строки новой записи не начинает.
 */
export function parseCsv(text: string, delimiter: CsvDelimiter): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  /** Поле началось с кавычки: после закрывающей допустим только разделитель или конец строки. */
  let wasQuoted = false;
  let i = 0;
  const endRecord = () => {
    record.push(field);
    records.push(record);
    record = [];
    field = '';
    wasQuoted = false;
  };
  while (i < text.length) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else {
        field += char;
      }
      i += 1;
      continue;
    }
    if (char === '"' && field === '' && !wasQuoted) {
      quoted = true;
      wasQuoted = true;
    } else if (char === delimiter) {
      record.push(field);
      field = '';
      wasQuoted = false;
    } else if (char === '\r' || char === '\n') {
      endRecord();
      if (char === '\r' && text[i + 1] === '\n') i += 1;
    } else if (wasQuoted) {
      throw new CsvError(t('Row {row}: unexpected text after a closing quote', { row: records.length + 1 }), records.length + 1);
    } else {
      field += char;
    }
    i += 1;
  }
  if (quoted) {
    throw new CsvError(t('Row {row}: a quoted value is not closed', { row: records.length + 1 }), records.length + 1);
  }
  if (field !== '' || record.length > 0 || wasQuoted) endRecord();
  return records;
}

function quote(value: string): string {
  return /[",\r\n]/.test(value) || value !== value.trim() ? `"${value.replaceAll('"', '""')}"` : value;
}

/** CSV для Excel: UTF-8 с BOM, запятая, CRLF. */
export function toCsv(rows: string[][]): string {
  return `﻿${rows.map((row) => row.map(quote).join(',')).join('\r\n')}\r\n`;
}

/** Текст, который Excel принял бы за формулу, — с апострофом впереди; импорт его снимает. */
export function escapeFormula(text: string): string {
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

/** Отдаёт браузеру файл на скачивание. */
export function downloadCsv(fileName: string, content: string): void {
  download(fileName, new Blob([content], { type: 'text/csv;charset=utf-8' }));
}

export function download(fileName: string, content: Blob): void {
  const url = URL.createObjectURL(content);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
