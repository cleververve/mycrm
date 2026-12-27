// `findBy…` и `waitFor` ждут пять секунд, а не одну: на занятом компьютере первая отрисовка таблицы в секунду не укладывается.
import { configure } from '@testing-library/dom';

configure({ asyncUtilTimeout: 5000 });

// Английский показывает числа и даты так, как принято в браузере, а в тестах он — язык машины: без этого «1,200» было бы у кого-то «1.200».
const LOCALE = 'en-US';
for (const name of ['NumberFormat', 'DateTimeFormat'] as const) {
  const own = ([locale, ...rest]: unknown[]) => [locale ?? LOCALE, ...rest];
  Object.defineProperty(Intl, name, {
    configurable: true,
    writable: true,
    value: new Proxy(Intl[name] as unknown as new (...args: unknown[]) => object, {
      construct: (target, args) => Reflect.construct(target, own(args)),
      apply: (target, self, args) => Reflect.apply(target, self, own(args)),
    }),
  });
}
for (const [kind, names] of [[Number, ['toLocaleString']], [BigInt, ['toLocaleString']], [Date, ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']]] as const) {
  const methods = kind.prototype as unknown as Record<string, (...args: unknown[]) => string>;
  for (const name of names) {
    const real = methods[name]!;
    methods[name] = function (locale, ...rest) {
      return real.call(this, locale ?? LOCALE, ...rest);
    };
  }
}
