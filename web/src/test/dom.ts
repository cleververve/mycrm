// Общее для тестов, которые отрисовывают страницы в jsdom (`// @vitest-environment jsdom`).

const GRID_SIZE = { clientWidth: 1000, clientHeight: 600 };

/**
 * jsdom ничего не раскладывает: у каждого элемента размер 0 × 0, и таблица не рисует ни заголовков,
 * ни строк. Рецепт руководства datagrid («Tests in jsdom», docs/guide/integration.md): всем элементам —
 * 1000 × 600. Снимает `restoreDomStubs`.
 */
export function installDomStubs(): void {
  for (const [name, value] of Object.entries(GRID_SIZE)) {
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => value });
  }
}

/** Размеры jsdom хранит на `Element.prototype`: без подмены на `HTMLElement.prototype` снова 0. */
export function restoreDomStubs(): void {
  for (const name of Object.keys(GRID_SIZE)) {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
  }
}

/** Переспросит ли браузер, если сейчас закрыть вкладку (обработчик `beforeunload`). */
export function closingWarns(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}
