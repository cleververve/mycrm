import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');

/** Относительная яркость цвета `#rrggbb` (WCAG). */
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
};

it('the counter of the menu is readable in both themes', () => {
  const [light, dark] = [...css.matchAll(/:root \{([^}]*)\}/g)].map((m) => m[1]!);
  const rule = css.match(/\.menu-count \{([^}]*)\}/)![1]!;
  const colour = (property: string, theme: string) => {
    const value = rule.match(new RegExp(`(?<![-\\w])${property}: ([^;]+);`))![1]!;
    const name = value.match(/^var\((--[\w-]+)\)$/)?.[1];
    const hex = name ? theme.match(new RegExp(`${name}: (#\\w+);`))![1]! : value;
    return hex.length === 4 ? hex.replace(/\w/g, '$&$&') : hex;
  };
  for (const theme of [light!, dark!]) expect(contrast(colour('color', theme), colour('background', theme))).toBeGreaterThan(4.5);
});
