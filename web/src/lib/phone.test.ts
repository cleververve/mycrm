import { describe, expect, it } from 'vitest';

import { dialAddress } from './phone';

describe('dialAddress', () => {
  it('keeps the digits and the plus of a number written with spaces, brackets and dashes', () => {
    expect(dialAddress('+380 (44) 123-45-67')).toBe('tel:+380441234567');
    expect(dialAddress('044 123 45 67')).toBe('tel:0441234567');
    expect(dialAddress('8\u00A0800/555\u201335.35')).toBe('tel:88005553535');
  });

  it('leaves the extension out', () => {
    expect(dialAddress('555-0100 x12')).toBe('tel:5550100');
    expect(dialAddress('+1 415 555 0100, ext. 7')).toBe('tel:+14155550100');
    expect(dialAddress('8 800 555 35 35 доб. 12')).toBe('tel:88005553535');
  });

  it('drops the zero that is dialled only inside the country', () => {
    expect(dialAddress('+33 (0)1 23 45 67 89')).toBe('tel:+33123456789');
    expect(dialAddress('+44 ( 0 ) 20 7946 0958')).toBe('tel:+442079460958');
  });

  it('keeps the zero in brackets that belongs to the country code 380', () => {
    expect(dialAddress('+38 (0)44 123-45-67')).toBe('tel:+380441234567');
    expect(dialAddress('0038 (0)44 123 45 67')).toBe('tel:00380441234567');
    expect(dialAddress('+380 (0)44 123-45-67')).toBe('tel:+380441234567');
    expect(dialAddress('+381 (0)11 123 4567')).toBe('tel:+381111234567');
  });

  it('dials the first of two numbers, and keeps the area code before a slash', () => {
    expect(dialAddress('044 123 45 67 / 044 123 45 68')).toBe('tel:0441234567');
    expect(dialAddress('+380441234567/+380441234568')).toBe('tel:+380441234567');
    expect(dialAddress('030/1234567')).toBe('tel:0301234567');
    expect(dialAddress('0049 2152 / 12345')).toBe('tel:0049215212345');
    expect(dialAddress('00493012/34567')).toBe('tel:0049301234567');
  });

  it('reads through the invisible marks and the dashes of a copied number', () => {
    expect(dialAddress('\u202A+1\u2003415\u2212555\u200B0100\u202C')).toBe('tel:+14155550100');
    expect(dialAddress('+1\u00AD415\u2011555\u20600100')).toBe('tel:+14155550100');
  });

  it('skips the words before the number', () => {
    expect(dialAddress('office: +44 20 7946 0958')).toBe('tel:+442079460958');
  });

  it('finds no number in a text without one', () => {
    expect(dialAddress('ask the reception')).toBeNull();
    expect(dialAddress('')).toBeNull();
    expect(dialAddress('room 7')).toBeNull();
  });
});
