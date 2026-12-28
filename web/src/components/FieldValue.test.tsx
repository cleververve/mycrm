// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { CallLinkContext, DialContext } from '../phone/context';
import { testField } from '../test/describe';
import { FieldValue } from './FieldValue';

afterEach(cleanup);

const shown = (field: ReturnType<typeof testField>, value: unknown) => {
  const { container } = render(<FieldValue field={field} value={value} names={{}} />);
  const link = container.querySelector('a');
  return [container.textContent, link?.getAttribute('href') ?? null];
};

it('shows a phone number as a link that dials it', () => {
  const phone = testField('phone', 'text', { text_format: 'phone' });
  expect(shown(phone, '+380 (44) 123-45-67 ext. 5')).toEqual(['+380 (44) 123-45-67 ext. 5', 'tel:+380441234567']);
  // Номера в тексте нет — ссылке некуда вести.
  expect(shown(phone, 'ask the reception')).toEqual(['ask the reception', null]);
  expect(shown(phone, null)).toEqual(['', null]);
});

it('leaves other text alone, even when it looks like a number', () => {
  expect(shown(testField('code', 'text'), '+380 44 123 45 67')).toEqual(['+380 44 123 45 67', null]);
});

it('dials in the Phone panel on a click, and stays a link for a click with a key', () => {
  const phone = testField('phone', 'text', { text_format: 'phone' });
  const dial = vi.fn();
  const view = (own: boolean, works = true) => (
    <DialContext.Provider value={works ? dial : null}>
      <CallLinkContext.Provider value={own ? { lead_id: 'L1' } : undefined}>
        <FieldValue field={phone} value="+380 (44) 123-45-67" names={{}} />
      </CallLinkContext.Provider>
    </DialContext.Provider>
  );
  const { container, rerender } = render(view(true));
  /** Отдан ли щелчок браузеру. */
  const clicked = (init = {}) => {
    const link = container.querySelector('a')!;
    const event = createEvent.click(link, init);
    fireEvent(link, event);
    return !event.defaultPrevented;
  };
  expect([clicked(), dial.mock.calls]).toEqual([false, [['+380441234567', { lead_id: 'L1' }]]]);
  expect([clicked({ ctrlKey: true }), clicked({ metaKey: true }), clicked({ shiftKey: true })]).toEqual([true, true, true]);
  expect(dial).toHaveBeenCalledTimes(1);
  // Не собственный номер записи: чей он, найдёт сервер.
  rerender(view(false));
  expect([clicked(), dial.mock.lastCall]).toEqual([false, ['+380441234567', undefined]]);
  rerender(view(true, false));
  expect([clicked(), dial.mock.calls.length]).toEqual([true, 2]);
});
