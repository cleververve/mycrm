import { Link } from 'react-router-dom';

import { api } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { locale, t } from '../lib/i18n';

/** Шаблоны документов: квоты и счёта. */
export function QuoteTemplates() {
  const { data, error } = useAsync((signal) => api.listQuoteTemplates(signal), []);
  return (
    <div className="page">
      <header className="page-header">
        <h1>{t('Document templates')}</h1>
        <Link className="button primary" to="/quote-templates/new">
          {t('New template')}
        </Link>
      </header>
      <ErrorBanner error={error} />
      <p className="hint">{t('How quotes and invoices look as PDFs. When a document has several templates, the person who prints it chooses one.')}</p>
      {data && (
        <section className="card">
          <table className="plain">
            <thead>
              <tr>
                <th>{t('Name')}</th>
                <th>{t('Document')}</th>
                <th>{t('Default')}</th>
                <th>{t('Layout')}</th>
                <th>{t('Logo')}</th>
                <th>{t('Last changed')}</th>
              </tr>
            </thead>
            <tbody>
              {data.templates.map((template) => (
                <tr key={template.id}>
                  <td>
                    <Link to={`/quote-templates/${template.id}`}>{template.label}</Link>
                  </td>
                  <td>{template.document === 'invoice' ? t('Invoice') : t('Quote')}</td>
                  <td>{template.is_default ? t('Yes') : t('No')}</td>
                  <td>{template.body == null ? t('Standard', {}, 'layout') : t('Own', {}, 'layout')}</td>
                  <td>{template.has_logo ? t('Yes') : t('No')}</td>
                  <td>
                    {new Date(template.last_modified_date).toLocaleDateString(locale())}
                    {template.last_modified_by && <div className="hint">{template.last_modified_by}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
