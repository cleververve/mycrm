import type { PlanRepeat } from '../api';
import { NTH, REPEAT_KINDS, WEEKDAYS, describeRepeat, repeatKind, withRepeatKind, type RepeatKind } from '../lib/actionPlans';

const UNIT = { day: 'days', completion: 'days', week: 'weeks', month: 'months' };
const MAX_EVERY = { day: 365, completion: 365, week: 52, month: 60 };

interface Props {
  id: string;
  value: PlanRepeat | null;
  invalid: boolean;
  onChange: (value: PlanRepeat | null) => void;
}

/** Когда задача повторяется: «каждый первый четверг», «через 30 дней после выполнения». */
export function RepeatEditor({ id, value, invalid, onChange }: Props) {
  /** Пустое поле остаётся прежним числом: сервер без него повторение не примет. */
  const number = (text: string, max: number) => Math.min(max, Math.max(1, Math.trunc(Number(text)) || 1));
  const place = (text: string) => (text === 'last' ? 'last' : Number(text));
  const weekdayOptions = WEEKDAYS.map((label, i) => (
    <option key={label} value={i + 1}>
      {label}
    </option>
  ));
  return (
    <div className="plan-repeat">
      <div className="field">
        <label htmlFor={`${id}-repeat`}>Repeats</label>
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
              <label htmlFor={`${id}-nth`}>On the</label>
              <select id={`${id}-nth`} value={value.nth} onChange={(e) => onChange({ ...value, nth: place(e.target.value) })}>
                {NTH.map((n) => (
                  <option key={n.value} value={n.value}>
                    {n.label}
                  </option>
                ))}
              </select>
              <select
                aria-label="Day of the week"
                value={value.weekday}
                onChange={(e) => onChange({ ...value, weekday: Number(e.target.value) })}
              >
                {weekdayOptions}
              </select>
            </div>
          )}
          {value.unit === 'month' && 'day' in value && (
            <div className="field">
              <label htmlFor={`${id}-day`}>On day</label>
              <select id={`${id}-day`} value={value.day} onChange={(e) => onChange({ ...value, day: place(e.target.value) })}>
                {Array.from({ length: 31 }, (_, i) => (
                  <option key={i} value={i + 1}>
                    {i + 1}
                  </option>
                ))}
                <option value="last">The last day</option>
              </select>
              {typeof value.day === 'number' && value.day > 28 && <div className="hint">In a shorter month — its last day.</div>}
            </div>
          )}
          {value.unit === 'week' && (
            <fieldset className="field plain-fieldset">
              <legend>On</legend>
              <div className="plan-weekdays">
                {WEEKDAYS.map((label, i) => (
                  <label key={label}>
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
                    {label.slice(0, 3)}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <div className="field">
            <label htmlFor={`${id}-every`}>{value.unit === 'completion' ? 'Days after it is done' : `Every how many ${UNIT[value.unit]}`}</label>
            <input
              id={`${id}-every`}
              type="number"
              min={1}
              max={MAX_EVERY[value.unit]}
              value={value.every}
              onChange={(e) => onChange({ ...value, every: number(e.target.value, MAX_EVERY[value.unit]) })}
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-count`}>How many times</label>
            <input
              id={`${id}-count`}
              type="number"
              min={1}
              max={500}
              placeholder="Until the plan is stopped"
              value={value.count ?? ''}
              onChange={(e) => {
                const { count: _, ...rest } = value;
                onChange(e.target.value === '' ? rest : { ...rest, count: number(e.target.value, 500) });
              }}
            />
          </div>
          <p className="hint plan-repeat-text">{describeRepeat(value)}</p>
        </>
      )}
    </div>
  );
}
