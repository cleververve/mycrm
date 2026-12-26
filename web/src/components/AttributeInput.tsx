import type { AttributeType } from '../api';
import { t } from '../lib/i18n';

interface Props {
  id?: string;
  label: string;
  type: AttributeType;
  /** Значения списка. */
  values: string[] | null;
  /** Значения на языке пользователя. */
  valueLabels?: Record<string, string>;
  value: string;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string | undefined;
  onChange: (value: string) => void;
}

/** Ввод значения атрибута: вид зависит от его типа. Пусто — значения нет. */
export function AttributeInput({ id, label, type, values, valueLabels, value, disabled = false, invalid = false, describedBy, onChange }: Props) {
  const common = { id, 'aria-label': label, 'aria-invalid': invalid, 'aria-describedby': describedBy, disabled, value };
  if (type === 'List' || type === 'Checkbox') {
    const options = type === 'Checkbox' ? [['true', t('Yes')], ['false', t('No')]] : (values ?? []).map((v) => [v, valueLabels?.[v] ?? v]);
    // Значение, которое из класса уже убрали или запретило правило, строка сохраняет.
    if (value !== '' && !options.some(([v]) => v === value)) options.push([value, t('{value} (not available)', { value })]);
    return (
      <select {...common} onChange={(e) => onChange(e.target.value)}>
        <option value="">—</option>
        {options.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
    );
  }
  return (
    <input
      {...common}
      type={type === 'Date' ? 'date' : 'text'}
      inputMode={type === 'Number' ? 'decimal' : undefined}
      maxLength={255}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
