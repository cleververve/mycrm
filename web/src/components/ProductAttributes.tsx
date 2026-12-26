import { useState } from 'react';

import { api, type AttributeSettings, type ProductAttribute } from '../api';
import { useAsync } from '../hooks';
import { attributeOverrides, attributeText, settingsOf } from '../lib/attributes';
import { AttributeInput } from './AttributeInput';
import { ErrorBanner } from './ErrorBanner';
import { useUnsaved } from './LeaveGuard';
import { t } from '../lib/i18n';

const FLAGS = [
  ['required', t('Required')],
  ['read_only', t('Read only')],
  ['hidden', t('Hidden')],
] as const;

/** Чьи исключения: продукта — от его класса, позиции бандла — от её продукта. */
type Owner = 'product' | 'bundle_component';

const attributesOf = (object: Owner, id: string, signal?: AbortSignal) =>
  object === 'product' ? api.productAttributes(id, signal) : api.componentAttributes(id, signal);

/**
 * Атрибуты на карточке продукта: что задал класс и чем продукт от него отличается (docs/attributes.md). На карточке
 * позиции бандла — чем её продукт отличается в этом бандле (docs/bundles.md).
 */
export function ProductAttributes({ object = 'product', id, canEdit, onSaved }: { object?: Owner; id: string; canEdit: boolean; onSaved: () => Promise<void> }) {
  const { data, error, setData } = useAsync((signal) => attributesOf(object, id, signal), [object, id]);
  if (error) return <ErrorBanner error={error} />;
  if (!data || (object === 'bundle_component' && data.length === 0)) return null;
  return (
    <section className="card product-attributes">
      <h2>{object === 'product' ? t('Attributes') : t('Attributes in this bundle')}</h2>
      {data.length === 0 ? (
        <p className="hint">{t('The class of this product has no attributes yet.')}</p>
      ) : (
        <Exceptions key={JSON.stringify(data)} object={object} id={id} attributes={data} canEdit={canEdit}
          onSaved={async (attributes) => {
            setData(attributes);
            await onSaved();
          }}
        />
      )}
    </section>
  );
}

interface Props {
  object: Owner;
  id: string;
  attributes: ProductAttribute[];
  canEdit: boolean;
  onSaved: (attributes: ProductAttribute[]) => Promise<void>;
}

function Exceptions({ object, id, attributes, canEdit, onSaved }: Props) {
  const initial = Object.fromEntries(attributes.map((a) => [a.code, settingsOf(a)]));
  const [settings, setSettings] = useState<Record<string, AttributeSettings>>(initial);
  const [error, setError] = useState<Error | null>(null);
  const [saving, setSaving] = useState(false);
  const overrides = attributeOverrides(attributes, settings);
  const dirty = JSON.stringify(overrides) !== JSON.stringify(attributeOverrides(attributes, initial));
  useUnsaved(t('the attributes'), dirty);
  const change = (code: string, patch: Partial<AttributeSettings>) =>
    setSettings((all) => {
      const now = all[code];
      return now ? { ...all, [code]: { ...now, ...patch } } : all;
    });

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.updateRecord(object, id, { attribute_overrides: overrides });
      await onSaved(await attributesOf(object, id));
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <ErrorBanner error={error} />
      <table className="plain">
        <thead>
          <tr>
            <th>{t('Attribute')}</th>
            <th>{t('Values')}</th>
            <th>{t('Default')}</th>
            {FLAGS.map(([key, text]) => (
              <th key={key}>{text}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {attributes.map((a) => {
            const now = settings[a.code] ?? settingsOf(a);
            const offered = now.values ?? [];
            return (
              <tr key={a.code}>
                <td>
                  {a.label}
                  {overrides[a.code] && <div className="hint">{object === 'product' ? t('Differs from the class') : t('Differs from the product')}</div>}
                </td>
                <td>
                  {(a.class.values ?? []).map((value) => (
                    <label key={value} className="choice">
                      <input
                        type="checkbox"
                        checked={offered.includes(value)}
                        // Список без значений выбрать не дал бы ничего.
                        disabled={!canEdit || saving || (offered.length === 1 && offered[0] === value)}
                        onChange={(e) => {
                          const values = (a.class.values ?? []).filter((v) => (v === value ? e.target.checked : offered.includes(v)));
                          const lost = now.default !== null && !values.includes(String(now.default));
                          change(a.code, { values, default: lost ? null : now.default });
                        }}
                      />{' '}
                      {a.value_labels?.[value] ?? value}
                    </label>
                  ))}
                </td>
                <td>
                  <AttributeInput
                    label={t('Default of {label}', { label: a.label })}
                    type={a.type}
                    values={now.values}
                    valueLabels={a.value_labels}
                    value={attributeText(now.default)}
                    disabled={!canEdit || saving}
                    onChange={(value) => change(a.code, { default: value })}
                  />
                </td>
                {FLAGS.map(([key, text]) => (
                  <td key={key}>
                    <input
                      type="checkbox"
                      aria-label={`${text}: ${a.label}`}
                      checked={now[key]}
                      disabled={!canEdit || saving}
                      onChange={(e) => change(a.code, { [key]: e.target.checked })}
                    />
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      {canEdit && (
        <div className="form-actions">
          <button type="button" className="primary" disabled={!dirty || saving} onClick={save}>
            {saving ? t('Saving…') : t('Save attributes')}
          </button>
          <button type="button" disabled={!dirty || saving} onClick={() => setSettings(initial)}>
            {t('Cancel')}
          </button>
        </div>
      )}
    </>
  );
}
