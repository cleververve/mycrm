import { t } from './i18n';

/** Фокус — в первое поле с ошибкой; у видимых полей ошибок нет — показывает сообщение над формой. */
export function showFailure(form: HTMLElement | null, page: HTMLElement | null = form): void {
  // Панель невыбранной вкладки спрятана: в ней фокусу не место.
  const failed = [...(form?.querySelectorAll('.field > .field-error') ?? [])].find((e) => e.closest('[hidden]') === null);
  const input = failed?.parentElement?.querySelector<HTMLElement>('input, select, textarea, button');
  if (input) input.focus();
  // В jsdom прокрутки нет.
  else page?.querySelector('.error-banner')?.scrollIntoView?.({ block: 'nearest' });
}

/** Подпись у кнопки Save: ошибка может быть выше, за краем экрана. */
export function attentionText(count: number): string {
  return t('{count, plural, one {# field needs attention} other {# fields need attention}}', { count });
}
