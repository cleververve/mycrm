//! Записи объектов: чтение, создание, изменение, корзина.
//!
//! Создание и изменение — пачка из одной записи в режиме «всё или ничего»: путь
//! записи один, он в [`crate::batch`].
//!
//! Типы значений приводит сама база: тело запроса целиком передаётся как JSON,
//! а `jsonb_populate_record` раскладывает его по колонкам представления.
//! Сервер проверяет, что каждое поле существует и доступно для записи (в том числе
//! правами на поля), а пользователю доступны и сама запись, и те, на которые она
//! ссылается. Скрытых от пользователя полей в ответах нет.

use std::collections::HashMap;
use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sqlx::Acquire;
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action, ROLE_OBJECT, Saving, USER_OBJECT};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::language;
use crate::filter::{Filter, Moment};
use crate::batch::{self, Done, Entry, Options};
use crate::meta::{ObjectMeta, load_object, quote_ident};
use crate::rules::{self, ClientTimeZone};
use crate::search::escape_like;
use crate::sets::Known;
use crate::source::Source;
use crate::triggers::{Event, Run, Timing};
use crate::after_write::{self, Written};
use crate::{AppState, approvals, begin_as, board, currencies, quotes, views};

const DEFAULT_LIMIT: i64 = 50;
const MAX_LIMIT: i64 = 500;
/// С такого числа отобранных записей страницу по названию читают с индекса: нужные в нём попадаются часто.
const MANY: i64 = 10_000;

/// Колонки из тела запроса, проверенные по реестру полей. С `access` — ещё и по
/// правам на поля: скрытого поля для пользователя нет, а поле, которое он только
/// читает, — только для чтения. Без него — по природе поля (то, что поставили триггеры).
pub(crate) fn writable_columns(
    obj: &ObjectMeta,
    rights: Option<(&Access, Saving)>,
    body: &Value,
) -> Result<Vec<String>, ApiError> {
    let map = body
        .as_object()
        .ok_or_else(|| ApiError::bad_request("invalid_body", "request body must be a JSON object"))?;
    let mut columns = Vec::with_capacity(map.len());
    for key in map.keys() {
        let hidden = rights.is_some_and(|(access, _)| access.field_hidden(&obj.name, key));
        let field = obj.field(key).filter(|_| !hidden).ok_or_else(|| {
            ApiError::bad_request("unknown_field", format!("unknown field \"{key}\"")).with_field(key)
        })?;
        let writable = |saving| rights.is_none_or(|(access, _)| access.field_writable(&obj.name, key, saving));
        if field.read_only || rights.is_some_and(|(_, saving)| !writable(saving)) {
            // Роли могут давать поле только в новых записях или только в существующих.
            let place = match rights {
                Some((_, Saving::New)) if !field.read_only && writable(Saving::Existing) => " in new records",
                Some((_, Saving::Existing)) if !field.read_only && writable(Saving::New) => " in existing records",
                _ => "",
            };
            return Err(ApiError::bad_request("read_only_field", format!("field \"{key}\" is read-only{place}"))
                .with_field(key));
        }
        columns.push(quote_ident(&field.name));
    }
    Ok(columns)
}

pub(crate) fn record_not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("record \"{id}\" not found"))
}

/// Выражение SQL с ключом `_access` записи псевдонима `t`: `{"read", "edit", "delete",
/// "share"}` — что с ней может делать пользователь (`share` — вести перечень ручного
/// доступа, `docs/record-sharing.md`). Одно для карточки, списка и ответа сохранения.
pub(crate) fn access_json(access: &Access, obj: &ObjectMeta) -> String {
    // Запись на рассмотрении закрыта, пока запрос не отзовут.
    let pending = obj.field(approvals::STATUS_FIELD).is_some_and(|f| f.read_only);
    let condition = |action| match access.row_condition(&obj.name, action) {
        condition if pending && action != Action::Read => {
            format!("({condition}) AND t.approval_status IS DISTINCT FROM 'Pending'")
        }
        condition => condition,
    };
    format!(
        "jsonb_build_object('_access', jsonb_build_object('read', {}, 'edit', {}, 'delete', {}, 'share', {}))",
        Access::flag(&condition(Action::Read)),
        Access::flag(&condition(Action::Edit)),
        Access::flag(&condition(Action::Delete)),
        Access::flag(&access.share_condition(&obj.name)),
    )
}

/// Запись не из корзины вместе с ключом `_access` (см. [`access_json`]). Скрытых от
/// пользователя полей в ней нет. Отбор по праву чтения — дело вызывающего.
async fn fetch_record(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
) -> Result<Option<Value>, ApiError> {
    let sql = format!(
        "SELECT {} || {} FROM {} t WHERE t.id = $1",
        access.record_json(&obj.name),
        access_json(access, obj),
        obj.view()
    );
    let mut record: Option<Value> =
        sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(id).fetch_optional(&mut *conn).await?;
    if let Some(record) = &mut record {
        // Ключ — только там, где есть что сказать.
        if let Some(totals) = currencies::totals(conn, access, obj, id).await? {
            record["_totals"] = totals;
        }
    }
    Ok(record)
}

/// Запись после операции (создание, правка, восстановление). Её может уже не быть,
/// если её удалил after-триггер. `_access` — по владельцу и перечню ручного доступа на
/// момент ответа: операция могла лишить пользователя доступа (передача записи, смена
/// владельца триггером, снятие доступа, пока правка ждала блокировки), и тогда в нём
/// `read: false`, как ответит и следующий запрос. Права ролей — на начало запроса.
pub(crate) async fn saved_record(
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
/// где она должна лежать: в корзине или нет. Видимая, но недоступная запись вне
/// корзины — `403`, в корзине — `404`, как несуществующая.
pub async fn require_record(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
    action: Action,
    deleted: bool,
) -> Result<(), ApiError> {
    checked_record(conn, access, obj, id, action, deleted, " FOR NO KEY UPDATE OF t").await
}

/// То же для запроса, который запись не меняет: не держит её и не ждёт того, кто её сохраняет.
pub async fn require_visible(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
    action: Action,
) -> Result<(), ApiError> {
    checked_record(conn, access, obj, id, action, false, "").await
}

async fn checked_record(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
    action: Action,
    deleted: bool,
    lock: &str,
) -> Result<(), ApiError> {
    access.require(&obj.name, action)?;
    let sql = format!(
        "SELECT {} FROM {} t WHERE t.id = $1 AND t.is_deleted = $2 AND {}{lock}",
        Access::flag(&access.row_condition(&obj.name, action)),
        obj.table(),
        access.row_condition(&obj.name, Action::Read)
    );
    let allowed: Option<bool> = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(id)
        .bind(deleted)
        .fetch_optional(conn)
        .await?;
    record_verdict(id, allowed, deleted)
}

/// Ответ о записи: `allowed` — вправе ли пользователь сделать с ней нужное, `None` — её нет или она не видна.
pub(crate) fn record_verdict(id: &str, allowed: Option<bool>, deleted: bool) -> Result<(), ApiError> {
    match allowed {
        Some(true) => Ok(()),
        // Корзина показывает только то, что пользователь вправе удалить (`recycle_bin.rs`):
        // запись в корзине, которую он лишь видит, для него — как несуществующая, иначе ответ
        // раскрыл бы, что она там лежит.
        Some(false) if deleted => Err(record_not_found(id)),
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
        Access::flag(&access.row_condition(object, action)),
        quote_ident(object),
        access.row_condition(object, Action::Read)
    );
    let allowed: Option<bool> = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(id)
        .fetch_optional(conn)
        .await?;
    reference_verdict(id, allowed, field)
}

fn reference_verdict(id: &str, allowed: Option<bool>, field: &str) -> Result<(), ApiError> {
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
pub(crate) async fn check_references(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    body: &Value,
    current: Option<&Value>,
) -> Result<(), ApiError> {
    check_known_references(conn, access, obj, body, current, &Known::default()).await
}

/// То же для записи пачки: что прочитано набором ([`Known::read_references`]), второй раз не спрашивается.
pub(crate) async fn check_known_references(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    body: &Value,
    current: Option<&Value>,
    known: &Known,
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
        match known.target(object, id, action) {
            Some(allowed) => reference_verdict(id, allowed, &field.name)?,
            None => check_reference(conn, access, object, id, action, &field.name).await?,
        }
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
        let attributes = obj.field(name).is_some_and(|f| f.field_type == crate::attributes::FIELD_TYPE);
        let fits = value.is_null()
            || if attributes { value.is_object() } else if list { value.is_array() } else { !value.is_array() && !value.is_object() };
        if !fits {
            let expected = if attributes { "an object: {\"code\": value}" } else if list { "a list of values" } else { "a single value" };
            return Err(ApiError::bad_request("invalid_value", format!("field \"{name}\" needs {expected}"))
                .with_field(name));
        }
    }
    let sql = format!("SELECT to_jsonb(jsonb_populate_record(NULL::{}, $1))", obj.view());
    let mut row: Value =
        sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(values).fetch_one(conn).await?;
    Ok(map.keys().map(|name| (name.clone(), row[name.as_str()].take())).collect())
}

/// Какое из полей `candidates` приводится к типу с отказом: база при отказе колонку
/// не называет. Вызывается после неудачного [`typed`] (уже откатанного).
pub async fn failing_field(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    values: &Value,
    candidates: &[&str],
) -> Result<Option<String>, ApiError> {
    let sql = format!("SELECT to_jsonb(jsonb_populate_record(NULL::{}, $1))", obj.view());
    for name in candidates {
        let Some(value) = values.get(name) else { continue };
        let mut probe = conn.begin().await?;
        let failed = sqlx::query_scalar::<_, Value>(AssertSqlSafe(sql.clone()))
            .persistent(false)
            .bind(json!({ *name: value }))
            .fetch_one(&mut *probe)
            .await
            .is_err();
        probe.rollback().await?;
        if failed {
            return Ok(Some(name.to_string()));
        }
    }
    Ok(None)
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

// ---------------------------------------------------------------------------
// Операции над записями. Здесь вызываются пользовательские триггеры.
// ---------------------------------------------------------------------------

/// Сохраняет одну запись как пачку из одной: все ошибки — те же, что у пачки.
async fn save_one(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    options: &Options<'_>,
    entry: Entry,
) -> Result<Done, ApiError> {
    let mut results = batch::save(conn, run, obj, options, std::slice::from_ref(&entry)).await?;
    results.pop().expect("one record, one result")
}

pub async fn insert_record(
    conn: &mut PgConnection,
    run: &mut Run,
    access: &Access,
    obj: &ObjectMeta,
    body: &Value,
) -> Result<Value, ApiError> {
    let entry = Entry { id: None, body: body.clone() };
    let done = save_one(conn, run, obj, &Options::all_or_none(access), entry).await?;
    saved_record(conn, access, obj, &done.id).await
}

pub async fn update_record(
    conn: &mut PgConnection,
    run: &mut Run,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
    body: &Value,
) -> Result<Value, ApiError> {
    let entry = Entry { id: Some(id.to_string()), body: body.clone() };
    save_one(conn, run, obj, &Options::all_or_none(access), entry).await?;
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
    let system = run.system_access(conn).await?;
    let options = Options { conversion: true, ..Options::all_or_none(&system) };
    save_one(conn, run, lead, &options, Entry { id: Some(id.to_string()), body: values.clone() }).await?;
    Ok(())
}

/// Переносит запись в корзину — пачкой из одной ([`batch::delete`]).
pub async fn delete_record(
    conn: &mut PgConnection,
    run: &mut Run,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
) -> Result<(), ApiError> {
    let mut results = batch::delete(conn, run, obj, &Options::all_or_none(access), vec![id.to_string()]).await?;
    results.pop().expect("one record, one result").map(|_| ())
}

/// Возвращает запись из корзины.
pub async fn undelete_record(
    conn: &mut PgConnection,
    run: &mut Run,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
) -> Result<Value, ApiError> {
    // Сделка — раньше строки, как при сохранении.
    let entry = batch::Entry { id: Some(id.to_string()), body: Value::Null };
    quotes::lock_deals(conn, access, &obj.name, std::iter::once(&entry)).await?;
    require_record(conn, access, obj, id, Action::Delete, true).await?;
    check_masters_alive(conn, access, obj, id).await?;
    // Вернувшаяся строка меняет главную запись, как и новая. Своё согласование запись хранила и в корзине.
    let place = approvals::Place { id: Some(id), values: Vec::new() };
    let family = approvals::families(conn, run, obj, &[place]).await?;
    if let Some(error) = approvals::guard(conn, run, obj, &family, &[Some(id)], Some(id)).await?.into_iter().flatten().next() {
        return Err(error);
    }
    sqlx::query("SELECT crm.undelete_record($1)").bind(id).execute(&mut *conn).await.map_err(|e| {
        let mut error = ApiError::from(e);
        if error.code == "duplicate_value" {
            error.message = "another record now has the same values, and they must be unique".to_string();
        }
        access.without_hidden_fields(&obj.name, error)
    })?;
    let mut record = raw_record(conn, obj, id).await?.ok_or_else(|| record_not_found(id))?;
    let written = [Written { id, index: 0, body: &record, old: None, pricing: None }];
    let refused = after_write::recalculate(conn, run, obj, Event::Undelete, None, &written).await?;
    if let Some(error) = refused.into_values().next() {
        return Err(access.without_hidden_fields(&obj.name, error));
    }
    if obj.name == quotes::LINE_OBJECT {
        // Триггер получает строку уже с новой ценой.
        record = raw_record(conn, obj, id).await?.ok_or_else(|| record_not_found(id))?;
    }
    after_write::approvals(conn, run, obj, &family.iter().collect::<Vec<_>>(), None).await?;
    let saved = [rules::Saved { id, old: None, approving: false }];
    let errors = rules::failures(conn, run, obj, &saved, Moment::Restore).await?.concat();
    if !errors.is_empty() {
        return Err(access.without_hidden_fields(&obj.name, ApiError::several("validation_failed", errors)));
    }
    run.fire(conn, obj, Timing::After, Event::Undelete, record, None)
        .await
        .map_err(|e| access.without_hidden_fields(&obj.name, e))?;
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
    obj: &'a ObjectMeta,
    /// Поиск и фильтры: ` AND …` к условию доступа; пусто — отбора нет.
    narrowing: String,
    /// Фильтр отбирает записи с одной ссылкой: см. [`Selection::matches`].
    by_reference: bool,
    binds: Vec<String>,
    order: String,
    /// Порядок по названию — сортировкой, а не обходом его индекса: отобранного мало либо сколько его, неизвестно. Сколько
    /// строк оставит условие, база угадывает плохо и ради двадцати найденных обходила бы по индексу всю таблицу (MC-77).
    sorted: bool,
    /// Что попадает в ответ: выражение с JSON записи, без скрытых от пользователя полей.
    output: String,
}

impl<'a> Selection<'a> {
    pub fn new(obj: &'a ObjectMeta, access: &'a Access) -> Self {
        Selection {
            access,
            source: Source::new(obj, access),
            obj,
            narrowing: String::new(),
            by_reference: false,
            binds: Vec::new(),
            order: String::new(),
            sorted: true,
            output: access.record_json(&obj.name),
        }
    }

    /// Условие `WHERE`: доступ, поиск и фильтры. У списка с отбором по ссылке доступ
    /// проверяется построчно: сколько у записи дочерних, планировщик при устаревшей
    /// статистике не знает (только что загрузили тысячи с одной ссылкой), ждёт одну и
    /// перебирал бы весь набор открытых на каждую (замер MC-21: 2,1 с против 11 мс).
    fn matches(&self) -> String {
        let access = if self.by_reference {
            self.access.row_condition(&self.obj.name, Action::Read)
        } else {
            self.access.condition(&self.obj.name, Action::Read)
        };
        format!("{access}{}", self.narrowing)
    }

    /// Отбирает ли обязательное условие фильтра записи с одной ссылкой.
    fn references(&self, filter: &Filter) -> bool {
        filter.by_reference(|name| self.obj.field(name).is_some_and(|f| f.references.is_some()))
    }

    /// Поиск по вхождению в Name без учёта регистра.
    fn search(mut self, text: &str) -> Self {
        if !text.is_empty() {
            self.binds.push(format!("%{}%", escape_like(text)));
            let within = |n: usize, name: &str| format!("{name} ILIKE ${n}");
            let mut found = within(self.binds.len(), "t.name");
            // Продукт находят и по его названию на языке пользователя: каждое слово — в переводе или в самом названии.
            if language::renames(&self.obj.name) {
                let mut words = Vec::new();
                for word in text.split_whitespace() {
                    self.binds.push(format!("%{}%", escape_like(word)));
                    let n = self.binds.len();
                    let renamed = language::renamed(&self.obj.name, |name| within(n, name)).unwrap_or_default();
                    words.push(format!("({} OR {renamed})", within(n, "t.name")));
                }
                if !words.is_empty() {
                    found = format!("({found} OR {})", words.join(" AND "));
                }
            }
            self.narrowing.push_str(&format!(" AND {found}"));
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
            self.source.connect(conn, field).await?;
        }
        self.by_reference |= self.references(filter);
        let condition = filter.to_sql(&self.source, time_zone, &mut self.binds)?;
        self.narrowing.push_str(" AND ");
        self.narrowing.push_str(&condition);
        Ok(self)
    }

    /// Отбор в сохранённом представлении: к `filter` запроса добавляются условия
    /// представления по полям, скрытым от пользователя (`hidden`, см.
    /// [`crate::views::hidden_conditions`]), с логикой представления —
    /// `(filter) AND|OR (hidden)`; `filter` пуст или его нет — действуют одни скрытые.
    /// Скрытые разбираются в доверенном режиме источника, а их ошибка не называет поля:
    /// пользователь этих условий не видит.
    async fn filter_in_view(
        mut self,
        conn: &mut PgConnection,
        filter: Option<&Filter>,
        hidden: &Filter,
        time_zone: &str,
    ) -> Result<Self, ApiError> {
        let mut request = None;
        if let Some(filter) = filter.filter(|f| !f.is_empty()) {
            for field in filter.fields() {
                self.source.connect(conn, field).await?;
            }
            // Скрытые условия через `OR` отбор по ссылке расширяют.
            self.by_reference |= self.references(filter) && hidden.glue() == " AND ";
            request = Some(filter.to_sql(&self.source, time_zone, &mut self.binds)?);
        }
        self.by_reference |= self.references(hidden);
        let mut trusted = self.source.trusted();
        for field in hidden.fields() {
            trusted.connect(conn, field).await.map_err(views::unavailable)?;
        }
        // Негодное число или дата в сохранённом условии: база назвала бы значение.
        hidden.check_values(&trusted).map_err(views::unavailable)?;
        let hidden_sql = hidden.to_sql(&trusted, time_zone, &mut self.binds).map_err(views::unavailable)?;
        drop(trusted);
        let condition = match request {
            Some(request) => format!("({request}{}{hidden_sql})", hidden.glue()),
            None => hidden_sql,
        };
        self.narrowing.push_str(" AND ");
        self.narrowing.push_str(&condition);
        Ok(self)
    }

    /// Отбор списка: поиск, фильтр и представление, в котором он открыт.
    async fn of_list(
        conn: &mut PgConnection,
        user: &CurrentUser,
        access: &'a Access,
        obj: &'a ObjectMeta,
        params: &ListSelection,
    ) -> Result<Self, ApiError> {
        let given = |param: &'_ Option<String>| param.clone().filter(|text| !text.is_empty());
        let mut selection = Selection::new(obj, access).search(params.q.as_deref().map(str::trim).unwrap_or(""));
        let filter = given(&params.filter).as_deref().map(Filter::parse).transpose()?;
        let hidden = match given(&params.view) {
            Some(view) => {
                // Отказ из-за объекта за ссылкой (фильтр, сортировка, колонки) объясняет, что делать.
                selection.source.in_view();
                Some(views::hidden_conditions(conn, user, access, obj, &view).await?)
            }
            None => None,
        };
        let time_zone = params.zone();
        match (&filter, hidden.filter(|h| !h.is_empty())) {
            (_, Some(hidden)) => selection.filter_in_view(conn, filter.as_ref(), &hidden, time_zone).await,
            (Some(filter), None) => selection.filter(conn, filter, time_zone).await,
            (None, None) => Ok(selection),
        }
    }

    /// Записи одной колонки доски — среди уже отобранных.
    async fn in_column(self, conn: &mut PgConnection, column: &str) -> Result<Self, ApiError> {
        let column: BoardColumn = serde_json::from_str(column)
            .map_err(|e| ApiError::bad_request("invalid_parameter", format!("invalid column: {e}")))?;
        board::column(&self.source, self.obj, &column.field)?;
        // Дат в условии нет, и пояс не важен.
        self.filter(conn, &Filter::is(&column.field, column.value.filter(|value| !value.is_empty())), "UTC").await
    }

    /// Записи, завершённые раньше срока, — условием; `None` — срока нет.
    fn closed_before(&mut self, days: Option<i64>, time_zone: &str) -> Result<Option<String>, ApiError> {
        let old = board::closed_before(days, &self.source, self.obj, self.binds.len() + 1)?;
        if old.is_some() {
            self.binds.push(time_zone.to_string());
        }
        Ok(old)
    }

    /// Доска без записей, завершённых раньше срока.
    fn recent(mut self, days: Option<i64>, time_zone: &str) -> Result<Self, ApiError> {
        if let Some(old) = self.closed_before(days, time_zone)? {
            self.narrowing.push_str(&format!(" AND NOT {old}"));
        }
        Ok(self)
    }

    /// Сколько отобранных записей в каждой колонке доски; `value: null` — без значения. Пустых колонок в ответе нет. `older` —
    /// сколько завершено раньше срока (`old`): в `total` их нет.
    async fn count_columns(&self, conn: &mut PgConnection, field: &str, old: Option<&str>) -> Result<Vec<Value>, ApiError> {
        let column = board::column(&self.source, self.obj, field)?;
        let sql = format!(
            "SELECT jsonb_build_object('value', value, 'total', count(*) FILTER (WHERE NOT old), 'older', count(*) FILTER (WHERE old))
               FROM (SELECT nullif({column}, '') AS value, {} AS old FROM {} WHERE {}) f GROUP BY value ORDER BY value NULLS FIRST",
            old.unwrap_or("false"),
            self.source.from_sql(),
            self.matches()
        );
        self.query(sql, conn).await
    }

    /// То же по дорожкам, самые полные первыми и не больше [`MAX_LANES`]: у доски дорожка на каждого из сотен людей не нужна.
    async fn count_lanes(&self, conn: &mut PgConnection, field: &str, old: Option<&str>) -> Result<Vec<Value>, ApiError> {
        let column = board::lane(&self.source, self.obj, field)?;
        let sql = format!(
            "SELECT jsonb_build_object('value', value, 'total', count(*))
               FROM (SELECT nullif({column}::text, '') AS value FROM {} WHERE {} AND NOT {}) f
              GROUP BY value ORDER BY count(*) DESC, value LIMIT {MAX_LANES}",
            self.source.from_sql(),
            self.matches(),
            old.unwrap_or("false"),
        );
        self.query(sql, conn).await
    }

    async fn query(&self, sql: String, conn: &mut PgConnection) -> Result<Vec<Value>, ApiError> {
        let mut query = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false);
        for value in &self.binds {
            query = query.bind(value);
        }
        Ok(query.fetch_all(conn).await?)
    }

    /// Отбор без самого списка — для итогов по тем же записям ([`crate::reports`]): источник, к которому можно подключать
    /// поля, условие `WHERE` и его параметры.
    pub(crate) fn into_parts(self) -> (Source<'a>, String, Vec<String>) {
        let matches = self.matches();
        (self.source, matches, self.binds)
    }

    /// Порядок записей: имя поля, с минусом впереди — по убыванию. Одинаковые по
    /// этому полю идут по Id, чтобы страницы не пересекались.
    pub async fn sort(mut self, conn: &mut PgConnection, sort: &str) -> Result<Self, ApiError> {
        // Ключ одинаков у всех записей, но базе это не известно.
        let own = if self.sorted && matches!(sort, "name" | "-name") { "t.id = '', " } else { "" };
        self.order = format!("{own}{}, ", self.source.order_by(conn, sort).await?);
        Ok(self)
    }

    /// Страница для того, кто читает список подряд: у каждой записи ключ порядка `_key` ([`Self::next_place`]), а с `place` — только то,
    /// что стоит дальше этого места.
    fn in_sequence(mut self, sort: &str, place: Option<Place>) -> Result<Self, ApiError> {
        self.output = format!("{} || jsonb_build_object('_key', {})", self.output, self.source.sort_key(sort)?);
        if let Some(place) = place {
            self.binds.push(place.id);
            let id = self.binds.len();
            let key = place.key.map(|key| {
                self.binds.push(key);
                id + 1
            });
            self.narrowing.push_str(&format!(" AND {}", self.source.after(sort, key, id)?));
        }
        Ok(self)
    }

    /// Забирает у записей `_key` и называет место, после которого идёт следующая страница; `None` — эта последняя или ключ длиннее
    /// [`MAX_KEY`].
    fn next_place(&self, sort: &str, records: &mut [Value], limit: i64) -> Option<String> {
        let mut last = None;
        for record in records.iter_mut() {
            let key = record.as_object_mut()?.remove("_key")?.as_str().map(str::to_string);
            last = Some(Place { id: record["id"].as_str()?.to_string(), key, sort: Some(sort.to_string()), many: !self.sorted });
        }
        last.filter(|place| records.len() as i64 == limit && place.key.as_ref().is_none_or(|key| key.len() <= MAX_KEY))
            .map(|place| json!(place).to_string())
    }

    /// Добавляет к каждой записи ключ `_access`, как у карточки: `{"read", "edit", "delete",
    /// "share"}`. Его спрашивает список, в котором записи правятся прямо в ячейках (MC-11).
    fn with_access(mut self, obj: &ObjectMeta) -> Self {
        self.output = format!("{} || {}", self.output, access_json(self.access, obj));
        self
    }

    /// Добавляет к каждой записи поля связанных: ключ `account_id.industry`, а через две ссылки — только валюта самих записей.
    async fn include(mut self, conn: &mut PgConnection, fields: &[&str]) -> Result<Self, ApiError> {
        if !fields.is_empty() {
            for field in fields {
                if currencies::far_currency(&self.obj.name) == Some(*field) {
                    self.source.connect_currency(conn, field).await?;
                } else {
                    self.source.connect(conn, field).await?;
                }
            }
            self.output = format!("{} || {}", self.output, self.source.json(fields)?);
        }
        Ok(self)
    }

    pub async fn fetch(&self, conn: &mut PgConnection, limit: i64, offset: i64) -> Result<Vec<Value>, ApiError> {
        // Сначала Id страницы, потом сами записи: иначе база собрала бы JSON всех
        // отобранных и лишь затем взяла из них страницу.
        let (output, source, matches, order) =
            (&self.output, self.source.from_sql(), self.matches(), &self.order);
        let sql = format!(
            "SELECT {output} FROM {source}
              WHERE t.id = ANY(ARRAY(
                    SELECT t.id FROM {source} WHERE {matches}
                     ORDER BY {order}t.id LIMIT {limit} OFFSET {offset}))
              ORDER BY {order}t.id"
        );
        self.query(sql, conn).await
    }

    pub async fn count(&self, conn: &mut PgConnection) -> Result<i64, ApiError> {
        let sql = format!("SELECT count(*) FROM {} WHERE {}", self.source.from_sql(), self.matches());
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
    /// `true` — у каждой записи ключ `_access`: что пользователь может с ней делать.
    access: Option<bool>,
    /// Колонка доски: `{"field": "status", "value": "Open"}`, без значения — `"value": null`. Действует вместе с
    /// отбором, а не внутри него: логика «или» фильтра и представления её не расширяет (docs/board.md).
    column: Option<String>,
    /// Без записей, завершённых раньше, чем столько дней назад.
    closed_days: Option<i64>,
    /// `false` — не считать, сколько записей отобрано: счёт обходит их все, а выгрузке он нужен один раз.
    total: Option<bool>,
    /// Чтение списка подряд: пусто — с начала, дальше — `next` прошлого ответа (docs/csv-import-export.md).
    after: Option<String>,
    #[serde(flatten)]
    selection: ListSelection,
}

/// Место в списке — последняя запись страницы. Ключ — каким он был в ответе: сама запись с тех пор могла и уехать, и исчезнуть.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Place {
    id: String,
    /// Значение, по которому список упорядочен; `null` — пустое.
    key: Option<String>,
    /// Порядок списка: в другом у этой записи другое место. Нет его только у места, выданного до MC-87.
    #[serde(default)]
    sort: Option<String>,
    /// Отобранного много, и порядок по названию читают с индекса ([`Selection::sorted`]).
    many: bool,
}

/// Место едет в адресе запроса: по длинному тексту следующую страницу берут через `offset`.
const MAX_KEY: usize = 1000;

/// Какие записи в списке — без порядка, страницы и колонок. Общее у списка и у счёта по колонкам доски.
#[derive(Deserialize)]
pub struct ListSelection {
    /// Поиск по вхождению в Name без учёта регистра.
    q: Option<String>,
    /// Условия отбора в JSON, см. [`crate::filter`]. Так же читаются связанные
    /// списки: `{"conditions": [{"field": "account_id", "op": "eq", "value": "001…"}]}`.
    filter: Option<String>,
    /// Часовой пояс, по которому даты со временем делятся на дни и определяется
    /// сегодняшний день; по умолчанию UTC.
    tz: Option<String>,
    /// Id сохранённого представления, в котором открыт список: его условия по полям,
    /// скрытым от пользователя, отбирают записи вместе с `filter`
    /// (`docs/field-permissions.md`). Общее или своё личное представление объекта,
    /// иначе `not_found`. С ним отказ `forbidden` из-за объекта за ссылкой, который роль
    /// не читает, советует выбрать другое представление или обратиться к администратору.
    view: Option<String>,
}

impl ListSelection {
    fn zone(&self) -> &str {
        self.tz.as_deref().filter(|zone| !zone.is_empty()).unwrap_or("UTC")
    }
}

/// Дорожек в одном ответе.
const MAX_LANES: usize = 50;

#[derive(Deserialize)]
pub struct ColumnsParams {
    /// Поле-список, по значениям которого разложена доска.
    by: String,
    /// Поле дорожек: поле-список или ссылка на пользователя.
    lane: Option<String>,
    /// Как у списка: завершённые раньше — отдельным числом `older`.
    closed_days: Option<i64>,
    #[serde(flatten)]
    selection: ListSelection,
}

/// Колонка доски в запросе списка. `value` назван всегда: забытый — ошибка, а не колонка без значения.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BoardColumn {
    field: String,
    #[serde(deserialize_with = "Option::deserialize")]
    value: Option<String>,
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
    let mut tx = begin_as(&state.db, &user.id).await?;
    let answer = list_in(&mut tx, &user, &object, &params).await?;
    tx.commit().await?;
    Ok(Json(answer))
}

/// [`list`] в начатой транзакции.
pub(crate) async fn list_in(conn: &mut PgConnection, user: &CurrentUser, object: &str, params: &ListParams) -> Result<Value, ApiError> {
    let (limit, offset) = page_bounds(params.limit, params.offset)?;
    let sort = params.sort.as_deref().filter(|s| !s.is_empty()).unwrap_or("name");
    let place: Option<Place> = match params.after.as_deref().filter(|place| !place.is_empty()) {
        Some(place) => Some(serde_json::from_str(place).map_err(|e| ApiError::bad_request("invalid_parameter", format!("invalid after: {e}")))?),
        None => None,
    };
    if let Some(Place { sort: was, .. }) = place.as_ref().filter(|place| place.sort.as_deref() != Some(sort)) {
        let error = match was {
            Some(was) => format!("after was given for a list sorted by \"{was}\", not by \"{sort}\": start again with an empty after"),
            None => "after was given by an earlier version of the CRM: start again with an empty after".to_string(),
        };
        return Err(ApiError::bad_request("invalid_parameter", error).with_field("after"));
    }

    let obj = load_object(&mut *conn, object).await?;
    let access = Access::load(&mut *conn, user).await?;
    access.require(&obj.name, Action::Read)?;
    let mut selection = Selection::of_list(&mut *conn, user, &access, &obj, &params.selection).await?;
    if let Some(column) = params.column.as_deref().filter(|c| !c.is_empty()) {
        selection = selection.in_column(&mut *conn, column).await?;
    }
    selection = selection.recent(params.closed_days, params.selection.zone())?;
    // Число записей от порядка и колонок не зависит: считается без них.
    let total = if params.total == Some(false) { None } else { Some(selection.count(&mut *conn).await?) };
    let many = total.map_or(place.as_ref().is_some_and(|place| place.many), |total| total >= MANY);
    // Где в порядке названий стоит найденное по названию, тоже неизвестно: частое имя из конца алфавита ждало бы обхода с начала.
    selection.sorted = !many || params.selection.q.as_deref().is_some_and(|q| !q.trim().is_empty());
    let include: Vec<&str> = params.include.as_deref().unwrap_or("").split(',').filter(|f| !f.is_empty()).collect();
    let mut selection = selection.sort(&mut *conn, sort).await?.include(&mut *conn, &include).await?;
    if params.access == Some(true) {
        selection = selection.with_access(&obj);
    }
    if params.after.is_some() {
        selection = selection.in_sequence(sort, place)?;
    }
    let mut records = selection.fetch(&mut *conn, limit, offset).await?;
    let next = selection.next_place(sort, &mut records, limit);
    let mut records = json!(records);
    if language::renames(&obj.name) {
        show_names(conn, &obj, &mut records).await?;
    }

    let mut answer = json!({ "records": records, "limit": limit, "offset": offset });
    if let Some(total) = total {
        answer["total"] = json!(total);
    }
    if params.after.is_some() {
        answer["next"] = json!(next);
    }
    Ok(answer)
}

/// `_shown_name` — название на языке пользователя, где оно не то, что в самой записи: в ней название правят, а в подсказках
/// поиска читают.
async fn show_names(conn: &mut PgConnection, obj: &ObjectMeta, records: &mut Value) -> Result<(), ApiError> {
    let ids: Vec<&str> = records.as_array().into_iter().flatten().filter_map(|r| r["id"].as_str()).collect();
    let sql = format!("SELECT t.id::text, {} FROM {} t WHERE t.id = ANY ($1)", language::name_column(&obj.name), obj.table());
    let names: HashMap<String, String> =
        sqlx::query_as::<_, (String, String)>(AssertSqlSafe(sql)).bind(ids).fetch_all(conn).await?.into_iter().collect();
    for record in records.as_array_mut().into_iter().flatten() {
        // Закрытого названия нет и в переводе.
        let Some(name) = record["name"].as_str() else { continue };
        if let Some(shown) = record["id"].as_str().and_then(|id| names.get(id)).filter(|shown| *shown != name) {
            record["_shown_name"] = json!(shown);
        }
    }
    Ok(())
}

/// `GET /api/records/{object}/columns?by=status` — сколько записей в каждой колонке доски; отбор — параметры списка
/// (docs/board.md).
pub async fn columns(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    Query(params): Query<ColumnsParams>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Read)?;
    let mut selection = Selection::of_list(&mut tx, &user, &access, &obj, &params.selection).await?;
    let old = selection.closed_before(params.closed_days, params.selection.zone())?;
    let mut answer = json!({ "columns": selection.count_columns(&mut tx, &params.by, old.as_deref()).await? });
    if let Some(lane) = params.lane.as_deref().filter(|name| !name.is_empty()) {
        answer["lanes"] = selection.count_lanes(&mut tx, lane, old.as_deref()).await?.into();
    }
    tx.commit().await?;
    Ok(Json(answer))
}

pub async fn get_one(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let record = get_in(&mut tx, &user, &object, &id).await?;
    tx.commit().await?;
    Ok(Json(record))
}

/// [`get_one`] в начатой транзакции.
pub(crate) async fn get_in(conn: &mut PgConnection, user: &CurrentUser, object: &str, id: &str) -> Result<Value, ApiError> {
    let obj = load_object(&mut *conn, object).await?;
    let access = Access::load(&mut *conn, user).await?;
    access.require(&obj.name, Action::Read)?;
    let record = fetch_record(conn, &access, &obj, id).await?;
    record.filter(|r| r["_access"]["read"] == true).ok_or_else(|| record_not_found(id))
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
    let record = create_in(&mut tx, &mut Run::new(&user).in_time_zone(&zone), &user, &object, &body).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(record)))
}

/// [`create`] в начатой транзакции.
pub(crate) async fn create_in(conn: &mut PgConnection, run: &mut Run, user: &CurrentUser, object: &str, body: &Value) -> Result<Value, ApiError> {
    let obj = load_object(&mut *conn, object).await?;
    let access = Access::load(&mut *conn, user).await?;
    insert_record(conn, run, &access, &obj, body).await
}

pub async fn update(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path((object, id)): Path<(String, String)>,
    ApiJson(body): ApiJson<Value>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let record = update_in(&mut tx, &mut Run::new(&user).in_time_zone(&zone), &user, (&object, &id), &body).await?;
    tx.commit().await?;
    Ok(Json(record))
}

/// [`update`] в начатой транзакции.
pub(crate) async fn update_in(
    conn: &mut PgConnection,
    run: &mut Run,
    user: &CurrentUser,
    (object, id): (&str, &str),
    body: &Value,
) -> Result<Value, ApiError> {
    let obj = load_object(&mut *conn, object).await?;
    let access = Access::load(&mut *conn, user).await?;
    access.require(&obj.name, Action::Edit)?;
    check_own_user(user, &obj, id, Some(body))?;
    update_record(conn, run, &access, &obj, id, body).await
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
            "SELECT t.id::text, {} FROM crm.{} t WHERE t.id = ANY($1) AND NOT t.is_deleted AND {}",
            language::name_column(object),
            quote_ident(object),
            access.row_condition(object, Action::Read)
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
    delete_in(&mut tx, &mut Run::new(&user).in_time_zone(&zone), &user, (&object, &id), &params).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// [`delete`] в начатой транзакции.
pub(crate) async fn delete_in(
    conn: &mut PgConnection,
    run: &mut Run,
    user: &CurrentUser,
    (object, id): (&str, &str),
    params: &DeleteParams,
) -> Result<(), ApiError> {
    let obj = load_object(&mut *conn, object).await?;
    let access = Access::load(&mut *conn, user).await?;
    access.require(&obj.name, Action::Delete)?;
    check_own_user(user, &obj, id, None)?;
    if !params.permanent {
        return delete_record(conn, run, &access, &obj, id).await;
    }
    if let Err(error) = require_record(&mut *conn, &access, &obj, id, Action::Delete, true).await {
        // Запись есть, но не в корзине, — это другой случай, чем «нет такой».
        require_record(conn, &access, &obj, id, Action::Delete, false).await.map_err(|_| error)?;
        return Err(ApiError::conflict(
            "not_in_recycle_bin",
            "only a record in the recycle bin can be deleted permanently",
        ));
    }
    purge_record(conn, id).await
}

/// Роль, которая кому-то назначена — основной или дополнительной, — не удаляется: эти
/// люди разом потеряли бы доступ. Строка роли уже заблокирована (`require_record`), и
/// счёт идёт отдельным оператором после блокировки: назначение, сделанное, пока
/// удаление её ждало, он видит.
pub(crate) async fn check_role_unused(conn: &mut PgConnection, obj: &ObjectMeta, id: &str) -> Result<(), ApiError> {
    if obj.name != ROLE_OBJECT {
        return Ok(());
    }
    let users: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM crm.app_user u
          WHERE NOT u.is_deleted
            AND (u.role_id = $1 OR EXISTS (SELECT 1 FROM crm.user_role ur WHERE ur.user_id = u.id AND ur.role_id = $1))",
    )
    .bind(id)
    .fetch_one(conn)
    .await?;
    if users > 0 {
        return Err(ApiError::conflict(
            "record_in_use",
            format!("this role is assigned to users ({users}); give them another role or remove it from them first"),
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
