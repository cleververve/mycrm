import { useState } from 'react';
import { Link } from 'react-router-dom';

import { api, type PriceProcedure } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAsync } from '../hooks';
import { describeStep } from '../lib/priceProcedures';
import { moved } from '../lib/priceRules';

/** Процедуры расчёта в том порядке, в каком квота выбирает свою. */
export function PriceProcedures() {
  const { data: procedures, error, setData, reload } = useAsync((signal) => api.listPriceProcedures(signal), []);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  // Стандартная всегда последняя: двигать её некуда.
  const own = (procedures ?? []).filter((p) => !p.standard);

  const move = async (procedure: PriceProcedure, index: number, delta: number) => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    try {
      setData(await api.orderPriceProcedures(moved(own, index, delta).map((p) => p.id)));
      setStatus(`${procedure.label} is now number ${index + delta + 1}`);
    } catch (e) {
      setFailed(e instanceof Error ? e : new Error(String(e)));
      reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page price-rules">
      <header className="page-header">
        <h1>Price procedures</h1>
      </header>
      <ErrorBanner error={failed ?? error} />
      <p className="hint">
        A procedure is the order in which the price of a quote line is put together. A quote uses the first active
        procedure whose conditions it meets, and the standard one if there is none. To make your own, copy the standard
        procedure and change the copy.
      </p>
      <p className="visually-hidden" role="status">
        {status}
      </p>
      {procedures && (
        <section className="card">
          <table className="plain">
            <thead>
              <tr>
                <th>Order</th>
                <th>Name</th>
                <th>Active</th>
                <th>Used by</th>
                <th>Steps</th>
                <th>Last changed</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {procedures.map((procedure, index) => (
                <tr key={procedure.id}>
                  <td className="rule-order">
                    {!procedure.standard && (
                      <>
                        <button
                          type="button"
                          aria-label={`Move ${procedure.label} up`}
                          // Не `disabled`: у выключенной кнопки пропал бы фокус.
                          aria-disabled={busy || index === 0}
                          onClick={() => index > 0 && void move(procedure, index, -1)}
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          aria-label={`Move ${procedure.label} down`}
                          aria-disabled={busy || index === own.length - 1}
                          onClick={() => index < own.length - 1 && void move(procedure, index, 1)}
                        >
                          ↓
                        </button>
                      </>
                    )}
                  </td>
                  <td>
                    {procedure.locked ? procedure.label : <Link to={`/price-procedures/${procedure.id}`}>{procedure.label}</Link>}
                    {procedure.locked && <div className="hint">Uses fields hidden from you</div>}
                  </td>
                  <td>{procedure.active ? 'Yes' : 'No'}</td>
                  <td>
                    {procedure.standard
                      ? 'All other quotes'
                      : procedure.condition && (procedure.condition.conditions.length > 0 ? 'Some quotes' : 'All quotes')}
                  </td>
                  <td>
                    <ol className="procedure-steps">
                      {(procedure.steps ?? []).map((step, i) => (
                        <li key={i}>{describeStep(step)}</li>
                      ))}
                    </ol>
                  </td>
                  <td>
                    {!procedure.standard && new Date(procedure.last_modified_date).toLocaleDateString()}
                    {procedure.last_modified_by && <div className="hint">{procedure.last_modified_by}</div>}
                  </td>
                  <td className="row-actions">
                    {!procedure.locked && (
                      <Link className="button" to={`/price-procedures/new?from=${procedure.id}`} aria-label={`Copy ${procedure.label}`}>
                        Copy
                      </Link>
                    )}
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
