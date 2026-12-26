import { useId, type Ref } from 'react';

import { GridFilterInputDate, gridClasses, type GridFilterInputValueProps } from '@cleververve/datagrid';

import { t } from '../lib/i18n';
import {
  DAY_COUNT_PERIODS,
  MAX_DAYS,
  PERIOD_GROUPS,
  changePeriod,
  fromDateChoice,
  needsDays,
  toDateChoice,
  type DateChoice,
} from '../lib/periods';

/** Значение условия по дате: точный день или период, который отсчитывается от сегодняшнего. */
export function DateFilterInput({ focusElementRef, ...props }: GridFilterInputValueProps) {
  const { item, applyValue, disabled } = props;
  const daysId = useId();
  const choice = toDateChoice(item.value);
  const apply = (next: DateChoice) => applyValue({ ...item, value: fromDateChoice(next) });
  return (
    <div className="date-filter">
      <select
        ref={focusElementRef as Ref<HTMLSelectElement>}
        aria-label={t('Date or period')}
        value={choice.period}
        disabled={disabled}
        onChange={(e) => apply(changePeriod(choice, e.target.value))}
      >
        <option value="">{t('Exact date')}</option>
        {DAY_COUNT_PERIODS.map((p) => (
          <option key={p.value} value={p.value}>
            {p.label}
          </option>
        ))}
        {PERIOD_GROUPS.map((group) => (
          <optgroup key={group.label} label={group.label}>
            {group.options.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      {choice.period === '' && <GridFilterInputDate {...props} />}
      {needsDays(choice.period) && (
        <div className="date-filter-days">
          <input
            id={daysId}
            className={gridClasses.filterInput}
            type="number"
            min={1}
            max={MAX_DAYS}
            value={choice.days}
            disabled={disabled}
            onChange={(e) => apply({ ...choice, days: e.target.value })}
          />
          <label htmlFor={daysId}>{t('days incl. today')}</label>
        </div>
      )}
    </div>
  );
}
