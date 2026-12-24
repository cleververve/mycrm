import { Link } from 'react-router-dom';

import { api } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';

/** Шаблоны документов: квоты и счёта. */
export function QuoteTemplates() {
  const { data, error } = useAsync((signal) => api.listQuoteTemplates(signal), []);
  return (
    <div className="page">
      <header className="page-header">
        <h1>Document templates</h1>
        <Link className="button primary" to="/quote-templates/new">
          New template
        </Link>
      </header>
      <ErrorBanner error={error} />
      <p className="hint">How quotes and invoices look as PDFs. When a document has several templates, the person who prints it chooses one.</p>
      {data && (
        <section className="card">
          <table className="plain">
            <thead>
              <tr>
                <th>Name</th>
                <th>Document</th>
                <th>Default</th>
                <th>Layout</th>
                <th>Logo</th>
                <th>Last changed</th>
              </tr>
            </thead>
            <tbody>
              {data.templates.map((template) => (
                <tr key={template.id}>
                  <td>
                    <Link to={`/quote-templates/${template.id}`}>{template.label}</Link>
                  </td>
                  <td>{template.document === 'invoice' ? 'Invoice' : 'Quote'}</td>
                  <td>{template.is_default ? 'Yes' : 'No'}</td>
                  <td>{template.body == null ? 'Standard' : 'Own'}</td>
                  <td>{template.has_logo ? 'Yes' : 'No'}</td>
                  <td>
                    {new Date(template.last_modified_date).toLocaleDateString()}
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
