import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';

import { api, ApiError, type ActivityKind, type NameMap, type ObjectDescribe, type RecordData } from '../api';
import { useObjects } from '../App';
import { newRecordPreset } from '../lib/access';
import { applyChange, buildPayload, clashingFields, describeFor, initialFormValues, validateValues, withFixedControlling, withFresh, withSeen, type FormValues } from '../lib/fields';
import { attentionText, showFailure } from '../lib/formFocus';
import { inSentence, t } from '../lib/i18n';
import { UNCHOSEN } from '../lib/lookup';
import { formErrors, withoutFieldError } from '../lib/rules';
import { activityFields, createLabel, newActivityValues } from '../lib/timeline';
import { ErrorBanner } from './ErrorBanner';
import { FieldInput } from './FieldInput';
import { LeaveGuard, useUnsaved } from './LeaveGuard';

/** Введённое в форму: переживает её переезд, когда у ленты пропала правимая строка. */
export interface ActivityDraft {
  values: FormValues;
  names: NameMap;
  more: boolean;
  /** Набранное в полях lookup, но не выбранное. */
  typed: Record<string, string>;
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
  const [initial, setInitial] = useState<FormValues>(() =>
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
  const [typed, setTyped] = useState<Record<string, string>>(draft.current?.typed ?? {});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const form = useRef<HTMLFormElement>(null);

  const leftover = describe.fields.find((f) => typed[f.name]?.trim());
  const changed = leftover !== undefined || Object.keys(buildPayload(describe, values, initial)).length > 0;
  /** На карточке записи об уходе переспрашивает она: форма может стоять на закрытой вкладке. */
  const page = useUnsaved(t('the activity'), changed);

  /** Сколько раз не удалось сохранить: после отрисовки фокус уходит к ошибке. */
  const [failures, setFailures] = useState(0);
  useEffect(() => {
    if (failures > 0) showFailure(form.current);
  }, [failures]);

  const mounted = useRef(false);
  /** Запись, какой её видит правящий: с ней сервер сверит поля, которые он меняет. */
  const seen = useRef(record);
  useEffect(() => {
    // Форма открыта — фокус в первое поле; переехала со своей строки — только если его больше нигде нет.
    if (!mounted.current && (draft.current === null || document.activeElement === document.body)) {
      form.current?.querySelector<HTMLElement>('input, select, textarea')?.focus();
    }
    mounted.current = true;
    draft.current = { values, names, more, typed };
  }, [draft, values, names, more, typed]);

  const fields = activityFields(kind, describe, record);
  const shown = more ? [...fields.main, ...fields.more] : fields.main;
  const errors = formErrors(
    error,
    new Set(shown.map((f) => f.name)),
    (name) => describe.fields.find((f) => f.name === name)?.label ?? name,
  );
  const choiceValues = withFixedControlling(describe.fields, values, record);
  const title = record ? t('Edit {activity}', { activity: kind.label }) : createLabel(kind);

  const fail = (e: Error) => {
    setError(e);
    setFailures((n) => n + 1);
    // Поле, которое не дало сохранить, должно быть видно.
    const named = e instanceof ApiError ? [e.field, ...e.errors.map((one) => one.field)] : [];
    if (fields.more.some((f) => named.includes(f.name))) setMore(true);
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    if (leftover) return fail(new ApiError(400, 'invalid_value', UNCHOSEN, leftover.name));
    const invalid = validateValues(describe, values);
    if (invalid) return fail(new ApiError(400, 'invalid_value', invalid.message, invalid.field));
    const payload = buildPayload(describe, values, record ? initial : null);
    if (record && Object.keys(payload).length === 0) return onCancel();
    setSaving(true);
    setError(null);
    try {
      onSaved(
        record
          ? await api.updateRecord(describe.name, record.id, withSeen(payload, seen.current ?? record))
          : await api.createRecord(describe.name, payload),
      );
    } catch (e) {
      fail(e instanceof Error ? e : new Error(String(e)));
      // О чужой правке этих полей человек теперь знает: второе сохранение её заменит.
      const clashing = record && e instanceof ApiError ? clashingFields(e) : null;
      const fresh = clashing && (await api.getRecord(describe.name, record!.id).catch(() => null));
      if (fresh) {
        seen.current = withFresh(seen.current ?? record!, fresh, clashing);
        setInitial((shown) => withFresh(shown, initialFormValues(describe, fresh), clashing));
      }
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
        const untouched = leftover === undefined && JSON.stringify(values) === JSON.stringify(initial);
        if (event.key === 'Escape' && !event.defaultPrevented && !saving && untouched) onCancel();
      }}
    >
      {/* На карточке спрашивает она сама: лента может стоять на закрытой вкладке. */}
      {changed && !page && <LeaveGuard question={t('Leave without saving? Not saved yet: {what}.', { what: inSentence(kind.label) })} />}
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
            typed={typed[field.name]}
            onTyped={(text) => {
              setTyped((current) => ({ ...current, [field.name]: text }));
              setError((current) => withoutFieldError(current, field.name));
            }}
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
          {saving ? t('Saving…') : t('Save')}
        </button>
        <button type="button" disabled={saving} onClick={onCancel}>
          {t('Cancel')}
        </button>
        {fields.more.length > 0 && (
          <button type="button" aria-expanded={more} onClick={() => setMore(!more)}>
            {more ? t('Fewer fields') : t('More fields')}
          </button>
        )}
        {errors.byField.size > 0 && (
          <span className="attention" role="alert">
            {attentionText(errors.byField.size)}
          </span>
        )}
      </div>
    </form>
  );
}
