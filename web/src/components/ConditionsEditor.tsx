import { useState } from 'react';

import type { FieldMeta, ListFilter, NameMap } from '../api';
import {
  NO_FILTER,
  filterOperators,
  filterOptions,
  toCondition,
  toFilter,
  toModel,
  withField,
  withNumbers,
  withOperator,
  type FilterItem,
  type FilterModel,
  type FilterOperator,
  type OperatorsOf,
} from '../lib/filters';
import {
  DAY_COUNT_PERIODS,
  MAX_DAYS,
  PERIOD_GROUPS,
  changePeriod,
  fromDateChoice,
  needsDays,
  toDateChoice,
  type DateChoice,
} from '../lib/periods';
import { LookupInput } from './LookupInput';

interface Props {
  /** Начало id элементов: редакторов на странице бывает несколько. */
  id: string;
  /** Поля, по которым можно ставить условия. */
  fields: FieldMeta[];
  /** Условия на момент открытия; дальше редактор ведёт их сам. */
  value: ListFilter | null;
  /** Названия записей, выбранных в условиях по ссылкам. */
  names: NameMap;
  onNames: (names: NameMap) => void;
  /** Готовые условия после каждой правки; `null` — их нет. */
  onChange: (filter: ListFilter | null) => void;
  /** Операции поля; по умолчанию — те же, что в фильтре списка. */
  operators?: OperatorsOf;
  /** Что значит отсутствие условий. */
  emptyHint?: string;
}

const BLANK: Omit<FilterItem, 'id'> = { field: '', operator: '' };

/**
 * Условия по полям записи: те же операции, что в фильтре списка. Условие,
 * которое ещё не дописано, наружу не уходит.
 */
export function ConditionsEditor({
  id,
  fields,
  value,
  names,
  onNames,
  onChange,
  operators: operatorsOf = filterOperators,
  emptyHint = 'No conditions: always shown.',
}: Props) {
  const [model, setModel] = useState<FilterModel>(() => {
    const saved = toModel(value ?? NO_FILTER);
    // Открытый без условий редактор сразу предлагает первое.
    return saved.items.length > 0 ? saved : { ...saved, items: [{ ...BLANK, id: 1 }] };
  });
  const [nextId, setNextId] = useState(model.items.length + 1);
  const candidates = fields.filter((f) => operatorsOf(f).length > 0);

  const change = (next: FilterModel) => {
    setModel(next);
    // Условия здесь никто не выполняет при сохранении, так что негодное число не всплыло бы никогда.
    const filter = toFilter(withNumbers(next, fields), fields);
    onChange(filter.conditions.length > 0 ? filter : null);
  };
  const replace = (item: FilterItem, next: FilterItem) =>
    change({ ...model, items: model.items.map((i) => (i === item ? next : i)) });
  const unfinished = withNumbers(model, fields).items.some((item) => item.field === '' || toCondition(item) === null);

  return (
    <div className="conditions">
      {model.items.map((item, index) => {
        const field = candidates.find((f) => f.name === item.field);
        const operators = field ? operatorsOf(field) : [];
        const operator = operators.find((o) => o.op === item.operator);
        return (
          <div className="condition-row" key={item.id}>
            <select
              aria-label="Field"
              value={field ? item.field : ''}
              onChange={(e) => {
                const chosen = candidates.find((f) => f.name === e.target.value);
                if (chosen) replace(item, withField(item, chosen, operatorsOf));
              }}
            >
              <option value="" disabled>
                — Field —
              </option>
              {candidates.map((f) => (
                <option key={f.name} value={f.name}>
                  {f.label}
                </option>
              ))}
            </select>
            {field && (
              <select
                aria-label="Operator"
                value={item.operator}
                onChange={(e) => replace(item, withOperator(item, field, e.target.value, operatorsOf))}
              >
                {operators.map((o) => (
                  <option key={o.op} value={o.op}>
                    {o.label}
                  </option>
                ))}
              </select>
            )}
            {field && operator && (
              <ConditionValue
                id={`${id}-${item.id}`}
                field={field}
                operator={operator}
                item={item}
                model={model}
                names={names}
                onNames={onNames}
                onChange={(next) => replace(item, { ...item, value: next })}
              />
            )}
            <button
              type="button"
              aria-label={`Remove condition ${index + 1}`}
              onClick={() => change({ ...model, items: model.items.filter((i) => i !== item) })}
            >
              ×
            </button>
          </div>
        );
      })}
      <div className="condition-row">
        <button
          type="button"
          onClick={() => {
            change({ ...model, items: [...model.items, { ...BLANK, id: nextId }] });
            setNextId((n) => n + 1);
          }}
        >
          Add condition
        </button>
        {model.items.length > 1 && (
          <select
            aria-label="How the conditions combine"
            value={model.logicOperator ?? 'and'}
            onChange={(e) => change({ ...model, logicOperator: e.target.value === 'or' ? 'or' : 'and' })}
          >
            <option value="and">All conditions must be met</option>
            <option value="or">Any condition is enough</option>
          </select>
        )}
      </div>
      {model.items.length === 0 ? (
        <p className="hint">{emptyHint}</p>
      ) : (
        unfinished && <p className="hint">A condition without a field or a usable value is ignored.</p>
      )}
    </div>
  );
}

interface ValueProps {
  id: string;
  field: FieldMeta;
  operator: FilterOperator;
  item: FilterItem;
  model: FilterModel;
  names: NameMap;
  onNames: (names: NameMap) => void;
  onChange: (value: unknown) => void;
}

/** Ввод значения условия: каким он будет, решает операция. */
function ConditionValue({ id, field, operator, item, model, names, onNames, onChange }: ValueProps) {
  const text = typeof item.value === 'string' || typeof item.value === 'number' ? String(item.value) : '';
  switch (operator.input) {
    case 'none':
      return null;
    case 'boolean':
      return (
        <select aria-label="Value" value={String(item.value) === 'false' ? 'false' : 'true'} onChange={(e) => onChange(e.target.value)}>
          <option value="true">Yes</option>
          <option value="false">No</option>
        </select>
      );
    case 'option':
      return (
        <select aria-label="Value" value={text} onChange={(e) => onChange(e.target.value || undefined)}>
          <option value="">— Select —</option>
          {filterOptions(field, model).map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      );
    case 'options': {
      const chosen = Array.isArray(item.value) ? item.value.map(String) : [];
      const options = filterOptions(field, model);
      if (options.length === 0) return <span className="hint">This picklist has no values yet</span>;
      return (
        <div className="multi" role="group" aria-label="Values">
          {options.map((o) => (
            <label key={o.value}>
              <input
                type="checkbox"
                checked={chosen.includes(o.value)}
                onChange={(e) =>
                  onChange(e.target.checked ? [...chosen, o.value] : chosen.filter((v) => v !== o.value))
                }
              />
              {o.label}
            </label>
          ))}
        </div>
      );
    }
    case 'date':
      return <DateValue value={item.value} onChange={onChange} />;
    case 'record':
      return (
        <div className="condition-record">
          <LookupInput
            id={id}
            object={field.references ?? ''}
            value={text}
            displayName={names[text]?.name}
            invalid={false}
            onChange={(recordId, name) => {
              if (recordId !== '') onNames({ [recordId]: { name, object: field.references ?? '' } });
              onChange(recordId === '' ? undefined : recordId);
            }}
          />
        </div>
      );
    default:
      return (
        <input
          type="text"
          aria-label="Value"
          inputMode={operator.input === 'number' ? 'decimal' : undefined}
          value={text}
          onChange={(e) => onChange(e.target.value)}
        />
      );
  }
}

/** Значение условия по дате: точный день или период, который отсчитывается от сегодняшнего. */
function DateValue({ value, onChange }: { value: unknown; onChange: (value: unknown) => void }) {
  const choice = toDateChoice(value);
  const apply = (next: DateChoice) => onChange(fromDateChoice(next));
  return (
    <>
      <select
        aria-label="Date or period"
        value={choice.period}
        onChange={(e) => apply(changePeriod(choice, e.target.value))}
      >
        <option value="">Exact date</option>
        {DAY_COUNT_PERIODS.map((p) => (
          <option key={p.value} value={p.value}>
            {p.label}
          </option>
        ))}
        {PERIOD_GROUPS.map((group) => (
          <optgroup key={group.label} label={group.label}>
            {group.options.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
      {choice.period === '' && (
        <input
          type="date"
          aria-label="Date"
          value={typeof value === 'string' ? value : ''}
          onChange={(e) => onChange(e.target.value || undefined)}
        />
      )}
      {needsDays(choice.period) && (
        <label className="condition-days">
          <input
            type="number"
            min={1}
            max={MAX_DAYS}
            value={choice.days}
            onChange={(e) => apply({ ...choice, days: e.target.value })}
          />
          days incl. today
        </label>
      )}
    </>
  );
}
