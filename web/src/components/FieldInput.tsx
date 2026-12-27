import type { FieldMeta, NameMap } from '../api';
import { picklistOptions, type FormValue, type FormValues } from '../lib/fields';
import { t } from '../lib/i18n';
import { LookupInput } from './LookupInput';

interface Props {
  field: FieldMeta;
  /** Все значения формы: от них зависят варианты зависимых пиклистов. */
  values: FormValues;
  /** Поля объекта: зависимый пиклист, чьё управляющее поле скрыто, предлагает все значения. */
  fields: FieldMeta[];
  names: NameMap;
  error: string | undefined;
  onChange: (value: FormValue, lookupName?: string) => void;
  /** Набранное в поле lookup, но не выбранное: форма хранит его, пока поле на другой вкладке. */
  typed?: string;
  onTyped?: (text: string) => void;
}

/** Поле ввода под тип поля объекта. */
export function FieldInput({ field, values, fields, names, error, onChange, typed, onTyped }: Props) {
  const id = `field-${field.name}`;
  return (
    <div className={`field${field.type === 'textarea' ? ' wide' : ''}`}>
      <label htmlFor={id} id={`${id}-label`}>
        {field.label}
        {field.required && (
          <span className="required" title={t('Required')}>
            {' '}
            *
          </span>
        )}
      </label>
      <FieldControl
        id={id}
        field={field}
        values={values}
        fields={fields}
        names={names}
        invalid={error !== undefined}
        describedBy={error === undefined ? undefined : `${id}-error`}
        onChange={onChange}
        typed={typed}
        onTyped={onTyped}
      />
      {error && (
        <div className="field-error" id={`${id}-error`}>
          {error}
        </div>
      )}
    </div>
  );
}

interface ControlProps {
  id: string;
  field: FieldMeta;
  values: FormValues;
  /** Поля объекта: зависимый пиклист, чьё управляющее поле скрыто, предлагает все значения. */
  fields: FieldMeta[];
  names: NameMap;
  invalid: boolean;
  onChange: (value: FormValue, lookupName?: string) => void;
  /**
   * Подпись для скринридера, когда у поля нет своего `<label>` (редактор в ячейке списка);
   * без неё группа флажков подписана элементом `${id}-label`.
   */
  label?: string;
  /** Id элемента с сообщением об ошибке. */
  describedBy?: string;
  typed?: string;
  onTyped?: (text: string) => void;
}

/** Сам элемент ввода под тип поля: на форме записи и в ячейке списка. */
export function FieldControl({ id, field, values, fields, names, invalid, onChange, label, describedBy, typed, onTyped }: ControlProps) {
  const value = values[field.name];
  const text = typeof value === 'string' ? value : '';
  const a11y = { 'aria-label': label, 'aria-describedby': describedBy };

  let control;
  switch (field.type) {
    case 'textarea':
      control = (
        <textarea
          {...a11y}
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
        <input
          {...a11y}
          id={id}
          type="checkbox"
          checked={value === true}
          onChange={(e) => onChange(e.target.checked)}
        />
      );
      break;
    case 'integer':
    case 'decimal':
      control = (
        <input
          {...a11y}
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
        <input
          {...a11y}
          id={id}
          type="date"
          value={text}
          aria-invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
        />
      );
      break;
    case 'datetime':
      control = (
        <input
          {...a11y}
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
        <select {...a11y} id={id} value={text} aria-invalid={invalid} onChange={(e) => onChange(e.target.value)}>
          <option value="">{t('— None —')}</option>
          {picklistOptions(field, values, fields).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      );
      break;
    case 'multipicklist': {
      const selected = Array.isArray(value) ? value : [];
      const options = picklistOptions(field, values, fields);
      control =
        options.length === 0 ? (
          <span className="hint">{t('No values available')}</span>
        ) : (
          <div
            className="multi"
            role="group"
            aria-labelledby={label === undefined ? `${id}-label` : undefined}
            {...a11y}
          >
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
          label={label}
          fieldLabel={field.label}
          describedBy={describedBy}
          onChange={(recordId, name) => onChange(recordId, name)}
          typed={typed}
          onTyped={onTyped}
        />
      );
      break;
    default:
      control = (
        <input
          {...a11y}
          id={id}
          type="text"
          value={text}
          maxLength={field.length ?? undefined}
          aria-invalid={invalid}
          onChange={(e) => onChange(e.target.value)}
        />
      );
  }

  return control;
}
