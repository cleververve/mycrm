import { useState } from 'react';

import type { CountCondition, FieldMeta, NameMap } from '../api';
import { t } from '../lib/i18n';
import { priceOperators } from '../lib/priceRules';
import { ConditionsEditor } from './ConditionsEditor';

interface Props {
  id: string;
  /** Поля строк квоты: по ним отбирают и складывают. */
  fields: FieldMeta[];
  /** Поля того, о чём правило, — строки или квоты: с ними сравнивают. */
  ownFields: FieldMeta[];
  /** Правило о строке: считать можно и в её бандле. */
  places: boolean;
  /** Условия на момент открытия; дальше редактор ведёт их сам. */
  value: CountCondition[];
  names: NameMap;
  onNames: (names: NameMap) => void;
  /** `unfinished` — в каком-то из условий поле выбрано, а годного значения нет. */
  onChange: (counts: CountCondition[], unfinished: boolean) => void;
}

const MAX_COUNTS = 5;

export const WITHIN: { value: CountCondition['within']; label: string }[] = [
  { value: 'quote', label: t('the whole quote') },
  { value: 'bundle', label: t('the bundle of the line') },
  { value: 'parts', label: t('the components of the line') },
];

const OPERATORS: { value: CountCondition['op']; label: string }[] = [
  { value: 'gte', label: t('at least') },
  { value: 'gt', label: t('more than') },
  { value: 'lte', label: t('at most') },
  { value: 'lt', label: t('less than') },
  { value: 'eq', label: t('exactly') },
  { value: 'ne', label: t('not', {}, 'count condition') },
];

export const numeric = (fields: FieldMeta[]): FieldMeta[] => fields.filter((f) => f.type === 'integer' || f.type === 'decimal');

/** Условия о составе: сколько в квоте или бандле подходящих строк (docs/config-rules.md). */
export function CountsEditor({ id, fields, ownFields, places, value, names, onNames, onChange }: Props) {
  const [rows, setRows] = useState(() => value.map((count, key) => ({ key, count, unfinished: false })));
  const [nextKey, setNextKey] = useState(value.length);
  const change = (next: typeof rows) => {
    setRows(next);
    onChange(next.map((row) => row.count), next.some((row) => row.unfinished));
  };
  const patch = (key: number, count: Partial<CountCondition>, unfinished?: boolean) =>
    change(rows.map((row) => (row.key === key ? { ...row, count: { ...row.count, ...count }, unfinished: unfinished ?? row.unfinished } : row)));
  const options = (list: FieldMeta[], chosen: string) => (
    <>
      {chosen !== '' && !list.some((f) => f.name === chosen) && <option value={chosen}>{chosen}</option>}
      {list.map((f) => (
        <option key={f.name} value={f.name}>
          {f.label}
        </option>
      ))}
    </>
  );

  return (
    <div className="counts">
      {rows.map(({ key, count }, index) => {
        const own = typeof count.value === 'object';
        return (
          <div key={key} className="count" role="group" aria-label={t('Lines condition {number}', { number: index + 1 })}>
            <div className="fields">
              <div className="field">
                <label htmlFor={`${id}-${key}-within`}>{t('In')}</label>
                <select
                  id={`${id}-${key}-within`}
                  value={count.within}
                  onChange={(e) => patch(key, { within: e.target.value as CountCondition['within'] })}
                >
                  {WITHIN.filter((w) => places || w.value === 'quote').map((w) => (
                    <option key={w.value} value={w.value}>
                      {w.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor={`${id}-${key}-op`}>{t('there must be')}</label>
                <select id={`${id}-${key}-op`} value={count.op} onChange={(e) => patch(key, { op: e.target.value as CountCondition['op'] })}>
                  {OPERATORS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor={`${id}-${key}-value`}>{own ? t('this field') : t('this number')}</label>
                <span className="with-unit">
                  {typeof count.value === 'object' ? (
                    <select id={`${id}-${key}-value`} value={count.value.field} onChange={(e) => patch(key, { value: { field: e.target.value } })}>
                      {options(numeric(ownFields), count.value.field)}
                    </select>
                  ) : (
                    <input id={`${id}-${key}-value`} type="text" inputMode="decimal" value={count.value} onChange={(e) => patch(key, { value: e.target.value })} />
                  )}
                  <button
                    type="button"
                    className="link"
                    disabled={!own && numeric(ownFields).length === 0}
                    onClick={() => patch(key, { value: own ? '1' : { field: numeric(ownFields)[0]?.name ?? '' } })}
                  >
                    {own ? t('Use a number') : t('Use a field')}
                  </button>
                </span>
              </div>
              <div className="field">
                <label htmlFor={`${id}-${key}-sum`}>{t('of', {}, 'count condition')}</label>
                <span className="with-unit">
                  <select id={`${id}-${key}-sum`} value={count.sum ?? ''} onChange={(e) => patch(key, { sum: e.target.value || null })}>
                    <option value="">{t('lines', {}, 'count condition')}</option>
                    {options(numeric(fields), count.sum ?? '')}
                  </select>
                  <button type="button" aria-label={t('Remove lines condition {number}', { number: index + 1 })} onClick={() => change(rows.filter((row) => row.key !== key))}>
                    ×
                  </button>
                </span>
              </div>
            </div>
            <ConditionsEditor
              id={`${id}-${key}`}
              fields={fields}
              value={count.condition.conditions.length > 0 ? count.condition : null}
              names={names}
              onNames={onNames}
              operators={priceOperators}
              onChange={(condition, draft) => patch(key, { condition: condition ?? { conditions: [] } }, draft !== null)}
              emptyHint={t('No conditions: every line counts.')}
              unfinishedHint={t('Only the lines that meet these conditions count. A condition with a field needs a value.')}
            />
          </div>
        );
      })}
      {rows.length < MAX_COUNTS && (
        <button
          type="button"
          onClick={() => {
            change([...rows, { key: nextKey, count: { within: 'quote', condition: { conditions: [] }, sum: null, op: 'gte', value: '1' }, unfinished: false }]);
            setNextKey(nextKey + 1);
          }}
        >
          {t('Add a condition about other lines')}
        </button>
      )}
    </div>
  );
}
