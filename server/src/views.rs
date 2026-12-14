//! Сохранённые представления списков: личные и общие.
//!
//! Личное видит и меняет только владелец. Общие видят все, а создаёт, меняет и
//! удаляет их администратор. Чужое личное представление для всех остальных,
//! включая администратора, не существует. Кто не читает записи объекта, тому
//! недоступны и его представления.

use std::collections::HashSet;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::filter::Filter;
use crate::meta::{ObjectMeta, load_object};
use crate::source::Source;
use crate::{AppState, begin_as};

const VIEW_JSON: &str = "jsonb_build_object(
    'id', v.id, 'label', v.label, 'shared', v.owner_id IS NULL, 'default', v.is_default,
    'editable', v.owner_id IS NOT NULL OR $1,
    'filter', v.filter, 'sort', v.sort, 'columns', v.columns, 'filter_mode', v.filter_mode)";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ViewBody {
    label: String,
    /// Общее представление: его видят все пользователи.
    #[serde(default)]
    shared: bool,
    /// С него открывается список объекта; только для общего.
    #[serde(default)]
    default: bool,
    /// Условия отбора, см. [`crate::filter`]; без них — все записи.
    filter: Option<Value>,
    /// Как параметр `sort` списка записей; по умолчанию `name`.
    sort: Option<String>,
    /// Поля в порядке показа, в том числе связанных записей; без них — стандартный набор колонок.
    columns: Option<Vec<String>>,
    /// Как фильтруют список: `row` — строка под заголовками (по умолчанию), `panel` — панель.
    filter_mode: Option<String>,
}

/// Проверенное определение представления, готовое к записи в базу.
struct Definition {
    label: String,
    filter: Value,
    sort: String,
    columns: Option<Vec<String>>,
    filter_mode: String,
}

impl ViewBody {
    async fn check(
        &self,
        conn: &mut PgConnection,
        access: &Access,
        obj: &ObjectMeta,
    ) -> Result<Definition, ApiError> {
        let label = self.label.trim().to_string();
        if !(1..=80).contains(&label.chars().count()) {
            return Err(ApiError::bad_request(
                "validation_failed",
                "the name must have 1 to 80 characters",
            )
            .with_field("label"));
        }
        if self.default && !self.shared {
            return Err(ApiError::bad_request(
                "validation_failed",
                "only a shared view can be the default one",
            )
            .with_field("default"));
        }
        let filter = self.filter.clone().unwrap_or_else(|| json!({ "conditions": [] }));
        // Негодное условие обнаружится сейчас, а не при каждом открытии списка.
        let conditions = Filter::from_json(filter.clone())?;
        let mut source = Source::new(obj);
        for field in conditions.fields() {
            source.connect(conn, access, field).await?;
        }
        conditions.to_sql(&source, "UTC", &mut Vec::new())?;
        let sort = self.sort.clone().unwrap_or_else(|| "name".to_string());
        source.order_by(conn, access, &sort).await?;
        if let Some(columns) = &self.columns {
            if columns.is_empty() {
                return Err(ApiError::bad_request("validation_failed", "choose at least one column")
                    .with_field("columns"));
            }
            let mut seen = HashSet::new();
            for column in columns {
                source.connect(conn, access, column).await?;
                if source.column(column).is_none() {
                    return Err(ApiError::bad_request(
                        "unknown_field",
                        format!("unknown column \"{column}\""),
                    )
                    .with_field(column));
                }
                if !seen.insert(column) {
                    return Err(ApiError::bad_request(
                        "validation_failed",
                        format!("column \"{column}\" is listed twice"),
                    )
                    .with_field(column));
                }
            }
        }
        let filter_mode = self.filter_mode.clone().unwrap_or_else(|| "row".to_string());
        if !matches!(filter_mode.as_str(), "row" | "panel") {
            return Err(ApiError::bad_request(
                "invalid_filter_mode",
                format!("unknown filter mode \"{filter_mode}\": use \"row\" or \"panel\""),
            )
            .with_field("filter_mode"));
        }
        Ok(Definition { label, filter, sort, columns: self.columns.clone(), filter_mode })
    }
}

fn view_not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("list view \"{id}\" not found"))
}

/// Занятое имя — понятной фразой, остальные ошибки базы — общим порядком.
fn save_error(err: sqlx::Error, label: &str) -> ApiError {
    let constraint = err.as_database_error().and_then(|e| e.constraint());
    if constraint == Some("list_view_label_key") {
        return ApiError::conflict(
            "duplicate_value",
            format!("a list view named \"{label}\" already exists"),
        )
        .with_field("label");
    }
    err.into()
}

/// Прежнее представление по умолчанию уступает место новому.
async fn clear_default(conn: &mut PgConnection, obj: &ObjectMeta) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE crm.list_view SET is_default = false WHERE object_rel = $1::regclass AND is_default",
    )
    .bind(obj.table())
    .execute(conn)
    .await?;
    Ok(())
}

/// Находит представление, которое пользователь видит, и проверяет, что он вправе
/// его менять.
async fn require_editable(
    conn: &mut PgConnection,
    user: &CurrentUser,
    obj: &ObjectMeta,
    id: &str,
) -> Result<(), ApiError> {
    let shared: Option<bool> = sqlx::query_scalar(
        "SELECT owner_id IS NULL FROM crm.list_view
          WHERE id::text = $1 AND object_rel = $2::regclass AND (owner_id IS NULL OR owner_id = $3)
            FOR UPDATE",
    )
    .bind(id)
    .bind(obj.table())
    .bind(&user.id)
    .fetch_optional(conn)
    .await?;
    if shared.ok_or_else(|| view_not_found(id))? {
        user.require_admin()?;
    }
    Ok(())
}

/// Общие представления объекта и личные того, кто спрашивает.
pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    Access::load(&mut tx, &user).await?.require(&obj.name, Action::Read)?;
    let views: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT coalesce(jsonb_agg({VIEW_JSON}
                         ORDER BY v.owner_id IS NOT NULL, lower(v.label), v.id), '[]'::jsonb)
           FROM crm.list_view v
          WHERE v.object_rel = $2::regclass AND (v.owner_id IS NULL OR v.owner_id = $3)"
    )))
    .bind(user.is_admin)
    .bind(obj.table())
    .bind(&user.id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "views": views })))
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<ViewBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Read)?;
    if body.shared {
        user.require_admin()?;
    }
    let view = body.check(&mut tx, &access, &obj).await?;
    if body.default {
        clear_default(&mut tx, &obj).await?;
    }
    let created: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "INSERT INTO crm.list_view AS v (object_rel, owner_id, is_default, label, filter, sort, columns, filter_mode)
         VALUES ($2::regclass, $3, $4, $5, $6, $7, $8, $9)
         RETURNING {VIEW_JSON}"
    )))
    .bind(user.is_admin)
    .bind(obj.table())
    .bind((!body.shared).then_some(&user.id))
    .bind(body.default)
    .bind(&view.label)
    .bind(&view.filter)
    .bind(&view.sort)
    .bind(&view.columns)
    .bind(&view.filter_mode)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| save_error(e, &view.label))?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// Заменяет представление целиком. Администратор так же делает личное общим и
/// обратно: переставшее быть общим становится его личным.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
    ApiJson(body): ApiJson<ViewBody>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Read)?;
    require_editable(&mut tx, &user, &obj, &id).await?;
    if body.shared {
        user.require_admin()?;
    }
    let view = body.check(&mut tx, &access, &obj).await?;
    if body.default {
        clear_default(&mut tx, &obj).await?;
    }
    let updated: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "UPDATE crm.list_view AS v
            SET owner_id = $3, is_default = $4, label = $5, filter = $6, sort = $7, columns = $8, filter_mode = $9
          WHERE v.id::text = $2
         RETURNING {VIEW_JSON}"
    )))
    .bind(user.is_admin)
    .bind(&id)
    .bind((!body.shared).then_some(&user.id))
    .bind(body.default)
    .bind(&view.label)
    .bind(&view.filter)
    .bind(&view.sort)
    .bind(&view.columns)
    .bind(&view.filter_mode)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| save_error(e, &view.label))?;
    tx.commit().await?;
    Ok(Json(updated))
}

pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    Access::load(&mut tx, &user).await?.require(&obj.name, Action::Read)?;
    require_editable(&mut tx, &user, &obj, &id).await?;
    sqlx::query("DELETE FROM crm.list_view WHERE id::text = $1").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
