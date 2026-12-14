//! Корзина: удалённые записи всех объектов одним списком.
//!
//! Пользователь видит в ней то, что вправе вернуть, то есть записи, которые ему
//! доступны и которые он мог бы удалить. Дочерние записи master-detail, ушедшие
//! вслед за главной, отдельно не показаны: они возвращаются вместе с ней.
//! Восстановление и окончательное удаление — в модуле [`crate::records`].

use axum::Json;
use axum::extract::{Query, State};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::AssertSqlSafe;

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::ApiError;
use crate::meta::{load_object, quote_ident};
use crate::records::page_bounds;
use crate::{AppState, begin_as};

#[derive(Deserialize)]
pub struct BinParams {
    limit: Option<i64>,
    offset: Option<i64>,
    /// `name`, `object`, `deleted_by` или `deleted_date`; с минусом впереди — по
    /// убыванию. По умолчанию `-deleted_date`: сначала удалённые последними.
    sort: Option<String>,
    /// Поиск по вхождению в Name без учёта регистра.
    q: Option<String>,
    /// Только записи этого объекта.
    object: Option<String>,
    /// `true` — только удалённые самим пользователем.
    #[serde(default)]
    mine: bool,
}

fn order_by(sort: &str) -> Result<String, ApiError> {
    let (name, direction) = match sort.strip_prefix('-') {
        Some(name) => (name, "DESC"),
        None => (sort, "ASC"),
    };
    let column = match name {
        "name" => "lower(r.name)",
        "object" => "lower(o.label)",
        "deleted_by" => "lower(u.name)",
        "deleted_date" => "r.deleted_date",
        _ => {
            return Err(ApiError::bad_request("unknown_field", format!("unknown sort field \"{name}\""))
                .with_field(name));
        }
    };
    Ok(format!("{column} {direction}, r.id"))
}

/// `GET /api/recycle-bin` → `{"records": [{id, object, name, deleted_by, deleted_date,
/// details}], "total", "limit", "offset"}`; `details` — сколько дочерних записей
/// удалено вместе с этой, на любую глубину.
pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(params): Query<BinParams>,
) -> Result<Json<Value>, ApiError> {
    let (limit, offset) = page_bounds(params.limit, params.offset)?;
    let order = order_by(params.sort.as_deref().filter(|s| !s.is_empty()).unwrap_or("-deleted_date"))?;
    let search = params.q.as_deref().map(str::trim).unwrap_or("");

    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let objects: Vec<String> = match params.object.as_deref().filter(|o| !o.is_empty()) {
        Some(object) => {
            let obj = load_object(&mut tx, object).await?;
            access.require(&obj.name, Action::Delete)?;
            vec![obj.name]
        }
        None => access.objects_allowing(Action::Delete).into_iter().map(str::to_string).collect(),
    };
    if objects.is_empty() {
        tx.commit().await?;
        return Ok(Json(json!({ "records": [], "total": 0, "limit": limit, "offset": offset })));
    }

    // $1 — поиск, $2 — кто удалил; условия в каждой части, чтобы работал индекс корзины.
    let parts: Vec<String> = objects
        .iter()
        .map(|object| {
            let table = format!("crm.{}", quote_ident(object));
            format!(
                "SELECT t.id::text AS id, '{}'::regclass AS rel, t.name,
                        t.last_modified_by_id AS deleted_by_id, t.last_modified_date AS deleted_date
                   FROM {table} t
                  WHERE t.is_deleted AND {} AND {}
                    AND ($1 = '' OR position(lower($1) in lower(t.name)) > 0)
                    AND ($2::text IS NULL OR t.last_modified_by_id = $2)
                    AND NOT EXISTS (SELECT 1 FROM crm.cascade_delete x WHERE x.record_id = t.id)",
                table.replace('\'', "''"),
                access.condition(object, Action::Read),
                access.condition(object, Action::Delete),
            )
        })
        .collect();
    let bin = parts.join(" UNION ALL ");
    let deleted_by = params.mine.then_some(user.id.as_str());

    let sql = format!(
        "SELECT jsonb_build_object(
                    'id', r.id, 'object', c.relname, 'name', r.name, 'deleted_date', r.deleted_date,
                    'deleted_by', jsonb_build_object('id', u.id, 'name', u.name),
                    'details', (WITH RECURSIVE d AS (
                                    SELECT x.record_id FROM crm.cascade_delete x WHERE x.master_id = r.id
                                    UNION
                                    SELECT x.record_id FROM crm.cascade_delete x JOIN d ON x.master_id = d.record_id)
                                SELECT count(*) FROM d))
           FROM ({bin}) r
           JOIN pg_class c ON c.oid = r.rel
           JOIN crm.object_type o ON o.rel = r.rel
           JOIN crm.app_user u ON u.id = r.deleted_by_id
          ORDER BY {order}
          LIMIT {limit} OFFSET {offset}"
    );
    let records: Vec<Value> = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(search)
        .bind(deleted_by)
        .fetch_all(&mut *tx)
        .await?;
    let total: i64 = sqlx::query_scalar(AssertSqlSafe(format!("SELECT count(*) FROM ({bin}) r")))
        .persistent(false)
        .bind(search)
        .bind(deleted_by)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(json!({ "records": records, "total": total, "limit": limit, "offset": offset })))
}
