import { useEffect, useRef, useState } from 'react';
import { Link, useBlocker, useNavigate, useParams } from 'react-router-dom';

import { api, ApiError, type DocumentKind, type QuoteTemplate, type QuoteTemplateInput } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { LookupInput } from '../components/LookupInput';
import { useAsync, useUnloadWarning } from '../hooks';
import { rich, t } from '../lib/i18n';
import { INVOICE_OBJECT, reminderSteps } from '../lib/invoices';
import { QUOTE_OBJECT } from '../lib/quoteLines';

const NEW = 'new';
const MAX_LOGO = 1024 * 1024;
const EMPTY: QuoteTemplateInput = { document: 'quote', label: '', is_default: false, seller: '', terms: '', body: null, email_subject: '', email_body: '', reminders: [1, 2, 3].map(() => ({ subject: '', body: '' })) };

const inputOf = ({ document, label, is_default, seller, terms, body, email_subject, email_body, reminders }: QuoteTemplate): QuoteTemplateInput =>
  ({ document, label, is_default, seller, terms, body, email_subject, email_body, reminders });
const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)));

/** Шаблон документа квоты или счёта (`docs/quote-pdf.md`). */
export function QuoteTemplatePage() {
  const { id = NEW } = useParams();
  const loaded = useAsync((signal) => api.listQuoteTemplates(signal).then((answer) => ({ id, ...answer })), [id]);
  if (loaded.error) return <ErrorBanner error={loaded.error} />;
  if (!loaded.data || loaded.data.id !== id) return <p className="empty">{t('Loading…')}</p>;
  const template = loaded.data.templates.find((t) => t.id === id) ?? null;
  if (!template && id !== NEW) return <p className="empty">{t('Template not found.')}</p>;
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
      setStatus(t('Saved'));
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
      if (image && image.size > MAX_LOGO) throw new Error(t('The logo must be at most 1 MB.'));
      // Прочее на экране ещё не сохранено: меняется только логотип.
      setSaved({ ...saved, has_logo: (await api.setQuoteTemplateLogo(saved.id, image)).has_logo });
      setStatus(image ? t('The logo is saved') : t('The logo is removed'));
    });
  const show = () =>
    run(async () => {
      // Прежний документ — не ответ на новый вопрос.
      setPreview(null);
      if (!sample) throw new Error(draft.document === 'invoice' ? t('Choose an invoice to see it with this template.') : t('Choose a quote to see it with this template.'));
      const { seller, terms, body } = draft;
      const { content } = await api.previewQuoteTemplate({ id: saved?.id ?? null, [`${draft.document}_id`]: sample.id, seller, terms, body });
      setPreview(URL.createObjectURL(content));
    });

  return (
    <div className="page quote-template">
      <header className="page-header">
        <div className="titles">
          <Link className="crumb" to="/quote-templates">
            {t('Document templates')}
          </Link>
          <h1>{saved?.label ?? t('New template')}</h1>
        </div>
        {saved && !saved.is_default && !confirmingDelete && (
          <button type="button" disabled={busy} onClick={() => setConfirmingDelete(true)}>
            {t('Delete…')}
          </button>
        )}
        {confirmingDelete && (
          <>
            <span className="hint">{t('Delete this template? PDFs already made from it stay as they are.')}</span>
            <button type="button" className="danger" disabled={busy} onClick={remove}>
              {t('Delete')}
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirmingDelete(false)}>
              {t('Cancel')}
            </button>
          </>
        )}
        <button type="button" className="primary" disabled={busy || !changed} onClick={save}>
          {t('Save')}
        </button>
      </header>
      {blocker.state === 'blocked' && (
        <div className="card leave-question" role="alertdialog" aria-label={t('Unsaved changes')}>
          <span>{t('The template has unsaved changes.')}</span>
          <button type="button" autoFocus onClick={() => blocker.reset()}>
            {t('Stay')}
          </button>
          <button type="button" className="danger" onClick={() => blocker.proceed()}>
            {t('Discard them')}
          </button>
        </div>
      )}
      <ErrorBanner error={error} />
      <p className="hint" role="status">
        {status}
      </p>
      <fieldset className="plain-fieldset" disabled={busy} aria-label={t('Template')}>
        <section className="card fields">
          <div className="field">
            <label htmlFor="template-label">{t('Name')}</label>
            <input id="template-label" type="text" maxLength={80} value={draft.label} aria-invalid={field === 'label'} onChange={(e) => patch({ label: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="template-document">{t('Document')}</label>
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
              <option value="quote">{t('Quote')}</option>
              <option value="invoice">{t('Invoice')}</option>
            </select>
          </div>
          <div className="field">
            <label>
              <input type="checkbox" checked={draft.is_default} disabled={saved?.is_default === true} onChange={(e) => patch({ is_default: e.target.checked })} /> {t('Default template')}
            </label>
            {saved?.is_default && <div className="hint">{t('To change it, make another template the default one.')}</div>}
          </div>
          <div className="field">
            <label htmlFor="template-seller">{t('Your company')}</label>
            <textarea id="template-seller" rows={4} maxLength={2000} value={draft.seller} placeholder={t('Name, address, tax number')} onChange={(e) => patch({ seller: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="template-terms">{t('Terms')}</label>
            <textarea id="template-terms" rows={4} maxLength={20000} value={draft.terms} placeholder={t('Shown under the prices')} onChange={(e) => patch({ terms: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="template-logo">{t('Logo')}</label>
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
                  {saved.has_logo ? t('There is a logo.') : t('No logo yet.')}{' '}
                  {t('PNG or JPEG, at most 1 MB; saved at once.')}
                  {saved.has_logo && (
                    <button type="button" className="link" onClick={() => void setLogo(null)}>
                      {t('Remove the logo')}
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className="hint">{t('Save the template first.')}</div>
            )}
          </div>
        </section>
        {draft.document === 'invoice' && (
          <section className="card fields">
            <h2>{t('Email')}</h2>
            <p className="hint">
              {t('The letter an invoice is sent with; whoever sends it can still change it. Empty: the standard text in the language of the customer. A credit note always has the standard text.')}
            </p>
            <div className="field">
              <label htmlFor="template-email-subject">{t('Subject', {}, 'email')}</label>
              <input id="template-email-subject" type="text" maxLength={200} value={draft.email_subject} aria-invalid={field === 'email_subject'} onChange={(e) => patch({ email_subject: e.target.value })} />
            </div>
            <div className="field">
              <label htmlFor="template-email-body">{t('Text', {}, 'email')}</label>
              <textarea id="template-email-body" rows={8} maxLength={10000} value={draft.email_body} onChange={(e) => patch({ email_body: e.target.value })} />
              <div className="hint">
                {t('CRM fills in {places}.', { places: '{number}, {total}, {balance}, {due_date}, {account}, {reference}, {company}' })}
              </div>
            </div>
          </section>
        )}
        {draft.document === 'invoice' && (
          <section className="card fields">
            <h2>{t('Payment reminders')}</h2>
            <p className="hint">
              {t('The letters about overdue invoices, one for each step; whoever sends them can still change them. Empty: the standard text in the language of the customer.')}{' '}
              {t('CRM fills in {places}.', { places: '{invoices}, {total}, {account}, {company}' })}
            </p>
            {draft.reminders.map((letter, n) => {
              const change = (part: Partial<typeof letter>) => patch({ reminders: draft.reminders.map((one, i) => (i === n ? { ...one, ...part } : one)) });
              const name = `reminder_${n + 1}`;
              return (
                <fieldset key={name} className="reminder-text">
                  <legend>{reminderSteps()[n]}</legend>
                  <div className="field">
                    <label htmlFor={`${name}_subject`}>{t('Subject', {}, 'email')}</label>
                    <input id={`${name}_subject`} type="text" maxLength={200} value={letter.subject} aria-invalid={field === `${name}_subject`} onChange={(e) => change({ subject: e.target.value })} />
                  </div>
                  <div className="field">
                    <label htmlFor={`${name}_body`}>{t('Text', {}, 'email')}</label>
                    <textarea id={`${name}_body`} rows={6} maxLength={10000} value={letter.body} aria-invalid={field === `${name}_body`} onChange={(e) => change({ body: e.target.value })} />
                  </div>
                </fieldset>
              );
            })}
          </section>
        )}
        <section className="card">
          <h2>{t('Layout')}</h2>
          <div className="field layout-choice">
            <label>
              <input type="radio" name="layout" checked={draft.body === null} onChange={() => patch({ body: null })} /> {t('Standard', {}, 'layout')}
            </label>
            <label>
              <input type="radio" name="layout" checked={draft.body !== null} onChange={() => patch({ body: ownText })} /> {t('Own', {}, 'layout')}
            </label>
          </div>
          {draft.body === null ? (
            <p className="hint">{t('The standard layout is kept up to date with the system. Choose Own to start from its text.')}</p>
          ) : (
            <div className="field">
              <label htmlFor="template-body">
                {rich('Text of the layout, in <link>Typst</link>', {
                  link: (text) => (
                    <a href="https://typst.app/docs/" target="_blank" rel="noreferrer">
                      {text}
                    </a>
                  ),
                })}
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
          <h2>{t('Preview')}</h2>
          <p className="hint">{t('Shows a document with what is on this page now, saved or not.')}</p>
          <div className="field">
            <label htmlFor="template-sample">{draft.document === 'invoice' ? t('Invoice') : t('Quote')}</label>
            <LookupInput key={draft.document} id="template-sample" object={draft.document === 'invoice' ? INVOICE_OBJECT : QUOTE_OBJECT} value={sample?.id ?? ''} displayName={sample?.name} fieldLabel={draft.document === 'invoice' ? t('Invoice') : t('Quote')} invalid={false} onChange={(chosen, name) => setSample(chosen ? { id: chosen, name } : null)} />
          </div>
          <div className="form-actions">
            <button type="button" onClick={show}>
              {busy ? t('Working…') : t('Show the PDF')}
            </button>
            {preview !== null && (
              <a className="button" href={preview} target="_blank" rel="noreferrer">
                {t('Open in a new tab')}
              </a>
            )}
          </div>
          {preview !== null && <iframe className="template-preview" title={t('Preview of the PDF')} src={preview} />}
        </section>
      </fieldset>
    </div>
  );
}
