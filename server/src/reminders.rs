//! Напоминания о долге (MC-73, контракт — `docs/reminders.md`): кто просрочил и письмо ему обо всех просроченных счетах сразу.
//! Отправляет человек.

use std::collections::HashSet;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};
use tracing::Instrument;

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::billing::{ACCOUNT_OBJECT, INVOICE_LINE_OBJECT, INVOICE_OBJECT};
use crate::error::{ApiError, ApiJson, internal};
use crate::invoice_email::{MAX_LISTED, STATUS, contacts, day, failed, filled, hides_part, is_partial, money, outcome, partial, recipients, require_sender, unrecorded, without_hidden, words};
use crate::language::Cache;
use crate::mail::Letter;
use crate::meta::load_object;
use crate::quote_templates::{self, Document, Template};
use crate::records::{require_record, require_visible};
use crate::{AppState, INVOICE_TABLES, begin_as, begin_snapshot, system_update};

/// О скольких счетах сразу: у каждого — свой PDF в письме.
const MAX_INVOICES: usize = 20;
/// Почтовые ящики обычно не берут письма больше 20–25 МБ, а вложение в письме на треть длиннее.
const MAX_BYTES: usize = 15 << 20;

/// Просроченный счёт `t` на день `d.today` — по часам биллинга, как и срок оплаты: у смотрящего издалека день уже может быть другой.
const LATE: &str = "NOT t.is_deleted AND t.status = 'Issued' AND t.balance > 0 AND t.due_date < d.today";
pub const TODAY: &str = "(SELECT zone, (now() AT TIME ZONE zone)::date AS today FROM (SELECT coalesce((SELECT time_zone FROM crm.billing_settings), 'UTC') AS zone) z) d";
/// На паузе: до назначенного дня о счёте не напоминают.
const PAUSED: &str = "coalesce(t.remind_after > d.today, false)";
/// Кредит-нота `t`, на которой ещё что-то осталось.
const CREDIT: &str = "NOT t.is_deleted AND t.status = 'Issued' AND t.balance < 0";

/// Напоминания клиента `$1`, новые впереди. Начатое и за пять минут не конченное осталось без сервера: чем оно кончилось, неизвестно.
/// `is_whole` — видит ли читатель все счета, о которых в нём сказано.
async fn reminders(conn: &mut PgConnection, access: &Access, account: &str) -> Result<Value, ApiError> {
    let sql = format!(
        "SELECT coalesce(jsonb_agg(jsonb_build_object(
                    'id', r.id, 'step', r.step, 'sent_by_id', r.sent_by_id, 'sent_by', u.name, 'created_date', r.created_date, 'recipients', r.recipients,
                    'subject', r.subject, 'body', r.body, 'error', r.error,
                    'status', CASE WHEN r.status = 'sending' AND r.created_date < now() - interval '5 minutes' THEN 'unknown' ELSE r.status END,
                    'invoices', coalesce(x.names, '[]'), 'is_whole', coalesce(x.is_whole, false)) ORDER BY r.id DESC), '[]')
           FROM (SELECT * FROM crm.payment_reminder WHERE account_id = $1 ORDER BY id DESC LIMIT 50) r
           LEFT JOIN crm.app_user u ON u.id = r.sent_by_id
           LEFT JOIN LATERAL (SELECT jsonb_agg(v.name ORDER BY v.name) FILTER (WHERE v.is_seen) AS names, bool_and(v.is_seen) AS is_whole
                                FROM (SELECT t.name::text, coalesce({}, false) AS is_seen
                                        FROM crm.payment_reminder_invoice p JOIN crm.invoice t ON t.id = p.invoice_id WHERE p.reminder_id = r.id) v) x ON true",
        access.row_condition(INVOICE_OBJECT, Action::Read)
    );
    Ok(sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(account).fetch_one(conn).await?)
}

/// О долге говорит тот, кому видно, сколько должны и с какого дня.
fn require_debts(access: &Access, action: Action) -> Result<(), ApiError> {
    access.require(ACCOUNT_OBJECT, Action::Read)?;
    access.require(INVOICE_OBJECT, action)?;
    if ["account_id", "currency", "total", "balance", "due_date"].iter().any(|field| access.field_hidden(INVOICE_OBJECT, field)) {
        return Err(ApiError::forbidden("to see who is late with payment, you need to see the account, the amounts and the due date of invoices"));
    }
    Ok(())
}

/// Показать ли кнопку напоминания.
pub fn may_remind(access: &Access) -> bool {
    require_debts(access, Action::Edit).is_ok() && access.can(INVOICE_LINE_OBJECT, Action::Read)
}

/// Когда пора писать клиентам: Id → `{"next_step", "remind_on", "is_due", "remindable", "letter"}`. Ступень — следующая после самой высокой, до которой дошли
/// по счетам письма; пусто — последняя уже была. Пора — на заданный день просрочки самого давнего счёта, но не раньше, чем после прошлого напоминания
/// пройдёт столько же, сколько между ступенями. `chosen` — счета письма; нет — те же, что предложит черновик. Кому писать не о чем, того в ответе нет.
/// `letter` — счета письма с остатками, `remindable` — о скольких можно написать, вместе с теми, что в него не поместились.
async fn schedule(conn: &mut PgConnection, access: &Access, accounts: &[String], chosen: Option<&[String]>) -> Result<Value, ApiError> {
    let sql = format!(
        "WITH letter AS (
             SELECT x.account_id, min(x.zone) AS zone, min(x.today) AS today, min(x.due_date) AS since, min(x.remindable) AS remindable, coalesce(max(r.step), 0) AS step,
                    jsonb_agg(jsonb_build_object('id', x.id, 'balance', x.balance::text) ORDER BY x.due_date, x.id) AS invoices
               FROM (SELECT t.id, t.account_id, t.due_date, t.balance, d.zone, d.today, count(*) OVER (PARTITION BY t.account_id) AS remindable,
                            row_number() OVER (PARTITION BY t.account_id ORDER BY t.due_date, t.id) AS place
                       FROM crm.invoice t CROSS JOIN {TODAY}
                      WHERE t.account_id = ANY ($1) AND ($2::text[] IS NULL OR t.id = ANY ($2)) AND {LATE} AND NOT {PAUSED} AND {} AND {}) x
               LEFT JOIN LATERAL (SELECT max(r.step) AS step FROM crm.payment_reminder_invoice i JOIN crm.payment_reminder r ON r.id = i.reminder_id
                                   WHERE i.invoice_id = x.id AND r.status <> 'failed') r ON true
              WHERE x.place <= {MAX_INVOICES} GROUP BY x.account_id)
         SELECT coalesce(jsonb_object_agg(l.account_id, jsonb_build_object('next_step', n.step, 'remind_on', o.day, 'is_due', coalesce(o.day <= l.today, false),
                                                                          'remindable', l.remindable, 'letter', l.invoices)), '{{}}')
           FROM letter l CROSS JOIN (SELECT reminder_days AS days FROM crm.billing_settings) s
          CROSS JOIN LATERAL (SELECT CASE WHEN l.step < 3 THEN l.step + 1 END AS step) n
          CROSS JOIN LATERAL (SELECT max((r.created_date AT TIME ZONE l.zone)::date) AS day FROM crm.payment_reminder r
                               WHERE r.account_id = l.account_id AND r.status <> 'failed') r
          CROSS JOIN LATERAL (SELECT greatest(l.since + s.days[n.step], r.day + s.days[n.step] - s.days[n.step - 1]) AS day) o",
        access.row_condition(INVOICE_OBJECT, Action::Read),
        access.row_condition(INVOICE_OBJECT, Action::Edit)
    );
    Ok(sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(accounts).bind(chosen).fetch_one(conn).await?)
}

/// `GET /api/overdue` → `{"from", "is_partial", "accounts": [...], "total", "may_remind"}`: клиенты, которые просрочили, самые давние впереди. У клиента —
/// долг по валютам, с какого дня, сколько счетов и сколько из них на паузе, последнее напоминание, адрес, есть ли кредит-ноты и когда пора писать.
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_snapshot(&state.db, &user.id, INVOICE_TABLES).await?;
    let access = Access::load(&mut tx, &user).await?;
    require_debts(&access, Action::Read)?;
    let shown = !access.field_hidden(INVOICE_OBJECT, "remind_after");
    let sql = format!(
        "WITH late AS MATERIALIZED (
             SELECT t.account_id, t.currency, t.balance, t.due_date, d.today, t.remind_after, {PAUSED} AS is_paused
               FROM crm.invoice t CROSS JOIN {TODAY} WHERE {LATE} AND {}),
         debtor AS (
             SELECT t.id::text, t.name::text, l.*, CASE WHEN $2 THEN coalesce(btrim(t.invoice_email), '') END AS \"to\"
               FROM (SELECT account_id, min(due_date) AS since, max(today - due_date) AS days, count(*) AS invoices, count(*) FILTER (WHERE is_paused) AS paused,
                            CASE WHEN $1 THEN min(remind_after) FILTER (WHERE is_paused) END AS paused_until
                       FROM late GROUP BY account_id) l
               JOIN crm.account t ON t.id = l.account_id AND NOT t.is_deleted AND {}),
         debt AS (
             SELECT account_id, jsonb_agg(jsonb_build_object('currency', currency, 'amount', amount::text) ORDER BY currency) AS debts
               FROM (SELECT account_id, currency, sum(balance) AS amount FROM late GROUP BY account_id, currency) c GROUP BY account_id)
         SELECT jsonb_build_object('total', (SELECT count(*) FROM debtor), 'accounts', coalesce(jsonb_agg(
                    to_jsonb(x) - 'account_id' || jsonb_build_object(
                        'debts', debt.debts,
                        'last', (SELECT jsonb_build_object('id', id, 'step', step, 'status', {STATUS}, 'created_date', created_date)
                                   FROM crm.payment_reminder WHERE account_id = x.account_id ORDER BY id DESC LIMIT 1),
                        'has_credit', EXISTS (SELECT 1 FROM crm.invoice t WHERE t.account_id = x.account_id AND {CREDIT} AND {}))
                    ORDER BY x.since, lower(x.name), x.id), '[]'))
           FROM (SELECT * FROM debtor ORDER BY since, lower(name), id LIMIT {MAX_LISTED}) x JOIN debt ON debt.account_id = x.account_id",
        access.row_condition(INVOICE_OBJECT, Action::Read),
        access.row_condition(ACCOUNT_OBJECT, Action::Read),
        access.row_condition(INVOICE_OBJECT, Action::Read)
    );
    let sees_address = !access.field_hidden(ACCOUNT_OBJECT, "invoice_email");
    let mut found: Value = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(shown).bind(sees_address).fetch_one(&mut *tx).await?;
    let accounts = found["accounts"].as_array_mut().expect("a list");
    let ids: Vec<String> = accounts.iter().filter_map(|one| one["id"].as_str()).map(str::to_string).collect();
    let due = schedule(&mut tx, &access, &ids, None).await?;
    for account in accounts {
        let due = &due[account["id"].as_str().unwrap_or_default()];
        account["next_step"] = due["next_step"].clone();
        account["remind_on"] = due["remind_on"].clone();
        account["is_due"] = json!(due["is_due"] == true);
        account["remindable"] = json!(due["remindable"].as_i64().unwrap_or(0));
        account["letter"] = if due["letter"].is_array() { due["letter"].clone() } else { json!([]) };
    }
    found["from"] = json!(state.mail.from());
    found["is_partial"] = json!(hides_part(&access));
    found["may_remind"] = json!(may_remind(&access));
    Ok(Json(found))
}

/// Просроченный счёт клиента.
#[derive(sqlx::FromRow, Serialize)]
struct Late {
    id: String,
    name: String,
    currency: Option<String>,
    total: String,
    balance: String,
    due_date: String,
    days: i32,
    is_paused: bool,
    remind_after: Option<String>,
    remind_note: Option<String>,
    /// Сколько раз о нём уже писали.
    reminders: i64,
    /// Напоминает тот, кто может менять счёт.
    may_remind: bool,
}

async fn late(conn: &mut PgConnection, access: &Access, account: &str) -> Result<Vec<Late>, ApiError> {
    let open = |field: &str| if access.field_hidden(INVOICE_OBJECT, field) { "NULL::text".to_string() } else { format!("t.{field}::text") };
    let sql = format!(
        "SELECT t.id::text, t.name::text, t.currency, t.total::text, t.balance::text, t.due_date::text, d.today - t.due_date AS days, {PAUSED} AS is_paused,
                {} AS remind_after, {} AS remind_note,
                r.reminders,
                coalesce({}, false) AS may_remind
           FROM crm.invoice t CROSS JOIN {TODAY}
          CROSS JOIN LATERAL (SELECT count(*) AS reminders FROM crm.payment_reminder_invoice x
                                JOIN crm.payment_reminder r ON r.id = x.reminder_id WHERE x.invoice_id = t.id AND r.status <> 'failed') r
          WHERE t.account_id = $1 AND {LATE} AND {} ORDER BY t.due_date, t.id",
        open("remind_after"),
        open("remind_note"),
        access.row_condition(INVOICE_OBJECT, Action::Edit),
        access.row_condition(INVOICE_OBJECT, Action::Read)
    );
    Ok(sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(account).fetch_all(conn).await?)
}

/// Клиент, каким его видит пользователь; напоминает тот, кто может менять счета.
async fn debtor(conn: &mut PgConnection, access: &Access, id: &str) -> Result<Value, ApiError> {
    require_debts(access, Action::Edit)?;
    // Без строк документа не будет, а отказать надо на языке читателя, пока он не сменился языком документа.
    access.require(INVOICE_LINE_OBJECT, Action::Read)?;
    let account = load_object(conn, ACCOUNT_OBJECT).await?;
    require_visible(conn, access, &account, id, Action::Read).await?;
    Ok(quote_templates::visible(conn, access, ACCOUNT_OBJECT, &[id.to_string()]).await?.remove(id).unwrap_or_default())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DraftParams {
    /// Ступень; нет — следующая после прежних напоминаний.
    step: Option<u8>,
    /// Id счетов через запятую; нет — все, кроме тех, что на паузе, но не больше двадцати самых давних.
    invoices: Option<String>,
}

/// `GET /api/accounts/{id}/reminder?step=…&invoices=…` — письмо, готовое к отправке, просроченные счета и прежние напоминания.
pub async fn draft(
    State(state): State<AppState>,
    Extension(texts): Extension<Cache>,
    user: CurrentUser,
    Path(id): Path<String>,
    Query(params): Query<DraftParams>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_snapshot(&state.db, &user.id, INVOICE_TABLES).await?;
    let access = Access::load(&mut tx, &user).await?;
    let account = debtor(&mut tx, &access, &id).await?;
    let late = late(&mut tx, &access, &id).await?;
    let named: Option<HashSet<&str>> = params.invoices.as_deref().map(|ids| ids.split(',').collect());
    let open = || late.iter().filter(|one| one.may_remind && !one.is_paused);
    let offered: Vec<&str> = open().take(MAX_INVOICES).map(|one| one.id.as_str()).collect();
    let chosen: Vec<&Late> = open().filter(|one| named.as_ref().is_none_or(|ids| ids.contains(one.id.as_str()))).take(MAX_INVOICES).collect();
    let ids: Vec<String> = chosen.iter().map(|one| one.id.clone()).collect();
    let due = &schedule(&mut tx, &access, std::slice::from_ref(&id), Some(&ids)).await?[id.as_str()];
    // Последняя уже была — предлагают её же.
    let next = if chosen.is_empty() { 1 } else { due["next_step"].as_u64().unwrap_or(3) as u8 };
    let step = params.step.unwrap_or(next).clamp(1, 3);

    let sees_address = !access.field_hidden(ACCOUNT_OBJECT, "invoice_email");
    let contacts = contacts(&mut tx, &access, Some(&id)).await?;
    let mut emails = reminders(&mut tx, &access, &id).await?;
    for email in emails.as_array_mut().into_iter().flatten() {
        let sees_text = account["name"].is_string() && email["is_whole"] == true;
        without_hidden(email, &access, &user, sees_text, sees_address);
    }
    // Клиенту, которому должны сами, о долге пишут иначе.
    let credit = format!(
        "SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.currency), '[]') FROM (
             SELECT t.currency, (-sum(t.balance))::text AS amount FROM crm.invoice t
              WHERE t.account_id = $1 AND {CREDIT} AND {} GROUP BY t.currency) x",
        access.row_condition(INVOICE_OBJECT, Action::Read)
    );
    let credit: Value = sqlx::query_scalar(AssertSqlSafe(credit)).persistent(false).bind(&id).fetch_one(&mut *tx).await?;

    // Письмо — на языке клиента: слова для него готовит документ первого счёта.
    let (mut subject, mut body, mut hidden) = (String::new(), String::new(), false);
    if let Some(first) = chosen.first() {
        let mut template = quote_templates::template(&mut tx, Document::Invoice, None).await?;
        let data = quote_templates::translated(&mut tx, &texts, &user, Document::Invoice, &first.id, &mut template).await?;
        hidden = is_partial(&access, &data);
        (subject, body) = letter(&data, &template, step, account["name"].as_str(), &chosen);
    }
    Ok(Json(json!({
        "account": { "id": id, "name": account["name"] },
        "from": state.mail.from(),
        "to": sees_address.then(|| account["invoice_email"].as_str().unwrap_or_default()),
        "is_partial": hidden,
        "step": step,
        "next_step": next,
        "remind_on": due["remind_on"],
        "is_due": due["is_due"] == true,
        "subject": subject,
        "body": body,
        "chosen": ids,
        "offered": offered,
        "invoices": late,
        "credit": credit,
        "contacts": contacts,
        "emails": emails,
    })))
}

/// Счёт, о котором напоминают, и остаток, который видел отправитель.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Named {
    id: String,
    balance: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SendBody {
    to: String,
    subject: String,
    body: String,
    step: u8,
    invoices: Vec<Named>,
    /// Последнее напоминание, которое отправитель видел; `null` — их не было.
    after: Option<i64>,
    /// Кто отправляет, по мнению страницы.
    #[serde(default)]
    sender: Option<String>,
}

/// Названные счета всё ещё просрочены на ту же сумму, и паузы у них нет: письмо называет суммы, а клиент мог успеть заплатить.
fn require_same(late: &[Late], named: &[Named]) -> Result<(), ApiError> {
    let number = |text: &str| text.parse::<Decimal>().ok();
    let is_same = |one: &Named| late.iter().any(|l| l.id == one.id && l.may_remind && !l.is_paused && number(&l.balance).is_some() && number(&l.balance) == number(&one.balance));
    if named.iter().all(is_same) {
        return Ok(());
    }
    Err(ApiError::conflict("reminder_changed", "these invoices have changed since you opened this page: one is paid, paused or has another balance. Look at the letter again before you send it"))
}

/// `POST /api/accounts/{id}/reminder` — отправить напоминание с PDF всех названных счетов и записать его. Ответ — `{"id", "status": "sent"}`.
pub async fn send(
    State(state): State<AppState>,
    Extension(texts): Extension<Cache>,
    user: CurrentUser,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<SendBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    require_sender(&user, body.sender.as_deref())?;
    let to = recipients(&body.to)?;
    let (subject, text) = words(&body.subject, &body.body)?;
    let wrong = |field: &str, text: String| Err(ApiError::bad_request("validation_failed", text).with_field(field));
    if !(1..=3).contains(&body.step) {
        return wrong("step", "a reminder is the first, the second or the last one: 1, 2 or 3".to_string());
    }
    let ids: HashSet<&str> = body.invoices.iter().map(|one| one.id.as_str()).collect();
    if ids.is_empty() || ids.len() < body.invoices.len() {
        return wrong("invoices", "choose the invoices to remind of, each of them once".to_string());
    }
    if ids.len() > MAX_INVOICES {
        return wrong("invoices", format!("a letter reminds of at most {MAX_INVOICES} invoices: send another one about the rest"));
    }

    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    debtor(&mut tx, &access, &id).await?;
    // Не снимок, как у черновика: письмо, которое уйдёт, дождётся чужих правок клиента и этих счетов.
    let (account, invoice) = (load_object(&mut tx, ACCOUNT_OBJECT).await?, load_object(&mut tx, INVOICE_OBJECT).await?);
    require_record(&mut tx, &access, &account, &id, Action::Read, false).await?;
    state.mail.require()?;
    require_same(&late(&mut tx, &access, &id).await?, &body.invoices)?;
    let blank = quote_templates::template(&mut tx, Document::Invoice, None).await?;
    let mut documents = Vec::with_capacity(ids.len());
    for one in &body.invoices {
        require_record(&mut tx, &access, &invoice, &one.id, Action::Read, false).await?;
        let mut template = blank.clone();
        let data = quote_templates::translated(&mut tx, &texts, &user, Document::Invoice, &one.id, &mut template).await?;
        if is_partial(&access, &data) {
            return Err(partial());
        }
        documents.push((template, data));
    }
    tx.commit().await?;
    let mut files = Vec::with_capacity(documents.len());
    for (template, data) in documents {
        files.push(quote_templates::file(&state, Document::Invoice, &template, data).await?);
    }
    if files.iter().map(|(_, pdf)| pdf.len()).sum::<usize>() > MAX_BYTES {
        return wrong("invoices", "the documents of these invoices are too big for one letter: choose fewer".to_string());
    }

    // Клиенту пишут по очереди: из двух отправителей второй увидит письмо первого. Пока документы печатались, могли и заплатить.
    let mut tx = begin_as(&state.db, &user.id).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('crm.payment_reminder:' || $1, 0))").bind(&id).execute(&mut *tx).await?;
    require_same(&late(&mut tx, &access, &id).await?, &body.invoices)?;
    let (last, is_sending): (Option<i64>, bool) = sqlx::query_as(
        "SELECT max(id), coalesce(bool_or(status = 'sending' AND created_date >= now() - interval '5 minutes'), false) FROM crm.payment_reminder WHERE account_id = $1",
    )
    .bind(&id)
    .fetch_one(&mut *tx)
    .await?;
    if is_sending {
        return Err(ApiError::conflict("already_reminded", "a reminder to this account is being sent right now: wait until it is known how that ended"));
    }
    if last > body.after {
        return Err(ApiError::conflict("already_reminded", "this account has been reminded since you opened this page: see the letters below before you send another one"));
    }
    let named: Vec<String> = to.iter().map(ToString::to_string).collect();
    let reminder: i64 = sqlx::query_scalar(
        "INSERT INTO crm.payment_reminder (account_id, sent_by_id, step, recipients, subject, body) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
    )
    .bind(&id)
    .bind(&user.id)
    .bind(i16::from(body.step))
    .bind(&named)
    .bind(&subject)
    .bind(&text)
    .fetch_one(&mut *tx)
    .await?;
    let ids: Vec<String> = body.invoices.into_iter().map(|one| one.id).collect();
    sqlx::query("INSERT INTO crm.payment_reminder_invoice (reminder_id, invoice_id, balance) SELECT $1, id, balance FROM crm.invoice WHERE id = ANY ($2)")
        .bind(reminder)
        .bind(&ids)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    // Отдельной задачей: закроют страницу — письмо всё равно уйдёт, и исход запишется.
    let letter = Letter { to, subject, body: text, files };
    tokio::spawn(deliver(state, user.id, reminder, ids, letter).in_current_span())
        .await
        .map_err(|error| internal("sending a reminder", error))?
}

/// Отправляет напоминание и записывает, чем это кончилось.
async fn deliver(state: AppState, user: String, reminder: i64, invoices: Vec<String>, letter: Letter) -> Result<(StatusCode, Json<Value>), ApiError> {
    let sent = state.mail.send(letter).await;
    let (status, error) = outcome(&sent);
    let noted = sqlx::query("UPDATE crm.payment_reminder SET status = $2, error = $3 WHERE id = $1").bind(reminder).bind(status).bind(error).execute(&state.db).await;
    if let Err(error) = &noted {
        tracing::error!("how the reminder {reminder} ended is not recorded ({status}): {error}");
    }
    sent.map_err(|failure| failed(failure, |problem| format!("the reminder was not sent: {problem}")))?;
    noted.map_err(|error| unrecorded(error.into()))?;
    // Письмо ушло: не записалась отметка на счетах — отправителю это не отказ, журнал писем верен и без неё.
    if let Err(error) = mark(&state, &user, &invoices).await {
        tracing::error!("reminder {reminder} is sent, but its invoices are not marked: {error:?}");
    }
    Ok((StatusCode::CREATED, Json(json!({ "id": reminder, "status": "sent" }))))
}

/// Ставит счетам Reminded On.
async fn mark(state: &AppState, user: &str, invoices: &[String]) -> Result<(), ApiError> {
    let mut tx = begin_as(&state.db, user).await?;
    system_update(&mut tx).await?;
    sqlx::query("UPDATE crm.invoice SET reminded_date = now() WHERE id IN (SELECT id FROM crm.invoice WHERE id = ANY ($1) ORDER BY id FOR UPDATE)").bind(invoices).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

/// Тема и текст ступени на языке клиента: свои из шаблона счёта или стандартные.
fn letter(data: &Value, template: &Template, step: u8, account: Option<&str>, invoices: &[&Late]) -> (String, String) {
    let say = |phrase: &str| data["texts"][phrase].as_str().unwrap_or(phrase).to_string();
    let amount = |amount: &str, currency: &str| money(amount, currency, &say("1,234.5")).map(|amount| format!("{amount} {currency}").trim().to_string()).unwrap_or_default();
    let currency = |one: &Late| one.currency.clone().unwrap_or_default();
    let list: Vec<String> = invoices
        .iter()
        .map(|one| {
            let values = [("number", Some(one.name.clone())), ("balance", Some(amount(&one.balance, &currency(one)))), ("due_date", day(&one.due_date, &say))];
            filled(&say("{number}: {balance}, due on {due_date}"), &values)
        })
        .collect();
    // Валюты не складывают: итог у каждой свой.
    let mut totals: Vec<(String, Decimal)> = Vec::new();
    for one in invoices {
        let (currency, balance) = (currency(one), one.balance.parse::<Decimal>().unwrap_or_default());
        match totals.iter_mut().find(|(known, _)| *known == currency) {
            Some((_, sum)) => *sum += balance,
            None => totals.push((currency, balance)),
        }
    }
    let total = totals.iter().map(|(currency, sum)| amount(&sum.to_string(), currency)).collect::<Vec<_>>().join(" + ");
    let company = template.company();

    let (subject, before, after) = match step {
        1 => (
            "Reminder: unpaid invoices",
            "This is a friendly reminder: the invoices below are past their due date and are not paid yet.",
            "If you have already paid, please disregard this letter.",
        ),
        2 => (
            "Second reminder: unpaid invoices",
            "We have already written to you about unpaid invoices. The invoices below are still open.",
            "Please pay them in the next few days, or tell us when we can expect the payment.",
        ),
        _ => (
            "Final reminder: unpaid invoices",
            "Despite our earlier reminders, the invoices below are still not paid.",
            "This is our final reminder. Please pay them without delay or contact us today.",
        ),
    };
    let mut body = [say("Hello,"), say(before), "{invoices}".to_string(), say("Total due: {total}."), say(after), say("The invoices are attached."), say("Kind regards,")].join("\n\n");
    if !company.is_empty() {
        body.push_str("\n{company}");
    }
    let wording = &template.reminders.0[usize::from(step.clamp(1, 3)) - 1];
    let own = |text: &str, standard: String| if text.trim().is_empty() { standard } else { text.to_string() };
    let values = [
        ("invoices", Some(list.join("\n"))),
        ("total", Some(total)),
        ("account", account.map(str::to_string)),
        ("company", Some(company.to_string())),
    ];
    (filled(&own(&wording.subject, say(subject)), &values), filled(&own(&wording.body, body), &values))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_letter_names_every_invoice_and_does_not_add_up_currencies() {
        let late = |name: &str, balance: &str, currency: &str| Late {
            id: name.to_string(),
            name: name.to_string(),
            currency: Some(currency.to_string()),
            total: balance.to_string(),
            balance: balance.to_string(),
            due_date: "2027-01-05".to_string(),
            days: 3,
            is_paused: false,
            remind_after: None,
            remind_note: None,
            reminders: 0,
            may_remind: true,
        };
        let (a, b, c) = (late("INV-1", "1000", "EUR"), late("INV-2", "0.5", "EUR"), late("INV-3", "7", "USD"));
        let mut template = Template::default();
        let (subject, body) = letter(&json!({}), &template, 1, Some("Acme"), &[&a, &b, &c]);
        assert_eq!(subject, "Reminder: unpaid invoices");
        assert!(body.contains("INV-1: 1,000.00 EUR, due on 5 Jan 2027\nINV-2: 0.50 EUR, due on 5 Jan 2027\nINV-3: 7.00 USD"), "{body}");
        assert!(body.contains("Total due: 1,000.50 EUR + 7.00 USD.") && !body.contains('{'), "{body}");
        assert!(letter(&json!({}), &template, 3, None, &[&a]).0.starts_with("Final"));
        template.reminders.0[1].body = "{account} owes {total}: {invoices} {x}".to_string();
        let (subject, body) = letter(&json!({}), &template, 2, Some("Acme"), &[&c]);
        assert_eq!((subject.as_str(), body.as_str()), ("Second reminder: unpaid invoices", "Acme owes 7.00 USD: INV-3: 7.00 USD, due on 5 Jan 2027 {x}"));
    }
}
