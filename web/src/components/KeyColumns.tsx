import type { FieldMeta } from '../api';
import { MAX_KEYS, keyFields } from '../lib/priceRules';

interface Props {
  fields: FieldMeta[];
  keys: string[];
  onChange: (keys: string[]) => void;
}

/** Поля, по которым таблица правила находит свою строку. */
export function KeyColumns({ fields, keys, onChange }: Props) {
  const candidates = keyFields(fields);
  return (
    <>
      {keys.map((key, index) => (
        <div className="field" key={key}>
          <label htmlFor={`price-key-${index}`}>Column {index + 1}</label>
          <span className="with-unit">
            <select
              id={`price-key-${index}`}
              value={key}
              onChange={(e) => onChange(keys.map((k, i) => (i === index ? e.target.value : k)))}
            >
              {/* Путь длиннее, чем предлагает экран, — у правила, созданного через API. */}
              {!candidates.some((f) => f.name === key) && <option value={key}>{key}</option>}
              {candidates
                .filter((f) => f.name === key || !keys.includes(f.name))
                .map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.label}
                  </option>
                ))}
            </select>
            <button type="button" aria-label={`Remove column ${index + 1}`} onClick={() => onChange(keys.filter((_, i) => i !== index))}>
              ×
            </button>
          </span>
        </div>
      ))}
      {keys.length < MAX_KEYS && (
        <div className="field">
          <label htmlFor="price-key-new">Add a column</label>
          <select id="price-key-new" value="" onChange={(e) => onChange([...keys, e.target.value])}>
            <option value="" disabled>
              — Field —
            </option>
            {candidates
              .filter((f) => !keys.includes(f.name))
              .map((f) => (
                <option key={f.name} value={f.name}>
                  {f.label}
                </option>
              ))}
          </select>
        </div>
      )}
    </>
  );
}
