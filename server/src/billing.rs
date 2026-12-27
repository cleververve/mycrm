//! Счета (MC-50, контракт — `docs/billing.md`). Что и когда причитается, считает база (`crm.invoice_due`); здесь — черновики по
//! расписанию, кредит-ноты, зачёт, документ и настройка. Выставляет счёт обычная правка его статуса.

use std::collections::HashMap;

use axum::{Extension, Json};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::Response;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};

use crate::access::{Access, Action};
use crate::approvals;
use crate::auth::CurrentUser;
use crate::language::{self, Cache};
use crate::error::{ApiError, ApiJson};
use crate::meta::load_object;
use crate::quote_templates::{self, Document, PdfParams};
use crate::triggers::Run;
use crate::rules::ClientTimeZone;
use crate::records::{require_record, require_visible, update_record};
use crate::{AppState, INVOICE_TABLES, begin_as, begin_snapshot};

pub const INVOICE_OBJECT: &str = "invoice";
pub const INVOICE_LINE_OBJECT: &str = "invoice_line";
pub const PAYMENT_OBJECT: &str = "payment";
pub const ACCOUNT_OBJECT: &str = "account";
const SUBSCRIPTION_OBJECT: &str = "subscription";
const ORDER_OBJECT: &str = "sales_order";

// ---------------------------------------------------------------------------
// Черновики
// ---------------------------------------------------------------------------

/// Клиенты, у которых что-то изменилось или подошёл срок счёта. Ответ — сколько пересчитано.
pub async fn tick(db: &PgPool) -> Result<usize, ApiError> {
    let since: String = sqlx::query_scalar("SELECT clock_timestamp()::text").fetch_one(db).await?;
    let accounts: Vec<(String, String)> = sqlx::query_as(
        "WITH today AS (SELECT coalesce(time_zone, 'UTC') AS zone, (now() AT TIME ZONE coalesce(time_zone, 'UTC'))::date AS day FROM crm.billing_settings)
         SELECT x.account_id::text, t.zone
           FROM (SELECT account_id FROM crm.billing_queue
                 UNION
                 SELECT s.account_id FROM crm.subscription_billing b JOIN today t ON b.next_on <= t.day
                   JOIN crm.subscription s ON s.id = b.subscription_id AND NOT s.is_deleted
                   JOIN crm.account a ON a.id = s.account_id AND NOT a.is_deleted AND a.is_billing_on_hold IS NOT TRUE) x
          CROSS JOIN today t
          WHERE NOT EXISTS (SELECT 1 FROM crm.billing_queue q WHERE q.account_id = x.account_id AND q.retry_after > now())
          ORDER BY 1",
    )
    .fetch_all(db)
    .await?;
    let mut done = 0;
    for (account, zone) in accounts {
        let attempt = || {
            let (db, account, zone) = (db.clone(), account.clone(), zone.clone());
            crate::action_plans::guarded(async move { prepare(&db, &account, &zone).await })
        };
        let mut result = attempt().await;
        // Черновик в этот миг правили или удаляли.
        for _ in 0..3 {
            if !matches!(&result, Err(error) if error.code == "conflict") {
                break;
            }
            result = attempt().await;
        }
        match result {
            Ok(()) => done += 1,
            // Всё ещё занят: заявка на месте, следующий проход повторит.
            Err(error) if error.code == "conflict" => tracing::warn!("invoices of account {account} are being changed"),
            Err(error) => {
                tracing::error!("invoices of account {account}: {} ({})", error.message, error.code);
                // Клиент, чей счёт не собрать, остальных не задерживает. Заявку, которая пришла позже, не откладываем.
                sqlx::query(
                    "INSERT INTO crm.billing_queue (account_id, retry_after) SELECT id, now() + interval '1 hour' FROM crm.account WHERE id = $1
                         ON CONFLICT (account_id) DO UPDATE SET retry_after = excluded.retry_after WHERE billing_queue.queued_at <= $2::timestamptz",
                )
                .bind(&account)
                .bind(&since)
                .execute(db)
                .await?;
            }
        }
    }
    Ok(done)
}

async fn prepare(db: &PgPool, account: &str, zone: &str) -> Result<(), ApiError> {
    let system: String = sqlx::query_scalar("SELECT crm.system_user_id()::text").fetch_one(db).await?;
    let mut tx = begin_as(db, &system).await?;
    // Ждёт недолго: за этим клиентом стоят остальные, а занятого попробует следующий проход.
    sqlx::query("SELECT set_config('crm.time_zone', $1, true), set_config('lock_timeout', '10s', true)").bind(zone).execute(&mut *tx).await?;
    // Клиент, потом очередь: в том же порядке их берёт кредит-нота.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('crm.billing:' || $1, 0))").bind(account).execute(&mut *tx).await?;
    // Черновики — раньше очереди, как у решения согласующего и удаления черновика.
    sqlx::query("SELECT 1 FROM crm.invoice WHERE account_id = $1 AND is_generated AND status = 'Draft' AND NOT is_deleted ORDER BY id FOR UPDATE")
        .bind(account)
        .execute(&mut *tx)
        .await?;
    // Сначала из очереди: изменение, которое придёт, пока считаем, встанет в неё снова.
    sqlx::query("DELETE FROM crm.billing_queue WHERE account_id = $1").bind(account).execute(&mut *tx).await?;
    sqlx::query("SELECT crm.prepare_invoices($1)").bind(account).execute(&mut *tx).await?;
    // Согласовали одну сумму, а стала другая: согласование снимается, как после любой правки.
    let drafts: Vec<String> = sqlx::query_scalar(
        "SELECT i.id::text FROM crm.invoice i JOIN crm.approval_request q ON q.record_id = i.id AND q.status = 'approved'
          WHERE i.account_id = $1 AND i.is_generated AND i.status = 'Draft' AND NOT i.is_deleted ORDER BY 1",
    )
    .bind(account)
    .fetch_all(&mut *tx)
    .await?;
    let family: approvals::Family = drafts.into_iter().map(|id| (INVOICE_OBJECT.to_string(), id)).collect();
    let system = CurrentUser { id: system, is_admin: false };
    approvals::withdraw(&mut tx, &mut Run::new(&system).in_time_zone(zone), family.iter(), None).await?;
    tx.commit().await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Выставление, кредит-нота и зачёт
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IssueBody {
    /// Итог, который видел выставляющий; нет — роли он закрыт.
    #[serde(default)]
    total: Option<serde_json::Number>,
}

/// `POST /api/invoices/{id}/issue` — выставить, если с тех пор, как счёт показали, CRM его не пересчитала.
pub async fn issue(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<IssueBody>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    require_invoice(&mut tx, &access, &id, Action::Edit, false).await?;
    let total = body.total.map(|total| total.to_string());
    let same: bool = sqlx::query_scalar("SELECT coalesce(total = $2::numeric, true) FROM crm.invoice WHERE id = $1 FOR UPDATE")
        .bind(&id)
        .bind(total)
        .fetch_one(&mut *tx)
        .await?;
    if !same && !access.field_hidden(INVOICE_OBJECT, "total") {
        return Err(ApiError::conflict("invoice_changed", "CRM has recalculated this invoice since you opened it: check it and issue it again"));
    }
    let obj = load_object(&mut tx, INVOICE_OBJECT).await?;
    let mut run = Run::new(&user).in_time_zone(&zone);
    let saved = update_record(&mut tx, &mut run, &access, &obj, &id, &json!({ "status": "Issued" })).await?;
    tx.commit().await?;
    Ok(Json(saved))
}

/// Права на счёт: `action` — его самого; `payments` — ещё и завести оплату.
pub async fn require_invoice(conn: &mut PgConnection, access: &Access, id: &str, action: Action, payments: bool) -> Result<(), ApiError> {
    let invoice = load_object(conn, INVOICE_OBJECT).await?;
    if payments {
        access.require(PAYMENT_OBJECT, Action::Create)?;
    }
    require_record(conn, access, &invoice, id, action, false).await?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreditBody {
    /// Выставить то же самое заново: ошибка в счёте. Иначе сумму клиенту прощают.
    again: bool,
    #[serde(default)]
    reason: Option<String>,
}

/// `POST /api/invoices/{id}/credit` — кредит-нота на весь счёт, сразу выставленная и зачтённая в его остаток.
pub async fn credit(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<CreditBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(INVOICE_OBJECT, Action::Create)?;
    require_invoice(&mut tx, &access, &id, Action::Edit, true).await?;
    let reason = body.reason.as_deref().map(str::trim).filter(|text| !text.is_empty());
    let made: String =
        sqlx::query_scalar("SELECT crm.draft_credit($1, $2, $3)").bind(&id).bind(body.again).bind(reason).fetch_one(&mut *tx).await?;
    // Выставление — обычная правка, с правилами и триггерами. Права проверены на самом счёте: кредит-ноту по нему
    // пользователь может и не видеть.
    let obj = load_object(&mut tx, INVOICE_OBJECT).await?;
    let mut run = Run::new(&user).in_time_zone(&zone);
    let system = run.system_access(&mut tx).await?;
    update_record(&mut tx, &mut run, &system, &obj, &made, &json!({ "status": "Issued" }))
        .await
        .map_err(|error| access.without_hidden_fields(INVOICE_OBJECT, error))?;
    sqlx::query("SELECT crm.settle_credit($1, $2)").bind(&made).bind(body.again).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(json!({ "id": made }))))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApplyBody {
    credit_note_id: String,
    /// Нет — сколько можно.
    #[serde(default)]
    amount: Option<serde_json::Number>,
}

/// `POST /api/invoices/{id}/apply-credit` — зачесть в счёт кредит-ноту того же клиента.
pub async fn apply_credit(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<ApplyBody>,
) -> Result<StatusCode, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    require_invoice(&mut tx, &access, &id, Action::Edit, true).await?;
    require_invoice(&mut tx, &access, &body.credit_note_id, Action::Edit, true).await?;
    let amount = body.amount.map(|amount| amount.to_string());
    sqlx::query("SELECT crm.apply_credit($1, $2, $3::numeric)").bind(&id).bind(&body.credit_note_id).bind(amount).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Клиент: сколько должен и что впереди
// ---------------------------------------------------------------------------

/// `GET /api/accounts/{id}/billing` → `{"on_hold", "balances", "upcoming", "awaiting", "may_remind"}`: долг по валютам, счета на год вперёд и
/// разовое, которое выставят по исполнении. Чего пользователь не видит в самих записях, того нет.
pub async fn of_account(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let account = load_object(&mut tx, ACCOUNT_OBJECT).await?;
    require_visible(&mut tx, &access, &account, &id, Action::Read).await?;
    access.require(INVOICE_OBJECT, Action::Read)?;
    let open = |object: &str, field: &str| access.can(object, Action::Read) && !access.field_hidden(object, field);
    let sql = format!(
        "SELECT jsonb_build_object(
            'on_hold', CASE WHEN $2 THEN (SELECT coalesce(is_billing_on_hold, false) FROM crm.account WHERE id = $1) END,
            'balances', (SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.currency), '[]') FROM (
                SELECT t.currency, sum(greatest(t.balance, 0))::text AS due,
                       coalesce(sum(t.balance) FILTER (WHERE t.balance > 0 AND t.due_date < d.today), 0)::text AS overdue,
                       (-sum(least(t.balance, 0)))::text AS credit
                  FROM crm.invoice t CROSS JOIN {} WHERE $3 AND t.account_id = $1 AND NOT t.is_deleted AND t.balance <> 0 AND {}
                 GROUP BY t.currency) x),
            'upcoming', (SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.date, x.currency), '[]') FROM (
                SELECT y.date, y.currency, sum(y.amount)::text AS amount
                  FROM (SELECT t.currency, p.amount - coalesce(n.amount, 0) AS amount,
                               -- Изменение начатого периода выставят, когда оно вступит.
                               CASE WHEN n.period_start IS NULL THEN p.period_start
                                    ELSE (SELECT min(c.changed_on) FROM crm.subscription_change c WHERE c.subscription_id = t.id AND c.changed_on > d.today) END AS date
                          FROM (SELECT crm.local_date(now()) AS today) d
                         CROSS JOIN crm.subscription t
                         CROSS JOIN LATERAL crm.subscription_schedule(t, (d.today + interval '1 year')::date) p
                          LEFT JOIN LATERAL crm.subscription_schedule(t, d.today) n ON n.period_start = p.period_start
                         WHERE $4 AND t.account_id = $1 AND NOT t.is_deleted AND t.invoice_frequency IS NOT NULL AND {}) y
                 WHERE y.amount <> 0 GROUP BY y.date, y.currency) x),
            'awaiting', (SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.currency), '[]') FROM (
                SELECT t.currency, sum(l.total_price - crm.order_line_due(l))::text AS amount
                  FROM crm.sales_order t JOIN crm.order_line l ON l.sales_order_id = t.id AND NOT l.is_deleted
                 WHERE $5 AND t.account_id = $1 AND NOT t.is_deleted AND {} AND l.invoice_on = 'Fulfilment' AND l.status <> 'Cancelled'
                   AND l.total_price <> crm.order_line_due(l)
                 GROUP BY t.currency) x))",
        crate::reminders::TODAY,
        access.row_condition(INVOICE_OBJECT, Action::Read),
        access.row_condition(SUBSCRIPTION_OBJECT, Action::Read),
        access.row_condition(ORDER_OBJECT, Action::Read)
    );
    let mut answer: Value = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&id)
        .bind(!access.field_hidden(ACCOUNT_OBJECT, "is_billing_on_hold"))
        .bind(open(INVOICE_OBJECT, "balance") && open(INVOICE_OBJECT, "currency") && open(INVOICE_OBJECT, "due_date"))
        .bind(open(SUBSCRIPTION_OBJECT, "period_total"))
        .bind(open(crate::orders::LINE_OBJECT, "total_price"))
        .fetch_one(&mut *tx)
        .await?;
    answer["may_remind"] = json!(crate::reminders::may_remind(&access));
    Ok(Json(answer))
}

// ---------------------------------------------------------------------------
// Документ
// ---------------------------------------------------------------------------

/// `GET /api/invoices/{id}/pdf?template=…` — документ счёта, с тем, что видит сам пользователь.
pub async fn pdf(
    State(state): State<AppState>,
    Extension(texts): Extension<Cache>,
    user: CurrentUser,
    Path(id): Path<String>,
    Query(params): Query<PdfParams>,
) -> Result<Response, ApiError> {
    let mut tx = begin_snapshot(&state.db, &user.id, INVOICE_TABLES).await?;
    let mut template = quote_templates::template(&mut tx, Document::Invoice, params.template.as_deref()).await?;
    let data = quote_templates::translated(&mut tx, &texts, &user, Document::Invoice, &id, &mut template).await?;
    tx.commit().await?;
    quote_templates::printed(&state, Document::Invoice, &template, data).await
}

/// Из чего CRM сложила описание строки (`crm.invoice_due`): название и то, что к нему дописано.
fn description_parts(text: &str) -> (&str, &'static str) {
    const ENDINGS: [&str; 2] = [" — change", " — minimum charge"];
    let ending = ENDINGS.into_iter().find(|ending| text.ends_with(ending)).unwrap_or_default();
    (&text[..text.len() - ending.len()], ending)
}

/// Описание на языке документа; `names` — переведённые названия продуктов и видов использования. Написанное человеком — как есть.
fn translated_description(text: &str, names: &HashMap<String, String>, word: impl Fn(&str) -> String) -> String {
    // Продукта у строки нет: CRM назвала саму подписку или строку заказа, «Subscription SUB-000012».
    const PHRASES: [&str; 3] = ["Usage of {name}", "Subscription {name}", "Order line {name}"];
    let (name, ending) = description_parts(text);
    let number = |name: &&str| name.contains('-') && name.ends_with(|c: char| c.is_ascii_digit()) && !name.contains(char::is_whitespace);
    let phrase = || {
        PHRASES.into_iter().find_map(|phrase| {
            let name = name.strip_prefix(phrase.trim_end_matches("{name}")).filter(number)?;
            Some(word(phrase).replace("{name}", name))
        })
    };
    let name = names.get(name).cloned().or_else(phrase).unwrap_or_else(|| name.to_string());
    if ending.is_empty() { name } else { format!("{name} {}", word(ending.trim_start())) }
}

/// Описание строки — название продукта или вида использования на день, когда её завели: узнаётся по тексту.
async fn translate_lines(conn: &mut PgConnection, lines: &mut [Value]) -> Result<(), ApiError> {
    if language::code().is_none() {
        return Ok(());
    }
    let names: Vec<&str> = lines.iter().filter_map(|line| line["description"].as_str()).map(|text| description_parts(text).0).collect();
    let translated: Vec<(String, String)> = sqlx::query_as(
        "SELECT n.name, coalesce((SELECT crm.record_text(p.id, 'name', p.name) FROM crm.product p WHERE p.name = n.name ORDER BY p.is_deleted, p.id LIMIT 1),
                                 (SELECT crm.record_text(y.id, 'name', y.name) FROM crm.usage_type y WHERE y.name = n.name ORDER BY y.is_deleted, y.id LIMIT 1))
           FROM (SELECT DISTINCT unnest($1::text[])) AS n (name)
          WHERE EXISTS (SELECT 1 FROM crm.product WHERE name = n.name) OR EXISTS (SELECT 1 FROM crm.usage_type WHERE name = n.name)",
    )
    .bind(&names)
    .fetch_all(conn)
    .await?;
    let translated: HashMap<String, String> = translated.into_iter().collect();
    for line in lines {
        language::put(line, "description", |text| translated_description(text, &translated, language::document_word));
    }
    Ok(())
}

/// `{"invoice", "lines"}`: у счёта — `account` и `credited`, у строки — `product`; числа — текстом.
pub async fn document(conn: &mut PgConnection, user: &CurrentUser, id: &str) -> Result<Value, ApiError> {
    let access = Access::load(conn, user).await?;
    let obj = load_object(conn, INVOICE_OBJECT).await?;
    access.require(INVOICE_LINE_OBJECT, Action::Read)?;
    require_visible(conn, &access, &obj, id, Action::Read).await?;
    let ids = [id.to_string()];
    let mut invoice = quote_templates::visible(conn, &access, INVOICE_OBJECT, &ids).await?.remove(id).unwrap_or_default();
    for (field, name) in [("account_id", ACCOUNT_OBJECT), ("credited_invoice_id", INVOICE_OBJECT)] {
        let ids: Vec<String> = invoice[field].as_str().map(str::to_string).into_iter().collect();
        let found = quote_templates::visible(conn, &access, name, &ids).await?.into_values().next().unwrap_or_default();
        invoice[if field == "account_id" { "account" } else { "credited" }] = found;
    }
    let ids: Vec<String> = sqlx::query_scalar("SELECT id::text FROM crm.invoice_line WHERE invoice_id = $1 AND NOT is_deleted ORDER BY sort_order, id")
        .bind(id)
        .fetch_all(&mut *conn)
        .await?;
    let mut lines = quote_templates::visible(conn, &access, INVOICE_LINE_OBJECT, &ids).await?;
    let mut lines: Vec<Value> = ids.iter().filter_map(|id| lines.remove(id)).collect();
    translate_lines(conn, &mut lines).await?;
    Ok(json!({ "invoice": invoice, "lines": lines }))
}

// ---------------------------------------------------------------------------
// Настройка
// ---------------------------------------------------------------------------

const SETTINGS: &str = "SELECT to_jsonb(s) - 'id' FROM crm.billing_settings s";

/// `GET /api/billing-settings` — номера счетов, срок оплаты, часовой пояс; только администратор.
pub async fn settings(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    Ok(Json(sqlx::query_scalar(SETTINGS).fetch_one(&state.db).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SettingsBody {
    invoice_format: String,
    credit_format: String,
    next_invoice: i64,
    next_credit: i64,
    payment_days: i32,
    #[serde(default)]
    time_zone: Option<String>,
    /// На какой день просрочки пора каждая ступень напоминания (`docs/reminders.md`); нет — остаются прежние.
    #[serde(default)]
    reminder_days: Option<Vec<i32>>,
}

/// Образец номера: что до скобок, нули в них и что после.
fn around(format: &str) -> Option<(&str, &str, &str)> {
    let (before, rest) = format.split_once('{')?;
    let (zeros, after) = rest.split_once('}')?;
    Some((before, zeros, after))
}

/// `PUT /api/billing-settings`. Номер назад не идёт: следующий уже выдан или пропущен намеренно.
pub async fn save_settings(State(state): State<AppState>, user: CurrentUser, ApiJson(body): ApiJson<SettingsBody>) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let wrong = |field: &str, text: String| ApiError::bad_request("validation_failed", text).with_field(field);
    let mut tx = begin_as(&state.db, &user.id).await?;
    let old: (i64, i64) = sqlx::query_as("SELECT next_invoice, next_credit FROM crm.billing_settings FOR UPDATE").fetch_one(&mut *tx).await?;
    for (field, format) in [("invoice_format", &body.invoice_format), ("credit_format", &body.credit_format)] {
        let zeros = around(format).map(|(_, zeros, _)| zeros);
        if format.chars().count() > 40 || !zeros.is_some_and(|zeros| !zeros.is_empty() && zeros.chars().all(|c| c == '0')) {
            return Err(wrong(field, "enter a pattern like INV-{000000}, at most 40 characters".to_string()));
        }
    }
    let text = |format: &str| around(format.trim()).map(|(before, _, after)| (before.to_string(), after.to_string()));
    if text(&body.invoice_format) == text(&body.credit_format) {
        return Err(wrong("credit_format", "credit notes need a pattern of their own: otherwise two documents would get one number".to_string()));
    }
    for (field, new, old) in [("next_invoice", body.next_invoice, old.0), ("next_credit", body.next_credit, old.1)] {
        if new < old {
            return Err(wrong(field, format!("numbers up to {} are already used", old - 1)));
        }
    }
    if !(0..=365).contains(&body.payment_days) {
        return Err(wrong("payment_days", "enter from 0 to 365 days".to_string()));
    }
    if let Some(days) = &body.reminder_days {
        if days.len() != 3 || !days.is_sorted_by(|a, b| a < b) || days.iter().any(|days| !(1..=365).contains(days)) {
            return Err(wrong("reminder_days", "enter three numbers of days from 1 to 365, each greater than the one before".to_string()));
        }
    }
    if let Some(zone) = &body.time_zone {
        if crate::rules::known_zone(&mut tx, zone).await? != zone {
            return Err(wrong("time_zone", format!("unknown time zone \"{zone}\"")));
        }
    }
    sqlx::query(
        "UPDATE crm.billing_settings SET invoice_format = $1, credit_format = $2, next_invoice = $3, next_credit = $4, payment_days = $5, time_zone = $6,
                reminder_days = coalesce($7, reminder_days)",
    )
    .bind(body.invoice_format.trim())
    .bind(body.credit_format.trim())
    .bind(body.next_invoice)
    .bind(body.next_credit)
    .bind(body.payment_days)
    .bind(&body.time_zone)
    .bind(&body.reminder_days)
    .execute(&mut *tx)
    .await?;
    let saved = sqlx::query_scalar(SETTINGS).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(saved))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_crm_wrote_in_a_line_is_translated() {
        let names = HashMap::from([("Seat".to_string(), "Sæde".to_string())]);
        let word = |text: &str| match text {
            "Subscription {name}" => "Abonnement {name}".to_string(),
            "— change" => "— ændring".to_string(),
            "{day} {month} {year}" => panic!("a phrase is not looked for by its pattern"),
            other => other.to_string(),
        };
        for (text, wanted) in [
            ("Seat", "Sæde"),
            ("Seat — change", "Sæde — ændring"),
            ("Subscription SUB-000012 — change", "Abonnement SUB-000012 — ændring"),
            ("Subscription to the portal", "Subscription to the portal"),
            ("Premium support plan", "Premium support plan"),
        ] {
            assert_eq!(translated_description(text, &names, word), wanted);
        }
    }
}
