import { useId } from 'react';

interface Props<T extends string | number> {
  /** Имя группы для скринридера. */
  label: string;
  options: readonly { value: T; label: string; hint?: string | null }[];
  value: T | null;
  /** Id сообщения об ошибке; есть — выбор ошибочный. */
  describedBy?: string;
  onChange: (value: T) => void;
}

/** Выбор одного из немногих, с пояснением под каждым. */
export function RadioOptions<T extends string | number>({ label, options, value, describedBy, onChange }: Props<T>) {
  const id = useId();
  return (
    <div className="radio-options" role="radiogroup" aria-label={label} aria-invalid={describedBy !== undefined} aria-describedby={describedBy}>
      {options.map((option) => (
        <div key={option.value}>
          <label>
            <input
              type="radio"
              name={id}
              checked={option.value === value}
              aria-describedby={option.hint ? `${id}-${option.value}` : undefined}
              onChange={() => onChange(option.value)}
            />
            {option.label}
          </label>
          {option.hint && (
            <div className="hint" id={`${id}-${option.value}`}>
              {option.hint}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
