import { Gauge } from '@cleververve/charts';

import { formatTotal, shareOf } from '../lib/reports';

interface Props {
  value: string | null;
  /** Больше нуля. */
  target: string;
  /** С чем сравнивается: «the goal», «the plan». */
  name: string;
  digits: number | null;
  /** Знаков после запятой у цели; без него — сколько в ней есть. */
  targetDigits?: number;
  /** Валюта цели, если иначе её не видно. */
  currency?: string | undefined;
}

/** Число на шкале до цели. */
export function GoalGauge({ value, target, name, digits, targetDigits, currency }: Props) {
  const goal = `${formatTotal(target, targetDigits ?? null)}${currency ? ` ${currency}` : ''}`;
  const text = formatTotal(value, digits);
  const share = shareOf(value, target);
  return (
    <div className="dashboard-goal">
      <Gauge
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
        title={`${text} of ${goal}`}
      />
      <p className="hint">
        {share === null ? '' : `${share}% `}of {name} {goal}
      </p>
    </div>
  );
}
