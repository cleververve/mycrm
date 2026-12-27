import type { BundleOffer, OfferedComponent, OfferedEntry, OfferedProduct, RecordData } from '../api';
import { t } from '../lib/i18n';
import { numberText } from '../lib/numbers';
import { amount, preferredEntry, termName, type LineDraft } from '../lib/quoteLines';

interface Props {
  id: string;
  /** Название бандла. */
  name: string;
  offer: BundleOffer;
  /** Посчитанная строка бандла: по её модели продажи выбирается цена компонента. */
  bundle: RecordData | undefined;
  currency: unknown;
  /** Компоненты, которые сейчас стоят под ней. */
  parts: LineDraft[];
  canAdd: boolean;
  canRemove: boolean;
  canEdit: boolean;
  /** Можно ли менять количество купленного компонента: нулём от него отказываются. */
  canCancel: boolean;
  onAdd: (component: OfferedComponent, product: OfferedProduct, entry: OfferedEntry, instead: LineDraft[]) => void;
  onRemove: (parts: LineDraft[]) => void;
  onEntry: (part: LineDraft, entry: OfferedEntry) => void;
}

const priceText = (entry: OfferedEntry, currency: unknown): string =>
  [
    entry.derived_percent != null ? t('{percent}% of other lines', { percent: numberText(entry.derived_percent) }) : amount(entry.unit_price, currency),
    entry.billing_period ? t('per {period}', { period: termName(entry.billing_period) }) : termName(entry.selling_model),
  ].filter(Boolean).join(' ');

/** Купленный компонент убирают нулём: его строка остаётся и отменяет подписку. */
const isChosen = (part: LineDraft): boolean => !(part.amendment && Number(part.componentQuantity.replace(',', '.')) === 0);

export function countHint(min: number | null, max: number | null): string {
  const [from, to] = [min ?? 0, max];
  if (to === null) return from > 0 ? t('Choose at least {from}', { from }) : '';
  if (from === to) return t('Choose {to}', { to });
  return from > 0 ? t('Choose {from} to {to}', { from, to }) : t('Choose up to {to}', { to });
}

/** Выбор состава бандла: группы, позиции и их цены (docs/bundles.md). Количество и атрибуты правят в строках под бандлом. */
export function BundleOptions({ id, name, offer, bundle, currency, parts, canAdd, canRemove, canEdit, canCancel, onAdd, onRemove, onEntry }: Props) {
  const grouped = offer.groups.map((group) => ({ group, components: offer.components.filter((c) => c.group_id === group.id) }));
  const alone = offer.components.filter((c) => c.group_id === null);
  const partsOf = (component: OfferedComponent, product: OfferedProduct) =>
    parts.filter((part) => part.componentId === component.id && part.productId === product.id);

  const option = (component: OfferedComponent, product: OfferedProduct, group: BundleOffer['groups'][number] | null) => {
    const own = partsOf(component, product);
    const chosen = own.filter(isChosen);
    const checked = chosen.length > 0;
    const entry = preferredEntry(product.entries, bundle);
    const single = group?.max_count === 1;
    const rivals = single ? parts.filter((p) => isChosen(p) && !own.includes(p) && offer.components.some((c) => c.id === p.componentId && c.group_id === group.id)) : [];
    const required = component.is_required && component.product_id !== null;
    const current = chosen[0];
    const removable = (part: LineDraft) => (part.amendment ? canCancel : part.id === null || canRemove);
    const locked = checked ? !single && (required || !chosen.every(removable)) : !(own.length > 0 ? canCancel : canAdd) || !rivals.every(removable);
    const inputId = `${id}-${component.id}-${product.id}`;
    return (
      <div key={inputId} className="bundle-option">
        <input
          id={inputId}
          type={single ? 'radio' : 'checkbox'}
          name={single ? `${id}-${group.id}` : undefined}
          checked={checked}
          disabled={locked || !entry}
          onChange={(e) => {
            if (!e.target.checked) onRemove(chosen);
            else if (entry) onAdd(component, product, entry, rivals);
          }}
        />
        <label htmlFor={inputId}>
          {product.name}
          {required && <span className="required"> *</span>}
        </label>
        {component.is_included ? (
          <span className="hint">{t('Included in the bundle price')}</span>
        ) : current && product.entries.length > 1 && !current.amendment ? (
          <select
            aria-label={t('Price of {name}', { name: product.name })}
            disabled={!(current.id === null ? canAdd : canEdit)}
            value={current.entryId}
            onChange={(e) => {
              const next = product.entries.find((x) => x.id === e.target.value);
              if (next) onEntry(current, next);
            }}
          >
            {!product.entries.some((x) => x.id === current.entryId) && <option value={current.entryId}>{t('No longer sold at this price')}</option>}
            {product.entries.map((x) => (
              <option key={x.id} value={x.id}>
                {priceText(x, currency)}
              </option>
            ))}
          </select>
        ) : (
          <span className="hint">{entry && priceText(entry, currency)}</span>
        )}
      </div>
    );
  };

  const options = (components: OfferedComponent[], group: BundleOffer['groups'][number] | null) =>
    components.flatMap((component) =>
      component.products.length > 0
        ? component.products.map((product) => option(component, product, group))
        : [
            <p key={component.id} className="hint">
              {t('{name}: nothing to choose, no price in the price book of this quote', { name: component.name })}
            </p>,
          ],
    );

  return (
    <div className="bundle-options" role="group" aria-label={t('Components of {name}', { name })}>
      {alone.length > 0 && (
        <fieldset>
          <legend>{t('Components')}</legend>
          {options(alone, null)}
        </fieldset>
      )}
      {grouped.map(({ group, components }) => {
        const chosen = parts.filter((p) => isChosen(p) && components.some((c) => c.id === p.componentId));
        const optional = group.max_count === 1 && (group.min_count ?? 0) === 0 && !components.some((c) => c.is_required);
        return (
          <fieldset key={group.id}>
            <legend>{group.name}</legend>
            {(group.description || countHint(group.min_count, group.max_count)) && (
              <p className="hint">{[group.description, countHint(group.min_count, group.max_count)].filter(Boolean).join('. ')}</p>
            )}
            {optional && (
              <div className="bundle-option">
                <input
                  id={`${id}-${group.id}-none`}
                  type="radio"
                  name={`${id}-${group.id}`}
                  checked={chosen.length === 0}
                  disabled={!chosen.every((p) => (p.amendment ? canCancel : p.id === null || canRemove))}
                  onChange={() => onRemove(chosen)}
                />
                <label htmlFor={`${id}-${group.id}-none`}>{t('None')}</label>
              </div>
            )}
            {options(components, group)}
          </fieldset>
        );
      })}
    </div>
  );
}
