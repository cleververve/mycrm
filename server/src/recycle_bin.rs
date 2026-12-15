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
use crate::values::{date_parts, is_record_id};
use crate::meta::{load_object, quote_ident};
use crate::records::page_bounds;
use crate::rules::{self, ClientTimeZone};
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
    /// Только записи этих объектов: имена через запятую.
    object: Option<String>,
    /// `true` — только удалённые самим пользователем.
    #[serde(default)]
    mine: bool,
    /// Только удалённые кем-то из этих пользователей: Id через запятую.
    deleted_by: Option<String>,
    /// Удалённые в этот день (`YYYY-MM-DD`, по поясу клиента) и позже.
    deleted_from: Option<String>,
    /// Удалённые в этот день (`YYYY-MM-DD`, по поясу клиента) и раньше.
    deleted_to: Option<String>,
}

/// Непустые значения параметра через запятую, без пробелов по краям и повторов.
fn split_list(text: Option<&str>) -> Vec<&str> {
    let mut values: Vec<&str> = Vec::new();
    for value in text.unwrap_or("").split(',').map(str::trim).filter(|v| !v.is_empty()) {
        if !values.contains(&value) {
            values.push(value);
        }
    }
    values
}

/// День `YYYY-MM-DD` из параметра `field`; пустой — границы нет.
fn day(text: Option<&str>, field: &str) -> Result<Option<String>, ApiError> {
    let Some(text) = text.map(str::trim).filter(|t| !t.is_empty()) else { return Ok(None) };
    let shaped = text.len() == 10 && text.as_bytes()[4] == b'-' && text.as_bytes()[7] == b'-';
    if !shaped || date_parts(text).is_none() {
        return Err(ApiError::bad_request("invalid_value", format!("{field} must be a date: YYYY-MM-DD"))
            .with_field(field));
    }
    Ok(Some(text.to_string()))
}

/// Параметр запроса: `$n::text`, значения — в `binds` по порядку.
fn bind(binds: &mut Vec<String>, value: String) -> String {
    binds.push(value);
    format!("${}::text", binds.len())
}

/// Удалённые записи `objects`, которые пользователь вправе вернуть: по части `UNION ALL`
/// на объект, у каждой — условия доступа и `filters` (условия в каждой части, рядом с
/// `is_deleted`, — так работает индекс корзины). Дочерние записи, ушедшие вслед за главной,
/// не входят. Колонки: `id`, `rel`, `name`, `deleted_by_id`, `deleted_date`.
fn bin_sql(access: &Access, objects: &[String], filters: &[String]) -> String {
    let filters: String = filters.iter().map(|f| format!("\n                    AND {f}")).collect();
    objects
        .iter()
        .map(|object| {
            let table = format!("crm.{}", quote_ident(object));
            format!(
                "SELECT t.id::text AS id, '{}'::regclass AS rel, t.name,
                        t.last_modified_by_id AS deleted_by_id, t.last_modified_date AS deleted_date
                   FROM {table} t
                  WHERE t.is_deleted AND {} AND {}{filters}
                    AND NOT EXISTS (SELECT 1 FROM crm.cascade_delete x WHERE x.record_id = t.id)",
                table.replace('\'', "''"),
                access.condition(object, Action::Read),
                access.condition(object, Action::Delete),
            )
        })
        .collect::<Vec<_>>()
        .join(" UNION ALL ")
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
/// удалено вместе с этой, на любую глубину. Отбор — `docs/recycle-bin-filters.md`.
pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Query(params): Query<BinParams>,
) -> Result<Json<Value>, ApiError> {
    let (limit, offset) = page_bounds(params.limit, params.offset)?;
    let order = order_by(params.sort.as_deref().filter(|s| !s.is_empty()).unwrap_or("-deleted_date"))?;
    let search = params.q.as_deref().map(str::trim).unwrap_or("");
    let deleted_by = split_list(params.deleted_by.as_deref());
    if let Some(bad) = deleted_by.iter().find(|id| !is_record_id(id)) {
        // Значение из запроса не повторяется целиком: длина сообщения не зависит от него.
        let shown: String = bad.chars().take(40).collect();
        let ellipsis = if shown.len() < bad.len() { "…" } else { "" };
        return Err(ApiError::bad_request("invalid_value", format!("deleted_by: \"{shown}{ellipsis}\" is not a user id"))
            .with_field("deleted_by"));
    }
    let from = day(params.deleted_from.as_deref(), "deleted_from")?;
    let to = day(params.deleted_to.as_deref(), "deleted_to")?;

    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let wanted = split_list(params.object.as_deref());
    let objects: Vec<String> = if wanted.is_empty() {
        access.objects_allowing(Action::Delete).into_iter().map(str::to_string).collect()
    } else {
        let mut objects = Vec::new();
        for object in wanted {
            let obj = load_object(&mut tx, object).await?;
            access.require(&obj.name, Action::Delete)?;
            if !objects.contains(&obj.name) {
                objects.push(obj.name);
            }
        }
        objects
    };
    if objects.is_empty() {
        tx.commit().await?;
        return Ok(Json(json!({ "records": [], "total": 0, "limit": limit, "offset": offset })));
    }

    // Значения — параметрами; кто и когда удалил — last_modified_by_id и last_modified_date.
    let mut binds = Vec::new();
    let mut filters = Vec::new();
    if !search.is_empty() {
        filters.push(format!("position(lower({}) in lower(t.name)) > 0", bind(&mut binds, search.to_string())));
    }
    if params.mine {
        filters.push(format!("t.last_modified_by_id = {}", bind(&mut binds, user.id.clone())));
    }
    if !deleted_by.is_empty() {
        let ids = bind(&mut binds, deleted_by.join(","));
        filters.push(format!("t.last_modified_by_id = ANY (string_to_array({ids}, ','))"));
    }
    if from.is_some() || to.is_some() {
        // Границы дня — моменты в поясе клиента: сравнение идёт с самой колонкой.
        let zone = bind(&mut binds, rules::known_zone(&mut tx, &zone).await?.to_string());
        if let Some(from) = from {
            let from = bind(&mut binds, from);
            filters.push(format!("t.last_modified_date >= ({from}::date::timestamp AT TIME ZONE {zone})"));
        }
        if let Some(to) = to {
            let to = bind(&mut binds, to);
            filters.push(format!("t.last_modified_date < (({to}::date + 1)::timestamp AT TIME ZONE {zone})"));
        }
    }
    let bin = bin_sql(&access, &objects, &filters);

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
    let mut query = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false);
    for value in &binds {
        query = query.bind(value);
    }
    let records: Vec<Value> = query.fetch_all(&mut *tx).await?;
    let mut query = sqlx::query_scalar(AssertSqlSafe(format!("SELECT count(*) FROM ({bin}) r"))).persistent(false);
    for value in &binds {
        query = query.bind(value);
    }
    let total: i64 = query.fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "records": records, "total": total, "limit": limit, "offset": offset })))
}

/// `GET /api/recycle-bin/deleted-by` → `{"users": [{id, name}]}`: кто удалил записи,
/// которые пользователь видит в корзине (без отбора), по имени без учёта регистра.
pub async fn deleted_by(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let objects: Vec<String> =
        access.objects_allowing(Action::Delete).into_iter().map(str::to_string).collect();
    if objects.is_empty() {
        tx.commit().await?;
        return Ok(Json(json!({ "users": [] })));
    }
    let bin = bin_sql(&access, &objects, &[]);
    let users: Value = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name) ORDER BY lower(u.name), u.id),
                         '[]')
           FROM crm.app_user u
          WHERE u.id IN (SELECT r.deleted_by_id FROM ({bin}) r)"
    )))
    .persistent(false)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "users": users })))
}
