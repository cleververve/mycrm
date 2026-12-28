//! Виды активностей (MC-41, `docs/activities.md`): какие записи показывает лента, по каким
//! полям они предстоящие или прошедшие и чем заполнить новую. Виды — данные: новый вид
//! (звонок телефонии, письмо, чат) — объект в менеджере объектов и строка здесь.
//!
//! Экрана у видов нет: их ведёт администратор через API и CLI (`docs/cli.md`). Что вид
//! называет существующие поля подходящих типов, проверяет база (`crm.tg_activity_kind`).

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value};
use sqlx::PgConnection;

use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::meta::load_object;
use crate::{AppState, begin_as};

const KIND_JSON: &str = "jsonb_build_object(
    'key', k.key, 'label', k.label, 'icon', k.icon, 'object', c.relname,
    'subtype_field', k.subtype_field, 'subtype_value', k.subtype_value,
    'date_field', k.date_field, 'end_field', k.end_field,
    'done_field', k.done_field, 'done_date_field', k.done_date_field,
    'defaults', k.defaults, 'completion', k.completion,
    'sort_order', k.sort_order, 'is_active', k.is_active, 'quick_create', k.quick_create)";

fn default_icon() -> String {
    "activity".to_string()
}

fn active() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KindBody {
    label: String,
    #[serde(default = "default_icon")]
    icon: String,
    object: String,
    /// Пиклист, по которому различаются виды одного объекта, и значение этого вида; без
    /// значения — записи, не подошедшие другим видам.
    subtype_field: Option<String>,
    subtype_value: Option<String>,
    date_field: String,
    end_field: Option<String>,
    done_field: Option<String>,
    done_date_field: Option<String>,
    /// Значения полей новой записи.
    #[serde(default)]
    defaults: Map<String, Value>,
    /// Значения полей, которые завершают запись.
    completion: Option<Map<String, Value>>,
    #[serde(default)]
    sort_order: i32,
    #[serde(default = "active")]
    is_active: bool,
    /// Есть ли у вида кнопка в ленте: записи, которые заводит программа (звонок телефонии), руками там не создают.
    #[serde(default = "active")]
    quick_create: bool,
}

async fn all(conn: &mut PgConnection) -> Result<Value, ApiError> {
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT jsonb_build_object('kinds', coalesce(jsonb_agg({KIND_JSON} ORDER BY k.sort_order, k.key), '[]'::jsonb))
           FROM crm.activity_kind k JOIN pg_class c ON c.oid = k.object_rel"
    )))
    .fetch_one(conn)
    .await?)
}

/// `GET /api/activity-kinds` — `{"kinds": [...]}`, по порядку показа, и выключенные тоже.
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let kinds = all(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(kinds))
}

/// Ключ вида и имя значка: строчные латинские буквы, цифры и `_` (у значка и `-`) — те же
/// условия, что в `crm.activity_kind`, но с понятным ответом.
fn check_name(name: &str, hyphen: bool, field: &str) -> Result<(), ApiError> {
    let known = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || (hyphen && c == '-');
    if name.len() <= 40 && name.starts_with(|c: char| c.is_ascii_lowercase()) && name.chars().all(known) {
        return Ok(());
    }
    let also = if hyphen { ", _ and -" } else { " and _" };
    let message = format!("{field} must start with a letter and use only lowercase letters, digits{also}, 40 at most");
    Err(ApiError::bad_request("validation_failed", message).with_field(field))
}

/// `PUT /api/activity-kinds/{key}` — заводит вид или заменяет его целиком.
pub async fn put(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(key): Path<String>,
    ApiJson(body): ApiJson<KindBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    check_name(&key, false, "key")?;
    check_name(&body.icon, true, "icon")?;
    if body.label.trim().is_empty() || body.label.trim().chars().count() > 80 {
        return Err(ApiError::bad_request("validation_failed", "label must have 1 to 80 characters").with_field("label"));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &body.object).await?;
    let same: Option<String> = sqlx::query_scalar(
        "SELECT label FROM crm.activity_kind
          WHERE object_rel = $1::regclass AND key <> $2 AND subtype_value IS NOT DISTINCT FROM $3",
    )
    .bind(obj.table())
    .bind(&key)
    .bind(&body.subtype_value)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(label) = same {
        return Err(ApiError::conflict(
            "duplicate_value",
            format!("the activity type \"{label}\" already shows these records: give each its own subtype_value"),
        )
        .with_field("subtype_value"));
    }
    let saved: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "WITH k AS (
            INSERT INTO crm.activity_kind
                   (key, label, icon, object_rel, subtype_field, subtype_value, date_field, end_field,
                    done_field, done_date_field, defaults, completion, sort_order, is_active, quick_create)
            VALUES ($1, btrim($2), $3, $4::regclass, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
            ON CONFLICT (key) DO UPDATE
               SET label = EXCLUDED.label, icon = EXCLUDED.icon, object_rel = EXCLUDED.object_rel,
                   subtype_field = EXCLUDED.subtype_field, subtype_value = EXCLUDED.subtype_value,
                   date_field = EXCLUDED.date_field, end_field = EXCLUDED.end_field,
                   done_field = EXCLUDED.done_field, done_date_field = EXCLUDED.done_date_field,
                   defaults = EXCLUDED.defaults, completion = EXCLUDED.completion,
                   sort_order = EXCLUDED.sort_order, is_active = EXCLUDED.is_active, quick_create = EXCLUDED.quick_create
            RETURNING *)
         SELECT {KIND_JSON} FROM k JOIN pg_class c ON c.oid = k.object_rel"
    )))
    .bind(&key)
    .bind(&body.label)
    .bind(&body.icon)
    .bind(obj.table())
    .bind(&body.subtype_field)
    .bind(&body.subtype_value)
    .bind(&body.date_field)
    .bind(&body.end_field)
    .bind(&body.done_field)
    .bind(&body.done_date_field)
    .bind(Value::Object(body.defaults))
    .bind(body.completion.map(Value::Object))
    .bind(body.sort_order)
    .bind(body.is_active)
    .bind(body.quick_create)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(saved))
}

/// `DELETE /api/activity-kinds/{key}` — убирает вид; записи объекта остаются.
pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(key): Path<String>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let deleted = sqlx::query("DELETE FROM crm.activity_kind WHERE key = $1").bind(&key).execute(&mut *tx).await?;
    if deleted.rows_affected() == 0 {
        return Err(ApiError::not_found(format!("activity type \"{key}\" not found")));
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
