//! Счёт по почте (MC-70, контракт — `docs/invoice-email.md`). Письмо отправляет человек; что ушло, помнит `crm.invoice_email`.

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use lettre::Address;
use rust_decimal::{Decimal, RoundingStrategy};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};
use tracing::Instrument;

use crate::access::{Access, Action, Saving};
use crate::auth::CurrentUser;
use crate::billing::{ACCOUNT_OBJECT, INVOICE_LINE_OBJECT, INVOICE_OBJECT, require_invoice};
use crate::currencies::digits;
use crate::error::{ApiError, ApiJson, internal};
use crate::language::{self, Cache};
use crate::mail::{Failure, Letter, addresses, foreign};
use crate::meta::load_object;
use crate::quote_templates::{self, Document, PdfParams, Template};
use crate::records::require_visible;
use crate::{AppState, INVOICE_TABLES, begin_as, begin_snapshot, system_update};

const CONTACT_OBJECT: &str = "contact";
pub(crate) const MAX_RECIPIENTS: usize = 20;
/// Сколько строк на странице, откуда отправляют нескольким.
pub(crate) const MAX_LISTED: i64 = 500;
/// Чем кончилось письмо. Начатое и за пять минут не конченное осталось без сервера: чем оно кончилось, неизвестно.
pub(crate) const STATUS: &str = "CASE WHEN status = 'sending' AND created_date < now() - interval '5 minutes' THEN 'unknown' ELSE status END";

/// Письма счёта, новые впереди. Отправка, которая началась и за пять минут не кончилась, осталась без сервера: чем она
/// кончилась, неизвестно.
const EMAILS: &str = "SELECT coalesce(jsonb_agg(jsonb_build_object(
        'id', e.id, 'sent_by_id', e.sent_by_id, 'sent_by', u.name, 'created_date', e.created_date, 'recipients', e.recipients, 'subject', e.subject, 'body', e.body, 'template', e.template,
        'status', CASE WHEN e.status = 'sending' AND e.created_date < now() - interval '5 minutes' THEN 'unknown' ELSE e.status END,
        'error', e.error) ORDER BY e.id DESC), '[]')
   FROM crm.invoice_email e LEFT JOIN crm.app_user u ON u.id = e.sent_by_id WHERE e.invoice_id = $1";

/// Поля, которые CRM подставляет в письмо.
const TOLD: [&str; 6] = ["account_id", "currency", "total", "balance", "due_date", "reference"];
/// Без них счёт клиенту неполон.
const NEEDED: [(&str, &[&str]); 2] =
    [("invoice", &["account_id", "currency", "total", "issue_date", "due_date"]), ("invoice_line", &["description", "quantity", "unit_price", "amount"])];

/// Закрыта ли ролям пользователя часть любого счёта.
pub(crate) fn hides_part(access: &Access) -> bool {
    NEEDED.iter().any(|(object, fields)| !access.can(object, Action::Read) || fields.iter().any(|field| access.field_hidden(object, field)))
}

/// Закрыта ли пользователю часть этого счёта: в документ, который собирают его правами, она не попадёт.
pub(crate) fn is_partial(access: &Access, data: &Value) -> bool {
    !data["invoice"]["account"]["id"].is_string() || hides_part(access)
}

pub(crate) fn partial() -> ApiError {
    ApiError::forbidden("your roles do not show you all of this invoice, and the customer would get it without what is hidden: ask a colleague who sees all of it to send it")
}

/// Письмо можно слать только о выставленном счёте.
async fn require_issued(conn: &mut PgConnection, id: &str) -> Result<(), ApiError> {
    let status: String = sqlx::query_scalar("SELECT status FROM crm.invoice WHERE id = $1").bind(id).fetch_one(conn).await?;
    if status == "Draft" {
        return Err(ApiError::bad_request("validation_failed", "issue the invoice first: a draft is not sent to the customer"));
    }
    Ok(())
}

/// Нет ли у счёта `t` остатка: оплачен, отменён или кредит-нота уже зачтена. `NULL` — пользователю закрыты и остаток, и статус.
fn settled(access: &Access) -> &'static str {
    let sees = |field: &str| !access.field_hidden(INVOICE_OBJECT, field);
    if sees("balance") { "(t.balance = 0)" } else if sees("status") { "(t.status = 'Paid')" } else { "NULL::boolean" }
}

/// Почему письмо о счёте может быть лишним: Id → `{"credited_by", "credits", "is_paid"}`. `credited_by` — кредит-нота, которая его отменила, `credits` —
/// счёт, который отменяет эта кредит-нота: `{"id", "name"}`, пустые, если пользователь его не видит. `is_paid` — остатка нет; `null` — закрыт и остаток, и статус.
async fn standing(conn: &mut PgConnection, access: &Access, ids: &[String]) -> Result<HashMap<String, Value>, ApiError> {
    let other = format!(
        "jsonb_build_object('id', CASE WHEN {0} THEN t.id END, 'name', CASE WHEN {0} THEN t.name END) FROM crm.invoice t WHERE",
        format!("{} AND coalesce(NOT t.is_deleted AND {}, false)", !access.field_hidden(INVOICE_OBJECT, "credited_invoice_id"), access.row_condition(INVOICE_OBJECT, Action::Read))
    );
    let sql = format!(
        "SELECT i.id::text, jsonb_build_object('is_paid', (SELECT {} FROM crm.invoice t WHERE t.id = i.id), 'credited_by', (SELECT {other} t.credited_invoice_id = i.id AND NOT t.is_deleted),
                                               'credits', (SELECT {other} t.id = i.credited_invoice_id))
           FROM crm.invoice i WHERE i.id = ANY ($1)",
        settled(access)
    );
    let rows: Vec<(String, Value)> = sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(ids).fetch_all(conn).await?;
    Ok(rows.into_iter().collect())
}

/// `GET /api/unsent-invoices` → `{"from", "is_partial", "may_skip", "invoices", "total"}`: выставленные счета и кредит-ноты, которые клиенту ещё не
/// отправляли; без остатка — после остальных, иначе давние впереди. `may_skip` — вправе ли пользователь отметить счёт как не отправляемый.
pub async fn unsent(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_snapshot(&state.db, &user.id, INVOICE_TABLES).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(INVOICE_OBJECT, Action::Read)?;
    // Письмо могло уйти, а отметка на счёте — не записаться: смотрим и сами письма.
    let sql = format!(
        "WITH unsent AS MATERIALIZED (
             SELECT t.id, t.issue_date, {} IS TRUE AS is_settled FROM crm.invoice t
              WHERE t.emailed_date IS NULL AND t.skip_email IS NOT TRUE AND t.status <> 'Draft' AND NOT t.is_deleted
                AND NOT EXISTS (SELECT 1 FROM crm.invoice_email e WHERE e.invoice_id = t.id AND e.status = 'sent') AND {})
         SELECT t.id::text, coalesce({}, false), (SELECT count(*) FROM unsent),
                (SELECT jsonb_build_object('id', id, 'status', {STATUS}, 'error', error, 'sent_by_id', sent_by_id)
                   FROM crm.invoice_email WHERE invoice_id = t.id ORDER BY id DESC LIMIT 1)
           FROM (SELECT * FROM unsent ORDER BY is_settled, issue_date, id LIMIT {MAX_LISTED}) u JOIN crm.invoice t ON t.id = u.id
          ORDER BY u.is_settled, u.issue_date, u.id",
        settled(&access),
        access.condition(INVOICE_OBJECT, Action::Read),
        access.row_condition(INVOICE_OBJECT, Action::Edit)
    );
    let found: Vec<(String, bool, i64, Option<Value>)> = sqlx::query_as(AssertSqlSafe(sql)).persistent(false).fetch_all(&mut *tx).await?;
    let total = found.first().map_or(0, |(_, _, total, _)| *total);
    let ids: Vec<String> = found.iter().map(|(id, ..)| id.clone()).collect();
    // Счёт и клиент — какими их видит пользователь, как и в самом письме.
    let invoices = quote_templates::visible(&mut tx, &access, INVOICE_OBJECT, &ids).await?;
    let mut standing = standing(&mut tx, &access, &ids).await?;
    let ids: Vec<String> = invoices.values().filter_map(|one| one["account_id"].as_str()).map(str::to_string).collect();
    let accounts = quote_templates::visible(&mut tx, &access, ACCOUNT_OBJECT, &ids).await?;
    let is_partial = hides_part(&access);
    let hides_address = access.field_hidden(ACCOUNT_OBJECT, "invoice_email");
    let listed = found.into_iter().filter_map(|(id, may_edit, _, last)| {
        let invoice = invoices.get(&id)?;
        let account = invoice["account_id"].as_str().and_then(|id| accounts.get(id));
        let sees_address = account.is_some() && !hides_address;
        let last = last.map(|mut last| {
            without_hidden(&mut last, &access, &user, true, sees_address);
            json!({ "id": last["id"], "status": last["status"], "error": last["error"] })
        });
        let standing = standing.remove(&id).unwrap_or_default();
        Some(json!({
            "id": id,
            "name": invoice["name"],
            "kind": invoice["kind"],
            "account": account.map(|account| json!({ "id": account["id"], "name": account["name"] })),
            "to": account.filter(|_| sees_address).map(|account| account["invoice_email"].as_str().unwrap_or_default().trim()),
            "total": invoice["total"],
            "currency": invoice["currency"],
            "issue_date": invoice["issue_date"],
            "due_date": invoice["due_date"],
            "credited_by": standing["credited_by"],
            "credits": standing["credits"],
            "is_paid": standing["is_paid"],
            "last": last,
            "may_send": may_edit && !is_partial && account.is_some(),
        }))
    });
    Ok(Json(json!({
        "from": state.mail.from(),
        "is_partial": is_partial,
        "may_skip": access.can(INVOICE_OBJECT, Action::Edit) && access.field_writable(INVOICE_OBJECT, "skip_email", Saving::Existing),
        "invoices": listed.collect::<Vec<_>>(),
        "total": total,
    })))
}

/// `GET /api/invoices/{id}/email?template=…` → `{"from", "to", "subject", "body", "file", "template", "template_version", "templates", "contacts", "emails"}`:
/// письмо, готовое к отправке, и прежние. `template` — шаблон счёта из `templates`, без него — обычный; в ответе — тот, по которому письмо. `from` пуст — почта не настроена; `to` пуст — у клиента нет адреса для счетов, `null` — отправителю он не
/// виден; `is_partial` — ему закрыта часть счёта, и отправить он его не сможет.
pub async fn draft(
    State(state): State<AppState>,
    Extension(texts): Extension<Cache>,
    user: CurrentUser,
    Path(id): Path<String>,
    Query(params): Query<PdfParams>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_snapshot(&state.db, &user.id, INVOICE_TABLES).await?;
    let access = Access::load(&mut tx, &user).await?;
    let invoice = load_object(&mut tx, INVOICE_OBJECT).await?;
    require_visible(&mut tx, &access, &invoice, &id, Action::Edit).await?;
    access.require(INVOICE_LINE_OBJECT, Action::Read)?;
    require_issued(&mut tx, &id).await?;
    let mut template = quote_templates::template(&mut tx, Document::Invoice, params.template.as_deref()).await?;
    let data = quote_templates::translated(&mut tx, &texts, &user, Document::Invoice, &id, &mut template).await?;
    let (subject, body) = letter(&data, &template);
    let account = &data["invoice"]["account"];
    let sees_account = account["id"].is_string();
    let sees_address = sees_account && !access.field_hidden("account", "invoice_email");
    let contacts = contacts(&mut tx, &access, account["id"].as_str()).await?;
    let mut emails: Value = sqlx::query_scalar(EMAILS).bind(&id).fetch_one(&mut *tx).await?;
    let sees_text = account["name"].is_string() && !TOLD.iter().any(|field| access.field_hidden("invoice", field));
    for email in emails.as_array_mut().into_iter().flatten() {
        without_hidden(email, &access, &user, sees_text, sees_address);
    }
    let standing = standing(&mut tx, &access, std::slice::from_ref(&id)).await?.remove(&id).unwrap_or_default();
    // Прямо со счёта: закрытое ролью поле всё равно говорит, что письма не ждут.
    let skip_email: Option<bool> = sqlx::query_scalar("SELECT skip_email FROM crm.invoice WHERE id = $1").bind(&id).fetch_one(&mut *tx).await?;
    Ok(Json(json!({
        "from": state.mail.from(),
        "to": sees_address.then(|| account["invoice_email"].as_str().unwrap_or_default()),
        "is_partial": is_partial(&access, &data),
        "subject": subject,
        "body": body,
        "file": quote_templates::file_name(Document::Invoice, &data),
        "template": template.id,
        "template_version": template.version(),
        "templates": quote_templates::choices(&mut tx, Document::Invoice).await?,
        "skip_email": skip_email == Some(true),
        "credited_by": standing["credited_by"],
        "credits": standing["credits"],
        "is_paid": standing["is_paid"],
        "contacts": contacts,
        "emails": emails,
    })))
}

/// Прежнее письмо: чужое — без того, что его читателю закрыто в самом счёте и у клиента.
pub(crate) fn without_hidden(email: &mut Value, access: &Access, user: &CurrentUser, sees_text: bool, sees_address: bool) {
    let sees_recipients = sees_address && access.can(CONTACT_OBJECT, Action::Read) && !access.field_hidden(CONTACT_OBJECT, "email");
    if email["sent_by_id"] != user.id.as_str() {
        if !sees_text {
            email["subject"] = Value::Null;
            email["body"] = Value::Null;
        }
        if !sees_recipients {
            email["recipients"] = json!([]);
            // Отказ почтового сервера обычно называет адрес.
            email["error"] = Value::Null;
        }
    }
    language::put(email, "error", |text| language::but(text, foreign(text).as_deref()));
}

/// Контакты клиента с адресом, которые видит пользователь.
pub(crate) async fn contacts(conn: &mut PgConnection, access: &Access, account: Option<&str>) -> Result<Value, ApiError> {
    let open = access.can(CONTACT_OBJECT, Action::Read) && !["name", "email", "account_id"].iter().any(|field| access.field_hidden(CONTACT_OBJECT, field));
    let Some(account) = account.filter(|_| open) else { return Ok(json!([])) };
    let sql = format!(
        "SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY lower(x.name)), '[]')
           FROM (SELECT t.name::text, btrim(t.email) AS email FROM {} t
                  WHERE t.account_id = $1 AND NOT t.is_deleted AND btrim(t.email) <> '' AND {} ORDER BY lower(t.name) LIMIT 200) x",
        load_object(conn, CONTACT_OBJECT).await?.view(),
        access.row_condition(CONTACT_OBJECT, Action::Read)
    );
    Ok(sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(account).fetch_one(conn).await?)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SendBody {
    /// Адреса через запятую.
    to: String,
    subject: String,
    body: String,
    /// Шаблон счёта, которым печатать вложение; нет — обычный.
    #[serde(default)]
    template: Option<String>,
    /// Каким шаблон был, когда письмо показали (`template_version`): изменился — отказ, иначе документ разошёлся бы с письмом.
    #[serde(default)]
    template_version: Option<String>,
    /// Последнее письмо, которое отправитель видел; `null` — писем не было. Есть новее — отказ: его только что отправили.
    after: Option<i64>,
    /// Отказать, если счёт отмечен Do Not Email: пачка отметку уважает, а в форме одного письма её видят и решают сами.
    #[serde(default)]
    unless_skipped: bool,
    /// Кто отправляет, по мнению страницы.
    #[serde(default)]
    sender: Option<String>,
}

/// Страница начала отправлять от одного имени, а в соседней вкладке вошёл другой: от его имени не продолжать.
pub(crate) fn require_sender(user: &CurrentUser, sender: Option<&str>) -> Result<(), ApiError> {
    if sender.is_some_and(|sender| sender != user.id) {
        return Err(ApiError::conflict("sender_changed", "another user has signed in since this page was opened, so nothing more is sent: reload the page"));
    }
    Ok(())
}

/// `POST /api/invoices/{id}/email` — отправить счёт и записать письмо. Ответ — оно же.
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

    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    // Не снимок, как у черновика: письмо, которое уйдёт, дождётся чужой правки этого счёта.
    require_invoice(&mut tx, &access, &id, Action::Edit, false).await?;
    access.require(INVOICE_LINE_OBJECT, Action::Read)?;
    state.mail.require()?;
    require_issued(&mut tx, &id).await?;
    let mut template = quote_templates::template(&mut tx, Document::Invoice, body.template.as_deref()).await?;
    let data = quote_templates::translated(&mut tx, &texts, &user, Document::Invoice, &id, &mut template).await?;
    if is_partial(&access, &data) {
        return Err(partial());
    }
    if body.template_version.is_some_and(|seen| seen != template.version()) {
        return Err(ApiError::conflict("template_changed", "the document template has changed since you opened this letter: read the letter again before you send it"));
    }
    tx.commit().await?;
    let file = quote_templates::file(&state, Document::Invoice, &template, data).await?;

    // Счёт заблокирован: из двух нажатий кнопки второе увидит письмо первого.
    let mut tx = begin_as(&state.db, &user.id).await?;
    let skipped: Option<bool> = sqlx::query_scalar("SELECT skip_email FROM crm.invoice WHERE id = $1 FOR UPDATE").bind(&id).fetch_one(&mut *tx).await?;
    if body.unless_skipped && skipped == Some(true) {
        return Err(ApiError::conflict("do_not_email", "this invoice is marked Do Not Email"));
    }
    require_issued(&mut tx, &id).await?;
    let (last, is_sending): (Option<i64>, bool) = sqlx::query_as(
        "SELECT max(id), coalesce(bool_or(status = 'sending' AND created_date >= now() - interval '5 minutes'), false) FROM crm.invoice_email WHERE invoice_id = $1",
    )
    .bind(&id)
    .fetch_one(&mut *tx)
    .await?;
    if is_sending {
        return Err(ApiError::conflict("already_emailed", "this invoice is being emailed right now: wait until it is known how that ended"));
    }
    if last > body.after {
        return Err(ApiError::conflict("already_emailed", "this invoice has been emailed since you opened this form: see the letters below before you send it again"));
    }
    let named: Vec<String> = to.iter().map(ToString::to_string).collect();
    let email: i64 = sqlx::query_scalar("INSERT INTO crm.invoice_email (invoice_id, sent_by_id, recipients, subject, body, template) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id")
        .bind(&id)
        .bind(&user.id)
        .bind(&named)
        .bind(&subject)
        .bind(&text)
        .bind(&template.label)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;

    // Отдельной задачей: закроют страницу — письмо всё равно уйдёт, и исход запишется.
    let letter = Letter { to, subject, body: text, files: vec![file] };
    tokio::spawn(deliver(state, user.id, id, email, letter).in_current_span())
        .await
        .map_err(|error| internal("sending an invoice", error))?
}

/// Отправляет письмо `email` и записывает, чем это кончилось.
async fn deliver(state: AppState, user: String, id: String, email: i64, letter: Letter) -> Result<(StatusCode, Json<Value>), ApiError> {
    let sent = state.mail.send(letter).await;
    let (status, error) = outcome(&sent);
    let noted = sqlx::query("UPDATE crm.invoice_email SET status = $2, error = $3 WHERE id = $1").bind(email).bind(status).bind(error).execute(&state.db).await;
    if let Err(error) = &noted {
        tracing::error!("how the letter {email} of an invoice ended is not recorded ({status}): {error}");
    }
    sent.map_err(|failure| failed(failure, |problem| format!("the invoice was not sent: {problem}")))?;
    noted.map_err(|error| unrecorded(error.into()))?;
    let marked = async {
        let mut tx = begin_as(&state.db, &user).await?;
        system_update(&mut tx).await?;
        sqlx::query("UPDATE crm.invoice SET emailed_date = now() WHERE id = $1").bind(&id).execute(&mut *tx).await?;
        let emails: Value = sqlx::query_scalar(EMAILS).bind(&id).fetch_one(&mut *tx).await?;
        tx.commit().await?;
        Ok::<_, ApiError>(emails)
    };
    // Письмо ушло и записано: не вышла отметка на счёте — отправителю это не отказ.
    let made = match marked.await {
        Ok(emails) => emails.as_array().into_iter().flatten().find(|one| one["id"] == email).cloned(),
        Err(error) => {
            tracing::error!("the invoice {id} is sent, but not marked: {error:?}");
            None
        }
    };
    Ok((StatusCode::CREATED, Json(made.unwrap_or_else(|| json!({ "id": email, "status": "sent" })))))
}

/// Письмо ушло, а записать это не вышло. Ошибка базы посоветовала бы повторить, и клиент получил бы второе.
pub(crate) fn unrecorded(error: ApiError) -> ApiError {
    tracing::error!("a letter is sent, but it is not recorded: {} ({})", error.message, error.code);
    let message = "the letter was sent, but this could not be recorded: ask the customer or look in your mailbox before you send it again";
    ApiError::new(StatusCode::GATEWAY_TIMEOUT, "mail_uncertain", message)
}

/// Чем кончилась отправка — для журнала писем.
pub(crate) fn outcome(sent: &Result<(), Failure>) -> (&'static str, Option<&str>) {
    match sent {
        Ok(()) => ("sent", None),
        Err(Failure::NotSent(error)) => ("failed", Some(error)),
        Err(Failure::Unknown(error)) => ("unknown", Some(error)),
    }
}

/// И для отправителя.
pub(crate) fn failed(failure: Failure, say: impl FnOnce(&str) -> String) -> ApiError {
    match failure {
        Failure::NotSent(problem) => {
            let mut error = ApiError::bad_request("mail_failed", say(&problem));
            error.foreign = foreign(&problem);
            error
        }
        Failure::Unknown(problem) => {
            tracing::error!("a letter to a customer: {problem}");
            ApiError::new(
                StatusCode::GATEWAY_TIMEOUT,
                "mail_uncertain",
                "the connection to the mail server broke off, and the letter may have been sent: ask the customer or look in your mailbox before you send it again",
            )
        }
    }
}

/// Тема и текст, которые набрал отправитель.
pub(crate) fn words(subject: &str, body: &str) -> Result<(String, String), ApiError> {
    let wrong = |field: &str, text: &str| Err(ApiError::bad_request("validation_failed", text).with_field(field));
    let (subject, body) = (subject.trim(), body.trim());
    if subject.is_empty() || subject.contains(['\r', '\n']) || subject.chars().count() > 300 {
        return wrong("subject", "enter the subject: one line, at most 300 characters");
    }
    if body.is_empty() || body.chars().count() > 20_000 {
        return wrong("body", "enter the text of the letter: at most 20,000 characters");
    }
    Ok((subject.to_string(), body.to_string()))
}

pub(crate) fn recipients(text: &str) -> Result<Vec<Address>, ApiError> {
    let wrong = |text: String| ApiError::bad_request("validation_failed", text).with_field("to");
    let to = addresses(text).map_err(|part| wrong(format!("\"{part}\" is not an email address")))?;
    match to.len() {
        0 => Err(wrong("enter who gets the invoice".to_string())),
        1..=MAX_RECIPIENTS => Ok(to),
        _ => Err(wrong(format!("at most {MAX_RECIPIENTS} addresses"))),
    }
}

/// Тема и текст письма на языке документа: свои из шаблона или стандартные. У кредит-ноты — всегда стандартные: свой текст
/// написан о счёте.
fn letter(data: &Value, template: &Template) -> (String, String) {
    let say = |phrase: &str| data["texts"][phrase].as_str().unwrap_or(phrase).to_string();
    let invoice = &data["invoice"];
    let text = |field: &str| invoice[field].as_str().unwrap_or_default();
    let amount = |field: &str| money(text(field), text("currency"), &say("1,234.5")).map(|amount| format!("{amount} {}", text("currency")).trim().to_string());
    let (total, balance) = (amount("total"), amount("balance"));
    let due = day(text("due_date"), &say);
    let is_owed = text("balance").parse::<Decimal>().is_ok_and(|balance| balance > Decimal::ZERO);
    let company = template.company();
    let is_credit = text("kind") == "Credit note";

    let subject = say(if is_credit { "Credit note {number}" } else { "Invoice {number}" });
    let what = match (is_credit, total.is_some(), is_owed && due.is_some()) {
        (_, false, _) => "Please find {number} attached.",
        (true, ..) => "Please find attached credit note {number} for {total}.",
        (_, _, true) => "Please find attached invoice {number} for {total}, due on {due_date}.",
        _ => "Please find attached invoice {number} for {total}.",
    };
    let mut body = format!("{}\n\n{}\n\n{}", say("Hello,"), say(what), say("Kind regards,"));
    if !company.is_empty() {
        body.push_str("\n{company}");
    }
    let own = |text: &str, standard: String| if is_credit || text.trim().is_empty() { standard } else { text.to_string() };
    let values = [
        ("number", Some(text("name").to_string())),
        ("total", total),
        ("balance", balance),
        ("due_date", due),
        ("account", invoice["account"]["name"].as_str().map(str::to_string)),
        ("reference", Some(text("reference").to_string())),
        ("company", Some(company.to_string())),
    ];
    (filled(&own(&template.email_subject, subject), &values), filled(&own(&template.email_body, body), &values))
}

/// Ставит значения на места `{name}`; незнакомое в скобках остаётся, а в самих значениях скобки ничего не значат.
pub(crate) fn filled(text: &str, values: &[(&str, Option<String>)]) -> String {
    let mut done = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('{') {
        let (before, place) = rest.split_at(start);
        done.push_str(before);
        let known = place[1..].split_once('}').and_then(|(name, after)| values.iter().find(|(known, _)| *known == name).map(|(_, value)| (value, after)));
        match known {
            Some((value, after)) => {
                done.push_str(value.as_deref().unwrap_or_default());
                rest = after;
            }
            None => {
                done.push('{');
                rest = &place[1..];
            }
        }
    }
    done + rest
}

/// Сумма, как её пишут на языке документа: разделители — из перевода образца «1,234.5», как и в самом документе. Знака нет: у
/// кредит-ноты минус понятен и так. Знаков — сколько принято у валюты, но сотые, если они есть, видны и у иены:
/// как `money` в документе.
pub(crate) fn money(amount: &str, currency: &str, sample: &str) -> Option<String> {
    let least = digits(currency);
    let amount = amount.parse::<Decimal>().ok()?.abs().round_dp_with_strategy(least.max(2), RoundingStrategy::MidpointAwayFromZero).normalize();
    let text = format!("{amount:.*}", least.max(amount.scale()) as usize);
    let (whole, cents) = text.split_once('.').unwrap_or((&text, ""));
    let marks = sample.strip_prefix('1').and_then(|rest| rest.strip_suffix('5')).and_then(|rest| rest.split_once("234"));
    let (thousands, point) = marks.unwrap_or((",", "."));
    let mut grouped = String::new();
    for (n, digit) in whole.chars().enumerate() {
        if n > 0 && (whole.len() - n) % 3 == 0 {
            grouped.push_str(thousands);
        }
        grouped.push(digit);
    }
    Some(if cents.is_empty() { grouped } else { format!("{grouped}{point}{cents}") })
}

/// 2027-01-31 → 31 Jan 2027.
pub(crate) fn day(date: &str, say: impl Fn(&str) -> String) -> Option<String> {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let mut parts = date.split('-');
    let (year, month, day) = (parts.next()?, parts.next()?.parse::<usize>().ok()?, parts.next()?.parse::<u8>().ok()?);
    let month = say(MONTHS.get(month.checked_sub(1)?)?);
    Some(filled(&say("{day} {month} {year}"), &[("day", Some(day.to_string())), ("month", Some(month)), ("year", Some(year.to_string()))]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_letter_names_the_invoice_in_the_language_of_the_customer() {
        let mut data = json!({
            "texts": { "1,234.5": "1 234,5", "Jan": "січ.", "Hello,": "Вітаємо!", "{day} {month} {year}": "{day} {month} {year} р." },
            "invoice": { "name": "INV-1", "kind": "Invoice", "total": "1234567.5", "balance": "10", "currency": "EUR", "due_date": "2027-01-05", "account": { "name": "{total}" } },
        });
        let mut template = Template::default();
        let (subject, body) = letter(&data, &template);
        assert_eq!(subject, "Invoice INV-1");
        assert_eq!(body, "Вітаємо!\n\nPlease find attached invoice INV-1 for 1 234 567,50 EUR, due on 5 січ. 2027 р..\n\nKind regards,");
        template.email_subject = "{number} for {account} {x} {".to_string();
        assert_eq!(letter(&data, &template).0, "INV-1 for {total} {x} {");
        data["invoice"]["balance"] = json!("0");
        assert!(letter(&data, &template).1.contains("for 1 234 567,50 EUR.\n"));
        data["invoice"]["kind"] = json!("Credit note");
        data["invoice"]["total"] = json!("-5");
        let (subject, body) = letter(&data, &template);
        assert!(subject == "Credit note INV-1" && body.contains("credit note INV-1 for 5,00 EUR."), "{subject} {body}");
        for (total, currency, said) in [("-1200", "JPY", "for 1 200 JPY."), ("1200.5", "JPY", "for 1 200,5 JPY."), ("1200.5", "KWD", "for 1 200,500 KWD."), ("1200.456", "EUR", "for 1 200,46 EUR."), ("7", "Points", "for 7,00 Points."), ("7", "", "for 7,00.")] {
            data["invoice"]["total"] = json!(total);
            data["invoice"]["currency"] = json!(currency);
            assert!(letter(&data, &template).1.contains(said), "{total} {currency}");
        }
        data["invoice"]["total"] = Value::Null;
        assert!(letter(&data, &template).1.contains("Please find INV-1 attached."));
    }
}
