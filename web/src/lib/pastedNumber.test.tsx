// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { FieldMeta, ObjectDescribe } from '../api';
import { FieldInput } from '../components/FieldInput';
import { RecordList } from '../pages/RecordList';
import { installDomStubs, restoreDomStubs } from '../test/dom';
import { attributesText } from './attributes';
import { describeAction } from './configRules';
import { shortRate } from './currencies';
import { formatValue, validateValues } from './fields';
import { describeCondition } from './filters';
import { plainValue } from './history';
import { setTexts } from './i18n';
import { numberText } from './numbers';
import { pastedNumber, watchNumberPaste } from './pastedNumber';
import { describePrice } from './priceRules';
import { money, quantityText } from './quoteLines';
import { ALL_VIEW } from './views';

const mocks = vi.hoisted(() => ({ describe: vi.fn(), listRecords: vi.fn(), listViews: vi.fn(), names: vi.fn() }));
vi.mock('../api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../api')>()), api: mocks }));
const app = vi.hoisted(() => ({ objects: [], me: { id: 'U1', name: 'Ann', username: 'ann', is_admin: false }, reload: () => {} }));
vi.mock('../App', () => ({ useObjects: () => app }));

const speak = (code: string) => setTexts({ code, locale: null, direction: 'ltr', texts: {} });
const field = { name: 'price', label: 'Price', type: 'decimal', scale: 4, money: true, read_only: false, required: false } as unknown as FieldMeta;

function Form({ start = '', type }: { start?: string; type?: string }) {
  const [value, setValue] = useState(start);
  if (type) return <input aria-label="Price" type={type} value={value} onChange={(e) => setValue(e.target.value)} />;
  return <FieldInput field={field} fields={[field]} values={{ price: value }} names={{}} error={undefined} onChange={(next) => setValue(next as string)} />;
}
const input = () => screen.getByLabelText<HTMLInputElement>('Price');
/** Вставка, как в браузере: не перехваченную он вставляет сам. */
const paste = (target: HTMLInputElement, copied: string | Map<string, string>) => {
  const buffer = typeof copied === 'string' ? new Map([['text/plain', copied]]) : copied;
  const text = buffer.get('text/plain') ?? '';
  const event = createEvent.paste(target, { clipboardData: { getData: (type: string) => buffer.get(type) ?? '' } });
  fireEvent(target, event);
  if (!event.defaultPrevented) fireEvent.change(target, { target: { value: target.value.slice(0, target.selectionStart ?? 0) + text + target.value.slice(target.selectionEnd ?? target.value.length) } });
  return event.defaultPrevented;
};

/** Копия или вырезка: что легло в буфер; пусто — копирует сам браузер. */
const take = (kind: 'copy' | 'cut', target: HTMLElement) => {
  const buffer = new Map<string, string>();
  const event = createEvent[kind](target, { clipboardData: { setData: (type: string, text: string) => buffer.set(type, text) } });
  fireEvent(target, event);
  expect(event.defaultPrevented).toBe(buffer.size > 0);
  return buffer;
};

let stop = () => {};
beforeEach(() => {
  installDomStubs();
  stop = watchNumberPaste();
});
afterEach(() => {
  stop();
  cleanup();
  restoreDomStubs();
  vi.resetAllMocks();
  speak('en');
});

it.each(['en', 'uk', 'ru', 'da', 'nb', 'pl', 'tr'])('what the page shows is pasted as the same number: %s', (code) => {
  speak(code);
  render(<Form />);
  for (const [value, currency] of [[1200, 'JPY'], [1200, 'EUR'], [1234567.5, 'EUR'], [0.125, 'EUR'], [1200.125, 'KWD'], [1234567.8912, 'EUR'], [-1200, 'JPY'], [-1234.5, 'USD'], [7, 'JPY']] as const) {
    for (const shown of [formatValue(field, value, undefined, currency), formatValue(field, value), money(value, currency), quantityText(value), value.toLocaleString(code, { style: 'currency', currency, currencyDisplay: 'code', maximumFractionDigits: 6 })]) {
      input().setSelectionRange(0, input().value.length);
      paste(input(), shown);
      expect([Number(input().value.replace(',', '.')), shown]).toEqual([value, shown]);
      expect(validateValues({ fields: [field] } as unknown as ObjectDescribe, { price: input().value })).toBeNull();
    }
  }
});

it('knows a number from what only looks like it', () => {
  const read = (code: string, ...texts: string[]) => {
    speak(code);
    return texts.map((text) => pastedNumber(text));
  };
  expect(read('en', '1,200', '1,200,300.5', '€1,200.00', '-$1,200', 'JPY 1,200', '1’200', '1 200', '+5', ' 12\n')).toEqual(['1200', '1200300.5', '1200.00', '-1200', '1200', '1200', '1200', '5', '12']);
  expect(read('en', '1,20', '12,00', '1,2000', '1,200 300', '0,125', '1.200,5', 'abc', '', '1e3', '12 months', '1,200\n1,300')).toEqual(Array(11).fill(null));
  expect(read('da', '1.200', '1.200,5', '−1.200 kr.', '0.125', '1.25', '1,125')).toEqual(['1200', '1200.5', '-1200', null, null, '1.125']);
  // Код чужой длины или из строчных букв — уже не валюта.
  expect(read('uk', '1\u00a0200,5', '1\u202f200 ₴', '1 200 шт', '1,200')).toEqual(['1200.5', '1200', null, '1.200']);
});

it('puts the number where the text would go, and leaves the rest to the browser', () => {
  render(<Form start="99" />);
  input().setSelectionRange(1, 1);
  expect(paste(input(), '1,200')).toBe(true);
  expect([input().value, input().selectionStart]).toEqual(['912009', 5]);
  input().setSelectionRange(1, 5);
  paste(input(), '3,000.5');
  expect(input().value).toBe('93000.59');
  expect([paste(input(), 'abc'), paste(input(), '1200'), paste(input(), '1,2')]).toEqual([false, false, false]);
});

it('inserts the way that can be undone, where the browser can', () => {
  const insertText = vi.fn(() => true);
  Object.assign(document, { execCommand: insertText });
  try {
    render(<Form />);
    paste(input(), '1,200');
    expect(insertText).toHaveBeenCalledWith('insertText', false, '1200');
  } finally {
    delete (document as { execCommand?: unknown }).execCommand;
  }
});

it('works in a field that the browser cleans up itself', () => {
  speak('da');
  render(<Form type="number" start="5" />);
  expect(paste(input(), '1.200,5')).toBe(true);
  expect(input().value).toBe('1200.5');
});

it('leaves alone text fields and closed fields', () => {
  speak('da');
  render(<><Form type="text" /><input aria-label="Closed" inputMode="decimal" readOnly value="1.125" /></>);
  const closed = screen.getByLabelText<HTMLInputElement>('Closed');
  expect([paste(input(), '1.200'), paste(closed, '1.200')]).toEqual([false, false]);
  expect([take('copy', document.body).size, take('copy', input()).size]).toEqual([0, 0]);
  closed.setSelectionRange(0, 5);
  expect([take('cut', closed).size, closed.value, take('copy', closed).get('text/plain')]).toEqual([0, '1.125', '1.125']);
});

it('what is copied from a field is the same number in another tab', () => {
  speak('da');
  render(<Form start="1.125" />);
  // Ничего не выделено — буфер не трогают.
  input().setSelectionRange(2, 2);
  expect(take('copy', input()).size).toBe(0);
  input().setSelectionRange(0, 5);
  const copied = take('copy', input());
  expect(copied.get('text/plain')).toBe('1.125');
  cleanup();
  stop();
  stop = watchNumberPaste();
  render(<Form />);
  paste(input(), copied);
  expect(input().value).toBe('1.125');
  // Тот же текст со страницы — уже показанное число.
  input().setSelectionRange(0, 5);
  paste(input(), '1.125');
  expect(input().value).toBe('1125');
  input().setSelectionRange(1, 3);
  expect(take('cut', input()).get('text/plain')).toBe('12');
  expect(input().value).toBe('15');
});

it('copies a number from a field that shows it its own way', () => {
  speak('da');
  render(<Form type="number" start="1.125" />);
  const seen = vi.spyOn(document, 'getSelection').mockReturnValue({ toString: () => '1,125' } as Selection);
  const copied = take('cut', input());
  expect([[...copied.values()], input().value]).toEqual([['1,125', '1.125'], '']);
  paste(input(), copied);
  expect(input().value).toBe('1.125');
  // Часть числа: какая она на самом деле, браузер не говорит.
  seen.mockReturnValue({ toString: () => '1,1' } as Selection);
  expect(take('copy', input()).size).toBe(0);
  seen.mockRestore();
});

const FIELD = { ...field, scale: 2, money: false };
const LINE = { fields: [], attributes: [{ ...FIELD, name: 'attr.volume' }, { ...FIELD, name: 'attr.version', type: 'text' }] } as unknown as ObjectDescribe;
const set = (name: string, value: string) => describeAction({ action: { kind: 'set', field: name, value: { kind: 'value', value }, suggest: false }, names: {}, row_count: 0 }, LINE);

it.each(['da', 'en', 'tr'])('a number inside a phrase is pasted as the same number: %s', (code) => {
  speak(code);
  render(<Form />);
  for (const value of [1.125, 1200, 1234567.5, 0.125, 1200.125]) {
    const phrases = {
      attribute: attributesText({ volume: value }).replace('volume: ', ''),
      filter: describeCondition({ field: 'price', op: 'gt', value }, [FIELD], {}).replace(/^Price \S+ /, ''),
      'filter, typed': describeCondition({ field: 'price', op: 'gt', value: String(value) }, [FIELD], {}).replace(/^Price \S+ /, ''),
      discount: describePrice({ effect: 'discount_percent', value: { kind: 'number', value: String(value) }, row_count: 0 }).replace('% off', ''),
      price: describePrice({ effect: 'price', value: { kind: 'number', value: String(value) }, row_count: 0 }).replace(' per unit', ''),
      quantity: set('quantity', String(value)).replace('Sets quantity: ', ''),
      'set attribute': set('attr.volume', String(value)).replace('Sets attr.volume: ', ''),
      history: plainValue(value),
    };
    for (const [from, shown] of Object.entries(phrases)) {
      input().setSelectionRange(0, input().value.length);
      paste(input(), shown);
      expect([from, shown, Number(input().value)]).toEqual([from, shown, value]);
    }
  }
  // Текст, похожий на число, остаётся текстом.
  expect([attributesText({ version: '1.10' }), set('attr.version', '1.10')]).toEqual(['version: 1.10', 'Sets attr.version: 1.10']);
  expect(describeCondition({ field: 'price', op: 'in', value: ['1200', '2.5'] }, [FIELD], {})).toContain(`${numberText(1200)}; ${numberText(2.5)}`);
});

it('a rate has no thousands', () => {
  for (const [code, rate] of [['en', 1.087], ['da', 1.087], ['uk', 41.5]] as const) {
    speak(code);
    render(<input aria-label="Price" inputMode="decimal" data-ungrouped defaultValue="" />);
    paste(input(), shortRate(rate));
    expect(input().value).toBe(String(rate));
    cleanup();
  }
  // Английское «41,087» — курс из чужого письма или тысячи: решает не вставка.
  speak('en');
  render(<input aria-label="Price" inputMode="decimal" data-ungrouped defaultValue="" />);
  expect([paste(input(), '41,087'), pastedNumber('41,087', false), pastedNumber('41,087')]).toEqual([false, null, '41087']);
});

it('works in a cell of a list', async () => {
  const all = { read: true, create: true, edit: true, delete: true, view_all: true, modify_all: true };
  mocks.describe.mockResolvedValue({ name: 'gizmo', label: 'Gizmo', permissions: all, custom: false, sharing: 'read', closing: null, child_relationships: [], fields: [{ ...field, name: 'name', label: 'Name', type: 'text', money: false }, field] });
  mocks.listViews.mockResolvedValue([{ ...ALL_VIEW, id: 'v1', columns: ['name', 'price'] }]);
  mocks.names.mockResolvedValue({});
  mocks.listRecords.mockResolvedValue({ records: [{ id: 'R1', name: 'Row', price: 5, _access: { read: true, edit: true, delete: true, share: true } }], total: 1, limit: 50, offset: 0 });
  render(<RouterProvider router={createMemoryRouter([{ path: '/o/:object', element: <RecordList /> }], { initialEntries: ['/o/gizmo'] })} />);
  fireEvent.doubleClick(await screen.findByText('5.0000'));
  const editor = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Price' });
  editor.setSelectionRange(0, editor.value.length);
  paste(editor, '1,200.50');
  expect(editor.value).toBe('1200.50');
  fireEvent.keyDown(editor, { key: 'Enter' });
  // Ещё не сохранённая правка показана так же: её тоже могут скопировать.
  await screen.findByText('1,200.5000');
});
