// Вставка чисел (docs/currencies.md): число копируют таким, каким его показывает CRM, а поля ввода и сервер понимают только «1200.5».

import { locale } from './i18n';

/** Знак валюты или её код: «€», «JPY»; у крон и злотых знак — буквы. */
const CURRENCY = '(?:\\p{Sc}|[A-Z]{3}|kr\\.?|zł)?';
const SPACE = '[ \\u00a0\\u2009\\u202f]*';

/**
 * Число, показанное на языке пользователя, — в виде, который понимают поля; `null` — это не оно. Разделитель тысяч — принятый в языке, пробел или
 * апостроф, один на всё число; с нуля разделённое на группы не начинается: «0.125» — дробь и там, где точкой делят тысячи. `grouped` — показывают ли
 * это число с разделителями: курс — нет, и «1,087» в нём не тысяча.
 */
export function pastedNumber(text: string, grouped = true): string | null {
  const parts = new Intl.NumberFormat(locale()).formatToParts(1234567.5);
  const mark = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const groups = grouped ? `[1-9]\\d{0,2}(?<mark>[${mark('group')} \\u00a0\\u2009\\u202f'’])\\d{3}(?:\\k<mark>\\d{3})*|` : '';
  const shown = new RegExp(`^${CURRENCY}${SPACE}(?<sign>[-−+]?)${SPACE}${CURRENCY}${SPACE}(?<whole>${groups}\\d+)(?:[${mark('decimal')}](?<rest>\\d+))?${SPACE}${CURRENCY}$`, 'u');
  // Знаки направления письма невидимы, но в скопированном есть.
  const found = shown.exec(text.replace(/[\u200e\u200f\u061c]/g, '').trim())?.groups;
  if (!found) return null;
  const { sign = '', whole = '', rest } = found;
  return `${/[-−]/.test(sign) ? '-' : ''}${whole.replace(/\D/g, '')}${rest === undefined ? '' : `.${rest}`}`;
}

/** Поле, куда вводят число. */
const numeric = (target: EventTarget | null): HTMLInputElement | null =>
  target instanceof HTMLInputElement && (target.type === 'number' || /^(decimal|numeric)$/.test(target.getAttribute('inputmode') ?? '')) ? target : null;

/** Ставит текст вместо выделенного — пустой убирает, — как сделал бы браузер: с событием `input` и, где он умеет, с отменой по Ctrl+Z. */
function insert(input: HTMLInputElement, text: string): void {
  const done = typeof document.execCommand === 'function' && (text === '' ? document.execCommand('delete') : document.execCommand('insertText', false, text));
  if (done) return;
  // У `type="number"` места курсора не узнать: заменяется всё.
  if (input.selectionStart === null) Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
  else input.setRangeText(text, input.selectionStart, input.selectionEnd ?? input.selectionStart, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Число из поля лежит в буфере и само, рядом с текстом: в поле оно уже с точкой, и «1.125» оттуда — не тысяча и по-датски, и в другой вкладке. */
const TYPE = 'application/x-crm-number';

/** Выделенное в поле: каким его видно и каким его понимают поля. У `type="number"` браузер отдаёт только всё сразу, а показывает по-своему: «1,125». */
function selected(input: HTMLInputElement): { text: string; number: string } | null {
  if (input.selectionStart !== null) {
    const text = input.value.slice(input.selectionStart, input.selectionEnd ?? undefined);
    return text === '' ? null : { text, number: text };
  }
  const text = document.getSelection()?.toString() ?? '';
  return text !== '' && text.replace(',', '.') === input.value ? { text, number: input.value } : null;
}

function onCopy(event: ClipboardEvent): void {
  const input = numeric(event.target);
  if (!input || event.defaultPrevented || !event.clipboardData || (event.type === 'cut' && input.readOnly)) return;
  const found = selected(input);
  if (!found) return;
  event.preventDefault();
  event.clipboardData.setData('text/plain', found.text);
  event.clipboardData.setData(TYPE, found.number);
  if (event.type === 'cut') insert(input, '');
}

function onPaste(event: ClipboardEvent): void {
  const input = numeric(event.target);
  if (!input || input.readOnly || input.disabled || event.defaultPrevented || !event.clipboardData) return;
  const text = event.clipboardData.getData('text/plain');
  const number = event.clipboardData.getData(TYPE) || pastedNumber(text, input.dataset.ungrouped === undefined);
  if (number === null || number === text) return;
  event.preventDefault();
  insert(input, number);
}

/** Следит за вставкой во все числовые поля страницы, и в редактор ячейки, и в фильтры таблицы. */
export function watchNumberPaste(): () => void {
  document.addEventListener('copy', onCopy);
  document.addEventListener('cut', onCopy);
  document.addEventListener('paste', onPaste);
  return () => {
    document.removeEventListener('copy', onCopy);
    document.removeEventListener('cut', onCopy);
    document.removeEventListener('paste', onPaste);
  };
}
