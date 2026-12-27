import { useEffect, useRef, useState, type FormEvent } from 'react';

import { api, ApiError, type ApprovalAnswer, type ApprovalRequest, type RecordApproval as Approval, type RecordData } from '../api';
import { useAsync } from '../hooks';
import { alsoAccepts } from '../lib/acceptance';
import { LEVEL_STATUS, REQUEST_STATUS, currentLevel, peopleNames, useApprovalsChanged } from '../lib/approvals';
import { formatDateTime } from '../lib/fields';
import { t } from '../lib/i18n';
import { localDay } from '../lib/periods';
import { ErrorBanner } from './ErrorBanner';
import { useUnsaved } from './LeaveGuard';
import { LookupInput } from './LookupInput';

interface Props {
  object: string;
  record: RecordData;
  /** Запись изменилась вместе с согласованием: перечитать. */
  onChanged: () => Promise<void>;
}

type Action = 'submit' | 'approve' | 'reject' | 'recall' | 'reassign';

const ACTIONS: Record<Action, { button: string; confirm: string; accepting: string; comment: string }> = {
  submit: { button: t('Submit for approval'), confirm: t('Submit'), accepting: t('Submit and accept'), comment: t('Comment for the approvers') },
  approve: { button: t('Approve'), confirm: t('Approve'), accepting: t('Approve and accept'), comment: t('Comment') },
  reject: { button: t('Reject'), confirm: t('Reject'), accepting: t('Reject and accept'), comment: t('Why you reject it') },
  recall: { button: t('Recall'), confirm: t('Recall'), accepting: t('Recall and accept'), comment: t('Comment') },
  reassign: { button: t('Reassign'), confirm: t('Reassign'), accepting: t('Reassign and accept'), comment: '' },
};

/** Согласование на карточке записи: состояние, действия пользователя и история. */
export function RecordApproval({ object, record, onChanged }: Props) {
  // Сохранённая запись приходит новым объектом: правка могла снять согласование.
  const { data, error, reload } = useAsync((signal) => api.recordApproval(object, record.id, signal), [object, record]);
  const approvalsChanged = useApprovalsChanged();
  const [action, setAction] = useState<Action | null>(null);
  /** Действие примет квоту: о чём спросить. Поправили комментарий — вопрос снят. */
  const [question, setQuestion] = useState<string | null>(null);
  const [failed, setFailed] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  if (error) return <ErrorBanner error={error} />;
  // Записи, которой не подходит ни один процесс и которую не согласовывали, блок не нужен.
  if (!data || (!data.needed && !data.can_submit && data.requests.length === 0)) return null;

  const allowed: Action[] = [
    ...(data.can_submit ? (['submit'] as const) : []),
    ...(data.can_decide ? (['approve', 'reject'] as const) : []),
    ...(data.can_recall ? (['recall'] as const) : []),
    ...(data.can_reassign ? (['reassign'] as const) : []),
  ];
  const request = data.requests[0];
  const level = currentLevel(request);

  const act = async (text: string, confirmed: boolean) => {
    if (busy || action === null) return;
    setBusy(true);
    setFailed(null);
    try {
      const ask = !confirmed;
      let answer: ApprovalAnswer | void = undefined;
      if (action === 'submit') answer = await api.submitForApproval(object, record.id, text, ask);
      else if (request && action === 'recall') answer = await api.recallApproval(request.id, text, ask);
      else if (request && level && action === 'reassign') await api.reassignApproval(request.id, { level: level.number, user_id: text });
      else if (request && level) answer = await api.decideApproval(request.id, { level: level.number, approve: action === 'approve', comment: text, ask });
      if (answer?.accepts) {
        setQuestion(alsoAccepts(answer.accepts.map((quote) => quote.effective_date), localDay(new Date())));
        return;
      }
      setQuestion(null);
      setAction(null);
      approvalsChanged();
      heading.current?.focus();
      await onChanged();
    } catch (e) {
      setFailed(e instanceof Error ? e : new Error(String(e)));
      // Пока решали, запрос ушёл дальше: показать, где он теперь.
      if (e instanceof ApiError && e.code === 'approval_moved') {
        setAction(null);
        approvalsChanged();
        await onChanged().catch(() => reload());
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card record-approval" aria-label={t('Approval')}>
      <div className="related-header">
        <h2 ref={heading} tabIndex={-1}>
          {t('Approval')}
        </h2>
        {action === null && allowed.length > 0 && (
          <div className="form-actions">
            {allowed.map((name) => (
              <button
                type="button"
                key={name}
                className={(name === 'submit' && data.needed) || name === 'approve' ? 'primary' : undefined}
                onClick={() => {
                  setFailed(null);
                  setQuestion(null);
                  setAction(name);
                }}
              >
                {ACTIONS[name].button}
              </button>
            ))}
          </div>
        )}
      </div>
      <ErrorBanner error={failed} />
      <p role="status">{summary(data)}</p>
      {action !== null && allowed.includes(action) && (
        <ActionForm key={action} action={action} busy={busy} question={question} onKeep={() => setQuestion(null)} onDone={act} onCancel={() => setAction(null)} />
      )}
      {request && <RequestLevels request={request} />}
      {data.requests.length > 1 && (
        <details>
          <summary>{t('Earlier requests ({count})', { count: data.requests.length - 1 })}</summary>
          {data.requests.slice(1).map((earlier) => (
            <RequestLevels key={earlier.id} request={earlier} titled />
          ))}
        </details>
      )}
    </section>
  );
}

/** Состояние одной фразой. */
function summary(data: Approval): string {
  const level = currentLevel(data.requests[0]);
  if (data.status === 'Pending') {
    const people = level?.waiting_for ?? [];
    return people.length === 0
      ? t('Submitted: nobody can decide now: an administrator can reassign it. The record cannot be changed until this is finished or recalled.')
      : t('Submitted: waiting for {people}. The record cannot be changed until this is finished or recalled.', { people: peopleNames(people) });
  }
  if (data.status === 'Approved') return t('Approved.');
  if (data.status === 'Rejected' && !data.needed) return t('Rejected.');
  if (!data.needed) return t('This record does not need approval now.');
  return data.status === 'Rejected' ? t('Rejected. This record needs approval.') : t('This record needs approval.');
}

interface FormProps {
  action: Action;
  busy: boolean;
  question: string | null;
  /** Вопрос снят: комментарий ещё правят. */
  onKeep: () => void;
  onDone: (text: string, confirmed: boolean) => void;
  onCancel: () => void;
}

function ActionForm({ action, busy, question, onKeep, onDone, onCancel }: FormProps) {
  const [text, setText] = useState('');
  const [name, setName] = useState<string | undefined>(undefined);
  const { confirm, accepting, comment } = ACTIONS[action];
  const required = action === 'reject' || action === 'reassign';
  const asking = question !== null;
  useUnsaved(action === 'reassign' ? t('the new approver') : t('the comment'), text.trim() !== '');
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => form.current?.querySelector<HTMLElement>('textarea, input')?.focus(), []);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!required || text.trim() !== '') onDone(text.trim(), asking);
  };
  return (
    <form ref={form} className="approval-action" onSubmit={submit} aria-label={ACTIONS[action].button}>
      <div className="field">
        <label htmlFor="approval-text">{action === 'reassign' ? t('Who decides instead') : comment}</label>
        {action === 'reassign' ? (
          <LookupInput
            id="approval-text"
            object="app_user"
            value={text}
            displayName={name}
            fieldLabel={t('Who decides instead')}
            invalid={false}
            onChange={(id, chosen) => {
              setText(id);
              setName(chosen);
            }}
          />
        ) : (
          <textarea id="approval-text" rows={2} maxLength={2000} value={text} readOnly={busy} onChange={(e) => {
            setText(e.target.value);
            onKeep();
          }} />
        )}
      </div>
      {asking && <p role="alert">{question}</p>}
      {/* Свои кнопки у вопроса: второе нажатие на «Approve» не должно принять квоту. */}
      <div className="form-actions" key={asking ? 'asking' : 'editing'}>
        <button type="submit" className={action === 'reject' ? 'danger' : 'primary'} disabled={busy || (required && text.trim() === '')}>
          {busy ? t('Saving…') : asking ? accepting : confirm}
        </button>
        {asking ? (
          <button
            type="button"
            autoFocus
            disabled={busy}
            onClick={() => {
              onKeep();
              form.current?.querySelector<HTMLElement>('textarea')?.focus();
            }}
          >
            {t('Go back')}
          </button>
        ) : (
          <button type="button" disabled={busy} onClick={onCancel}>
            {t('Cancel')}
          </button>
        )}
      </div>
    </form>
  );
}

/** Запрос: кто отправил, что решили на каждом уровне. */
function RequestLevels({ request, titled = false }: { request: ApprovalRequest; titled?: boolean }) {
  const finished = request.finished_date !== null && request.status !== 'approved' && request.status !== 'rejected';
  return (
    <div className="approval-request">
      <p className="hint">
        {titled && <strong>{REQUEST_STATUS[request.status]}. </strong>}
        {t('{process}, submitted by {name}', { process: request.process, name: request.submitted_by?.name ?? t('deleted user') })} {formatDateTime(request.submitted_date)}
        {request.comment && `: ${request.comment}`}
      </p>
      {request.levels.length > 0 && (
        <table className="plain">
          <thead>
            <tr>
              <th>{t('Level')}</th>
              <th>{t('Approver')}</th>
              <th>{t('Status')}</th>
              <th>{t('Decisions')}</th>
            </tr>
          </thead>
          <tbody>
            {request.levels.map((level) => (
              <tr key={level.number}>
                <td>{level.label}</td>
                <td>
                  {level.everyone ? t('Everyone in {name}', { name: level.approver?.name ?? t('deleted') }) : (level.approver?.name ?? t('deleted'))}
                </td>
                <td>{request.status === 'pending' || (level.status !== 'pending' && level.status !== 'waiting') ? LEVEL_STATUS[level.status] : '—'}</td>
                <td>
                  {level.decisions.map((decision, i) => (
                    <div key={i}>
                      {decision.approved
                        ? t('Approved by {name}', { name: decision.user?.name ?? t('deleted user') })
                        : t('Rejected by {name}', { name: decision.user?.name ?? t('deleted user') })}{' '}
                      <span className="hint">{formatDateTime(decision.date)}</span>
                      {decision.comment && <div className="approval-comment">{decision.comment}</div>}
                    </div>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {finished && (
        <p className="hint">
          {request.finished_by
            ? request.status === 'recalled'
              ? t('Recalled by {name}', { name: request.finished_by.name })
              : t('Withdrawn because the record was changed by {name}', { name: request.finished_by.name })
            : request.status === 'recalled'
              ? t('Recalled')
              : t('Withdrawn because the record was changed')}{' '}
          {formatDateTime(request.finished_date)}
          {request.finish_comment && `: ${request.finish_comment}`}
        </p>
      )}
    </div>
  );
}
