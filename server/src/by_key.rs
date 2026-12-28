//! Запись по своему ключу объекта (External ID, `docs/import-by-key.md`): общий поиск для импорта и
//! `PUT /api/records/{object}/by/{field}/{value}` (MC-69, `docs/program-access.md`).

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action, Saving};
use crate::auth::CurrentUser;
use crate::batch::Entry;
use crate::error::{ApiError, ApiJson};
use crate::import::{Mode, denied_rows};
use crate::meta::{FieldMeta, ObjectMeta, load_object, quote_ident};
use crate::records::{check_own_user, insert_record, key_equals, require_record, saved_record, update_record};
use crate::rules::ClientTimeZone;
use crate::triggers::Run;
use crate::{AppState, begin_as, quotes};

/// Поле-ключ `key`. Ключ, скрытый от пользователя, для него не ключ: такого поля у него нет.
pub(crate) fn key_field<'a>(access: &Access, obj: &'a ObjectMeta, key: &str) -> Result<&'a FieldMeta, ApiError> {
    obj.field(key).filter(|f| f.external_id && !access.field_hidden(&obj.name, key)).ok_or_else(|| {
        ApiError::bad_request("invalid_key", format!("\"{key}\" is not an external ID of {}", access.label(&obj.name))).with_field(key)
    })
}

/// Ключ для пользователя — только способ найти запись: задать его новой записи роли не дают. Тому, кто не создаёт
/// записей, но ключ правит, откажет само право Create.
pub(crate) fn only_finds(access: &Access, obj: &ObjectMeta, key: &str) -> bool {
    let writable = |saving| access.field_writable(&obj.name, key, saving);
    !writable(Saving::New) && (access.can(&obj.name, Action::Create) || !writable(Saving::Existing))
}

/// Сравнение колонки-ключа `t.<column>` с параметром `$<n>`; как видит индекс — [`key_equals`].
pub(crate) fn key_matches(column: &str, field_type: &str, n: usize) -> String {
    key_equals(field_type, &format!("t.{}", quote_ident(column)), &key_param(field_type, n))
}

fn key_param(field_type: &str, n: usize) -> String {
    format!("${n}::{}", if field_type == "text" { "text" } else { "bigint" })
}

/// Ошибка поиска по ключу, который роли не дают задать новой записи: записи, которую она вправе
/// править, нет, а создать запись с ключом она не может. Одна и та же для записи, которой нет,
/// которую роли не видно, которую она не вправе править и которая в корзине: иначе ответ
/// раскрыл бы, есть ли запись с таким ключом (создать её роль не может, довод про уникальный
/// индекс к ней не относится).
fn unsettable_key(field: &FieldMeta) -> ApiError {
    let label = &field.label;
    ApiError::bad_request(
        "read_only_field",
        format!("no record that you can edit has this {label}, and you cannot set the {label} of a new record"),
    )
    .with_field(&field.name)
}

/// Id записи, которую пользователь вправе править, по значению ключа; `None` — записи нет, её можно создать.
pub(crate) async fn find(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    field: &FieldMeta,
    value: &str,
) -> Result<Option<String>, ApiError> {
    let holders = holders(conn, access, obj, field, &[value]).await?;
    found(access, obj, field, holders.get(value))
}

/// Запись с этим ключом: Id, в корзине ли она, вправе ли пользователь её править — а лежащую в корзине вернуть.
pub(crate) type Holder = (String, bool, bool);

/// Записи с этими значениями ключа. Ищутся без условия доступа и с корзиной: ключ уникален по всей таблице, поэтому запись,
/// которую нельзя менять или которая в корзине, — ошибка, а не новая запись ([`found`]).
pub(crate) async fn holders(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    field: &FieldMeta,
    values: &[&str],
) -> Result<HashMap<String, Holder>, ApiError> {
    let readable = access.row_condition(&obj.name, Action::Read);
    let sent = if field.field_type == "text" { "sent.value" } else { "sent.value::bigint" };
    let sql = format!(
        "SELECT sent.value, t.id::text, t.is_deleted, coalesce(({readable}) AND CASE
                    WHEN t.is_deleted THEN {} AND NOT EXISTS (SELECT 1 FROM crm.cascade_delete x WHERE x.record_id = t.id)
                    ELSE {} END, false)
           FROM unnest($1::text[]) AS sent (value) JOIN {} t ON {}",
        // Как в самой корзине (`recycle_bin.rs`): записи, которые пользователь вправе удалить,
        // кроме ушедших вслед за главной — их по отдельности ни видно, ни вернуть.
        access.row_condition(&obj.name, Action::Delete),
        access.row_condition(&obj.name, Action::Edit),
        obj.table(),
        key_equals(&field.field_type, &format!("t.{}", quote_ident(&field.name)), sent)
    );
    let rows: Vec<(String, String, bool, bool)> =
        sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(values).fetch_all(&mut *conn).await?;
    Ok(rows.into_iter().map(|(value, id, deleted, allowed)| (value, (id, deleted, allowed))).collect())
}

/// Что ответить о записи с ключом ([`find`]).
pub(crate) fn found(access: &Access, obj: &ObjectMeta, field: &FieldMeta, holder: Option<&Holder>) -> Result<Option<String>, ApiError> {
    match holder {
        Some((id, false, true)) => Ok(Some(id.clone())),
        _ if only_finds(access, obj, &field.name) => Err(unsettable_key(field)),
        None => Ok(None),
        // О корзине — только тому, кому запись в ней видна (MC-20): остальным удалённая и
        // недоступная запись неразличимы.
        Some((_, true, true)) => Err(ApiError::conflict(
            "deleted_record",
            format!("the record with this {} is in the Recycle Bin; restore it or change the key", field.label),
        )
        .with_field(&field.name)),
        Some((_, _, false)) => Err(ApiError::forbidden(format!(
            "a record with this {} exists, but you cannot edit it",
            field.label
        ))
        .with_field(&field.name)),
    }
}

// ---------------------------------------------------------------------------
// PUT /api/records/{object}/by/{field}/{value}
// ---------------------------------------------------------------------------

/// Две гонки подряд — смена ключа и вставка с ним же — ещё не отказ.
const MAX_ATTEMPTS: u32 = 3;

#[derive(Deserialize)]
pub struct Address {
    pub(crate) object: String,
    pub(crate) field: String,
    /// Нет — адрес кончился на поле: так выглядит пустое значение, подставленное программой.
    #[serde(default)]
    pub(crate) value: String,
}

/// Значение ключа из адреса текстом, который понимает [`key_matches`]. Это не ячейка файла: пробелов внутри числа и апострофов
/// экспорта в нём не бывает.
fn key_value(field: &FieldMeta, text: &str) -> Result<String, ApiError> {
    let invalid = |message: String| ApiError::bad_request("invalid_value", message).with_field(&field.name);
    if text.trim().is_empty() {
        return Err(invalid(format!("the address has no {}", field.label)));
    }
    if field.field_type == "text" {
        return Ok(text.to_string());
    }
    let number: i64 = text.trim().parse().map_err(|_| invalid(format!("the {} in the address is not a whole number", field.label)))?;
    Ok(number.to_string())
}

/// Тот же ли ключ `sent` в теле, что в адресе: `"42"` и `42`, `A-1` и ` a-1 ` — один.
async fn is_same_key(conn: &mut PgConnection, obj: &ObjectMeta, field: &FieldMeta, sent: &Value, value: &str) -> Result<bool, ApiError> {
    let same = key_equals(&field.field_type, &format!("r.{}", quote_ident(&field.name)), &key_param(&field.field_type, 2));
    let sql = format!("SELECT coalesce({same}, false) FROM jsonb_populate_record(NULL::{}, $1) r", obj.view());
    let same = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(json!({ &field.name: sent })).bind(value).fetch_one(conn).await;
    same.map_err(|error| ApiError::from(error).with_field(&field.name))
}

/// Правит запись `id`; `None` — пока её строку ждали, ключ у неё сменили или её удалили: она уже не та.
async fn change(
    conn: &mut PgConnection,
    run: &mut Run,
    (access, user): (&Access, &CurrentUser),
    (obj, field, value): (&ObjectMeta, &FieldMeta, &str),
    entry: &Entry,
) -> Result<Option<Value>, ApiError> {
    let Some(id) = entry.id.as_deref() else { return Ok(None) };
    check_own_user(user, obj, id, Some(&entry.body))?;
    // Порядок блокировок — как у пачки: сделка раньше своих квот и строк.
    quotes::lock_deals(conn, access, &obj.name, std::iter::once(entry)).await?;
    let sql = format!(
        "SELECT 1 FROM {} t WHERE t.id = $1 AND NOT t.is_deleted AND {} FOR NO KEY UPDATE",
        obj.table(),
        key_matches(&field.name, &field.field_type, 2)
    );
    let held = sqlx::query(AssertSqlSafe(sql)).persistent(false).bind(id).bind(value).fetch_optional(&mut *conn).await?;
    if held.is_none() {
        return Ok(None);
    }
    if entry.body.as_object().is_some_and(Map::is_empty) {
        // Менять нечего, но повтор запроса, создавшего запись из одного ключа, — не ошибка.
        require_record(conn, access, obj, id, Action::Edit, false).await?;
        return saved_record(conn, access, obj, id).await.map(Some);
    }
    update_record(conn, run, access, obj, id, &entry.body).await.map(Some)
}

/// `PUT /api/records/{object}/by/{field}/{value}` — запись с этим ключом меняется (200), а если её нет — создаётся (201).
/// Тело и ответ — как у `POST` и `PATCH`.
pub async fn put(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(address): Path<Address>,
    ApiJson(body): ApiJson<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let (status, record) = put_in(&mut tx, &mut Run::new(&user).in_time_zone(&zone), &user, &address, body).await?;
    tx.commit().await?;
    Ok((status, Json(record)))
}

/// [`put`] в начатой транзакции.
pub(crate) async fn put_in(
    conn: &mut PgConnection,
    run: &mut Run,
    user: &CurrentUser,
    address: &Address,
    body: Value,
) -> Result<(StatusCode, Value), ApiError> {
    let Value::Object(mut body) = body else {
        return Err(ApiError::bad_request("invalid_body", "request body must be a JSON object"));
    };
    let obj = load_object(&mut *conn, &address.object).await?;
    let access = Access::load(&mut *conn, user).await?;
    let field = key_field(&access, &obj, &address.field)?;
    if let Some(error) = denied_rows(&access, &obj.name, Mode::Upsert) {
        return Err(error);
    }
    let value = key_value(field, &address.value)?;
    // Ключ существующей записи не переписывается: регистр и пробелы остаются её собственными.
    let sent = body.remove(&field.name);
    if let Some(sent) = &sent
        && !is_same_key(&mut *conn, &obj, field, sent, &value).await?
    {
        let message = format!("the {} in the body is not the one in the address", field.label);
        return Err(ApiError::bad_request("key_mismatch", message).with_field(&field.name));
    }
    let mut created = body.clone();
    let given = || value.parse::<i64>().ok().filter(|_| field.field_type != "text").map_or_else(|| Value::from(value.as_str()), Value::from);
    created.insert(field.name.clone(), sent.unwrap_or_else(given));
    let created = Value::Object(created);
    let mut entry = Entry { id: None, body: Value::Object(body) };

    let mut attempt = 0;
    loop {
        attempt += 1;
        entry.id = find(&mut *conn, &access, &obj, field, &value).await?;
        let collision = if let Some(id) = &entry.id {
            run.check_free(id, crate::flow_steps::BEING_SAVED)?;
            match change(&mut *conn, run, (&access, user), (&obj, field, &value), &entry).await? {
                Some(record) => return Ok((StatusCode::OK, record)),
                None => ApiError::conflict("conflict", "the save collided with another one; try again"),
            }
        } else {
            match insert_record(&mut *conn, run, &access, &obj, &created).await {
                Ok(record) => return Ok((StatusCode::CREATED, record)),
                // Запись с этим ключом тем временем создал другой запрос: теперь она находится.
                Err(error) if error.code == "duplicate_value" && error.field.as_ref() == Some(&field.name) => error,
                Err(error) => return Err(error),
            }
        };
        if attempt == MAX_ATTEMPTS {
            return Err(collision);
        }
    }
}
