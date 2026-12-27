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

/** Ставит текст вместо выделенного, как если бы его вставили: с событием `input` и, где браузер умеет, с отменой по Ctrl+Z. */
function insert(input: HTMLInputElement, text: string): void {
  if (typeof document.execCommand === 'function' && document.execCommand('insertText', false, text)) return;
  // У `type="number"` места курсора не узнать: заменяется всё.
  if (input.selectionStart === null) Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
  else input.setRangeText(text, input.selectionStart, input.selectionEnd ?? input.selectionStart, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Следит за вставкой во все числовые поля страницы, и в редактор ячейки, и в фильтры таблицы. */
export function watchNumberPaste(): () => void {
  /** Скопировано из числового поля: там число уже в виде, который поля понимают, и «1.125» — не тысяча и по-датски. */
  let typed: string | null = null;
  const onCopy = ({ target }: Event) => {
    const input = numeric(target);
    typed = input && (input.selectionStart === null ? input.value : input.value.slice(input.selectionStart, input.selectionEnd ?? undefined));
  };
  const onPaste = (event: ClipboardEvent) => {
    const input = numeric(event.target);
    if (!input || input.readOnly || input.disabled || event.defaultPrevented) return;
    const text = event.clipboardData?.getData('text/plain') ?? '';
    const number = text.trim() === typed ? typed : pastedNumber(text, input.dataset.ungrouped === undefined);
    if (number === null || number === text) return;
    event.preventDefault();
    insert(input, number);
  };
  document.addEventListener('copy', onCopy);
  document.addEventListener('cut', onCopy);
  document.addEventListener('paste', onPaste);
  return () => {
    document.removeEventListener('copy', onCopy);
    document.removeEventListener('cut', onCopy);
    document.removeEventListener('paste', onPaste);
  };
}
