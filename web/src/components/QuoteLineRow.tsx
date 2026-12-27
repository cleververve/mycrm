import { memo, type CSSProperties, type ReactNode } from 'react';

import { ApiError, type LineAttribute, type LineUsage, type PriceStep, type RecordData } from '../api';
import { attributeText, sameAttribute, shownAttribute } from '../lib/attributes';
import { formatDate } from '../lib/fields';
import { t } from '../lib/i18n';
import { numberText } from '../lib/numbers';
import { amount, correction, derivedHint, describeChange, quantityText, surprising, termName, type DiscountKind, type LineDraft, type TermKind } from '../lib/quoteLines';
import { AttributeInput } from './AttributeInput';
import { UsageTermsEditor } from './Usage';

/** Общее для всех строк: права, колонки, валюта. Объект прежний, пока ничего из этого не изменилось. */
export interface Sheet {
  open: boolean;
  saving: boolean;
  canAdd: boolean;
  canEdit: boolean;
  canRemove: boolean;
  canGroup: boolean;
  /** Поля строки, открытые роли: можно ли их менять. */
  fields: ReadonlyMap<string, boolean>;
  /** Ключ и название каждой группы: прочие её поля строк не касаются. */
  groups: readonly (readonly [string, string])[];
  showStart: boolean;
  showTerm: boolean;
  showDiscount: boolean;
  showMargin: boolean;
  /** Сколько в таблице колонок. */
  columns: number;
  currency: unknown;
  effectiveDate: unknown;
}

/** Действия строки: одни и те же функции, пока открыта страница. */
export interface LineActions {
  change: (key: string, patch: Partial<LineDraft>) => void;
  remove: (key: string) => void;
  regroup: (key: string, groupKey: string | null) => void;
  configure: (key: string) => void;
  explain: (key: string) => void;
}

interface Props {
  draft: LineDraft;
  /** Посчитанная строка. */
  line: RecordData | undefined;
  /** Какой она была загружена. */
  old: RecordData | undefined;
  steps: PriceStep[] | undefined;
  /** Атрибуты продукта, спрятанные правилом и значения, которые оно оставило. */
  attributes: LineAttribute[] | undefined;
  hidden: string[] | undefined;
  choices: Record<string, string[]> | undefined;
  usage: LineUsage | undefined;
  /** Отказ, если он об этой строке. */
  error: Error | null;
  /** Посчитано по нынешним правкам, и набранное расходится с посчитанным. */
  corrected: boolean;
  removed: boolean;
  withdrawn: boolean;
  /** Правило, которое поставило строку. */
  addedBy: string | undefined;
  /** Сколько компонентов появится после сохранения. */
  unlisted: number | undefined;
  /** Глубина в бандлах: 0 — строка сама по себе. */
  level: number;
  /** Посчитанный бандл, в котором она стоит. */
  bundle: RecordData | undefined;
  required: boolean;
  countEditable: boolean;
  /** Даты строке даёт её группа. */
  dated: boolean;
  /** Это бандл, и его состав можно выбирать. */
  configurable: boolean;
  configured: boolean;
  explained: boolean;
  /** Сообщения правил и открытый выбор состава. */
  messages: ReactNode;
  options: ReactNode;
  sheet: Sheet;
  actions: LineActions;
}

/** Закрытой роли маржи в ответе нет вовсе: это не «себестоимость неизвестна». */
export function MarginCell({ record, currency, className = 'number' }: { record: RecordData | null | undefined; currency: unknown; className?: string }) {
  return (
    <td className={className}>
      {record?.margin == null ? record?.margin === null && <span className="hint">{t('Cost unknown')}</span> : amount(record.margin, currency)}
      {record?.margin_percent != null && <div className="hint">{`${numberText(record.margin_percent)}%`}</div>}
    </td>
  );
}

export const lineIndent = (level: number): CSSProperties | undefined => (level > 0 ? { paddingInlineStart: 8 + level * 20 } : undefined);

/** Расходится ли набранное с тем, что посчитал сервер: правило или триггер поставили своё. */
export const isCorrected = (draft: LineDraft, line: RecordData | undefined): boolean =>
  line !== undefined &&
  ((draft.parentKey === null ? correction(draft.quantity, line.quantity) : correction(draft.componentQuantity, line.component_quantity)) !== '' ||
    Object.entries(draft.attributes).some(([code, value]) => !sameAttribute(value, (line.attributes as Record<string, unknown> | null)?.[code])));

/**
 * Строка квоты в редакторе. `memo`: нажатие клавиши в одной строке не рисует заново остальные девятьсот, поэтому свойства, которые
 * меняются с каждой правкой, сюда не передают.
 */
export const QuoteLineRow = memo(function QuoteLineRow(props: Props) {
  const { draft, line, old, steps, usage, error, corrected, bundle, dated, sheet, actions } = props;
  const { saving, currency, columns, fields } = sheet;
  const { change } = actions;
  const readable = (name: string) => fields.has(name);
  const writable = (name: string) => (draft.id === null ? sheet.canAdd : sheet.canEdit) && fields.get(name) === true;
  const price = (value: unknown) => amount(value, currency);
  const invalid = error !== null;
  const refusedField = error instanceof ApiError ? (error.field ?? null) : null;
  const attributes = (props.attributes ?? []).filter((a) => !props.hidden?.includes(a.code));
  const inside = props.level > 0;
  // Даты компонента той же модели продажи — от бандла, строки периода — от него самого.
  const follows = dated || (inside && (line === undefined || line.selling_model === bundle?.selling_model));
  const indent = lineIndent(props.level);
  const saved = (line?.attributes ?? {}) as Record<string, unknown>;
  const errorId = `error-${draft.key}`;
  const willBe = (typed: string, calculated: unknown) =>
    corrected && correction(typed, calculated) && <div className="hint">{t('will be {value}', { value: correction(typed, calculated) })}</div>;
  const day = (name: 'start' | 'end', field: string, label: string) => (
    <input
      type="date"
      aria-label={`${label}, ${draft.entryName}`}
      aria-invalid={refusedField === field}
      aria-describedby={invalid ? errorId : undefined}
      disabled={!writable(field) || saving}
      value={draft[name]}
      onChange={(e) => change(draft.key, { [name]: e.target.value })}
    />
  );
  const input = (name: 'quantity' | 'term' | 'componentQuantity', label: string, field: string = name) => (
    <input
      type="text"
      inputMode="decimal"
      aria-label={`${label}, ${draft.entryName}`}
      aria-invalid={refusedField === field}
      aria-describedby={invalid ? errorId : undefined}
      disabled={!writable(field) || saving}
      value={draft[name]}
      onChange={(e) => change(draft.key, { [name]: e.target.value })}
    />
  );
  return (
    <>
      <tr>
        <td style={indent}>
          {draft.entryName}
          {line?.is_included === true && <div className="hint">{t('Included in the bundle price')}</div>}
          {props.configurable && (
            <div>
              <button type="button" className="link" aria-expanded={props.configured} aria-label={t('Configure {name}', { name: draft.entryName })} onClick={() => actions.configure(draft.key)}>
                {t('Configure')}
              </button>
            </div>
          )}
          {props.unlisted !== undefined && <div className="hint">{t('Comes with {count} more, shown after saving', { count: props.unlisted })}</div>}
          {line?.bundle_error != null && <div className="warning">{String(line.bundle_error)}</div>}
          {line?.price_error != null && <div className="warning">{String(line.price_error)}</div>}
          {props.addedBy !== undefined && <div className="hint">{t('Added by the rule “{name}”', { name: props.addedBy })}</div>}
          {props.removed && (
            <div className="warning">{draft.id === null ? t('A rule removes this line') : t('No longer in the quote: removed by a rule or by another user')}</div>
          )}
          {props.messages}
          {!inside && sheet.groups.length > 0 && sheet.canGroup && (
            <div>
              <select
                aria-label={t('Group, {name}', { name: draft.entryName })}
                disabled={saving || (draft.id === null ? !sheet.canAdd : !sheet.canEdit)}
                value={draft.groupKey ?? ''}
                onChange={(e) => actions.regroup(draft.key, e.target.value || null)}
              >
                <option value="">{t('Not in a group')}</option>
                {sheet.groups.map(([key, name]) => (
                  <option key={key} value={key}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
          )}
          {describeChange(line, currency) !== '' && <div className="hint">{describeChange(line, currency)}</div>}
          {props.withdrawn && <div className="hint">{t('No longer sold at this price')}</div>}
          {invalid && (
            <div className="field-error" id={errorId} role="alert">
              {error.message}
            </div>
          )}
        </td>
        <td>
          {!inside ? (
            <>
              {input('quantity', t('Quantity'))}
              {willBe(draft.quantity, line?.quantity)}
            </>
          ) : (
            <>
              {/* Отказаться можно и от купленного компонента с твёрдым количеством. */}
              {draft.amendment || props.countEditable
                ? input('componentQuantity', t('Quantity'), 'component_quantity')
                : quantityText(draft.componentQuantity || line?.component_quantity)}
              {willBe(draft.componentQuantity, line?.component_quantity)}
              <div className="hint">
                {line?.quantity_rule === 'Per order' ? t('per order') : line && `× ${quantityText(bundle?.quantity ?? 0)} = ${quantityText(line.quantity)}`}
              </div>
            </>
          )}
        </td>
        {sheet.showStart && <td>{line && line.selling_model !== 'One-time' && (follows ? formatDate(line.start_date) : (
          <>
            {day('start', 'start_date', t('First day'))}
            {draft.start === '' && !line.subscription_id && typeof sheet.effectiveDate === 'string' && <div className="hint">{t('from {date}', { date: formatDate(sheet.effectiveDate) })}</div>}
          </>
        ))}</td>}
        {sheet.showTerm && (
          <td className="nowrap">
            {line?.selling_model === 'Term' && draft.amendment && t('until {date}', { date: formatDate(line.end_date) })}
            {line?.selling_model === 'Term' && !draft.amendment && follows &&
              (line.end_date ? t('until {date}', { date: formatDate(line.end_date) }) : line.term != null && `${String(line.term)} × ${termName(line.billing_period)}`)}
            {line?.selling_model === 'Term' && !draft.amendment && !follows && (
              <span className="with-unit">
                {draft.termKind === 'end' ? day('end', 'end_date', t('Last day')) : input('term', t('Periods'))}
                {readable('term') && readable('end_date') && sheet.showStart ? (
                  <select
                    aria-label={t('Term type, {name}', { name: draft.entryName })}
                    disabled={!writable('term') || !writable('end_date') || saving}
                    value={draft.termKind}
                    onChange={(e) => change(draft.key, { termKind: e.target.value as TermKind })}
                  >
                    <option value="periods">× {termName(line.billing_period)}</option>
                    <option value="end">{t('last day')}</option>
                  </select>
                ) : (
                  draft.termKind === 'periods' && <span className="hint">× {termName(line.billing_period)}</span>
                )}
              </span>
            )}
          </td>
        )}
        {readable('list_price') && (
          <td className="number">
            {price(line?.list_price)}
            {derivedHint(line, currency) !== '' && <div className="hint">{derivedHint(line, currency)}</div>}
            {old && line && old.list_price !== line.list_price && <div className="hint">{t('was {value}', { value: price(old.list_price) })}</div>}
          </td>
        )}
        {sheet.showDiscount && (
          <td>
            {/* Включённому в цену бандла скидывать не с чего. */}
            {line?.is_included !== true && <span className="with-unit">
              <input
                type="text"
                inputMode="decimal"
                aria-label={t('Discount, {name}', { name: draft.entryName })}
                aria-describedby={invalid ? errorId : undefined}
                disabled={!writable(`discount_${draft.discountKind}`) || saving}
                value={draft.discount}
                onChange={(e) => change(draft.key, { discount: e.target.value })}
              />
              <select
                aria-label={t('Discount type, {name}', { name: draft.entryName })}
                disabled={!writable('discount_percent') || !writable('discount_amount') || saving}
                value={draft.discountKind}
                onChange={(e) => change(draft.key, { discountKind: e.target.value as DiscountKind })}
              >
                <option value="percent">%</option>
                <option value="amount">{t('per unit')}</option>
              </select>
            </span>}
          </td>
        )}
        {readable('unit_price') && (
          <td className="number">
            {steps && steps.length > 1 ? (
              <button type="button" className="link" aria-expanded={props.explained} aria-label={t('{price}, how it was calculated', { price: price(line?.unit_price) })} onClick={() => actions.explain(draft.key)}>
                {price(line?.unit_price)}
              </button>
            ) : (
              price(line?.unit_price)
            )}
            {/* Правило цены меняет и строки, которых не правили. */}
            {old && line && old.unit_price !== line.unit_price && <div className="hint">{t('was {value}', { value: price(old.unit_price) })}</div>}
          </td>
        )}
        <td className="number">
          {price(line?.total_price)}
          {surprising(line) && <div className="hint">{t('The new price applies to every unit')}</div>}
        </td>
        {sheet.showMargin && <MarginCell record={line} currency={currency} />}
        <td className="row-actions">
          {(sheet.canRemove || draft.id === null) && !props.required && !(inside && draft.amendment) && (
            <button type="button" id={`remove-${draft.key}`} disabled={saving} aria-label={t('Remove {name}', { name: draft.entryName })} onClick={() => actions.remove(draft.key)}>
              ×
            </button>
          )}
        </td>
      </tr>
      {props.options && (
        <tr className="line-attributes">
          <td colSpan={columns} style={indent}>
            {props.options}
          </td>
        </tr>
      )}
      {attributes.length > 0 && (
        <tr className="line-attributes">
          <td colSpan={columns} style={indent}>
            <div className="attributes">
              {attributes.map((a) => {
                // Чего пользователь не касался, показано как посчитал сервер: умолчания новой строки.
                const value = attributeText(draft.attributes[a.code] ?? saved[a.code]);
                const wrongValue = refusedField === `attr.${a.code}`;
                return (
                  <div key={a.code} className="field">
                    <label htmlFor={`${draft.key}-${a.code}`}>
                      {a.label}
                      {a.required && <span className="required"> *</span>}
                    </label>
                    <AttributeInput
                      id={`${draft.key}-${a.code}`}
                      label={`${a.label}, ${draft.entryName}`}
                      type={a.type}
                      values={props.choices?.[a.code] ?? a.values}
                      valueLabels={a.value_labels}
                      value={value}
                      disabled={a.read_only || !writable('attributes') || saving}
                      invalid={wrongValue}
                      describedBy={wrongValue ? errorId : line?.configuration_error ? `missing-${draft.key}` : undefined}
                      onChange={(next) => change(draft.key, { attributes: { ...draft.attributes, [a.code]: next } })}
                    />
                    {/* Своё значение ставит правило. */}
                    {corrected && !sameAttribute(draft.attributes[a.code] ?? saved[a.code], saved[a.code]) && (
                      <div className="hint">{t('will be {value}', { value: a.value_labels?.[attributeText(saved[a.code])] ?? (shownAttribute(saved[a.code]) || t('empty')) })}</div>
                    )}
                  </div>
                );
              })}
            </div>
            {line?.configuration_error != null && (
              <div className="warning" id={`missing-${draft.key}`}>
                {String(line.configuration_error)}
              </div>
            )}
          </td>
        </tr>
      )}
      {line && usage && (
        <tr className="line-attributes">
          <td colSpan={columns} style={indent}>
            <UsageTermsEditor
              id={draft.key}
              name={draft.entryName}
              usage={usage}
              model={line.selling_model}
              currency={currency}
              draft={draft.usage}
              saved={line}
              shown={readable}
              disabled={(field) => !writable(field) || saving}
              invalid={refusedField}
              describedBy={errorId}
              onChange={(next) => change(draft.key, { usage: next })}
            />
          </td>
        </tr>
      )}
      {props.explained && steps && (
        <tr className="explanation">
          <td colSpan={columns}>
            {steps[0]?.procedure && <div className="hint">{t('By the price procedure “{name}”', { name: steps[0].procedure })}</div>}
            <ol>
              {steps.map((step, index) => (
                <li key={index}>
                  {step.label}: {step.before !== null && `${price(step.before)} → `}
                  {price(step.after)}
                  {step.base != null && ` ${t('({percent}% of {base})', { percent: numberText(step.percent), base: price(step.base) })}`}
                </li>
              ))}
            </ol>
          </td>
        </tr>
      )}
    </>
  );
});
