//! Дашборды (MC-44, `docs/dashboards.md`): страница из сохранённых отчётов ([`crate::reports`]).
//!
//! Своих данных у дашборда нет: каждую плитку клиент считает как отчёт, от имени смотрящего. Отчёт, который пользователь
//! не видит, на дашборде остаётся плиткой без содержимого (`report: null`): имени его не сообщается.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use rust_decimal::Decimal;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::Access;
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::{AppState, begin_as, reports};

/// Столько же графиков помещается и на домашнюю страницу ([`crate::home`]).
pub(crate) const MAX_ITEMS: usize = 20;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ItemBody {
    report_id: String,
    /// Третей ширины страницы: 1–3.
    width: i16,
    /// Цель показателя — число текстом, как и итоги отчёта.
    #[serde(default)]
    goal: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DashboardBody {
    label: String,
    /// Общий дашборд: его видят все; заводит и меняет администратор.
    #[serde(default)]
    shared: bool,
    items: Vec<ItemBody>,
}

#[derive(sqlx::FromRow)]
struct Stored {
    id: String,
    label: String,
    shared: bool,
    last_modified_date: String,
}

const STORED: &str = "SELECT d.id::text, d.label, d.owner_id IS NULL AS shared,
           to_char(d.last_modified_date AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS last_modified_date
      FROM crm.dashboard d WHERE (d.owner_id IS NULL OR d.owner_id = $1)";

fn invalid(message: impl Into<String>, field: &str) -> ApiError {
    ApiError::bad_request("invalid_dashboard", message.into()).with_field(field)
}

fn not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("dashboard \"{id}\" not found"))
}

fn seen(dashboard: &Stored, user: &CurrentUser) -> Value {
    json!({
        "id": dashboard.id,
        "label": dashboard.label,
        "shared": dashboard.shared,
        "editable": !dashboard.shared || user.is_admin,
        "last_modified_date": dashboard.last_modified_date,
    })
}

/// Дашборд с плитками и отчётами на них, какими их видит пользователь.
async fn find(conn: &mut PgConnection, user: &CurrentUser, id: &str) -> Result<Value, ApiError> {
    let dashboard: Stored = sqlx::query_as(AssertSqlSafe(format!("{STORED} AND d.id::text = $2")))
        .bind(&user.id)
        .bind(id)
        .fetch_optional(&mut *conn)
        .await?
        .ok_or_else(|| not_found(id))?;
    let access = Access::load(&mut *conn, user).await?;
    let rows: Vec<(String, i16, Option<String>)> = sqlx::query_as(
        "SELECT report_id::text, width, goal::text FROM crm.dashboard_item WHERE dashboard_id::text = $1 ORDER BY position",
    )
    .bind(id)
    .fetch_all(&mut *conn)
    .await?;
    let mut answer = seen(&dashboard, user);
    let mut items = Vec::with_capacity(rows.len());
    for (report_id, width, goal) in rows {
        let report = reports::visible(&mut *conn, user, &access, &report_id).await?;
        // Цель закрытого показателя — тоже сведения о нём. Кто меняет дашборд, получает её: ему слать дашборд обратно.
        let open = report.as_ref().is_some_and(|r| r["available"] == true);
        let goal = goal.filter(|_| open || answer["editable"] == true);
        items.push(json!({ "report_id": report_id, "report": report, "width": width, "goal": goal }));
    }
    answer["items"] = Value::Array(items);
    Ok(answer)
}

/// `GET /api/dashboards` — общие и свои, без плиток.
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let sql = format!("{STORED} ORDER BY d.owner_id IS NOT NULL, lower(d.label), d.id");
    let stored: Vec<Stored> = sqlx::query_as(AssertSqlSafe(sql)).bind(&user.id).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "dashboards": stored.iter().map(|d| seen(d, &user)).collect::<Vec<_>>() })))
}

/// `GET /api/dashboards/{id}`.
pub async fn get(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let dashboard = find(&mut tx, &user, &id).await?;
    tx.commit().await?;
    Ok(Json(dashboard))
}

/// Цель показателя: число больше нуля.
pub(crate) fn parse_goal(text: &str) -> Option<Decimal> {
    text.parse::<Decimal>().ok().filter(|goal| *goal > Decimal::ZERO)
}

/// Проверяет дашборд; возвращает имя и цели плиток. `id` — у того, который меняют.
async fn checked(
    conn: &mut PgConnection,
    user: &CurrentUser,
    id: Option<&str>,
    body: &DashboardBody,
) -> Result<(String, Vec<Option<Decimal>>), ApiError> {
    if body.shared {
        user.require_admin()?;
    }
    let label = body.label.trim().to_string();
    if !(1..=80).contains(&label.chars().count()) {
        return Err(ApiError::bad_request("validation_failed", "the name must have 1 to 80 characters").with_field("label"));
    }
    if body.items.len() > MAX_ITEMS {
        return Err(invalid(format!("a dashboard has at most {MAX_ITEMS} reports"), "items"));
    }
    // До проверки и до плиток: удаление отчёта держит его и ждёт плитки, а сохранение, взявшее сначала плитки, ждало бы
    // отчёт — взаимная блокировка.
    let named: Vec<&str> = body.items.iter().map(|i| i.report_id.as_str()).collect();
    sqlx::query("SELECT 1 FROM crm.report WHERE id::text = ANY($1) ORDER BY id FOR KEY SHARE")
        .bind(&named)
        .execute(&mut *conn)
        .await?;
    // Отчёт, который уже стоит на дашборде и стал недоступен, остаётся: иначе не изменить и остального.
    let standing: Vec<String> = sqlx::query_scalar("SELECT report_id::text FROM crm.dashboard_item WHERE dashboard_id::text = $1")
        .bind(id)
        .fetch_all(&mut *conn)
        .await?;
    let access = Access::load(&mut *conn, user).await?;
    let mut goals = Vec::with_capacity(body.items.len());
    for (index, item) in body.items.iter().enumerate() {
        let place = |part: &str| format!("items.{index}.{part}");
        if !(1..=3).contains(&item.width) {
            return Err(invalid("the width must be from 1 to 3", &place("width")));
        }
        let goal = match &item.goal {
            None => None,
            Some(text) => Some(
                parse_goal(text)
                    .ok_or_else(|| invalid("the goal must be a number greater than 0 with at most 28 digits", &place("goal")))?,
            ),
        };
        goals.push(goal);
        let Some(report) = reports::visible(&mut *conn, user, &access, &item.report_id).await? else {
            if standing.contains(&item.report_id) {
                continue;
            }
            return Err(invalid(format!("report {} is not available to you", index + 1), &place("report_id")));
        };
        // Личный отчёт администратора другим не показать.
        if body.shared && report["shared"] != true {
            let label = report["label"].as_str().unwrap_or_default();
            return Err(invalid(format!("report \"{label}\" is personal: share it first"), &place("report_id")));
        }
    }
    Ok((label, goals))
}

async fn save_items(conn: &mut PgConnection, id: &str, body: &DashboardBody, goals: &[Option<Decimal>]) -> Result<(), ApiError> {
    sqlx::query("DELETE FROM crm.dashboard_item WHERE dashboard_id::text = $1").bind(id).execute(&mut *conn).await?;
    let reports: Vec<&str> = body.items.iter().map(|i| i.report_id.as_str()).collect();
    let widths: Vec<i16> = body.items.iter().map(|i| i.width).collect();
    let goals: Vec<Option<String>> = goals.iter().map(|g| g.map(|g| g.to_string())).collect();
    sqlx::query(
        "INSERT INTO crm.dashboard_item (dashboard_id, position, report_id, width, goal)
         SELECT $1::uuid, i.n, i.report::uuid, i.width, i.goal::numeric
           FROM unnest($2::text[], $3::int2[], $4::text[]) WITH ORDINALITY AS i (report, width, goal, n)",
    )
    .bind(id)
    .bind(&reports)
    .bind(&widths)
    .bind(&goals)
    .execute(conn)
    .await?;
    Ok(())
}

fn save_error(err: sqlx::Error, label: &str) -> ApiError {
    if err.as_database_error().and_then(|e| e.constraint()) == Some("dashboard_label_key") {
        return ApiError::conflict("duplicate_value", format!("a dashboard named \"{label}\" already exists")).with_field("label");
    }
    err.into()
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<DashboardBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let (label, goals) = checked(&mut tx, &user, None, &body).await?;
    let id: String = sqlx::query_scalar("INSERT INTO crm.dashboard (label, owner_id) VALUES ($1, $2) RETURNING id::text")
        .bind(&label)
        .bind((!body.shared).then_some(&user.id))
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| save_error(e, &label))?;
    save_items(&mut tx, &id, &body, &goals).await?;
    let dashboard = find(&mut tx, &user, &id).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(dashboard)))
}

/// Дашборд, который пользователь видит, под блокировкой; общий меняет и удаляет только администратор.
async fn require_editable(conn: &mut PgConnection, user: &CurrentUser, id: &str) -> Result<(), ApiError> {
    let shared: bool = sqlx::query_scalar(
        "SELECT owner_id IS NULL FROM crm.dashboard WHERE id::text = $1 AND (owner_id IS NULL OR owner_id = $2) FOR UPDATE",
    )
    .bind(id)
    .bind(&user.id)
    .fetch_optional(conn)
    .await?
    .ok_or_else(|| not_found(id))?;
    if shared { user.require_admin() } else { Ok(()) }
}

/// `PUT /api/dashboards/{id}` — заменяет дашборд целиком.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<DashboardBody>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_editable(&mut tx, &user, &id).await?;
    let (label, goals) = checked(&mut tx, &user, Some(&id), &body).await?;
    sqlx::query("UPDATE crm.dashboard SET label = $2, owner_id = $3, last_modified_date = now() WHERE id::text = $1")
        .bind(&id)
        .bind(&label)
        .bind((!body.shared).then_some(&user.id))
        .execute(&mut *tx)
        .await
        .map_err(|e| save_error(e, &label))?;
    save_items(&mut tx, &id, &body, &goals).await?;
    let dashboard = find(&mut tx, &user, &id).await?;
    tx.commit().await?;
    Ok(Json(dashboard))
}

pub async fn delete(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<StatusCode, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_editable(&mut tx, &user, &id).await?;
    sqlx::query("DELETE FROM crm.dashboard WHERE id::text = $1").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
