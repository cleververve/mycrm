import { useEffect, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom';

import { api, ApiError, type DocumentKind, type QuoteTemplate, type QuoteTemplateInput } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { LookupInput } from '../components/LookupInput';
import { useAsync, useUnloadWarning } from '../hooks';
import { INVOICE_OBJECT } from '../lib/invoices';
import { QUOTE_OBJECT } from '../lib/quoteLines';

const NEW = 'new';
const MAX_LOGO = 1024 * 1024;
const EMPTY: QuoteTemplateInput = { document: 'quote', label: '', is_default: false, seller: '', terms: '', body: null };

const inputOf = ({ document, label, is_default, seller, terms, body }: QuoteTemplate): QuoteTemplateInput => ({ document, label, is_default, seller, terms, body });
const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Шаблон документа квоты или счёта (`docs/quote-pdf.md`). */
export function QuoteTemplatePage() {
  const { id = NEW } = useParams();
  const loaded = useAsync((signal) => api.listQuoteTemplates(signal).then((answer) => ({ id, ...answer })), [id]);
  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data || loaded.data.id !== id) return <p className="empty">Loading…</p>;
  const template = loaded.data.templates.find((t) => t.id === id) ?? null;
  if (!template && id !== NEW) return <p className="empty">Template not found.</p>;
  return <TemplateForm key={id} loaded={template} standard={{ quote: loaded.data.standard ?? '', invoice: loaded.data.standard_invoice ?? '' }} />;
}

interface FormProps {
  /** `null` — новый. */
  loaded: QuoteTemplate | null;
  /** Текст стандартного вида. */
  standard: Record<DocumentKind, string>;
}

function TemplateForm({ loaded, standard }: FormProps) {
  const navigate = useNavigate();
  const [saved, setSaved] = useState(loaded);
  const [draft, setDraft] = useState<QuoteTemplateInput>(loaded ? inputOf(loaded) : EMPTY);
  /** Свой текст, пока выбран стандартный вид: передумают — он на месте. */
  const [ownText, setOwnText] = useState(loaded?.body ?? standard[loaded?.document ?? 'quote']);
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [status, setStatus] = useState('');
  /** Чей документ показать. */
  const [sample, setSample] = useState<{ id: string; name: string } | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const leaving = useRef(false);
  const changed = JSON.stringify(draft) !== JSON.stringify(saved ? inputOf(saved) : EMPTY);
  const field = error instanceof ApiError ? error.field : null;

  useUnloadWarning(changed);
  const blocker = useBlocker(() => changed && !leaving.current);
  // Прежний документ браузеру больше не нужен.
  useEffect(() => () => { if (preview !== null) URL.revokeObjectURL(preview); }, [preview]);

  const patch = (change: Partial<QuoteTemplateInput>) => {
    setStatus('');
    setDraft((current) => ({ ...current, ...change }));
  };
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setStatus('');
    try {
      await action();
    } catch (e) {
      setError(asError(e));
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    run(async () => {
      if (!saved) {
        const next = await api.createQuoteTemplate(draft);
        leaving.current = true;
        navigate(`/quote-templates/${next.id}`, { replace: true });
        return;
      }
      const next = await api.replaceQuoteTemplate(saved.id, draft);
      setSaved(next);
      setDraft(inputOf(next));
      setStatus('Saved');
    });
  const remove = () =>
    run(async () => {
      if (!saved) return;
      await api.deleteQuoteTemplate(saved.id);
      leaving.current = true;
      navigate('/quote-templates');
    });
  const setLogo = (image: Blob | null) =>
    run(async () => {
      if (!saved) return;
      if (image && image.size > MAX_LOGO) throw new Error('The logo must be at most 1 MB.');
      // Прочее на экране ещё не сохранено: меняется только логотип.
      setSaved({ ...saved, has_logo: (await api.setQuoteTemplateLogo(saved.id, image)).has_logo });
      setStatus(image ? 'The logo is saved' : 'The logo is removed');
    });
  const show = () =>
    run(async () => {
      // Прежний документ — не ответ на новый вопрос.
      setPreview(null);
      if (!sample) throw new Error(`Choose ${draft.document === 'invoice' ? 'an invoice' : 'a quote'} to see it with this template.`);
      const { seller, terms, body } = draft;
      const { content } = await api.previewQuoteTemplate({ id: saved?.id ?? null, [`${draft.document}_id`]: sample.id, seller, terms, body });
      setPreview(URL.createObjectURL(content));
    });

  return (
    <div className="page quote-template">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to="/quote-templates">
            Document templates
          </Link>
          <h1>{saved?.label ?? 'New template'}</h1>
        </div>
        {saved && !saved.is_default && !confirmingDelete && (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            Delete…
          </button>
        )}
        {confirmingDelete && (
          <>
            <span className="hint">Delete this template? PDFs already made from it stay as they are.</span>
            <button type="button" className="danger" disabled={busy} onClick={remove}>
              Delete
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              Cancel
            </button>
          </>
        )}
        <button type="button" className="primary" disabled={busy || !changed} onClick={save}>
          Save
        </button>
      </header>
      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label="Unsaved changes">
          <span>The template has unsaved changes.</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            Stay
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            Discard them
          </button>
        </div>
      )}
      <ErrorBanner error={error} />
      <p className="hint" role="status">
        {status}
      </p>
      <fieldset className="plain-fieldset" disabled={busy} aria-label="Template">
        <section className="card fields">
          <div className="field">
            <label htmlFor="template-label">Name</label>
            <input id="template-label" type="text" maxLength={80} value={draft.label} aria-invalid={field === 'label'} onChange={(e) => patch({ label: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="template-document">Document</label>
            <select
              id="template-document"
              value={draft.document}
              disabled={saved !== null}
              onChange={(e) => {
                // У другого документа другие данные: его текст — от его стандартного вида.
                const document = e.target.value as DocumentKind;
                setOwnText(standard[document]);
                setSample(null);
                setPreview(null);
                patch({ document, body: draft.body === null ? null : standard[document] });
              }}
            >
              <option value="quote">Quote</option>
              <option value="invoice">Invoice</option>
            </select>
          </div>
          <div className="field">
            <label>
              <input type="checkbox" checked={draft.is_default} disabled={saved?.is_default === true} onChange={(e) => patch({ is_default: e.target.checked })} /> Default template
            </label>
            {saved?.is_default && <div className="hint">To change it, make another template the default one.</div>}
          </div>
          <div className="field">
            <label htmlFor="template-seller">Your company</label>
            <textarea id="template-seller" rows={4} maxLength={2000} value={draft.seller} placeholder="Name, address, tax number" onChange={(e) => patch({ seller: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="template-terms">Terms</label>
            <textarea id="template-terms" rows={4} maxLength={20000} value={draft.terms} placeholder="Shown under the prices" onChange={(e) => patch({ terms: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="template-logo">Logo</label>
            {saved ? (
              <>
                <input
                  id="template-logo"
                  type="file"
                  accept="image/png,image/jpeg"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    // Тот же файл можно выбрать снова.
                    e.target.value = '';
                    if (file) void setLogo(file);
                  }}
                />
                <div className="hint">
                  {saved.has_logo ? 'There is a logo. ' : 'No logo yet. '}PNG or JPEG, at most 1 MB; saved at once.
                  {saved.has_logo && (
                    <button type="button" className="link" onClick={() => void setLogo(null)}>
                      Remove the logo
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className="hint">Save the template first.</div>
            )}
          </div>
        </section>
        <section className="card">
          <h2>Layout</h2>
          <div className="field layout-choice">
            <label>
              <input type="radio" name="layout" checked={draft.body === null} onChange={() => patch({ body: null })} /> Standard
            </label>
            <label>
              <input type="radio" name="layout" checked={draft.body !== null} onChange={() => patch({ body: ownText })} /> Own
            </label>
          </div>
          {draft.body === null ? (
            <p className="hint">The standard layout is kept up to date with the system. Choose Own to start from its text.</p>
          ) : (
            <div className="field">
              <label htmlFor="template-body">
                Text of the layout, in <a href="https://typst.app/docs/" target="_blank" rel="noreferrer">Typst</a>
              </label>
              <textarea
                id="template-body"
                className="template-text"
                rows={24}
                maxLength={100000}
                spellCheck={false}
                wrap="off"
                value={draft.body}
                onChange={(e) => {
                  setOwnText(e.target.value);
                  patch({ body: e.target.value });
                }}
              />
            </div>
          )}
        </section>
        <section className="card">
          <h2>Preview</h2>
          <p className="hint">Shows a document with what is on this page now, saved or not.</p>
          <div className="field">
            <label htmlFor="template-sample">{draft.document === 'invoice' ? 'Invoice' : 'Quote'}</label>
            <LookupInput key={draft.document} id="template-sample" object={draft.document === 'invoice' ? INVOICE_OBJECT : QUOTE_OBJECT} value={sample?.id ?? ''} displayName={sample?.name} invalid={false} onChange={(chosen, name) => setSample(chosen ? { id: chosen, name } : null)} />
          </div>
          <div className="form-actions">
            <button type="button" onClick={show}>
              {busy ? 'Working…' : 'Show the PDF'}
            </button>
            {preview !== null && (
              <a className="button" href={preview} target="_blank" rel="noreferrer">
                Open in a new tab
              </a>
            )}
          </div>
          {preview !== null && <iframe className="template-preview" title="Preview of the PDF" src={preview} />}
        </section>
      </fieldset>
    </div>
  );
}
