import { Link } from 'react-router-dom';

import { api } from '../api';
import { useAsync } from '../hooks';
import { NEW_TEMPLATE } from '../lib/actionPlans';
import { t } from '../lib/i18n';
import { ErrorBanner } from './ErrorBanner';

/** Шаблоны планов действий объекта; у объекта, на который задача сослаться не может, их не бывает. */
export function ActionPlanTemplateList({ object }: { object: string }) {
  const { data, error } = useAsync((signal) => api.listPlanTemplates(object, signal), [object]);
  if (data && !data.available && data.templates.length === 0) return null;
  return (
    <section className="card approval-processes">
      <h2>{t('Action plans')}</h2>
      <ErrorBanner error={error} />
      <p className="hint">{t('Sets of tasks that people start on a record: with due dates, repeats and an order to do them in.')}</p>
      {data && data.templates.length > 0 && (
        <table className="plain">
          <thead>
            <tr>
              <th>{t('Name')}</th>
              <th>{t('Active')}</th>
              <th>{t('Tasks')}</th>
              <th>{t('Plans in progress')}</th>
            </tr>
          </thead>
          <tbody>
            {data.templates.map((template) => (
              <tr key={template.id}>
                <td>
                  <Link to={`/setup/${object}/action-plans/${template.id}`}>{template.label}</Link>
                  {template.description && <div className="hint">{template.description}</div>}
                </td>
                <td>{template.active ? t('Yes') : t('No')}</td>
                <td>{template.tasks.length}</td>
                <td>{template.running}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data?.available && (
        <div className="form-actions">
          <Link className="button" to={`/setup/${object}/action-plans/${NEW_TEMPLATE}`}>
            {t('New action plan template')}
          </Link>
        </div>
      )}
    </section>
  );
}
