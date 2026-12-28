// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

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
