import { Link } from 'react-router-dom';

import { api, type OverdueAccount } from '../api';
import { useObjects } from '../App';
import { LoadError } from '../components/LoadError';
import { Check, CheckAll, SendMany, SendResult } from '../components/SendMany';
import { useAsync } from '../hooks';
import { formatDate, formatDateTime } from '../lib/fields';
import { rich, t } from '../lib/i18n';
import { isMoved, REMINDER_INVOICES, reminderDue, reminderPath, reminderSteps } from '../lib/invoices';
import { money } from '../lib/quoteLines';
import { Outdated, useChoice, useSendQueue, type Choice, type Offer, type SendQueue } from '../lib/sendQueue';

/** Письмо, которое подготовила CRM, — если долг, ступень и адрес всё ещё те, что в строке: соглашались на них. */
async function prepare(account: OverdueAccount, sender: string | undefined) {
  const { letter } = account;
  const draft = await api.reminder(account.id, { step: null, invoices: letter.map((one) => one.id) });
  if (draft.offered.length === 0) throw new Outdated(t('There is nothing left to remind this customer of.'));
  if (isMoved(draft.to, account.to)) throw new Outdated(t('The address of this customer has changed since this page was loaded: look at the row again.'));
  const isSame = [draft.chosen, draft.offered].every((ids) => ids.join() === letter.map((one) => one.id).join());
  const isPaid = letter.some(({ id, balance }) => draft.invoices.find((one) => one.id === id)?.balance !== balance);
  const { step, subject, body } = draft;
  if (!isSame || isPaid || step !== (account.next_step ?? 3) || draft.is_due !== account.is_due || (draft.credit.length > 0 && !account.has_credit)) {
    throw new Outdated(t('What this customer owes has changed since this page was loaded: look at the row again.'));
  }
  return () => api.sendReminder(account.id, { to: account.to ?? '', subject, body, step, invoices: letter, after: account.last?.id ?? null, sender });
}

const isUnclear = (account: OverdueAccount) => account.last?.status === 'unknown' || account.last?.status === 'sending';

/** Кто просрочил оплату (docs/reminders.md). */
export function OverduePage() {
  const { data, error, loading, reload } = useAsync((signal) => api.overdue(signal), [], { keep: true });
  const isPaused = (account: OverdueAccount) => account.paused === account.invoices;
  const open = data?.accounts.filter((account) => !isPaused(account)) ?? [];
  const paused = data?.accounts.filter(isPaused) ?? [];
  const { me } = useObjects();
  const queue = useSendQueue((account: OverdueAccount) => prepare(account, me?.id), (sent) => {
    choice.forget(sent);
    reload();
  });
  const choice = useChoice(
    open,
    (account): Offer => {
      const outcome = queue.outcomes.get(account.id)?.state;
      if (!account.to || account.remindable === 0 || isUnclear(account) || outcome === 'sent' || outcome === 'unknown') return 'never';
      return account.is_due && !account.has_credit ? 'yes' : 'no';
    },
    ({ last, to, next_step, is_due, has_credit, remindable, letter }) => JSON.stringify([last?.id, last?.status, to, next_step, is_due, has_credit, remindable, letter]),
  );
  return (
    <div className="page overdue-list">
      <header className="page-header">
        <h1>{t('Overdue')}</h1>
      </header>
      <p className="hint">{t('Accounts with invoices past their due date. Nothing is sent by itself: send the letters to several customers at once, or open one to see and change it first.')}</p>
      {error && <LoadError error={error} loading={loading} onRetry={reload} stale={data !== null} />}
      {!data && !error && <p className="empty">{t('Loading…')}</p>}
      {data?.accounts.length === 0 && <p className="empty">{t('Nobody is late with payment.')}</p>}
      {data?.may_remind && data.from === null && <p className="notice">{t('Email is not set up yet. An administrator sees how to do it in Billing Settings.')}</p>}
      {data?.may_remind && data.is_partial && (
        <p className="notice">{t('Your roles do not show you all of an invoice, and the customer would get it without what is hidden. Ask a colleague who sees all of it to send these letters.')}</p>
      )}
      {data?.may_remind && (open.length > 0 || queue.run) && (
        <SendMany
          queue={queue}
          choice={choice}
          customerOf={(account) => account.id}
          label={t('Send reminders ({count})', { count: choice.chosen.length })}
          disabled={loading || error !== null || data.from === null || data.is_partial}
          listed={data.accounts}
          nameOf={(account) => account.name}
        />
      )}
      {data && open.length > 0 && (
        <section className="card">
          <Accounts accounts={open} mayRemind={data.may_remind} sending={data.may_remind ? { choice, queue } : undefined} />
        </section>
      )}
      {data && paused.length > 0 && (
        <section className="card" aria-labelledby="paused-accounts">
          <h2 id="paused-accounts">{t('On pause')}</h2>
          <p className="hint">{t('All overdue invoices of these accounts are not to be reminded of yet: see Do Not Remind Until in the invoice.')}</p>
          <Accounts accounts={paused} mayRemind={data.may_remind} />
        </section>
      )}
      {data && data.total > data.accounts.length && (
        <p className="notice">{t('Shown are the {shown} accounts that are late the longest, out of {total}.', { shown: data.accounts.length, total: data.total })}</p>
      )}
    </div>
  );
}

const pausedUntil = (date: string | null) => (date === null ? t('On pause') : t('On pause until {date}', { date: formatDate(date) }));

interface AccountsProps {
  accounts: OverdueAccount[];
  mayRemind: boolean;
  /** Отправка нескольким; у клиентов на паузе её нет. */
  sending?: { choice: Choice<OverdueAccount>; queue: SendQueue<OverdueAccount> };
}

function Accounts({ accounts, mayRemind, sending }: AccountsProps) {
  const isSending = sending?.queue.run?.isRunning === true;
  /** Последнее письмо — из этой отправки: чем оно кончилось, говорит соседний столбец. */
  const isTold = ({ id, last }: OverdueAccount) => {
    const before = sending?.queue.run?.items.find((one) => one.id === id);
    const outcome = sending?.queue.outcomes.get(id);
    return before !== undefined && before.last?.id !== last?.id && (outcome?.state === 'unknown' || (outcome?.state === 'refused' && outcome.says === true));
  };
  return (
    <table className="plain">
      <thead>
        <tr>
          {sending && <CheckAll choice={sending.choice} rows={accounts} disabled={isSending} label={t('Remind everybody who is due')} />}
          <th>{t('Account')}</th>
          <th className="number">{t('Overdue')}</th>
          <th>{t('Since')}</th>
          <th>{t('Invoices')}</th>
          <th>{t('Last reminder')}</th>
          {sending && <th>{t('Next reminder')}</th>}
          {mayRemind && (
            <th>
              <span className="visually-hidden">{t('Actions')}</span>
            </th>
          )}
        </tr>
      </thead>
      <tbody>
        {accounts.map((account) => (
          <tr key={account.id}>
            {sending && <Check choice={sending.choice} row={account} disabled={isSending} label={t('Send a reminder to {account}', { account: account.name })} />}
            <td>
              <Link to={`/o/account/${account.id}`}>{account.name}</Link>
            </td>
            <td className="number">
              {account.debts.map((debt) => (
                <div key={debt.currency}>{money(debt.amount, debt.currency)}</div>
              ))}
            </td>
            <td>
              {formatDate(account.since)} <span className="hint">{t('{count, plural, one {# day} other {# days}}', { count: account.days })}</span>
            </td>
            <td>
              {account.invoices}
              {account.paused > 0 && (
                <span className="hint">
                  {', '}
                  {account.paused === account.invoices
                    ? pausedUntil(account.paused_until)
                    : account.paused_until === null
                    ? t('{count, plural, one {# of them on pause} other {# of them on pause}}', { count: account.paused })
                    : t('{count, plural, one {# of them on pause until {date}} other {# of them on pause, until {date} the first}}', { count: account.paused, date: formatDate(account.paused_until) })}
                </span>
              )}
            </td>
            <td>
              {account.last ? `${reminderSteps()[account.last.step - 1]} · ${formatDateTime(account.last.created_date)}` : '—'}
              {account.last?.status === 'failed' && !isTold(account) && <div className="email-problem">{t('Not sent')}</div>}
              {account.last?.status === 'sending' && <div className="hint">{t('Being sent')}</div>}
              {account.last?.status === 'unknown' && !isTold(account) && <div className="email-problem">{t('Not known whether it was sent')}</div>}
            </td>
            {sending && (
              <td>
                <NextReminder account={account} />
                <SendResult queue={sending.queue} id={account.id} />
              </td>
            )}
            {mayRemind && (
              <td>
                <Link className="button" to={reminderPath(account.id)} aria-label={t('Remind {account}…', { account: account.name })}>
                  {t('Remind…')}
                </Link>
              </td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Какое напоминание следующее, когда ему срок и что ему мешает. */
function NextReminder({ account }: { account: OverdueAccount }) {
  if (account.remindable === 0) return <span className="hint">{t('You may not change these invoices, so you cannot remind of them.')}</span>;
  const notes = [
    isUnclear(account) && t('First find out how the last letter ended, then send the next one from its own page.'),
    account.to === null && t('You do not see the address of this customer.'),
    account.to === '' &&
      rich('No address: <link>add Invoice Email</link> to the account.', { link: (inside) => <Link to={`/o/account/${account.id}`}>{inside}</Link> }),
    account.has_credit && t('Credit notes are left: apply them to the invoices first, or the letter asks for more than is owed.'),
    account.remindable > REMINDER_INVOICES && t('The letter is about the {count} oldest invoices out of {total}.', { count: REMINDER_INVOICES, total: account.remindable }),
  ];
  return (
    <>
      <span className={account.is_due ? undefined : 'hint'}>{reminderDue(account.next_step, account.remind_on, account.is_due)}</span>
      {notes.map((note, n) => note && <div key={n} className="hint">{note}</div>)}
    </>
  );
}
