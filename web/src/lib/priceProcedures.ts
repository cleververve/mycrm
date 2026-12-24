// Процедуры расчёта (MC-32, docs/price-procedures.md): черновик и описание словами.

import type { ListFilter, PriceProcedure, PriceProcedureInput, PriceSource, ProcedureStep, ProcedureStepKind } from '../api';
import { conditionsKey } from './filters';

export const NEW_PRICE_PROCEDURE = 'new';
/** Шагов в процедуре не больше. */
export const MAX_STEPS = 24;

export const STEP_KINDS: { value: ProcedureStepKind; label: string }[] = [
  { value: 'price', label: 'Take the price' },
  { value: 'rules', label: 'Apply price rules' },
  { value: 'manual_discount', label: 'Apply the discount typed in the line' },
  { value: 'quote_discount', label: 'Apply the discount of the quote and its groups' },
  { value: 'floor', label: 'Stop at the lowest price' },
  { value: 'amendment', label: 'Settle a subscription change' },
  { value: 'term', label: 'Multiply by the term' },
];

export const SOURCES: { value: PriceSource; label: string }[] = [
  { value: 'contracted', label: 'the contracted price of the account' },
  { value: 'list', label: 'the price book' },
  { value: 'subscription', label: 'the price of the subscription' },
  { value: 'first_purchase', label: 'the list price of the first purchase' },
];

/** Шаг в редакторе: ключ держит его поля при перестановке. */
export interface StepDraft {
  key: number;
  step: ProcedureStep;
  /** Условие открыто для правки, даже если ни одного ещё нет. */
  conditional: boolean;
}

export interface ProcedureDraft {
  label: string;
  active: boolean;
  condition: ListFilter;
  steps: StepDraft[];
}

const NO_CONDITIONS: ListFilter = { conditions: [] };

export function stepDraft(key: number, step: ProcedureStep): StepDraft {
  return { key, step, conditional: (step.condition?.conditions.length ?? 0) > 0 };
}

export function toProcedureDraft(procedure: PriceProcedure): ProcedureDraft {
  return {
    label: procedure.label,
    active: procedure.active,
    condition: procedure.condition ?? NO_CONDITIONS,
    steps: (procedure.steps ?? []).map((step, index) => stepDraft(index, step)),
  };
}

/** Новая процедура — копия другой, обычно стандартной; включают её отдельно. */
export function copyOf(procedure: PriceProcedure): ProcedureDraft {
  return { ...toProcedureDraft(procedure), label: `${procedure.label} copy`.slice(0, 80), active: false };
}

/** Новый вид шага — с настройкой по умолчанию; условие остаётся. */
export function withKind(step: ProcedureStep, kind: ProcedureStepKind): ProcedureStep {
  const condition = step.condition ? { condition: step.condition } : {};
  switch (kind) {
    case 'price':
      return { kind, ...condition, from: ['list'] };
    case 'amendment':
      return { kind, ...condition, mode: 'replace' };
    default:
      return { kind, ...condition };
  }
}

/** Источники после выбора на месте `index`; пустой выбор убирает место. */
export function withSource(from: PriceSource[], index: number, source: PriceSource | ''): PriceSource[] {
  const next = [...from];
  if (source === '') next.splice(index, 1);
  else next[index] = source;
  return next;
}

/** Процедура к отправке. Условие, которое открыли и не заполнили, — ошибка: шаг действовал бы на все строки. */
export function procedureInput(draft: ProcedureDraft): PriceProcedureInput {
  return {
    label: draft.label.trim(),
    active: draft.active,
    condition: draft.condition,
    steps: draft.steps.map(({ step, conditional }, index) => {
      const { condition, set, ...rest } = step;
      if (conditional && (condition?.conditions.length ?? 0) === 0) {
        throw new Error(`Step ${index + 1} has no condition: add one or apply the step to every line.`);
      }
      return {
        ...rest,
        ...(conditional && condition ? { condition } : {}),
        ...(set?.trim() ? { set: set.trim() } : {}),
      };
    }),
  };
}

/** Всё, что видно в редакторе, одной строкой: по ней узнают несохранённые правки. */
export function procedureKey(draft: ProcedureDraft): string {
  return JSON.stringify([
    draft.label.trim(),
    draft.active,
    conditionsKey(draft.condition),
    draft.steps.map(({ step, conditional }) => [
      step.kind,
      conditional,
      conditional ? conditionsKey(step.condition ?? NO_CONDITIONS) : '',
      step.from ?? [],
      step.set?.trim() ?? '',
      step.mode ?? 'replace',
      step.whole_periods ?? false,
    ]),
  ]);
}

/** Шаг одной фразой: «Price: the contracted price of the account, then the price book». */
export function describeStep(step: ProcedureStep): string {
  const some = (step.condition?.conditions.length ?? 0) > 0 ? ' (some lines)' : '';
  const said = (): string => {
    switch (step.kind) {
      case 'price':
        return `Price: ${(step.from ?? []).map((s) => SOURCES.find((o) => o.value === s)?.label ?? s).join(', then ')}`;
      case 'rules':
        return step.set ? `Price rules of the set “${step.set}”` : 'Price rules';
      case 'manual_discount':
        return 'Manual discount';
      case 'quote_discount':
        return 'Discount of the quote and its groups';
      case 'floor':
        return 'Not below the lowest price';
      case 'amendment':
        return step.mode === 'added_only' ? 'Subscription change: new price for added units only' : 'Subscription change';
      case 'term':
        return step.whole_periods ? 'Term in whole periods' : 'Term';
    }
  };
  return said() + some;
}
