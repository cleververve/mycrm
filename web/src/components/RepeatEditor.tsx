import type { PlanRepeat } from '../api';
import { NTH, REPEAT_KINDS, WEEKDAYS, describeRepeat, repeatKind, withRepeatKind, type RepeatKind } from '../lib/actionPlans';
import { t } from '../lib/i18n';
import { NumberInput } from './NumberInput';

const SHORT_WEEKDAYS = [
  t('Mon', {}, 'weekday'),
  t('Tue', {}, 'weekday'),
  t('Wed', {}, 'weekday'),
  t('Thu', {}, 'weekday'),
  t('Fri', {}, 'weekday'),
  t('Sat', {}, 'weekday'),
  t('Sun', {}, 'weekday'),
];
const EVERY_LABEL = {
  day: t('Every how many days'),
  completion: t('Days after it is done'),
  week: t('Every how many weeks'),
  month: t('Every how many months'),
};
const MAX_EVERY = { day: 365, completion: 365, week: 52, month: 60 };

interface Props {
  id: string;
  value: PlanRepeat | null;
  invalid: boolean;
  onChange: (value: PlanRepeat | null) => void;
}

/** Когда задача повторяется: «каждый первый четверг», «через 30 дней после выполнения». */
export function RepeatEditor({ id, value, invalid, onChange }: Props) {
  const place = (text: string) => (text === 'last' ? 'last' : Number(text));
  const weekdayOptions = WEEKDAYS.map((label, i) => (
    <option key={i} value={i + 1}>
      {label}
    </option>
  ));
  return (
    <div className="plan-repeat">
      <div className="field">
        <label htmlFor={`${id}-repeat`}>{t('Repeats')}</label>
        <select
          id={`${id}-repeat`}
          value={repeatKind(value)}
          aria-invalid={invalid}
          onChange={(e) => onChange(withRepeatKind(value, e.target.value as RepeatKind))}
        >
          {REPEAT_KINDS.map((kind) => (
            <option key={kind.value} value={kind.value}>
              {kind.label}
            </option>
          ))}
        </select>
      </div>
      {value && (
        <>
          {value.unit === 'month' && 'nth' in value && (
            <div className="field plan-pair">
              <label htmlFor={`${id}-nth`}>{t('On the')}</label>
              <select id={`${id}-nth`} value={value.nth} onChange={(e) => onChange({ ...value, nth: place(e.target.value) })}>
                {NTH.map((n) => (
                  <option key={n.value} value={n.value}>
                    {n.label}
                  </option>
                ))}
              </select>
              <select
                aria-label={t('Day of the week')}
                value={value.weekday}
                onChange={(e) => onChange({ ...value, weekday: Number(e.target.value) })}
              >
                {weekdayOptions}
              </select>
            </div>
          )}
          {value.unit === 'month' && 'day' in value && (
            <div className="field">
              <label htmlFor={`${id}-day`}>{t('On day')}</label>
              <select id={`${id}-day`} value={value.day} onChange={(e) => onChange({ ...value, day: place(e.target.value) })}>
                {Array.from({ length: 31 }, (_, i) => (
                  <option key={i} value={i + 1}>
                    {i + 1}
                  </option>
                ))}
                <option value="last">{t('The last day')}</option>
              </select>
              {typeof value.day === 'number' && value.day > 28 && <div className="hint">{t('In a shorter month — its last day.')}</div>}
            </div>
          )}
          {value.unit === 'week' && (
            <fieldset className="field plain-fieldset">
              <legend>{t('On', {}, 'moment')}</legend>
              <div className="plan-weekdays">
                {WEEKDAYS.map((label, i) => (
                  <label key={i}>
                    <input
                      type="checkbox"
                      aria-label={label}
                      checked={value.weekdays.includes(i + 1)}
                      onChange={(e) =>
                        onChange({
                          ...value,
                          weekdays: e.target.checked ? [...value.weekdays, i + 1].sort((a, b) => a - b) : value.weekdays.filter((d) => d !== i + 1),
                        })
                      }
                    />{' '}
                    {SHORT_WEEKDAYS[i]}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <div className="field">
            <label htmlFor={`${id}-every`}>{EVERY_LABEL[value.unit]}</label>
            <NumberInput id={`${id}-every`} min={1} max={MAX_EVERY[value.unit]} value={value.every} onChange={(every) => onChange({ ...value, every })} />
          </div>
          <div className="field">
            <label htmlFor={`${id}-count`}>{t('How many times')}</label>
            <NumberInput
              id={`${id}-count`}
              min={1}
              max={500}
              placeholder={t('No limit')}
              value={value.count ?? null}
              onChange={(count) => onChange({ ...value, count })}
              onClear={() => {
                const { count: _, ...rest } = value;
                onChange(rest);
              }}
            />
          </div>
          <p className="hint plan-repeat-text">{describeRepeat(value)}</p>
        </>
      )}
    </div>
  );
}
