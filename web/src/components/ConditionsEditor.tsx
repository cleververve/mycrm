import { useLayoutEffect, useRef, useState } from 'react';

import type { FieldMeta, ListFilter, NameMap } from '../api';
import { addToLogic, keepInLogic, parseLogic, swapInLogic } from '../lib/conditionLogic';
import {
  NO_FILTER,
  filterOperators,
  filterOptions,
  savedOperatorLabel,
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
import { t } from '../lib/i18n';
import { numberText } from '../lib/numbers';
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
  /** С чего продолжить вместо `value`: строки, которые закрыли недописанными. */
  draft?: FilterModel;
  /** Названия записей, выбранных в условиях по ссылкам. */
  names: NameMap;
  onNames: (names: NameMap) => void;
  /**
   * Готовые условия после каждой правки; `null` — их нет. `unfinished` — номер первой строки, где поле выбрано, а
   * годного значения нет: в готовые условия она не вошла. `model` — все строки, для `draft`.
   */
  onChange: (filter: ListFilter | null, unfinished: number | null, model: FilterModel) => void;
  /** Операции поля; по умолчанию — те же, что в фильтре списка. */
  operators?: OperatorsOf;
  /** Что значит отсутствие условий. */
  emptyHint?: string;
  /** Что будет с недописанной строкой. */
  unfinishedHint?: string;
  /** Можно ли соединить условия выражением по номерам; фильтр списка его не принимает. */
  customLogic?: boolean;
}

const BLANK: Omit<FilterItem, 'id'> = { field: '', operator: '' };

/**
 * Условия по полям записи: те же операции, что в фильтре списка. Условие,
 * которое ещё не дописано, наружу не уходит.
 *
 * Условия соединяются все сразу («и», «или») либо выражением по номерам строк; строки
 * можно переставлять — номера в выражении меняются вместе с ними. Выражение с ошибкой
 * уходит как есть: сохранить его не даст сервер.
 */
export function ConditionsEditor({
  id,
  fields,
  value,
  draft,
  names,
  onNames,
  onChange,
  operators: operatorsOf = filterOperators,
  emptyHint = t('No conditions: always shown.'),
  unfinishedHint = t('A condition without a field or a usable value is ignored.'),
  customLogic = true,
}: Props) {
  const [model, setModel] = useState<FilterModel>(() => {
    if (draft) return draft;
    const saved = toModel(value ?? NO_FILTER);
    // Открытый без условий редактор сразу предлагает первое.
    return saved.items.length > 0 ? saved : { ...saved, items: [{ ...BLANK, id: 1 }] };
  });
  const root = useRef<HTMLDivElement>(null);
  /** Кнопка, которой после перестановки вернуть фокус: строку браузер вынимает и вставляет заново. */
  const [moved, setMoved] = useState<{ id: FilterItem['id']; delta: number } | null>(null);
  useLayoutEffect(() => {
    if (!moved) return;
    const buttons = [...(root.current?.querySelectorAll<HTMLButtonElement>(`[data-move="${moved.id}"]`) ?? [])];
    const [up, down] = buttons;
    const [same, other] = moved.delta < 0 ? [up, down] : [down, up];
    (same?.disabled ? other : same)?.focus();
  }, [moved]);
  const [nextId, setNextId] = useState(() => Math.max(0, ...model.items.map((item) => Number(item.id))) + 1);
  const candidates = fields.filter((f) => operatorsOf(f).length > 0);

  const change = (next: FilterModel) => {
    setModel(next);
    // Условия здесь никто не выполняет при сохранении, так что негодное число не всплыло бы никогда.
    const numbered = withNumbers(next, fields);
    const filter = toFilter(numbered, fields);
    const row = numbered.items.findIndex((item) => item.field !== '' && toCondition(item) === null);
    onChange(filter.conditions.length > 0 ? filter : null, row === -1 ? null : row + 1, next);
  };
  const replace = (item: FilterItem, next: FilterItem) =>
    change({ ...model, items: model.items.map((i) => (i === item ? next : i)) });
  const count = model.items.length;
  /** Недописанные строки: они не сохраняются, и выражение может их не упоминать. */
  const drafts = withNumbers(model, fields).items.map((item) => item.field === '' || toCondition(item) === null);
  const isDraft = (number: number) => drafts[number - 1] === true;
  const move = (index: number, delta: number) => {
    const items = [...model.items];
    const [item] = items.splice(index, 1);
    if (!item) return;
    items.splice(index + delta, 0, item);
    const { expression } = model;
    change({
      ...model,
      items,
      ...(expression === undefined ? {} : { expression: swapInLogic(expression, index + 1, index + 1 + delta) }),
    });
    setMoved({ id: item.id, delta });
  };
  const remove = (index: number) => {
    const { expression, ...rest } = model;
    const items = model.items.filter((_, i) => i !== index);
    const kept = new Set(model.items.flatMap((_, i) => (i === index ? [] : [i + 1])));
    if (expression === undefined) return change({ ...rest, items });
    const left = keepInLogic(expression, count, kept, isDraft);
    // Упомянутых условий не осталось — соединять нечего: дальше обычное «все».
    if (items.length === 0 || (left === '' && expression !== '')) change({ ...rest, items, logicOperator: 'and' });
    else change({ ...rest, items, expression: left });
  };
  const add = () => {
    const { expression } = model;
    change({
      ...model,
      items: [...model.items, { ...BLANK, id: nextId }],
      ...(expression === undefined ? {} : { expression: addToLogic(expression, count + 1, isDraft) }),
    });
    setNextId((n) => n + 1);
  };
  const combine = (choice: string) => {
    const { expression: _, ...rest } = model;
    if (choice !== 'custom') return change({ ...rest, logicOperator: choice === 'or' ? 'or' : 'and' });
    const glue = model.logicOperator === 'or' ? ' OR ' : ' AND ';
    change({ ...rest, expression: model.items.map((_item, i) => i + 1).join(glue) });
  };
  const unfinished = drafts.includes(true);
  const logicError =
    model.expression === undefined ? null : parseLogic(model.expression, count, isDraft).error;

  return (
    <div className="conditions" ref={root}>
      {model.items.map((item, index) => {
        const field = candidates.find((f) => f.name === item.field);
        const operators = field ? operatorsOf(field) : [];
        const operator = operators.find((o) => o.op === item.operator);
        return (
          <div className="condition-row" key={item.id} role="group" aria-label={t('Condition {number}', { number: index + 1 })} data-lacks={!isDraft(index + 1) ? undefined : item.field === '' ? 'field' : 'value'}>
            <span className="condition-number">{index + 1}</span>
            <select
              aria-label={t('Field')}
              value={item.field}
              onChange={(e) => {
                const chosen = candidates.find((f) => f.name === e.target.value);
                if (chosen) replace(item, withField(item, chosen, operatorsOf));
              }}
            >
              <option value="" disabled>
                {t('— Field —')}
              </option>
              {/* Условие, поставленное через API: поля нет среди предложенных, но оно действует. */}
              {item.field !== '' && !field && <option value={item.field}>{item.field}</option>}
              {candidates.map((f) => (
                <option key={f.name} value={f.name}>
                  {f.label}
                </option>
              ))}
            </select>
            {item.field !== '' && (
              <select
                aria-label={t('Operator')}
                value={item.operator}
                onChange={(e) => field && replace(item, withOperator(item, field, e.target.value, operatorsOf))}
              >
                {/* То же с операцией: например, `in` у ссылки. */}
                {!operator && <option value={item.operator}>{savedOperatorLabel(item.operator)}</option>}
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
            {item.field !== '' && !operator && <span className="condition-saved">{savedValue(item, field, names)}</span>}
            {count > 1 && (
              <>
                <button
                  type="button"
                  data-move={item.id}
                  aria-label={t('Move condition {number} up', { number: index + 1 })}
                  disabled={index === 0}
                  onClick={() => move(index, -1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  data-move={item.id}
                  aria-label={t('Move condition {number} down', { number: index + 1 })}
                  disabled={index === count - 1}
                  onClick={() => move(index, 1)}
                >
                  ↓
                </button>
              </>
            )}
            <button type="button" aria-label={t('Remove condition {number}', { number: index + 1 })} onClick={() => remove(index)}>
              ×
            </button>
          </div>
        );
      })}
      <div className="condition-row">
        <button type="button" onClick={add}>
          {t('Add condition')}
        </button>
        {(count > 1 || model.expression !== undefined) && (
          <select
            aria-label={t('How the conditions combine')}
            value={model.expression === undefined ? (model.logicOperator ?? 'and') : 'custom'}
            onChange={(e) => combine(e.target.value)}
          >
            <option value="and">{t('All conditions must be met')}</option>
            <option value="or">{t('Any condition is enough')}</option>
            {customLogic && <option value="custom">{t('Custom logic')}</option>}
          </select>
        )}
        {model.expression !== undefined && (
          <input
            type="text"
            className="condition-logic"
            aria-label={t('Condition logic')}
            aria-invalid={logicError !== null}
            aria-describedby={`${id}-logic-hint`}
            value={model.expression}
            onChange={(e) => change({ ...model, expression: e.target.value })}
          />
        )}
      </div>
      {model.expression !== undefined && (
        <p id={`${id}-logic-hint`} className={logicError === null ? 'hint' : 'hint warning'}>
          {logicError === null
            ? t('Numbers are the conditions above, joined with AND, OR, NOT and parentheses: 1 AND (2 OR 3).')
            : t('Condition logic: {error}.', { error: logicError })}
        </p>
      )}
      {model.items.length === 0 ? (
        <p className="hint">{emptyHint}</p>
      ) : (
        unfinished && <p className="hint">{unfinishedHint}</p>
      )}
    </div>
  );
}

/** Значение условия, которого здесь не изменить: Id — названиями записей, если они известны, число — на языке пользователя. */
function savedValue(item: FilterItem, field: FieldMeta | undefined, names: NameMap): string {
  const isNumeric = field?.type === 'integer' || field?.type === 'decimal';
  return [item.value ?? []].flat().map((v) => names[String(v)]?.name ?? (isNumeric ? numberText(v) : String(v))).join(isNumeric ? '; ' : ', ');
}

/** Чем дописать первую недописанную строку: значение, а пока поле не выбрано — поле. */
export function unfinishedControl(root: HTMLElement | null): HTMLElement | null {
  const row = root?.querySelector('[data-lacks="value"]') ?? root?.querySelector('[data-lacks]');
  const [field, , value] = row?.querySelectorAll<HTMLElement>('select, input') ?? [];
  return value ?? field ?? null;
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
        <select aria-label={t('Value')} value={String(item.value) === 'false' ? 'false' : 'true'} onChange={(e) => onChange(e.target.value)}>
          <option value="true">{t('Yes')}</option>
          <option value="false">{t('No')}</option>
        </select>
      );
    case 'option':
      return (
        <select aria-label={t('Value')} value={text} onChange={(e) => onChange(e.target.value || undefined)}>
          <option value="">{t('— Select —')}</option>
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
      if (options.length === 0) return <span className="hint">{t('This picklist has no values yet')}</span>;
      return (
        <div className="multi" role="group" aria-label={t('Values')}>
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
            fieldLabel={field.label}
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
          aria-label={t('Value')}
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
        aria-label={t('Date or period')}
        value={choice.period}
        onChange={(e) => apply(changePeriod(choice, e.target.value))}
      >
        <option value="">{t('Exact date')}</option>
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
          aria-label={t('Date')}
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
          {t('days incl. today')}
        </label>
      )}
    </>
  );
}
