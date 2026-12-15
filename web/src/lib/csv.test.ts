import { describe, expect, it } from 'vitest';

import { CsvError, decodeCsv, detectDelimiter, escapeFormula, parseCsv, toCsv } from './csv';

const bytes = (values: number[]) => new Uint8Array(values).buffer;

describe('decodeCsv', () => {
  it('reads UTF-8 and drops the BOM', () => {
    const encoded = new TextEncoder().encode('﻿Имя,Город');
    expect(decodeCsv(encoded.buffer as ArrayBuffer, 'auto')).toEqual({ text: 'Имя,Город', encoding: 'utf-8' });
  });

  it('falls back to Windows-1251 when the bytes are not UTF-8', () => {
    // «Мир» в Windows-1251.
    expect(decodeCsv(bytes([0xcc, 0xe8, 0xf0]), 'auto')).toEqual({ text: 'Мир', encoding: 'windows-1251' });
  });

  it('keeps the chosen encoding', () => {
    expect(decodeCsv(bytes([0xcc, 0xe8, 0xf0]), 'windows-1251').text).toBe('Мир');
    expect(decodeCsv(bytes([0xcc, 0xe8, 0xf0]), 'utf-8').text).toBe('���');
  });
});

describe('detectDelimiter', () => {
  it('picks the most frequent delimiter of the header outside quotes', () => {
    expect(detectDelimiter('Name;City;"a,b,c"\n1,2,3,4,5')).toBe(';');
    expect(detectDelimiter('Name\tCity\tPhone')).toBe('\t');
    expect(detectDelimiter('Name,City')).toBe(',');
    expect(detectDelimiter('Name')).toBe(',');
  });
});

describe('parseCsv', () => {
  it('reads quotes, doubled quotes, delimiters and line breaks inside quotes', () => {
    expect(parseCsv('a,"b,c","say ""hi""","two\r\nlines"\r\n1,2,3,4\r\n', ',')).toEqual([
      ['a', 'b,c', 'say "hi"', 'two\r\nlines'],
      ['1', '2', '3', '4'],
    ]);
  });

  it('keeps blank lines as records so numbers match Excel rows', () => {
    expect(parseCsv('h\n\nx\ny', ',')).toEqual([['h'], [''], ['x'], ['y']]);
    expect(parseCsv('h\rx\r', ',')).toEqual([['h'], ['x']]);
  });

  it('reads empty fields and a quoted empty field at the end', () => {
    expect(parseCsv('a;;""', ';')).toEqual([['a', '', '']]);
    expect(parseCsv('', ',')).toEqual([]);
  });

  it('treats a quote inside an unquoted field as text', () => {
    expect(parseCsv('5" pipe,x', ',')).toEqual([['5" pipe', 'x']]);
  });

  it('reports an unclosed quote and text after a closing quote with the row', () => {
    expect(() => parseCsv('h\n"open', ',')).toThrow(CsvError);
    expect(() => parseCsv('h\n"open', ',')).toThrow('Row 2');
    expect(() => parseCsv('"a"b', ',')).toThrow('after a closing quote');
  });
});

describe('toCsv', () => {
  it('writes a BOM, CRLF and quotes only where needed', () => {
    expect(toCsv([['Id', 'Name'], ['1', 'a, "b"'], ['2', ' padded'], ['3', 'x\ny']])).toBe(
      '﻿Id,Name\r\n1,"a, ""b"""\r\n2," padded"\r\n3,"x\ny"\r\n',
    );
  });

  it('round-trips through parseCsv', () => {
    const rows = [['a', 'b'], ['1,5', '"q"'], ['', 'line\r\nbreak']];
    expect(parseCsv(toCsv(rows).slice(1), ',')).toEqual(rows);
  });
});

describe('escapeFormula', () => {
  it('prefixes text that Excel would run as a formula', () => {
    expect(escapeFormula('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(escapeFormula('-x')).toBe("'-x");
    expect(escapeFormula('@me')).toBe("'@me");
    expect(escapeFormula('plain = text')).toBe('plain = text');
  });
});
