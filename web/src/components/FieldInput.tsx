import type { FieldMeta, NameMap } from '../api';
import { picklistOptions, type FormValue, type FormValues } from '../lib/fields';
import { LookupInput } from './LookupInput';

interface Props {
  field: FieldMeta;
  /** Все значения формы: от них зависят варианты зависимых пиклистов. */
  values: FormValues;
  names: NameMap;
  error: string | undefined;
  onChange: (value: FormValue, lookupName?: string) => void;
}

/** Поле ввода под тип поля объекта. */
export function FieldInput({ field, values, names, error, onChange }: Props) {
  const id = `field-${field.name}`;
  const value = values[field.name];
  const text = typeof value === 'string' ? value : '';
  const invalid = error !== undefined;

  let control;
  switch (field.type) {
    case 'textarea':
      control = (
        <textarea
          id={id}
          rows={4}
          value={text}
          maxLength={field.length ?? undefined}
          aria-invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
        />
      );
      break;
    case 'checkbox':
      control = (
        <input id={id} type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
      );
      break;
    case 'integer':
    case 'decimal':
      control = (
        <input
          id={id}
          type="text"
          inputMode={field.type === 'integer' ? 'numeric' : 'decimal'}
          value={text}
          aria-invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
        />
      );
      break;
    case 'date':
      control = (
        <input id={id} type="date" value={text} aria-invalid={invalid} onChange={(e) => onChange(e.target.value)} />
      );
      break;
    case 'datetime':
      control = (
        <input
          id={id}
          type="datetime-local"
          value={text}
          aria-invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
        />
      );
      break;
    case 'picklist':
      control = (
        <select id={id} value={text} aria-invalid={invalid} onChange={(e) => onChange(e.target.value)}>
          <option value="">— None —</option>
          {picklistOptions(field, values).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      );
      break;
    case 'multipicklist': {
      const selected = Array.isArray(value) ? value : [];
      const options = picklistOptions(field, values);
      control =
        options.length === 0 ? (
          <span className="hint">No values available</span>
        ) : (
          <div className="multi" role="group" aria-labelledby={`${id}-label`}>
            {options.map((o) => (
              <label key={o.value}>
                <input
                  type="checkbox"
                  checked={selected.includes(o.value)}
                  onChange={(e) =>
                    onChange(e.target.checked ? [...selected, o.value] : selected.filter((v) => v !== o.value))
                  }
                />
                {o.label}
              </label>
            ))}
          </div>
        );
      break;
    }
    case 'lookup':
    case 'masterdetail':
      control = (
        <LookupInput
          id={id}
          object={field.references ?? ''}
          value={text}
          displayName={names[text]?.name}
          invalid={invalid}
          onChange={(recordId, name) => onChange(recordId, name)}
        />
      );
      break;
    default:
      control = (
        <input
          id={id}
          type="text"
          value={text}
          maxLength={field.length ?? undefined}
          aria-invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
        />
      );
  }

  return (
    <div className={`field${field.type === 'textarea' ? ' wide' : ''}`}>
      <label htmlFor={id} id={`${id}-label`}>
        {field.label}
        {field.required && (
          <span className="required" title="Required">
            {' '}
            *
          </span>
        )}
      </label>
      {control}
      {error && <div className="field-error">{error}</div>}
    </div>
  );
}
