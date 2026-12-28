import { Gauge } from '@cleververve/charts';

import { chartPlace } from '../lib/chartLocale';
import { withCurrency } from '../lib/currencies';
import { t } from '../lib/i18n';
import { formatTotal, shareOf, type Digits } from '../lib/reports';

interface Props {
  value: string | null;
  /** Больше нуля. */
  target: string;
  /** С чем сравнивается: с целью плитки или с планом продаж. */
  against: 'goal' | 'plan';
  digits: Digits;
  /** Знаков после запятой у цели; без него — сколько в ней есть. */
  targetDigits?: Digits;
  /** Валюта цели, если иначе её не видно. */
  currency?: string | undefined;
}

/** Число на шкале до цели. */
export function GoalGauge({ value, target, against, digits, targetDigits, currency }: Props) {
  const goal = withCurrency(formatTotal(target, targetDigits ?? null), currency);
  const text = formatTotal(value, digits);
  const share = shareOf(value, target);
  const percent = share === null ? null : `${share}%`;
  const caption =
    against === 'goal'
      ? percent === null
        ? t('of the goal {goal}', { goal })
        : t('{share} of the goal {goal}', { share: percent, goal })
      : percent === null
        ? t('of the plan {plan}', { plan: goal })
        : t('{share} of the plan {plan}', { share: percent, plan: goal });
  return (
    <div className="dashboard-goal">
      <Gauge
        {...chartPlace()}
        className="report-chart"
        colorScheme="auto"
        height={170}
        startAngle={-110}
        endAngle={110}
        innerRadius="78%"
        cornerRadius="50%"
        value={value}
        valueMax={Number(target)}
        text={text}
        title={t('{value} of {goal}', { value: text, goal })}
      />
      <p className="hint">{caption}</p>
    </div>
  );
}
