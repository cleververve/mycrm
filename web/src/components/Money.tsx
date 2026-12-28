import { currencySuffix } from '../lib/currencies';

/** Сумма с кодом её валюты; валюта неизвестна — одно число. `text` — уже оформленное число. */
export function Money({ text, currency }: { text: string; currency: unknown }) {
  const code = currencySuffix(text, currency);
  if (code === '') return <>{text}</>;
  return (
    // И в письме справа налево код стоит после числа. Код — свой элемент: в таблицах его не выделить, и копируется одно число (styles.css).
    <bdi dir="ltr" className="money">
      {text}
      <span className="money-code">{code}</span>
    </bdi>
  );
}
