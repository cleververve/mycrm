import { useRef } from 'react';

import type { ConfigAction, ConfigRuleInput, ConfigSetValue, FieldMeta, NameMap, ObjectDescribe } from '../api';
import { ACTIONS, SOURCES, newAction, newSource } from '../lib/configRules';
import { t } from '../lib/i18n';
import { priceOperators } from '../lib/priceRules';
import { ConditionsEditor } from './ConditionsEditor';
import { WITHIN, numeric } from './CountsEditor';
import { FormulaEditor } from './FormulaEditor';
import { LookupInput } from './LookupInput';
import { KeyInput } from './PriceRows';

interface Props {
  scope: ConfigRuleInput['scope'];
  action: ConfigAction;
  /** Строка квоты для редактора формулы. */
  line: ObjectDescribe;
  /** Поля строки, её связанных записей и атрибуты. */
  fields: FieldMeta[];
  names: NameMap;
  /** Поле, к которому относится отказ сервера. */
  invalid: string | null;
  formulaError: Error | null;
  onNames: (names: NameMap) => void;
  /** `unfinished` — недописано ли условие суммы; не названо — этого правка не касалась. */
  onChange: (action: ConfigAction, unfinished?: boolean) => void;
}

/** Действие правила состава и его настройки; колонки и строки таблицы — на странице правила. */
export function ConfigActionEditor({ scope, action, line, fields, names, invalid, formulaError, onNames, onChange }: Props) {
  /** Настройки других действий: переключение туда и обратно их не теряет. */
  const kept = useRef<Partial<Record<ConfigAction['kind'], ConfigAction>>>({});
  const keptSources = useRef<Partial<Record<ConfigSetValue['kind'], ConfigSetValue>>>({});
  const attributes = fields.filter((f) => f.name.startsWith('attr.')); // not-translated: префикс имени поля
  const set = (next: ConfigAction) => onChange(next);
  const source = (value: ConfigSetValue, unfinished?: boolean) => {
    if (action.kind === 'set') onChange({ ...action, value }, unfinished);
  };
  const choices = (list: FieldMeta[], chosen: string) => (
    <>
      <option value="" disabled>
        {t('— Choose —')}
      </option>
      {chosen !== '' && !list.some((f) => f.name === chosen) && <option value={chosen}>{chosen}</option>}
      {list.map((f) => (
        <option key={f.name} value={f.name}>
          {f.label}
        </option>
      ))}
    </>
  );
  const listed = attributes.filter((f) => f.type === 'picklist');
  const target = action.kind === 'set' ? fields.find((f) => f.name === action.field) : undefined;

  return (
    <>
      <div className="fields">
        <div className="field">
          <label htmlFor="config-action">{t('Action')}</label>
          <select
            id="config-action"
            value={action.kind}
            onChange={(e) => {
              kept.current[action.kind] = action;
              const kind = e.target.value as ConfigAction['kind'];
              const next = kept.current[kind] ?? newAction(kind);
              onChange(scope === 'quote' && next.kind === 'require' ? { ...next, per: 'quote', place: 'quote' } : next, false);
            }}
          >
            {ACTIONS.filter((a) => scope === 'line' || a.quote).map((a) => (
              <option key={a.value} value={a.value}>
                {a.label}
              </option>
            ))}
          </select>
        </div>

        {action.kind === 'require' && (
          <>
            <div className="field">
              <label htmlFor="config-product">{t('Product')}</label>
              <LookupInput
                id="config-product"
                object="product"
                value={action.product_id}
                displayName={names[action.product_id]?.name}
                fieldLabel={t('Product')}
                invalid={invalid === 'product_id'}
                onChange={(id, name) => {
                  if (id !== '') onNames({ [id]: { object: 'product', name } });
                  set({ ...action, product_id: id });
                }}
              />
            </div>
            <div className="field">
              <label htmlFor="config-quantity">{t('Quantity')}</label>
              <input
                id="config-quantity"
                type="text"
                inputMode="decimal"
                value={action.quantity}
                aria-invalid={invalid === 'quantity'}
                onChange={(e) => set({ ...action, quantity: e.target.value })}
              />
            </div>
            {scope === 'line' && (
              <div className="field">
                <label htmlFor="config-place">{t('Where')}</label>
                <select
                  id="config-place"
                  value={action.place}
                  onChange={(e) => set({ ...action, place: e.target.value as 'quote' | 'bundle', per: 'quote' })}
                >
                  <option value="quote">{t('a line of its own')}</option>
                  <option value="bundle">{t('a component of the bundle, for each bundle')}</option>
                </select>
              </div>
            )}
            {scope === 'line' && action.place === 'quote' && (
              <div className="field">
                <label htmlFor="config-per">{t('For each')}</label>
                <select id="config-per" value={action.per} onChange={(e) => set({ ...action, per: e.target.value as 'quote' | 'line' | 'unit' })}>
                  <option value="quote">{t('quote', {}, 'for each')}</option>
                  <option value="line">{t('line that meets the conditions')}</option>
                  <option value="unit">{t('unit of such lines')}</option>
                </select>
              </div>
            )}
            <div className="field">
              <label>
                <input type="checkbox" checked={action.add} onChange={(e) => set({ ...action, add: e.target.checked })} /> {t('Add it automatically')}
              </label>
              <div className="hint">{t('Otherwise the editor offers a button.')}</div>
            </div>
            <div className="field">
              <label>
                <input type="checkbox" checked={action.must} onChange={(e) => set({ ...action, must: e.target.checked })} /> {t('The quote cannot be sent without it')}
              </label>
            </div>
          </>
        )}

        {action.kind === 'forbid' && (
          <>
            <Named id="config-products" label={t('Products')} object="product" ids={action.products} names={names} onNames={onNames} onChange={(products) => set({ ...action, products })} />
            <Named id="config-classes" label={t('Product classes')} object="product_class" ids={action.classes} names={names} onNames={onNames} onChange={(classes) => set({ ...action, classes })} />
            <div className="field">
              <label>
                <input type="checkbox" checked={action.remove} onChange={(e) => set({ ...action, remove: e.target.checked })} /> {t('Remove them automatically')}
              </label>
              <div className="hint">{t('Otherwise their lines get an error.')}</div>
            </div>
          </>
        )}

        {(action.kind === 'limit' || action.kind === 'hide') && (
          <div className="field">
            <label htmlFor="config-attribute">{t('Attribute')}</label>
            <select
              id="config-attribute"
              value={action.attribute}
              aria-invalid={invalid === 'attribute'}
              onChange={(e) => set(action.kind === 'limit' ? { ...action, attribute: e.target.value, values: [] } : { ...action, attribute: e.target.value })}
            >
              {choices(action.kind === 'limit' ? listed : attributes, action.attribute)}
            </select>
          </div>
        )}
        {action.kind === 'limit' && (
          <div className="field">
            <label htmlFor="config-except">{t('Available')}</label>
            <select id="config-except" value={String(action.except)} onChange={(e) => set({ ...action, except: e.target.value === 'true' })}>
              <option value="false">{t('only the chosen values')}</option>
              <option value="true">{t('all except the chosen values')}</option>
            </select>
          </div>
        )}

        {action.kind === 'set' && (
          <>
            <div className="field">
              <label htmlFor="config-field">{t('Field to set')}</label>
              <select
                id="config-field"
                value={action.field}
                aria-invalid={invalid === 'field'}
                onChange={(e) => {
                  const field = e.target.value;
                  const value = action.value.kind === 'value' ? newSource('value') : action.value;
                  set({ ...action, field, value, suggest: field !== 'quantity' && action.suggest });
                }}
              >
                {choices([...fields.filter((f) => f.name === 'quantity'), ...attributes], action.field)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="config-source">{t('Value from')}</label>
              <select
                id="config-source"
                value={action.value.kind}
                onChange={(e) => {
                  keptSources.current[action.value.kind] = action.value;
                  const kind = e.target.value as ConfigSetValue['kind'];
                  source(keptSources.current[kind] ?? newSource(kind), false);
                }}
              >
                {SOURCES.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>
            {action.value.kind === 'value' && (
              <div className="field">
                <span className="label">{t('Value')}</span>
                <KeyInput field={target} label={t('Value')} empty="" value={action.value.value} disabled={false} onChange={(value) => source({ kind: 'value', value })} />
              </div>
            )}
            {action.value.kind === 'path' && (
              <div className="field">
                <label htmlFor="config-path">{t('Taken from')}</label>
                <select id="config-path" value={action.value.path} onChange={(e) => source({ kind: 'path', path: e.target.value })}>
                  {choices(fields, action.value.path)}
                </select>
              </div>
            )}
            {action.value.kind === 'sum' && (
              <SumFields value={action.value} fields={fields} onChange={(value) => source(value)} />
            )}
            {action.field !== 'quantity' && (
              <div className="field">
                <label>
                  <input type="checkbox" checked={action.suggest} onChange={(e) => set({ ...action, suggest: e.target.checked })} /> {t('Only suggest it')}
                </label>
                <div className="hint">{t('Set once, when the attribute is empty; then it can be changed.')}</div>
              </div>
            )}
          </>
        )}

        {action.kind === 'message' && (
          <div className="field">
            <label htmlFor="config-level">{t('Kind')}</label>
            <select id="config-level" value={action.level} onChange={(e) => set({ kind: 'message', level: e.target.value as 'info' | 'warning' | 'error' })}>
              <option value="info">{t('Information')}</option>
              <option value="warning">{t('Warning')}</option>
              <option value="error">{t('Error: the quote cannot be sent')}</option>
            </select>
          </div>
        )}
      </div>

      {action.kind === 'forbid' && scope === 'line' && action.products.length + action.classes.length === 0 && (
        <p className="hint">{t('Nothing is chosen: the line that meets the conditions is itself forbidden.')}</p>
      )}
      {action.kind === 'limit' && action.attribute !== '' && (
        <fieldset className="choices">
          <legend>{t('Values')}</legend>
          {[...new Set([...(fields.find((f) => f.name === action.attribute)?.picklist_values ?? []).map((v) => v.value), ...action.values])].map((value) => (
            <label key={value}>
              <input
                type="checkbox"
                checked={action.values.includes(value)}
                onChange={(e) => set({ ...action, values: e.target.checked ? [...action.values, value] : action.values.filter((v) => v !== value) })}
              />{' '}
              {value}
            </label>
          ))}
        </fieldset>
      )}
      {action.kind === 'set' && action.value.kind === 'formula' && (
        <FormulaEditor
          object={line}
          field={null}
          value={action.value.expression}
          error={formulaError}
          checked={null}
          failed={null}
          onChange={(expression) => source({ kind: 'formula', expression })}
        />
      )}
      {action.kind === 'set' && action.value.kind === 'sum' && (
        <SumCondition value={action.value} fields={fields} names={names} onNames={onNames} onChange={source} />
      )}
    </>
  );
}

type Sum = Extract<ConfigSetValue, { kind: 'sum' }>;

function SumFields({ value, fields, onChange }: { value: Sum; fields: FieldMeta[]; onChange: (value: Sum) => void }) {
  return (
    <>
      <div className="field">
        <label htmlFor="config-sum">{t('Sum of')}</label>
        <select id="config-sum" value={value.field ?? ''} onChange={(e) => onChange({ ...value, field: e.target.value || null })}>
          <option value="">{t('lines (their number)')}</option>
          {value.field && !numeric(fields).some((f) => f.name === value.field) && <option value={value.field}>{value.field}</option>}
          {numeric(fields).map((f) => (
            <option key={f.name} value={f.name}>
              {f.label}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="config-within">{t('Over', {}, 'sum over')}</label>
        <select id="config-within" value={value.within} onChange={(e) => onChange({ ...value, within: e.target.value as Sum['within'] })}>
          {WITHIN.map((w) => (
            <option key={w.value} value={w.value}>
              {w.label}
            </option>
          ))}
        </select>
      </div>
    </>
  );
}

interface SumProps {
  value: Sum;
  fields: FieldMeta[];
  names: NameMap;
  onNames: (names: NameMap) => void;
  onChange: (value: Sum, unfinished: boolean) => void;
}

function SumCondition({ value, fields, names, onNames, onChange }: SumProps) {
  return (
    <ConditionsEditor
      id="config-sum-condition"
      fields={fields}
      value={value.condition.conditions.length > 0 ? value.condition : null}
      names={names}
      onNames={onNames}
      operators={priceOperators}
      onChange={(condition, draft) => onChange({ ...value, condition: condition ?? { conditions: [] } }, draft !== null)}
      emptyHint={t('No conditions: every line counts.')}
      unfinishedHint={t('Only the lines that meet these conditions count. A condition with a field needs a value.')}
    />
  );
}

interface NamedProps {
  id: string;
  label: string;
  object: string;
  ids: string[];
  names: NameMap;
  onNames: (names: NameMap) => void;
  onChange: (ids: string[]) => void;
}

/** Перечень записей: выбранные и поиск следующей. */
function Named({ id, label, object, ids, names, onNames, onChange }: NamedProps) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {ids.length > 0 && (
        <ul className="named" aria-label={t('Chosen: {label}', { label })}>
          {ids.map((chosen) => (
            <li key={chosen} className="lookup-chip">
              <span>{names[chosen]?.name ?? chosen}</span>
              <button type="button" aria-label={t('Remove {name}', { name: names[chosen]?.name ?? chosen })} onClick={() => onChange(ids.filter((i) => i !== chosen))}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <LookupInput
        id={id}
        object={object}
        value=""
        displayName={undefined}
        invalid={false}
        exclude={ids}
        onChange={(next, name) => {
          if (next === '') return;
          onNames({ [next]: { object, name } });
          onChange([...ids, next]);
        }}
      />
    </div>
  );
}
