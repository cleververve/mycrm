//! Записи объектов: чтение, создание, изменение, корзина.
//!
//! Типы значений приводит сама база: тело запроса целиком передаётся как JSON,
//! а `jsonb_populate_record` раскладывает его по колонкам представления.
//! Сервер проверяет, что каждое поле существует и доступно для записи, а
//! пользователю доступны и сама запись, и те, на которые она ссылается.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action, ROLE_OBJECT, USER_OBJECT};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::filter::Filter;
use crate::meta::{FieldMeta, ObjectMeta, load_object, quote_ident};
use crate::rules::{self, ClientTimeZone};
use crate::source::Source;
use crate::triggers::{Event, Run, Timing};
use crate::{AppState, begin_as};

const DEFAULT_LIMIT: i64 = 50;
const MAX_LIMIT: i64 = 500;

/// Колонки из тела запроса, проверенные по реестру полей.
fn writable_columns(obj: &ObjectMeta, body: &Value) -> Result<Vec<String>, ApiError> {
    let map = body
        .as_object()
        .ok_or_else(|| ApiError::bad_request("invalid_body", "request body must be a JSON object"))?;
    let mut columns = Vec::with_capacity(map.len());
    for key in map.keys() {
        let field = obj.field(key).ok_or_else(|| {
            ApiError::bad_request("unknown_field", format!("unknown field \"{key}\"")).with_field(key)
        })?;
        if field.read_only {
            return Err(ApiError::bad_request(
                "read_only_field",
                format!("field \"{key}\" is read-only"),
            )
            .with_field(key));
        }
        columns.push(quote_ident(&field.name));
    }
    Ok(columns)
}

fn record_not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("record \"{id}\" not found"))
}

/// Запись не из корзины вместе с ключом `_access`: `{"read", "edit", "delete"}` —
/// что с ней может делать пользователь. Отбор по праву чтения — дело вызывающего.
async fn fetch_record(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT to_jsonb(t) || jsonb_build_object('_access', jsonb_build_object(
                    'read', {}, 'edit', {}, 'delete', {}))
           FROM {} t WHERE t.id = $1",
        access.condition(&obj.name, Action::Read),
        access.condition(&obj.name, Action::Edit),
        access.condition(&obj.name, Action::Delete),
        obj.view()
    );
    Ok(sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(id)
        .fetch_optional(conn)
        .await?)
}

/// Запись после операции. Её может уже не быть, если её удалил after-триггер.
async fn saved_record(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
) -> Result<Value, ApiError> {
    fetch_record(conn, access, obj, id).await?.ok_or_else(|| {
        ApiError::bad_request("trigger_failed", "a trigger deleted this record while it was being saved")
    })
}

/// Проверяет, что пользователь вправе изменить или удалить запись, и блокирует её
/// до конца транзакции. Записи, которой он не видит, для него нет; `deleted` —
/// где она должна лежать: в корзине или нет.
pub async fn require_record(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
    action: Action,
    deleted: bool,
) -> Result<(), ApiError> {
    access.require(&obj.name, action)?;
    let sql = format!(
        "SELECT {} FROM {} t WHERE t.id = $1 AND t.is_deleted = $2 AND {} FOR NO KEY UPDATE OF t",
        access.condition(&obj.name, action),
        obj.table(),
        access.condition(&obj.name, Action::Read)
    );
    let allowed: Option<bool> = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(id)
        .bind(deleted)
        .fetch_optional(conn)
        .await?;
    match allowed {
        Some(true) => Ok(()),
        Some(false) => Err(ApiError::forbidden("you can view this record but not change it")),
        None => Err(record_not_found(id)),
    }
}

/// Проверяет, что запись `id`, на которую ссылается поле `field`, есть и
/// доступна: для lookup — видна, для master-detail (`Action::Edit`) — её можно
/// менять. Невидимая и несуществующая запись дают один и тот же ответ.
pub async fn check_reference(
    conn: &mut PgConnection,
    access: &Access,
    object: &str,
    id: &str,
    action: Action,
    field: &str,
) -> Result<(), ApiError> {
    let sql = format!(
        "SELECT {} FROM crm.{} t WHERE t.id = $1 AND NOT t.is_deleted AND {}",
        access.condition(object, action),
        quote_ident(object),
        access.condition(object, Action::Read)
    );
    let allowed: Option<bool> = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(id)
        .fetch_optional(conn)
        .await?;
    match allowed {
        Some(true) => Ok(()),
        Some(false) => {
            Err(ApiError::forbidden("you can view the master record but not change it").with_field(field))
        }
        None => Err(ApiError::bad_request("invalid_reference", format!("record \"{id}\" not found"))
            .with_field(field)),
    }
}

/// Проверяет ссылки из тела запроса; `current` — запись до правки: ссылку,
/// которая не меняется, можно оставить и без доступа к записи за ней.
async fn check_references(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    body: &Value,
    current: Option<&Value>,
) -> Result<(), ApiError> {
    for field in &obj.fields {
        let (Some(object), Some(value)) = (&field.references, body.get(&field.name)) else {
            continue;
        };
        if value.is_null() || current.and_then(|c| c.get(&field.name)) == Some(value) {
            continue;
        }
        let id = value.as_str().ok_or_else(|| {
            ApiError::bad_request("invalid_value", format!("field \"{}\" must be a record id", field.name))
                .with_field(&field.name)
        })?;
        let action = if field.field_type == "masterdetail" { Action::Edit } else { Action::Read };
        check_reference(conn, access, object, id, action, &field.name).await?;
    }
    Ok(())
}

/// Запись не из корзины, как её видят триггеры: без `_access` и без проверки прав.
pub async fn raw_record(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!("SELECT to_jsonb(t) FROM {} t WHERE t.id = $1", obj.view());
    Ok(sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(id).fetch_optional(conn).await?)
}

/// Приводит значения, поставленные триггером, к типам полей — к тому виду, в
/// котором их вернёт база.
pub async fn typed(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    values: &Value,
) -> Result<Map<String, Value>, ApiError> {
    let Some(map) = values.as_object() else { return Ok(Map::new()) };
    for (name, value) in map {
        let list = obj.field(name).is_some_and(|f| f.field_type == "multipicklist");
        // База молча записала бы в текстовое поле JSON.
        let fits = value.is_null() || if list { value.is_array() } else { !value.is_array() && !value.is_object() };
        if !fits {
            let expected = if list { "a list of values" } else { "a single value" };
            return Err(ApiError::bad_request("invalid_value", format!("field \"{name}\" needs {expected}"))
                .with_field(name));
        }
    }
    let sql = format!("SELECT to_jsonb(jsonb_populate_record(NULL::{}, $1))", obj.view());
    let mut row: Value =
        sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(values).fetch_one(conn).await?;
    Ok(map.keys().map(|name| (name.clone(), row[name.as_str()].take())).collect())
}

/// Будущая запись для before-триггеров вставки: значения из запроса, остальное —
/// по умолчанию. Чего до вставки ещё нет (Id, номер, даты), пусто.
async fn upcoming_record(conn: &mut PgConnection, obj: &ObjectMeta, body: &Value) -> Result<Value, ApiError> {
    let defaults: Vec<(String, String)> = sqlx::query_as(
        "SELECT a.attname::text, pg_get_expr(d.adbin, d.adrelid)
           FROM pg_attrdef d JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
          WHERE d.adrelid = $1::regclass",
    )
    .bind(obj.table())
    .fetch_all(&mut *conn)
    .await?;
    let mut sql = String::from("SELECT to_jsonb(r) FROM jsonb_populate_record(NULL::");
    sql.push_str(&obj.view());
    sql.push_str(", jsonb_build_object(");
    let given: Vec<String> = defaults
        .iter()
        .filter(|(name, _)| obj.field(name).is_some_and(|f| !f.read_only) && body.get(name).is_none())
        .map(|(name, default)| format!("'{}', {default}", name.replace('\'', "''")))
        .collect();
    sql.push_str(&given.join(", "));
    sql.push_str(") || $1) r");
    Ok(sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(body).fetch_one(conn).await?)
}

/// Поля, которые before-триггеры изменили в записи.
fn changed_fields(obj: &ObjectMeta, before: &Value, after: &Value) -> Map<String, Value> {
    obj.fields
        .iter()
        .filter(|f| before.get(&f.name) != after.get(&f.name))
        .map(|f| (f.name.clone(), after[&f.name].clone()))
        .collect()
}

/// Добавляет к телу запроса то, что поставили триггеры. Ссылки проверяются: они
/// должны вести на существующие записи.
async fn add_changes(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    body: &Value,
    changes: Map<String, Value>,
) -> Result<Value, ApiError> {
    let changes = Value::Object(changes);
    let system = run.system_access(conn).await?;
    check_references(conn, &system, obj, &changes, None).await?;
    let mut body = body.clone();
    if let (Some(body), Value::Object(changes)) = (body.as_object_mut(), changes) {
        body.extend(changes);
    }
    Ok(body)
}

// ---------------------------------------------------------------------------
// Дубль своего ключа (External ID, docs/import-by-key.md). Уникальность ключа
// держит индекс базы; его нарушение прерывает транзакцию, а чтобы назвать поле и
// сказать, не в корзине ли запись с этим ключом, нужен ещё запрос. Поэтому
// INSERT/UPDATE объекта с ключами идёт в своей точке сохранения.
// ---------------------------------------------------------------------------

/// Ставит точку сохранения перед записью, если у объекта есть ключи.
async fn begin_keyed_write(conn: &mut PgConnection, obj: &ObjectMeta) -> Result<bool, ApiError> {
    let keyed = obj.external_ids().next().is_some();
    if keyed {
        sqlx::query("SAVEPOINT external_id_write").execute(conn).await?;
    }
    Ok(keyed)
}

/// Итог INSERT/UPDATE: нарушение индекса ключа — 409 `duplicate_value` с полем-ключом.
/// `body` — записанные значения, `id` — запись, которую меняли.
async fn end_keyed_write<T>(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    keyed: bool,
    written: Result<T, sqlx::Error>,
    body: &Value,
    id: Option<&str>,
) -> Result<T, ApiError> {
    if !keyed {
        return Ok(written?);
    }
    let error = match written {
        Ok(value) => {
            sqlx::query("RELEASE SAVEPOINT external_id_write").execute(conn).await?;
            return Ok(value);
        }
        Err(error) => error,
    };
    let index = match &error {
        sqlx::Error::Database(db) if db.code().as_deref() == Some("23505") => db.constraint().map(str::to_string),
        _ => None,
    };
    let Some(index) = index else { return Err(error.into()) };
    sqlx::query("ROLLBACK TO SAVEPOINT external_id_write").execute(&mut *conn).await?;
    sqlx::query("RELEASE SAVEPOINT external_id_write").execute(&mut *conn).await?;
    // Колонку называет сам индекс (crm.external_id_index), а не его имя: после
    // pg_dump/restore имена и номера колонок расходятся.
    let column: Option<String> = sqlx::query_scalar(
        "SELECT f.column_name FROM crm.field f
           JOIN pg_class t ON t.oid = f.object_rel
           JOIN pg_class ic ON ic.relnamespace = t.relnamespace AND ic.relname = $2
          WHERE f.object_rel = $1::regclass AND f.is_external_id
            AND crm.external_id_index(f.object_rel, f.column_name) = ic.oid",
    )
    .bind(obj.table())
    .bind(&index)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(field) = column.as_deref().and_then(|c| obj.field(c)) else { return Err(error.into()) };
    Err(duplicate_key(conn, obj, field, body, id).await?)
}

/// Равенство значений ключа так, как его видит уникальный индекс: текст — без учёта
/// регистра и пробелов по краям, целое — как есть. Совпадает с выражением индекса и
/// проверки дублей в crm.set_field_external_id (migrations/0027_external_id.sql).
pub fn key_equals(field_type: &str, left: &str, right: &str) -> String {
    if field_type == "text" {
        format!("lower(btrim({left})) = lower(btrim({right}))")
    } else {
        format!("{left} = {right}")
    }
}

/// Ошибка «ключ уже занят»: значение, которое пытались записать, и где лежит запись
/// с этим ключом.
async fn duplicate_key(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    field: &FieldMeta,
    body: &Value,
    id: Option<&str>,
) -> Result<ApiError, ApiError> {
    let column = quote_ident(&field.name);
    let matches = key_equals(&field.field_type, &format!("o.{column}"), &format!("r.{column}"));
    let sql = format!(
        "SELECT r.{column}::text, o.is_deleted
           FROM jsonb_populate_record(NULL::{view}, $1) r
           LEFT JOIN {table} o ON {matches} AND o.id IS DISTINCT FROM $2
          LIMIT 1",
        view = obj.view(),
        table = obj.table(),
    );
    let found: Option<(Option<String>, Option<bool>)> = sqlx::query_as(AssertSqlSafe(sql))
        .persistent(false)
        .bind(body)
        .bind(id)
        .fetch_optional(conn)
        .await?;
    let (value, deleted) = found.unwrap_or_default();
    let mut message = format!("another record already has this {}", field.label);
    if let Some(value) = value {
        message.push_str(&format!(": \"{value}\""));
    }
    if deleted == Some(true) {
        message.push_str(" (it is in the Recycle Bin)");
    }
    Ok(ApiError::conflict("duplicate_value", message).with_field(&field.name))
}

// ---------------------------------------------------------------------------
// Операции над записями. Здесь вызываются пользовательские триггеры.
// ---------------------------------------------------------------------------

pub async fn insert_record(
    conn: &mut PgConnection,
    run: &mut Run,
    access: &Access,
    obj: &ObjectMeta,
    body: &Value,
) -> Result<Value, ApiError> {
    access.require(&obj.name, Action::Create)?;
    writable_columns(obj, body)?;
    check_references(conn, access, obj, body, None).await?;

    let mut body = body.clone();
    if run.has(conn, obj, Timing::Before, Event::Insert).await? {
        let record = upcoming_record(conn, obj, &body).await?;
        let result = run.fire(conn, obj, Timing::Before, Event::Insert, record.clone(), None).await?;
        body = add_changes(conn, run, obj, &body, changed_fields(obj, &record, &result)).await?;
    }

    let columns = writable_columns(obj, &body)?;
    let view = obj.view();
    let sql = if columns.is_empty() {
        format!("INSERT INTO {view} AS t DEFAULT VALUES RETURNING t.id::text")
    } else {
        let list = columns.join(", ");
        format!(
            "INSERT INTO {view} AS t ({list})
             SELECT {list} FROM jsonb_populate_record(NULL::{view}, $1)
             RETURNING t.id::text"
        )
    };
    let mut query = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false);
    if !columns.is_empty() {
        query = query.bind(&body);
    }
    let keyed = begin_keyed_write(conn, obj).await?;
    let written = query.fetch_one(&mut *conn).await;
    let id: String = end_keyed_write(conn, obj, keyed, written, &body, None).await?;
    rules::check(conn, run, obj, &id, None).await?;

    if run.has(conn, obj, Timing::After, Event::Insert).await? {
        let record = raw_record(conn, obj, &id).await?.ok_or_else(|| record_not_found(&id))?;
        run.fire(conn, obj, Timing::After, Event::Insert, record, None).await?;
    }
    saved_record(conn, access, obj, &id).await
}

pub async fn update_record(
    conn: &mut PgConnection,
    run: &mut Run,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    require_record(conn, access, obj, id, Action::Edit, false).await?;
    if writable_columns(obj, body)?.is_empty() {
        return Err(ApiError::bad_request("invalid_body", "no fields to update"));
    }
    let current = raw_record(conn, obj, id).await?.ok_or_else(|| record_not_found(id))?;
    check_references(conn, access, obj, body, Some(&current)).await?;
    save_update(conn, run, obj, id, body, current, false).await?;
    saved_record(conn, access, obj, id).await
}

/// Отмечает лид конвертированным. Поля конвертации закрыты для записи, поэтому
/// это отдельная операция; триггеры лида на неё срабатывают, как на любую правку.
pub async fn mark_converted(
    conn: &mut PgConnection,
    run: &mut Run,
    lead: &ObjectMeta,
    id: &str,
    values: &Value,
) -> Result<(), ApiError> {
    let current = raw_record(conn, lead, id).await?.ok_or_else(|| record_not_found(id))?;
    save_update(conn, run, lead, id, values, current, true).await
}

/// Триггеры и сама запись изменений; всё, что касается прав, уже проверено.
async fn save_update(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    id: &str,
    body: &Value,
    current: Value,
    conversion: bool,
) -> Result<(), ApiError> {
    let view = obj.view();
    let mut body = body.clone();
    if run.has(conn, obj, Timing::Before, Event::Update).await? {
        let sql = format!(
            "SELECT to_jsonb(r) FROM {view} t, LATERAL jsonb_populate_record(t, $1) r WHERE t.id = $2"
        );
        let record: Value = sqlx::query_scalar(AssertSqlSafe(sql))
            .persistent(false)
            .bind(&body)
            .bind(id)
            .fetch_one(&mut *conn)
            .await?;
        let result =
            run.fire(conn, obj, Timing::Before, Event::Update, record.clone(), Some(&current)).await?;
        body = add_changes(conn, run, obj, &body, changed_fields(obj, &record, &result)).await?;
    }

    // Отметку лида конвертированным правила не проверяют, как и в Salesforce.
    let old = if conversion { None } else { rules::snapshot(conn, run, obj, id).await? };
    let names = body.as_object().into_iter().flat_map(|m| m.keys());
    let list = names.map(|name| quote_ident(name)).collect::<Vec<_>>().join(", ");
    let sql = format!(
        "UPDATE {view} AS t
            SET ({list}) = (SELECT {list} FROM jsonb_populate_record(NULL::{view}, $1))
          WHERE t.id = $2"
    );
    if conversion {
        sqlx::query("SELECT set_config('crm.lead_conversion', 'on', true)").execute(&mut *conn).await?;
    }
    let keyed = begin_keyed_write(conn, obj).await?;
    let written = sqlx::query(AssertSqlSafe(sql)).persistent(false).bind(&body).bind(id).execute(&mut *conn).await;
    end_keyed_write(conn, obj, keyed, written, &body, Some(id)).await?;
    if conversion {
        sqlx::query("SELECT set_config('crm.lead_conversion', 'off', true)").execute(&mut *conn).await?;
    }
    if let Some(old) = &old {
        rules::check(conn, run, obj, id, Some(old)).await?;
    }

    if run.has(conn, obj, Timing::After, Event::Update).await? {
        let record = raw_record(conn, obj, id).await?.ok_or_else(|| record_not_found(id))?;
        run.fire(conn, obj, Timing::After, Event::Update, record, Some(&current)).await?;
    }
    Ok(())
}

/// Переносит запись в корзину. Дочерние записи master-detail уходят вместе с ней;
/// их триггеры при этом не вызываются.
pub async fn delete_record(
    conn: &mut PgConnection,
    run: &mut Run,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
) -> Result<(), ApiError> {
    require_record(conn, access, obj, id, Action::Delete, false).await?;
    check_role_unused(conn, obj, id).await?;
    let record = raw_record(conn, obj, id).await?.ok_or_else(|| record_not_found(id))?;
    run.fire(conn, obj, Timing::Before, Event::Delete, record.clone(), None).await?;
    sqlx::query("SELECT crm.delete_record($1)").bind(id).execute(&mut *conn).await?;
    run.fire(conn, obj, Timing::After, Event::Delete, record, None).await?;
    Ok(())
}

/// Возвращает запись из корзины.
pub async fn undelete_record(
    conn: &mut PgConnection,
    run: &mut Run,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
) -> Result<Value, ApiError> {
    require_record(conn, access, obj, id, Action::Delete, true).await?;
    check_masters_alive(conn, access, obj, id).await?;
    sqlx::query("SELECT crm.undelete_record($1)").bind(id).execute(&mut *conn).await.map_err(|e| {
        let mut error = ApiError::from(e);
        if error.code == "duplicate_value" {
            error.message = "another record now has the same values, and they must be unique".to_string();
        }
        error
    })?;
    let record = raw_record(conn, obj, id).await?.ok_or_else(|| record_not_found(id))?;
    run.fire(conn, obj, Timing::After, Event::Undelete, record, None).await?;
    saved_record(conn, access, obj, id).await
}

/// Дочерняя запись не возвращается, пока её главная в корзине. База это тоже
/// проверяет, но называет записи по Id.
async fn check_masters_alive(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
) -> Result<(), ApiError> {
    for field in obj.fields.iter().filter(|f| f.field_type == "masterdetail") {
        let Some(master) = &field.references else { continue };
        let sql = format!(
            "SELECT m.name FROM {} t JOIN crm.{} m ON m.id = t.{} WHERE t.id = $1 AND m.is_deleted",
            obj.table(),
            quote_ident(master),
            quote_ident(&field.name)
        );
        let name: Option<String> =
            sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(id).fetch_optional(&mut *conn).await?;
        if let Some(name) = name {
            return Err(ApiError::conflict(
                "master_in_recycle_bin",
                format!("{} \"{name}\" is in the recycle bin; restore it first", access.label(master)),
            ));
        }
    }
    Ok(())
}

/// Удаляет запись из корзины окончательно, вместе с её дочерними master-detail.
/// Ссылки lookup на неё очищаются, а обязательную очистить нельзя.
async fn purge_record(conn: &mut PgConnection, id: &str) -> Result<(), ApiError> {
    sqlx::query("SELECT crm.purge_record($1)").bind(id).execute(conn).await.map_err(|e| {
        let error = ApiError::from(e);
        match error.code.as_ref() {
            // Ссылку не дал очистить NOT NULL либо её держит внешний ключ: поля
            // автора записи и владельца, которых нет среди связей lookup.
            "required_field" | "record_in_use" => ApiError::conflict(
                "record_in_use",
                "other records refer to this one and cannot do without it, so it can only stay in the recycle bin",
            ),
            _ => error,
        }
    })?;
    Ok(())
}

/// Отбор записей объекта: права на чтение, поиск и фильтры, а с ними порядок и
/// поля связанных записей.
pub struct Selection<'a> {
    access: &'a Access,
    source: Source<'a>,
    matches: String,
    binds: Vec<String>,
    order: String,
    /// Что попадает в ответ: выражение с JSON записи.
    output: String,
}

impl<'a> Selection<'a> {
    pub fn new(obj: &'a ObjectMeta, access: &'a Access) -> Self {
        Selection {
            access,
            source: Source::new(obj),
            matches: access.condition(&obj.name, Action::Read),
            binds: Vec::new(),
            order: String::new(),
            output: "to_jsonb(t)".to_string(),
        }
    }

    /// Поиск по вхождению в Name без учёта регистра.
    fn search(mut self, text: &str) -> Self {
        if !text.is_empty() {
            self.binds.push(text.to_string());
            self.matches.push_str(&format!(" AND position(lower(${}) in lower(t.name)) > 0", self.binds.len()));
        }
        self
    }

    pub async fn filter(
        mut self,
        conn: &mut PgConnection,
        filter: &Filter,
        time_zone: &str,
    ) -> Result<Self, ApiError> {
        for field in filter.fields() {
            self.source.connect(conn, self.access, field).await?;
        }
        let condition = filter.to_sql(&self.source, time_zone, &mut self.binds)?;
        self.matches.push_str(" AND ");
        self.matches.push_str(&condition);
        Ok(self)
    }

    /// Порядок записей: имя поля, с минусом впереди — по убыванию. Одинаковые по
    /// этому полю идут по Id, чтобы страницы не пересекались.
    pub async fn sort(mut self, conn: &mut PgConnection, sort: &str) -> Result<Self, ApiError> {
        self.order = self.source.order_by(conn, self.access, sort).await? + ", ";
        Ok(self)
    }

    /// Добавляет к каждой записи поля связанных: ключ `account_id.industry`.
    async fn include(mut self, conn: &mut PgConnection, fields: &[&str]) -> Result<Self, ApiError> {
        if !fields.is_empty() {
            for field in fields {
                self.source.connect(conn, self.access, field).await?;
            }
            self.output = format!("to_jsonb(t) || {}", self.source.json(fields)?);
        }
        Ok(self)
    }

    pub async fn fetch(&self, conn: &mut PgConnection, limit: i64, offset: i64) -> Result<Vec<Value>, ApiError> {
        // Сначала Id страницы, потом сами записи: иначе база собрала бы JSON всех
        // отобранных и лишь затем взяла из них страницу.
        let (output, source, matches, order) =
            (&self.output, self.source.from_sql(), &self.matches, &self.order);
        let sql = format!(
            "SELECT {output} FROM {source}
              WHERE t.id = ANY(ARRAY(
                    SELECT t.id FROM {source} WHERE {matches}
                     ORDER BY {order}t.id LIMIT {limit} OFFSET {offset}))
              ORDER BY {order}t.id"
        );
        let mut query = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false);
        for value in &self.binds {
            query = query.bind(value);
        }
        Ok(query.fetch_all(conn).await?)
    }

    pub async fn count(&self, conn: &mut PgConnection) -> Result<i64, ApiError> {
        let sql = format!("SELECT count(*) FROM {} WHERE {}", self.source.from_sql(), self.matches);
        let mut query = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false);
        for value in &self.binds {
            query = query.bind(value);
        }
        Ok(query.fetch_one(conn).await?)
    }
}

// ---------------------------------------------------------------------------
// Обработчики
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
pub struct ListParams {
    limit: Option<i64>,
    offset: Option<i64>,
    /// Имя поля; с минусом впереди — по убыванию. По умолчанию `name`. Может быть
    /// полем связанной записи: `account_id.industry`.
    sort: Option<String>,
    /// Поля связанных записей, которые нужны вместе с собственными, через запятую.
    include: Option<String>,
    /// Поиск по вхождению в Name без учёта регистра.
    q: Option<String>,
    /// Условия отбора в JSON, см. [`crate::filter`]. Так же читаются связанные
    /// списки: `{"conditions": [{"field": "account_id", "op": "eq", "value": "001…"}]}`.
    filter: Option<String>,
    /// Часовой пояс, по которому даты со временем делятся на дни и определяется
    /// сегодняшний день; по умолчанию UTC.
    tz: Option<String>,
}

/// Размер и начало страницы списка из параметров запроса.
pub fn page_bounds(limit: Option<i64>, offset: Option<i64>) -> Result<(i64, i64), ApiError> {
    page_bounds_within(limit, offset, DEFAULT_LIMIT, MAX_LIMIT)
}

/// То же с своими пределами размера страницы.
pub fn page_bounds_within(
    limit: Option<i64>,
    offset: Option<i64>,
    default_limit: i64,
    max_limit: i64,
) -> Result<(i64, i64), ApiError> {
    let limit = limit.unwrap_or(default_limit);
    if !(1..=max_limit).contains(&limit) {
        return Err(ApiError::bad_request(
            "invalid_parameter",
            format!("limit must be between 1 and {max_limit}"),
        ));
    }
    let offset = offset.unwrap_or(0);
    if offset < 0 {
        return Err(ApiError::bad_request("invalid_parameter", "offset cannot be negative"));
    }
    Ok((limit, offset))
}

pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    Query(params): Query<ListParams>,
) -> Result<Json<Value>, ApiError> {
    let (limit, offset) = page_bounds(params.limit, params.offset)?;
    let sort = params.sort.as_deref().filter(|s| !s.is_empty()).unwrap_or("name");

    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Read)?;
    let mut selection =
        Selection::new(&obj, &access).search(params.q.as_deref().map(str::trim).unwrap_or(""));
    if let Some(filter) = params.filter.as_deref().filter(|f| !f.is_empty()) {
        let time_zone = params.tz.as_deref().filter(|z| !z.is_empty()).unwrap_or("UTC");
        selection = selection.filter(&mut tx, &Filter::parse(filter)?, time_zone).await?;
    }
    // Число записей от порядка и колонок не зависит: считается без них.
    let total = selection.count(&mut tx).await?;
    let include: Vec<&str> = params.include.as_deref().unwrap_or("").split(',').filter(|f| !f.is_empty()).collect();
    let records =
        selection.sort(&mut tx, sort).await?.include(&mut tx, &include).await?.fetch(&mut tx, limit, offset).await?;
    tx.commit().await?;

    Ok(Json(json!({ "records": records, "total": total, "limit": limit, "offset": offset })))
}

pub async fn get_one(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Read)?;
    let record = fetch_record(&mut tx, &access, &obj, &id)
        .await?
        .filter(|r| r["_access"]["read"] == true)
        .ok_or_else(|| record_not_found(&id))?;
    tx.commit().await?;
    Ok(Json(record))
}

/// Свою запись администратор не может ни удалить, ни отключить, ни лишить
/// прав: иначе единственный администратор запер бы систему для всех.
/// `id` — запись, `body` — новые значения (нет при удалении и восстановлении).
pub fn check_own_user(
    user: &CurrentUser,
    obj: &ObjectMeta,
    id: &str,
    body: Option<&Value>,
) -> Result<(), ApiError> {
    if obj.name != USER_OBJECT || id != user.id {
        return Ok(());
    }
    match body {
        None => Err(ApiError::forbidden("you cannot delete your own user")),
        Some(body) => match ["is_admin", "is_active"].into_iter().find(|key| body.get(key).is_some()) {
            Some(key) => Err(ApiError::forbidden(
                "you cannot change your own access; ask another administrator",
            )
            .with_field(key)),
            None => Ok(()),
        },
    }
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    let mut run = Run::new(&user).in_time_zone(&zone);
    let record = insert_record(&mut tx, &mut run, &access, &obj, &body).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(record)))
}

pub async fn update(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path((object, id)): Path<(String, String)>,
    ApiJson(body): ApiJson<Value>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Edit)?;
    check_own_user(&user, &obj, &id, Some(&body))?;
    let mut run = Run::new(&user).in_time_zone(&zone);
    let record = update_record(&mut tx, &mut run, &access, &obj, &id, &body).await?;
    tx.commit().await?;
    Ok(Json(record))
}

const MAX_NAMES: usize = 500;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NamesRequest {
    ids: Vec<String>,
}

/// Названия записей по Id, для показа lookup-полей: `{"names": {id: {name, object}}}`.
/// Записи из корзины, невидимые пользователю и несуществующие в ответ не попадают.
pub async fn names(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<NamesRequest>,
) -> Result<Json<Value>, ApiError> {
    if body.ids.len() > MAX_NAMES {
        return Err(ApiError::bad_request(
            "invalid_body",
            format!("at most {MAX_NAMES} ids per request"),
        ));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let mut names = serde_json::Map::new();
    for object in access.readable_objects_of(&body.ids) {
        let found: Vec<(String, String)> = sqlx::query_as(AssertSqlSafe(format!(
            "SELECT t.id::text, t.name FROM crm.{} t WHERE t.id = ANY($1) AND NOT t.is_deleted AND {}",
            quote_ident(object),
            access.condition(object, Action::Read)
        )))
        .persistent(false)
        .bind(&body.ids)
        .fetch_all(&mut *tx)
        .await?;
        names.extend(found.into_iter().map(|(id, name)| (id, json!({ "name": name, "object": object }))));
    }
    tx.commit().await?;
    Ok(Json(json!({ "names": names })))
}

#[derive(Deserialize)]
pub struct DeleteParams {
    /// `true` — окончательно удалить запись, уже лежащую в корзине.
    #[serde(default)]
    permanent: bool,
}

/// Без параметров переносит запись в корзину; с `?permanent=true` удаляет
/// из корзины окончательно.
pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path((object, id)): Path<(String, String)>,
    Query(params): Query<DeleteParams>,
) -> Result<StatusCode, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Delete)?;
    check_own_user(&user, &obj, &id, None)?;
    if !params.permanent {
        delete_record(&mut tx, &mut Run::new(&user).in_time_zone(&zone), &access, &obj, &id).await?;
    } else if let Err(error) = require_record(&mut tx, &access, &obj, &id, Action::Delete, true).await {
        // Запись есть, но не в корзине, — это другой случай, чем «нет такой».
        require_record(&mut tx, &access, &obj, &id, Action::Delete, false).await.map_err(|_| error)?;
        return Err(ApiError::conflict(
            "not_in_recycle_bin",
            "only a record in the recycle bin can be deleted permanently",
        ));
    } else {
        purge_record(&mut tx, &id).await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Роль, которая кому-то назначена, не удаляется: эти люди разом потеряли бы доступ.
async fn check_role_unused(conn: &mut PgConnection, obj: &ObjectMeta, id: &str) -> Result<(), ApiError> {
    if obj.name != ROLE_OBJECT {
        return Ok(());
    }
    let users: i64 =
        sqlx::query_scalar("SELECT count(*) FROM crm.app_user WHERE role_id = $1 AND NOT is_deleted")
            .bind(id)
            .fetch_one(conn)
            .await?;
    if users > 0 {
        return Err(ApiError::conflict(
            "record_in_use",
            format!("this role is assigned to users ({users}); give them another role first"),
        ));
    }
    Ok(())
}

pub async fn undelete(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path((object, id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Delete)?;
    check_own_user(&user, &obj, &id, None)?;
    let record = undelete_record(&mut tx, &mut Run::new(&user).in_time_zone(&zone), &access, &obj, &id).await?;
    tx.commit().await?;
    Ok(Json(record))
}
