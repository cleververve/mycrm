import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';

import { api, ApiError, type ActivityKind, type NameMap, type ObjectDescribe, type RecordData } from '../api';
import { useObjects } from '../App';
import { newRecordPreset } from '../lib/access';
import { applyChange, buildPayload, describeFor, initialFormValues, validateValues, withFixedControlling, type FormValues } from '../lib/fields';
import { formErrors, withoutFieldError } from '../lib/rules';
import { activityFields, createLabel, newActivityValues } from '../lib/timeline';
import { ErrorBanner } from './ErrorBanner';
import { FieldInput } from './FieldInput';

/** Введённое в форму: переживает её переезд, когда у ленты пропала правимая строка. */
export interface ActivityDraft {
  values: FormValues;
  names: NameMap;
  more: boolean;
}

interface Props {
  kind: ActivityKind;
  /** Объект вида. */
  describe: ObjectDescribe;
  /** Активность, которую правят; `null` — новая. */
  record: RecordData | null;
  /** Запись, на карточке которой стоит лента: на неё сошлётся новая активность. */
  about: { id: string; name: string; object: string };
  names: NameMap;
  /** Где лента хранит введённое, пока форма открыта. */
  draft: RefObject<ActivityDraft | null>;
  onSaved: (saved: RecordData) => void;
  onCancel: () => void;
}

/** Краткая форма активности прямо в ленте; остальные поля — по «More fields». */
export function ActivityForm({ kind, describe: described, record, about, names: loadedNames, draft, onSaved, onCancel }: Props) {
  const { me } = useObjects();
  const describe = describeFor(described, record ? 'edit' : 'create');
  const [initial] = useState<FormValues>(() =>
    initialFormValues(
      describe,
      record,
      record ? {} : { ...newRecordPreset(me, describe.name), ...newActivityValues(kind, describe, about.id) },
    ),
  );
  const [values, setValues] = useState(draft.current?.values ?? initial);
  const [names, setNames] = useState<NameMap>(() => draft.current?.names ?? {
    ...(me && { [me.id]: { name: me.name, object: 'app_user' } }),
    ...loadedNames,
    [about.id]: { name: about.name, object: about.object },
  });
  const [more, setMore] = useState(draft.current?.more ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const form = useRef<HTMLFormElement>(null);

  const mounted = useRef(false);
  useEffect(() => {
    // Форма открыта — фокус в первое поле; переехала со своей строки — только если его больше нигде нет.
    if (!mounted.current && (draft.current === null || document.activeElement === document.body)) {
      form.current?.querySelector<HTMLElement>('input, select, textarea')?.focus();
    }
    mounted.current = true;
    draft.current = { values, names, more };
  }, [draft, values, names, more]);

  const fields = activityFields(kind, describe, record);
  const shown = more ? [...fields.main, ...fields.more] : fields.main;
  const errors = formErrors(
    error,
    new Set(shown.map((f) => f.name)),
    (name) => describe.fields.find((f) => f.name === name)?.label ?? name,
  );
  const choiceValues = withFixedControlling(describe.fields, values, record);
  const title = record ? `Edit ${kind.label}` : createLabel(kind);

  const fail = (e: Error) => {
    setError(e);
    // Поле, которое не дало сохранить, должно быть видно.
    const named = e instanceof ApiError ? [e.field, ...e.errors.map((one) => one.field)] : [];
    if (fields.more.some((f) => named.includes(f.name))) setMore(true);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const invalid = validateValues(describe, values);
    if (invalid) return fail(new ApiError(400, 'invalid_value', invalid.message, invalid.field));
    const payload = buildPayload(describe, values, record ? initial : null);
    if (record && Object.keys(payload).length === 0) return onCancel();
    setSaving(true);
    setError(null);
    try {
      onSaved(
        record
          ? await api.updateRecord(describe.name, record.id, payload)
          : await api.createRecord(describe.name, payload),
      );
    } catch (e) {
      fail(e instanceof Error ? e : new Error(String(e)));
      setSaving(false);
    }
  };

  return (
    <form
      ref={form}
      className="activity-form"
      aria-label={title}
      noValidate
      onSubmit={(event) => void save(event)}
      onKeyDown={(event) => {
        // Введённое по Escape не пропадает: закрывает Cancel.
        const untouched = JSON.stringify(values) === JSON.stringify(initial);
        if (event.key === 'Escape' && !event.defaultPrevented && !saving && untouched) onCancel();
      }}
    >
      <h3>{title}</h3>
      <ErrorBanner error={errors.banner} />
      <div className="fields columns">
        {shown.map((field) => (
          <FieldInput
            key={field.name}
            field={field}
            values={choiceValues}
            fields={describe.fields}
            names={names}
            error={errors.byField.get(field.name)}
            onChange={(value, lookupName) => {
              setValues((current) => applyChange(describe, current, field.name, value));
              setError((current) => withoutFieldError(current, field.name));
              if (lookupName && typeof value === 'string' && value !== '') {
                setNames((current) => ({ ...current, [value]: { name: lookupName, object: field.references ?? '' } }));
              }
            }}
          />
        ))}
      </div>
      <div className="form-actions">
        <button type="submit" className="primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button type="button" disabled={saving} onClick={onCancel}>
          Cancel
        </button>
        {fields.more.length > 0 && (
          <button type="button" aria-expanded={more} onClick={() => setMore(!more)}>
            {more ? 'Fewer fields' : 'More fields'}
          </button>
        )}
      </div>
    </form>
  );
}
