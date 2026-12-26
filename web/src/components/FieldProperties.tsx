import { ApiError, type FieldMeta, type ObjectDescribe } from '../api';
import type { FormulaCheck } from '../hooks';
import { t } from '../lib/i18n';
import { EXTERNAL_ID_HINT, MONEY_HINT, fieldAbilities, historyTracking, searchOption, type FieldForm } from '../lib/schema';
import { FormulaEditor } from './FormulaEditor';

interface Props {
  /** Поле, каким оно сохранено; у нового — черновик (`draftMeta`). */
  field: FieldMeta;
  /** Все поля объекта: счёт отслеживаемых. */
  fields: readonly FieldMeta[];
  form: FieldForm;
  isNew: boolean;
  error: Error | null;
  onChange: (change: Partial<FieldForm>) => void;
  /** Проверка формулы на сервере; только у поля-формулы. */
  formula?: { object: ObjectDescribe; checked: FormulaCheck | null; failed: Error | null };
}

/** Отказ сервера, относящийся к флажку (`track_history`, `searchable`, `external_id`, `money`) или к формуле: его показывают рядом с ними. */
const boxError = (error: Error | null, box: string) => (error instanceof ApiError && error.field === box ? error : null);

/** Есть ли у отказа своё место среди свойств: общий баннер его тогда не повторяет. */
export const isPropertyError = (error: Error | null): boolean =>
  ['track_history', 'searchable', 'external_id', 'money', 'formula'].some((box) => boxError(error, box) !== null);

/** Свойства поля, какие у его типа есть: длина, разрядность, обязательность и флажки. */
export function FieldProperties({ field, fields, form, isNew, error, onChange, formula }: Props) {
  const abilities = fieldAbilities(field);
  const tracking = abilities.history ? historyTracking(field, fields) : null;
  const trackError = boxError(error, 'track_history');
  const search = searchOption(field);
  const searchError = boxError(error, 'searchable');
  const keyError = boxError(error, 'external_id');
  const moneyError = boxError(error, 'money');
  return (
    <>
      {abilities.formula && formula && (
        <>
          {field.type === 'decimal' && (
            <div className="field">
              <label htmlFor="field-scale">{t('Decimal places')}</label>
              <input
                id="field-scale"
                inputMode="numeric"
                value={form.scale}
                onChange={(e) => onChange({ scale: e.target.value })}
              />
              <div className="hint">{t('From 0 to 18. The result is rounded.')}</div>
            </div>
          )}
          <FormulaEditor
            object={formula.object}
            field={isNew ? null : field.name}
            value={form.formula}
            error={boxError(error, 'formula') ?? formula.checked?.error ?? null}
            checked={formula.checked}
            failed={formula.failed}
            onChange={(text) => onChange({ formula: text })}
          />
        </>
      )}
      {abilities.length && (
        <div className="field">
          <label htmlFor="field-length">{t('Max length')}</label>
          <input
            id="field-length"
            inputMode="numeric"
            placeholder={field.type === 'textarea' ? t('Unlimited') : undefined}
            value={form.length}
            onChange={(e) => onChange({ length: e.target.value })}
          />
          <div className="hint">
            {!isNew && `${t('Cannot go below the longest text already stored.')} `}
            {field.type === 'textarea' ? t('Leave empty for no limit.') : t('From 1 to 255.')}
          </div>
        </div>
      )}
      {abilities.digits && (
        <>
          <div className="field">
            <label htmlFor="field-precision">{t('Total digits')}</label>
            <input
              id="field-precision"
              inputMode="numeric"
              value={form.precision}
              onChange={(e) => onChange({ precision: e.target.value })}
            />
          </div>
          <div className="field">
            <label htmlFor="field-scale">{t('Decimal places')}</label>
            <input
              id="field-scale"
              inputMode="numeric"
              value={form.scale}
              onChange={(e) => onChange({ scale: e.target.value })}
            />
            {!isNew && (
              <div className="hint">{t('Stored values are never rounded or cut: they must fit the new digits.')}</div>
            )}
          </div>
        </>
      )}
      {abilities.required && (
        <div className="field">
          <label htmlFor="field-required">
            <input
              id="field-required"
              type="checkbox"
              checked={form.required}
              onChange={(e) => onChange({ required: e.target.checked })}
            />{' '}
            {t('Required')}
          </label>
          <div className="hint">
            {isNew
              ? t('A required field cannot be added while the object has records.')
              : t('Can be switched on once every record, the recycle bin included, has a value in this field.')}
          </div>
        </div>
      )}
      {tracking && (
        <div className="field" data-track-history>
          <label htmlFor="field-history">
            <input
              id="field-history"
              type="checkbox"
              checked={form.trackHistory}
              // Отмечено уже предельное число полей: это можно только снять с другого.
              disabled={tracking.blocked !== null && !form.trackHistory}
              aria-describedby="field-history-hint"
              aria-invalid={trackError ? true : undefined}
              onChange={(e) => onChange({ trackHistory: e.target.checked })}
            />{' '}
            {t('Track history')}
          </label>
          <div className="hint" id="field-history-hint">
            {tracking.hint}. {tracking.blocked ?? t('Changes are listed in the History list on the record page.')}
          </div>
          <PropertyError error={trackError} />
        </div>
      )}
      {search && (
        <div className="field" data-searchable>
          <label htmlFor="field-searchable">
            <input
              id="field-searchable"
              type="checkbox"
              checked={search.locked || form.searchable}
              disabled={search.locked}
              aria-describedby="field-searchable-hint"
              aria-invalid={searchError ? true : undefined}
              onChange={(e) => onChange({ searchable: e.target.checked })}
            />{' '}
            {t('Searchable')}
          </label>
          <div className="hint" id="field-searchable-hint">
            {search.hint}
          </div>
          <PropertyError error={searchError} />
        </div>
      )}
      {abilities.externalId && (
        <div className="field" data-external-id>
          <label htmlFor="field-external-id">
            <input
              id="field-external-id"
              type="checkbox"
              checked={form.externalId}
              aria-describedby="field-external-id-hint"
              aria-invalid={keyError ? true : undefined}
              onChange={(e) => onChange({ externalId: e.target.checked })}
            />{' '}
            {t('External ID')}
          </label>
          <div className="hint" id="field-external-id-hint">
            {EXTERNAL_ID_HINT}
          </div>
          <PropertyError error={keyError} />
        </div>
      )}
      {abilities.money && (
        <div className="field" data-money>
          <label htmlFor="field-money">
            <input
              id="field-money"
              type="checkbox"
              checked={form.money}
              aria-describedby="field-money-hint"
              aria-invalid={moneyError ? true : undefined}
              onChange={(e) => onChange({ money: e.target.checked })}
            />{' '}
            {t('Money')}
          </label>
          <div className="hint" id="field-money-hint">
            {MONEY_HINT}
          </div>
          <PropertyError error={moneyError} />
        </div>
      )}
    </>
  );
}

function PropertyError({ error }: { error: Error | null }) {
  if (!error) return null;
  return (
    <div className="field-error" role="alert">
      {error.message}
    </div>
  );
}
