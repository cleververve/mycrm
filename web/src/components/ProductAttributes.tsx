import { useState } from 'react';

import { api, type AttributeSettings, type ProductAttribute } from '../api';
import { useAsync } from '../hooks';
import { attributeOverrides, attributeText, settingsOf } from '../lib/attributes';
import { AttributeInput } from './AttributeInput';
import { ErrorBanner } from './ErrorBanner';

const FLAGS = [
  ['required', 'Required'],
  ['read_only', 'Read only'],
  ['hidden', 'Hidden'],
] as const;

/** Атрибуты продукта на его карточке: что задал класс и чем продукт от него отличается (docs/attributes.md). */
export function ProductAttributes({ id, canEdit, onSaved }: { id: string; canEdit: boolean; onSaved: () => Promise<void> }) {
  const { data, error, setData } = useAsync((signal) => api.productAttributes(id, signal), [id]);
  if (error) return <ErrorBanner error={error} />;
  if (!data) return null;
  return (
    <section className="card product-attributes">
      <h2>Attributes</h2>
      {data.length === 0 ? (
        <p className="hint">The class of this product has no attributes yet.</p>
      ) : (
        <Exceptions key={JSON.stringify(data)} id={id} attributes={data} canEdit={canEdit}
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
  id: string;
  attributes: ProductAttribute[];
  canEdit: boolean;
  onSaved: (attributes: ProductAttribute[]) => Promise<void>;
}

function Exceptions({ id, attributes, canEdit, onSaved }: Props) {
  const initial = Object.fromEntries(attributes.map((a) => [a.code, settingsOf(a)]));
  const [settings, setSettings] = useState<Record<string, AttributeSettings>>(initial);
  const [error, setError] = useState<Error | null>(null);
  const [saving, setSaving] = useState(false);
  const overrides = attributeOverrides(attributes, settings);
  const dirty = JSON.stringify(overrides) !== JSON.stringify(attributeOverrides(attributes, initial));
  const change = (code: string, patch: Partial<AttributeSettings>) =>
    setSettings((all) => {
      const now = all[code];
      return now ? { ...all, [code]: { ...now, ...patch } } : all;
    });

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.updateRecord('product', id, { attribute_overrides: overrides });
      await onSaved(await api.productAttributes(id));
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
            <th>Attribute</th>
            <th>Values</th>
            <th>Default</th>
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
                  {overrides[a.code] && <div className="hint">Differs from the class</div>}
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
                      {value}
                    </label>
                  ))}
                </td>
                <td>
                  <AttributeInput
                    label={`Default of ${a.label}`}
                    type={a.type}
                    values={now.values}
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
            {saving ? 'Saving…' : 'Save attributes'}
          </button>
          <button type="button" disabled={!dirty || saving} onClick={() => setSettings(initial)}>
            Cancel
          </button>
        </div>
      )}
    </>
  );
}
