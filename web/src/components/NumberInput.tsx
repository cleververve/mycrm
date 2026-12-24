import { useState } from 'react';

interface Props {
  id: string;
  min: number;
  max: number;
  /** `null` — пусто; бывает, только если есть `onClear`. */
  value: number | null;
  invalid?: boolean;
  placeholder?: string;
  onChange: (value: number) => void;
  onClear?: () => void;
}

/** Целое число в пределах. Недописанное остаётся в поле, наружу уходит ближайшее годное — его и покажет поле, потеряв фокус. */
export function NumberInput({ id, min, max, value, invalid, placeholder, onChange, onClear }: Props) {
  const [text, setText] = useState<string | null>(null);
  return (
    <input
      id={id}
      type="number"
      min={min}
      max={max}
      placeholder={placeholder}
      value={text ?? value ?? ''}
      aria-invalid={invalid}
      onChange={(e) => {
        setText(e.target.value);
        if (e.target.value === '') onClear?.();
        else onChange(Math.min(max, Math.max(min, Math.trunc(Number(e.target.value)))));
      }}
      onBlur={() => setText(null)}
    />
  );
}
