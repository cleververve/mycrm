import { useEffect, useRef, type ReactNode } from 'react';

import { ApiError, type InvoiceEmail, type InvoiceEmailDraft } from '../api';
import { formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import { isUncertain } from '../lib/uncertain';
import { AddSelect } from './AddSelect';

export interface LetterText {
  to: string;
  subject: string;
  body: string;
}

/** Почему письмо не ушло. Ответа не было — что с письмом стало, скажет список ниже. */
export function letterError(e: unknown): Error {
  const failed = e instanceof Error ? e : new Error(String(e));
  if (failed instanceof ApiError || !isUncertain(failed)) return failed;
  return new Error(t('The answer did not arrive: see below whether the letter was sent before you send it again.'));
}

interface FieldsProps {
  letter: LetterText;
  /** Что подготовила CRM. */
  draft: Pick<InvoiceEmailDraft, 'to' | 'contacts'>;
  /** Поле, которое не приняли. */
  field: string | null;
  rows?: number;
  /** Перевести ли сюда курсор: не нужно, если над письмом есть что прочитать. */
  focus?: boolean;
  onChange: (part: Partial<LetterText>) => void;
  /** Подсказка под текстом: что приложено и от кого письмо. */
  children: ReactNode;
}

/** Кому, тема и текст письма клиенту. */
export function LetterFields({ letter: { to, subject, body }, draft, field, rows = 8, focus = true, onChange, children }: FieldsProps) {
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focus) first.current?.focus();
  }, [focus]);
  return (
    <>
      <div className="field">
        <label htmlFor="email-to">{t('To', {}, 'email')}</label>
        <input ref={first} id="email-to" type="text" required value={to} aria-invalid={field === 'to'} aria-describedby="email-to-hint" onChange={(e) => onChange({ to: e.target.value })} />
        <div className="hint" id="email-to-hint">
          {draft.to === null ? t('You do not see the address for invoices of this account. Several addresses are separated by commas.') : draft.to === '' ? t('The account has no address for invoices: fill in its field Invoice Email, and it will be here next time.') : t('Several addresses are separated by commas.')}
        </div>
        {draft.contacts.length > 0 && (
          <AddSelect
            label={t('Add a contact')}
            pending={t('Add this contact first, or choose none.')}
            onAdd={(email) => {
              if (!to.toLowerCase().split(/[,;\s]+/).includes(email.toLowerCase())) onChange({ to: to.trim() === '' ? email : `${to.trim().replace(/[,;]$/, '')}, ${email}` });
            }}
          >
            <option value="">{t('Add a contact…')}</option>
            {draft.contacts.map((contact) => (
              <option key={`${contact.name} ${contact.email}`} value={contact.email}>
                {`${contact.name} — ${contact.email}`}
              </option>
            ))}
          </AddSelect>
        )}
      </div>
      <div className="field">
        <label htmlFor="email-subject">{t('Subject', {}, 'email')}</label>
        <input id="email-subject" type="text" required maxLength={300} value={subject} aria-invalid={field === 'subject'} onChange={(e) => onChange({ subject: e.target.value })} />
      </div>
      <div className="field">
        <label htmlFor="email-body">{t('Text', {}, 'email')}</label>
        <textarea id="email-body" required rows={rows} maxLength={20000} value={body} aria-invalid={field === 'body'} onChange={(e) => onChange({ body: e.target.value })} />
        <div className="hint">{children}</div>
      </div>
    </>
  );
}

/** Прежнее письмо ещё отправляется: следующего пока не послать. */
export function BeingSent({ loading, onCheck }: { loading: boolean; onCheck: () => void }) {
  return (
    <p className="notice" role="status">
      {t('A letter is being sent right now. How that ended is known in five minutes at most.')}{' '}
      <button type="button" disabled={loading} onClick={onCheck}>
        {t('Check again')}
      </button>
    </p>
  );
}

/** Письма, которые уже отправляли. `about` — что ещё сказать о каждом. */
export function SentLetters<T extends InvoiceEmail>({ emails, about }: { emails: T[]; about?: (email: T) => string }) {
  if (emails.length === 0) return null;
  return (
    <>
      <h3>{t('Letters sent earlier')}</h3>
      <ul className="sent-emails">
        {emails.map((email) => (
          <li key={email.id}>
            <SentLetter email={email} about={about?.(email)} />
          </li>
        ))}
      </ul>
    </>
  );
}

function SentLetter({ email, about }: { email: InvoiceEmail; about: string | undefined }) {
  const outcome = {
    sending: t('Being sent'),
    sent: t('Sent', {}, 'email'),
    failed: email.error ? t('Not sent: {reason}', { reason: email.error }) : t('Not sent'),
    unknown: t('Not known whether it was sent'),
  }[email.status];
  return (
    <details>
      <summary>
        <span className={email.status === 'sent' ? undefined : 'email-problem'}>{outcome}</span>
        <span className="hint">{[about, formatDateTime(email.created_date), email.sent_by, email.recipients.join(', ')].filter(Boolean).join(' · ')}</span>
      </summary>
      {email.body === null ? (
        <p className="hint">{t('The text is not shown: it names what your roles do not show you.')}</p>
      ) : (
        <>
          <p>{email.subject}</p>
          <p className="email-text">{email.body}</p>
        </>
      )}
      {email.template && <p className="hint">{t('Template: {name}', { name: email.template })}</p>}
    </details>
  );
}
