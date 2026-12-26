import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type OrderPlans } from '../api';
import { useAsync } from '../hooks';
import { ORDER_LINE_OBJECT } from '../lib/orders';
import { ErrorBanner } from './ErrorBanner';
import { useUnsaved } from './LeaveGuard';
import { rich, t } from '../lib/i18n';

const ACTIONS = [
  ['add', t('When it is added')],
  ['change', t('When it is changed')],
  ['remove', t('When it is removed')],
] as const;

/** На карточке продукта: какой план действий начать, когда его продали, изменили или отменили (docs/orders.md). */
export function ProductPlans({ id, canEdit, isAdmin }: { id: string; canEdit: boolean; isAdmin: boolean }) {
  const { data, error, setData } = useAsync((signal) => api.orderPlans(id, signal), [id]);
  if (error) return <ErrorBanner error={error} />;
  if (!data || (data.templates.length === 0 && !isAdmin)) return null;
  return (
    <section className="card product-plans" aria-label={t('Tasks of an order')}>
      <h2>{t('Tasks of an order')}</h2>
      {data.templates.length === 0 ? (
        <p className="hint">
          {rich('An order can create tasks for this product: add an action plan template in <link>the settings of order lines</link> first.', {
            link: (inside) => <Link to={`/setup/${ORDER_LINE_OBJECT}`}>{inside}</Link>,
          })}
        </p>
      ) : (
        <Choice key={JSON.stringify(data.plans)} id={id} data={data} canEdit={canEdit} onSaved={setData} />
      )}
    </section>
  );
}

function Choice({ id, data, canEdit, onSaved }: { id: string; data: OrderPlans; canEdit: boolean; onSaved: (data: OrderPlans) => void }) {
  const [plans, setPlans] = useState(data.plans);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const dirty = ACTIONS.some(([key]) => plans[key] !== data.plans[key]);
  useUnsaved(t('the tasks of an order'), dirty);
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      onSaved(await api.setOrderPlans(id, plans));
    } catch (e) {
      setError(e instanceof Error ? e : new Error(String(e)));
      setSaving(false);
    }
  };
  return (
    <>
      <ErrorBanner error={error} />
      <div className="fields">
        {ACTIONS.map(([key, label]) => (
          <div className="field" key={key}>
            <label htmlFor={`plan-${key}`}>{label}</label>
            <select
              id={`plan-${key}`}
              value={plans[key] ?? ''}
              disabled={!canEdit || saving}
              onChange={(e) => setPlans((all) => ({ ...all, [key]: e.target.value === '' ? null : e.target.value }))}
            >
              <option value="">{t('No tasks')}</option>
              {data.templates
                .filter((template) => template.active || template.id === plans[key])
                .map((template) => (
                  <option key={template.id} value={template.id}>
                    {template.active ? template.label : t('{name} (inactive: does not start)', { name: template.label })}
                  </option>
                ))}
            </select>
          </div>
        ))}
      </div>
      {canEdit && dirty && (
        <div className="form-actions">
          <button type="button" className="primary" disabled={saving} onClick={save}>
            {saving ? t('Saving…') : t('Save tasks')}
          </button>
          <button type="button" disabled={saving} onClick={() => setPlans(data.plans)}>
            {t('Cancel')}
          </button>
        </div>
      )}
    </>
  );
}
