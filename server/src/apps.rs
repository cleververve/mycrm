//! Приложения (MC-52, `docs/apps.md`): вкладки меню под одно дело и кому они нужны. Настраивает администратор.
//!
//! Приложение ничего не закрывает: права на записи и страницы — прежние, вкладку без прав просто не показывают, а
//! остальное открывается из полного списка.

use std::collections::HashSet;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgConnection;
use sqlx::types::Json as Stored;

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::language;
use crate::{AppState, begin_as};

const MAX_APPS: i64 = 30;
const MAX_TABS: usize = 40;

/// Страницы, которые бывают вкладками. Куда они ведут и кому открыты, знает клиент (`web/src/lib/apps.ts`).
const PAGES: [&str; 20] = [
    "home", "forecast", "dashboards", "reports", "price_rules", "price_procedures", "config_rules", "object_manager", "apps",
    "sales_plans", "quote_templates", "billing_settings", "currencies", "languages", "custom_labels", "accounting_export",
    "unsent", "overdue", "flowman", "flows",
];

/// Видно ли приложение `a` пользователю `$1`; `$2` — администратор ли он: ему видны все.
pub(crate) const VISIBLE: &str = "($2 OR a.audience = 'everyone' OR a.audience = 'roles'
    AND EXISTS (SELECT 1 FROM crm.app_role r WHERE r.app_id = a.id AND r.role_id IN (SELECT crm.user_role_ids($1))))";

#[derive(Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Object,
    Page,
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Tab {
    #[serde(rename = "type")]
    kind: Kind,
    name: String,
}

/// Кому видно приложение; администраторам — любое.
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
enum Audience {
    Everyone,
    Roles,
    Admins,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppBody {
    label: String,
    audience: Audience,
    /// Id ролей, если приложение — для них.
    #[serde(default)]
    roles: Vec<String>,
    tabs: Vec<Tab>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OrderBody {
    ids: Vec<String>,
}

fn invalid(message: impl Into<String>, field: &str) -> ApiError {
    ApiError::bad_request("validation_failed", message.into()).with_field(field)
}

/// Имена всех объектов.
async fn objects(conn: &mut PgConnection) -> Result<HashSet<String>, ApiError> {
    let names: Vec<String> =
        sqlx::query_scalar("SELECT c.relname::text FROM crm.object_type t JOIN pg_class c ON c.oid = t.rel").fetch_all(conn).await?;
    Ok(names.into_iter().collect())
}

/// `GET /api/apps` — приложения пользователя по порядку; вкладок объектов, которые он не читает, нет. Без единой
/// такой вкладки нет и приложения: одни общие страницы ничем бы его не отличали.
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let known = objects(&mut tx).await?;
    let sql = format!("SELECT a.id::text, a.label, a.tabs FROM crm.app a WHERE {VISIBLE} ORDER BY a.position, lower(a.label)");
    let apps: Vec<(String, String, Stored<Vec<Tab>>)> =
        sqlx::query_as(sqlx::AssertSqlSafe(sql)).bind(&user.id).bind(user.is_admin).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let apps: Vec<Value> = apps
        .into_iter()
        .filter_map(|(id, label, Stored(mut tabs))| {
            let had_records = tabs.iter().any(|tab| tab.kind == Kind::Object);
            tabs.retain(|tab| tab.kind == Kind::Page || known.contains(&tab.name) && access.can(&tab.name, Action::Read));
            let records = tabs.iter().any(|tab| tab.kind == Kind::Object);
            (records || !had_records).then(|| json!({ "id": id, "label": language::setup("app", &id, "label", &label), "tabs": tabs }))
        })
        .collect();
    Ok(Json(json!({ "apps": apps })))
}

/// Приложения для настройки, по порядку; `id` — только одно.
async fn read(conn: &mut PgConnection, id: Option<&str>) -> Result<Vec<Value>, ApiError> {
    let known = objects(&mut *conn).await?;
    let rows: Vec<(Value, Stored<Vec<Tab>>)> = sqlx::query_as(
        "SELECT jsonb_build_object('id', a.id, 'label', a.label, 'audience', a.audience,
                    'roles', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name) ORDER BY lower(r.name)), '[]')
                                FROM crm.app_role x JOIN crm.role r ON r.id = x.role_id AND NOT r.is_deleted WHERE x.app_id = a.id),
                    'has_home', EXISTS (SELECT 1 FROM crm.home_page h WHERE h.app_id = a.id),
                    'last_modified_date', a.last_modified_date,
                    'last_modified_by', (SELECT u.name FROM crm.app_user u WHERE u.id = a.last_modified_by_id)),
                a.tabs
           FROM crm.app a WHERE $1::text IS NULL OR a.id::text = $1 ORDER BY a.position, lower(a.label)",
    )
    .bind(id)
    .fetch_all(conn)
    .await?;
    let whole = |(mut app, Stored(mut tabs)): (Value, Stored<Vec<Tab>>)| {
        tabs.retain(|tab| tab.kind == Kind::Page || known.contains(&tab.name));
        app["tabs"] = json!(tabs);
        app
    };
    Ok(rows.into_iter().map(whole).collect())
}

async fn read_one(conn: &mut PgConnection, id: &str) -> Result<Value, ApiError> {
    read(conn, Some(id)).await?.pop().ok_or_else(|| ApiError::not_found(format!("app \"{id}\" not found")))
}

/// `GET /api/apps/setup` — все приложения с настройками.
pub async fn setup(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let apps = read(&mut tx, None).await?;
    tx.commit().await?;
    Ok(Json(json!({ "apps": apps })))
}

/// `GET /api/apps/{id}`.
pub async fn get(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let app = read_one(&mut tx, &id).await?;
    tx.commit().await?;
    Ok(Json(app))
}

/// Правки приложений — по одной: порядок и число их общие.
async fn lock(conn: &mut PgConnection) -> Result<(), ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('crm.apps', 0))").execute(conn).await?;
    Ok(())
}

async fn check(conn: &mut PgConnection, body: &AppBody) -> Result<String, ApiError> {
    let label = body.label.trim().to_string();
    if !(1..=80).contains(&label.chars().count()) {
        return Err(invalid("the name must have 1 to 80 characters", "label"));
    }
    if body.tabs.is_empty() || body.tabs.len() > MAX_TABS {
        return Err(invalid(format!("an app has from 1 to {MAX_TABS} tabs"), "tabs"));
    }
    let known = objects(&mut *conn).await?;
    let mut seen = HashSet::new();
    for tab in &body.tabs {
        let exists = match tab.kind {
            Kind::Object => known.contains(&tab.name),
            Kind::Page => PAGES.contains(&tab.name.as_str()),
        };
        if !exists {
            return Err(invalid(format!("there is nothing named \"{}\" to put on a tab", tab.name), "tabs"));
        }
        if !seen.insert(tab) {
            return Err(invalid(format!("\"{}\" is on two tabs", tab.name), "tabs"));
        }
    }
    if (body.audience == Audience::Roles) == body.roles.is_empty() {
        return Err(invalid("an app for roles needs at least one role, and no other app has roles", "roles"));
    }
    let roles: Vec<String> = sqlx::query_scalar("SELECT id::text FROM crm.role WHERE id::text = ANY ($1) AND NOT is_deleted FOR KEY SHARE")
        .bind(&body.roles)
        .fetch_all(conn)
        .await?;
    match body.roles.iter().find(|role| !roles.contains(role)) {
        Some(role) => Err(invalid(format!("role \"{role}\" not found"), "roles")),
        None => Ok(label),
    }
}

async fn save(conn: &mut PgConnection, user: &CurrentUser, id: Option<&str>, body: &AppBody) -> Result<Value, ApiError> {
    lock(&mut *conn).await?;
    if let Some(id) = id {
        read_one(&mut *conn, id).await?;
    }
    let label = check(&mut *conn, body).await?;
    let sql = match id {
        None => {
            "INSERT INTO crm.app (label, audience, tabs, last_modified_by_id, position)
             SELECT $1, $2, $3, $4, coalesce(max(position), 0) + 1 FROM crm.app HAVING $5::text IS NULL RETURNING id::text"
        }
        Some(_) => {
            "UPDATE crm.app SET label = $1, audience = $2, tabs = $3, last_modified_by_id = $4, last_modified_date = now()
              WHERE id::text = $5 RETURNING id::text"
        }
    };
    if id.is_none() {
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.app").fetch_one(&mut *conn).await?;
        if count >= MAX_APPS {
            return Err(ApiError::bad_request("too_many_apps", format!("there can be at most {MAX_APPS} apps")));
        }
    }
    let id: String = sqlx::query_scalar(sql)
        .bind(&label)
        .bind(body.audience)
        .bind(Stored(&body.tabs))
        .bind(&user.id)
        .bind(id)
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| {
            if e.as_database_error().and_then(|e| e.constraint()) == Some("app_label_key") {
                return ApiError::conflict("duplicate_value", format!("an app named \"{label}\" already exists")).with_field("label");
            }
            e.into()
        })?;
    sqlx::query("DELETE FROM crm.app_role WHERE app_id = $1::uuid").bind(&id).execute(&mut *conn).await?;
    sqlx::query("INSERT INTO crm.app_role (app_id, role_id) SELECT DISTINCT $1::uuid, r FROM unnest($2::text[]) r")
        .bind(&id)
        .bind(&body.roles)
        .execute(&mut *conn)
        .await?;
    read_one(conn, &id).await
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<AppBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let app = save(&mut tx, &user, None, &body).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(app)))
}

/// `PUT /api/apps/{id}` — заменяет приложение целиком; домашняя страница — отдельно.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<AppBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let app = save(&mut tx, &user, Some(&id), &body).await?;
    tx.commit().await?;
    Ok(Json(app))
}

/// Вместе с приложением уходит и его домашняя страница.
pub async fn delete(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    lock(&mut tx).await?;
    let deleted = sqlx::query("DELETE FROM crm.app WHERE id::text = $1").bind(&id).execute(&mut *tx).await?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::not_found(format!("app \"{id}\" not found")));
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `PUT /api/apps/order` — порядок: Id всех приложений.
pub async fn reorder(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(OrderBody { ids }): ApiJson<OrderBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    lock(&mut tx).await?;
    let known: HashSet<String> = sqlx::query_scalar("SELECT id::text FROM crm.app").fetch_all(&mut *tx).await?.into_iter().collect();
    if ids.len() != known.len() || ids.iter().cloned().collect::<HashSet<_>>() != known {
        return Err(ApiError::conflict("apps_changed", "the list of apps has changed: reload it and try again"));
    }
    sqlx::query("UPDATE crm.app a SET position = x.n FROM unnest($1::text[]) WITH ORDINALITY AS x (id, n) WHERE a.id::text = x.id")
        .bind(&ids)
        .execute(&mut *tx)
        .await?;
    let apps = read(&mut tx, None).await?;
    tx.commit().await?;
    Ok(Json(json!({ "apps": apps })))
}
