//! Импорт записей из CSV (контракт — `docs/csv-import-export.md`).
//!
//! Файл разбирает и сопоставляет колонки полям клиент; сюда приходят пачки
//! строк — текст ячеек по API-именам полей. Сервер приводит текст к типам полей
//! (подписи пиклистов — к значениям, названия записей — к Id) — ошибка здесь
//! откатывает только свою строку — и сохраняет строки пакетным сохранением
//! [`crate::batch`] в режиме частичного успеха: с теми же правами и триггерами, что
//! форма, и лимитами триггеров на пачку.
//!
//! В режиме `upsert` запись ищется по Id либо по своему ключу объекта
//! (External ID, `key`; контракт — `docs/import-by-key.md`). Ссылки ищутся по Id,
//! затем по ключам связанного объекта, затем по названию.

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action, Saving, USER_OBJECT, is_admin_object};
use crate::attributes;
use crate::auth::CurrentUser;
use crate::batch::{self, Entry, Options};
use crate::error::{ApiError, ApiJson};
use crate::language;
use crate::meta::{ObjectMeta, describe_with, load_object, quote_ident};
use crate::picklists::{self, Picklists};
use crate::records::{check_own_user, raw_record, require_record};
use crate::triggers::Run;
use crate::values::{date_parts, is_record_id};
use crate::{AppState, begin_as, quotes};

/// Сколько строк принимает один запрос: клиент шлёт файл пачками.
pub const MAX_ROWS: usize = 200;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ImportRequest {
    /// `insert` — каждая строка создаёт запись; `upsert` — строка с Id меняет запись.
    mode: String,
    /// Пояс, в котором читается дата со временем без пояса; по умолчанию UTC.
    time_zone: Option<String>,
    /// Только в `upsert`: поле-ключ (External ID), по которому ищется запись строки,
    /// вместо Id.
    key: Option<String>,
    /// Где-то в файле дробная часть отделена запятой: пачка видит только свои строки.
    #[serde(default)]
    decimal_comma: bool,
    /// Только узнать, что получится: ничего не сохраняется, а ответ называет квоты, которые импорт принял бы.
    #[serde(default)]
    preview: bool,
    /// Сохранить, но если пачка приняла бы квоту — не сохранять, а спросить: ответ — только `accepts`.
    #[serde(default)]
    ask: bool,
    rows: Vec<Map<String, Value>>,
}

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Insert,
    Upsert,
}

#[derive(Deserialize)]
struct PicklistValue {
    value: String,
    label: String,
    active: bool,
}

/// Поле из описания объекта: то, что нужно, чтобы привести к нему текст ячейки.
#[derive(Deserialize)]
struct ImportField {
    name: String,
    #[serde(rename = "type")]
    field_type: String,
    read_only: bool,
    /// Поле только для чтения лишь в новых (`create`) или лишь в существующих (`edit`) записях.
    read_only_on: Option<String>,
    length: Option<i64>,
    precision: Option<i64>,
    scale: Option<i64>,
    references: Option<String>,
    controlling_field: Option<String>,
    picklist_values: Option<Vec<PicklistValue>>,
    dependencies: Option<picklists::Dependencies>,
}

impl ImportField {
    /// Вправе ли пользователь задать поле в новой (`Saving::New`) или существующей записи.
    fn writable(&self, saving: Saving) -> bool {
        let closed_on = match saving {
            Saving::New => "create",
            Saving::Existing => "edit",
        };
        !self.read_only && self.read_only_on.as_deref() != Some(closed_on)
    }
}

struct Context<'a> {
    user: &'a CurrentUser,
    access: &'a Access,
    obj: &'a ObjectMeta,
    /// Поля объекта глазами пользователя (из его описания объекта).
    fields: HashMap<String, ImportField>,
    /// Правило умолчаний и зависимостей пиклистов — общее с пачкой.
    picklists: Picklists,
    mode: Mode,
    time_zone: String,
    /// Дробную часть числа в файле отделяют запятой: «12.500» в нём может быть и тысячами.
    decimal_comma: bool,
    /// Поле-ключ, по которому ищется запись строки (`upsert` с `key`).
    key: Option<String>,
    /// Ключ в новой записи роли задать не дают: строка, чей ключ не нашёл записи, её не создаёт.
    read_only_key: bool,
    /// Найденные по ключу или названию записи: (объект, текст в нижнем регистре) → Id.
    names: HashMap<(String, String), String>,
    /// Ключи объектов, на которые ссылаются поля: объект → (колонка, тип).
    keys: HashMap<String, Vec<(String, String)>>,
}

pub async fn import(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<ImportRequest>,
) -> Result<Json<Value>, ApiError> {
    let mode = match body.mode.as_str() {
        "insert" => Mode::Insert,
        "upsert" => Mode::Upsert,
        _ => return Err(ApiError::bad_request("invalid_body", "mode must be \"insert\" or \"upsert\"")),
    };
    if body.key.is_some() && mode == Mode::Insert {
        return Err(ApiError::bad_request("invalid_body", "\"key\" applies only to mode \"upsert\""));
    }
    if body.key.is_some() && body.rows.iter().any(|r| r.contains_key("id")) {
        return Err(ApiError::bad_request("invalid_body", "match by Id or by key, not both").with_field("id"));
    }
    if body.rows.is_empty() || body.rows.len() > MAX_ROWS {
        return Err(ApiError::bad_request(
            "invalid_body",
            format!("send from 1 to {MAX_ROWS} rows per request"),
        ));
    }

    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let described = describe_with(&mut tx, &access, &object).await?;
    let fields: Vec<ImportField> = serde_json::from_value(described["fields"].clone())
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", e.to_string()))?;
    let obj = load_object(&mut tx, &object).await?;
    let picklists = Picklists::load(&mut tx, &obj).await?;
    // Неизвестный базе пояс — ошибка тех строк, где есть время без пояса, а не всей пачки.
    let time_zone = body.time_zone.filter(|z| !z.is_empty()).unwrap_or_else(|| "UTC".to_string());

    let fields: HashMap<String, ImportField> = fields.into_iter().map(|f| (f.name.clone(), f)).collect();
    // Ключ, скрытый от пользователя, для него не ключ: такого поля у него нет.
    if let Some(key) = &body.key
        && !obj.field(key).is_some_and(|f| f.external_id && !access.field_hidden(&obj.name, key))
    {
        return Err(ApiError::bad_request(
            "invalid_key",
            format!("\"{key}\" is not an external ID of {}", access.label(&obj.name)),
        )
        .with_field("key"));
    }
    // Ни одна строка не может быть сохранена по правам ролей на объект: отказ — каждой строке,
    // а не колонкам, которые из-за тех же прав стали только для чтения.
    let denied = denied_rows(&access, &obj.name, mode);
    // Ключ, который роли не дают задать новой записи, — способ найти запись, а не правка: его
    // колонка запросу не отказывает, но строка, не нашедшая записи, её не создаёт (`prepare_row`).
    // У пользователя без права Create, который ключ правит, такую строку останавливает само это
    // право. Поле только для чтения по природе ключом не бывает (`field_external_id_check`, 0027).
    let read_only_key = body.key.as_deref().filter(|key| {
        let writable = |saving| fields.get(*key).is_some_and(|f| f.writable(saving));
        !writable(Saving::New) && (access.can(&obj.name, Action::Create) || !writable(Saving::Existing))
    });
    check_columns(&body.rows, &obj, &fields, mode, read_only_key, denied.is_some())?;
    if let Some(error) = denied {
        let results = vec![row_error(&error); body.rows.len()];
        let mut answer = json!({ "results": results });
        if body.preview {
            answer["accepts"] = json!([]);
        }
        return Ok(Json(answer));
    }
    let read_only_key = read_only_key.is_some();

    // Смены руководителей идут под одной блокировкой; импорт берёт её заранее, до блокировок строк.
    if object == "app_user" && body.rows.iter().any(|r| r.contains_key("manager_id")) {
        sqlx::query("SELECT crm.lock_manager_hierarchy()").execute(&mut *tx).await?;
    }
    let decimals = |row: &Map<String, Value>| {
        row.iter().any(|(name, value)| {
            fields.get(name).is_some_and(|f| f.field_type == "decimal") && value.as_str().is_some_and(|text| uses_decimal_comma(unescape_formula(text.trim())))
        })
    };
    let decimal_comma = body.decimal_comma || body.rows.iter().any(decimals);
    let mut ctx = Context {
        user: &user,
        access: &access,
        obj: &obj,
        fields,
        picklists,
        mode,
        time_zone,
        decimal_comma,
        key: body.key,
        read_only_key,
        names: HashMap::new(),
        keys: HashMap::new(),
    };
    let rows = &body.rows;
    let own_keys = target_keys(&mut tx, &mut ctx, &obj.name).await?;
    let identities = row_identities(&mut tx, &ctx, rows).await?;
    // Одна пачка запроса — один ход: лимиты триггеров считаются на пачку.
    // Формулы с TODAY() (их читают правила и триггеры) — в том же поясе, что и ячейки файла.
    let zone = crate::rules::known_zone(&mut tx, &ctx.time_zone).await?.to_string();
    sqlx::query("SELECT set_config('crm.time_zone', $1, true)").bind(zone).execute(&mut *tx).await?;
    let mut run = Run::new(&user).in_time_zone(&ctx.time_zone);
    let mut results = vec![Value::Null; rows.len()];
    let mut collided = false;
    let mut start = 0;
    while start < rows.len() {
        // Повтор Id или ключа режет пачку: подпачки сохраняются по порядку, поэтому
        // вторая строка с тем же ключом обновит запись, которую создала первая.
        let mut seen = HashSet::new();
        let mut end = (start..rows.len())
            .find(|&i| identities[i].as_ref().is_some_and(|k| !seen.insert(k.as_str())))
            .unwrap_or(rows.len());
        let mut indices = Vec::new();
        let mut entries = Vec::new();
        // Чем строки выше в подпачке можно назвать в ссылке на свой объект.
        let mut claimed: HashSet<String> = HashSet::new();
        for (i, row) in rows.iter().enumerate().take(end).skip(start) {
            // Ссылка по названию или ключу на запись, которую создаёт или меняет строка выше,
            // не найдётся, пока та не сохранена: подпачка режется перед такой строкой.
            if !claimed.is_empty() && refers_to(&ctx, row, &claimed) {
                end = i;
                break;
            }
            sqlx::query("SAVEPOINT import_row").execute(&mut *tx).await?;
            match prepare_row(&mut tx, &mut ctx, row).await {
                Ok(prepared) => {
                    sqlx::query("RELEASE SAVEPOINT import_row").execute(&mut *tx).await?;
                    match prepared {
                        Prepared::Done(result) => results[i] = result,
                        Prepared::Save(entry) => {
                            claimed.extend(claims(&ctx, &own_keys, row));
                            indices.push(i);
                            entries.push(entry);
                        }
                    }
                }
                Err(error) if error.status.is_server_error() => return Err(error),
                Err(error) => {
                    count_collision(&mut collided, &error)?;
                    sqlx::query("ROLLBACK TO SAVEPOINT import_row").execute(&mut *tx).await?;
                    sqlx::query("RELEASE SAVEPOINT import_row").execute(&mut *tx).await?;
                    results[i] = row_error(&error);
                }
            }
        }
        if !entries.is_empty() {
            let saved = batch::save(&mut tx, &mut run, &obj, &Options::partial(&access), &entries).await?;
            for (i, result) in indices.into_iter().zip(saved) {
                results[i] = match result {
                    Ok(done) => done.to_json(),
                    Err(error) => {
                        count_collision(&mut collided, &error)?;
                        row_error(&error)
                    }
                };
            }
            // Строки могли добавить записи с теми же названиями: найденное раньше стало бы неоднозначным.
            ctx.names.retain(|(object, _), _| *object != obj.name);
        }
        start = end;
    }
    if body.preview || body.ask {
        let accepts = quotes::accepted_here(&mut tx, &access, None).await?;
        if body.preview {
            tx.rollback().await?;
            return Ok(Json(json!({ "results": results, "accepts": accepts })));
        } else if !accepts.is_empty() {
            tx.rollback().await?;
            return Ok(Json(json!({ "accepts": accepts })));
        }
    }
    tx.commit().await?;
    Ok(Json(json!({ "results": results })))
}

/// Столкновение с другим запросом: первое — отказ строки, второе — всего импорта. Каждое ждут по секунде, не отпуская
/// уже взятых записей, а строк в запросе бывает двести.
fn count_collision(collided: &mut bool, error: &ApiError) -> Result<(), ApiError> {
    if error.code != "conflict" {
        return Ok(());
    }
    if *collided {
        return Err(error.clone());
    }
    *collided = true;
    Ok(())
}

/// Отказ всем строкам импорта, если роли не дают нужных прав на объект: создавать — в
/// режиме `insert`, ни создавать, ни править — в `upsert`. `None` — часть строк сохранить
/// можно, и права проверяются у каждой.
fn denied_rows(access: &Access, object: &str, mode: Mode) -> Option<ApiError> {
    let error = access.require(object, Action::Create).err()?;
    if mode == Mode::Insert {
        return Some(error);
    }
    if access.can(object, Action::Edit) {
        return None;
    }
    // У пользователей, ролей и групп текст один — нужны права администратора.
    if is_admin_object(object) {
        return Some(error);
    }
    let label = access.label(object);
    Some(ApiError::forbidden(format!("your roles do not allow you to create or edit {label} records")))
}

/// Как ссылку или название сравнивают при поиске записи: без регистра и пробелов по краям.
fn reference_forms(text: &str) -> Vec<String> {
    let text = unescape_formula(text.trim());
    let mut forms = vec![text.trim().to_lowercase()];
    if let Ok(number) = parse_integer(text) {
        forms.push(number.to_string());
    }
    forms
}

/// Тексты, которыми другая строка назовёт запись этой строки: её название, значения ключей,
/// у пользователей — логин.
fn claims(ctx: &Context<'_>, keys: &[(String, String)], row: &Map<String, Value>) -> Vec<String> {
    let mut columns: Vec<&str> = keys.iter().map(|(column, _)| column.as_str()).collect();
    columns.push("name");
    if ctx.obj.name == USER_OBJECT {
        columns.push("username");
    }
    columns
        .into_iter()
        .filter_map(|column| row.get(column)?.as_str())
        .flat_map(reference_forms)
        .filter(|form| !form.is_empty())
        .collect()
}

/// Ссылается ли строка полем на свой объект по названию или ключу, которые назвали строки выше.
fn refers_to(ctx: &Context<'_>, row: &Map<String, Value>, claimed: &HashSet<String>) -> bool {
    row.iter().any(|(name, value)| {
        let own_reference = ctx.fields.get(name).is_some_and(|f| {
            matches!(f.field_type.as_str(), "lookup" | "masterdetail") && f.references.as_deref() == Some(&ctx.obj.name)
        });
        let Some(text) = value.as_str().filter(|_| own_reference) else { return false };
        !is_record_id(text.trim()) && reference_forms(text).iter().any(|form| claimed.contains(form))
    })
}

fn row_error(error: &ApiError) -> Value {
    json!({ "error": { "code": error.code, "message": error.said(), "field": error.field } })
}

/// Чем строка находит свою запись: Id или значение ключа — так, как значения
/// сравнивает индекс ключа (`lower(btrim(…))` у текста). Нет — строка создаёт запись.
async fn row_identities(
    conn: &mut PgConnection,
    ctx: &Context<'_>,
    rows: &[Map<String, Value>],
) -> Result<Vec<Option<String>>, ApiError> {
    if ctx.mode != Mode::Upsert {
        return Ok(vec![None; rows.len()]);
    }
    let cell_of = |row: &Map<String, Value>, key: &str| -> Option<String> {
        let text = row.get(key)?.as_str()?;
        (!text.trim().is_empty()).then(|| text.to_string())
    };
    let Some(key) = &ctx.key else {
        return Ok(rows.iter().map(|row| cell_of(row, "id").map(|id| id.trim().to_string())).collect());
    };
    let cells: Vec<Option<String>> = rows.iter().map(|row| cell_of(row, key)).collect();
    if ctx.fields.get(key).is_some_and(|f| f.field_type == "text") {
        let texts: Vec<Option<String>> = cells.iter().map(|c| c.as_deref().map(|t| unescape_formula(t).to_string())).collect();
        return Ok(sqlx::query_scalar("SELECT lower(btrim(x)) FROM unnest($1::text[]) WITH ORDINALITY AS u (x, n) ORDER BY n")
            .bind(&texts)
            .fetch_all(&mut *conn)
            .await?);
    }
    Ok(cells
        .iter()
        .map(|c| c.as_deref().and_then(|t| parse_integer(unescape_formula(t.trim())).ok()).map(|n| n.to_string()))
        .collect())
}

/// Строка, готовая к сохранению, или её итог без сохранения (`unchanged`).
enum Prepared {
    Done(Value),
    Save(Entry),
}

/// Колонки, куда писать нельзя, и значения не текстом — ошибка сопоставления
/// или клиента, а не данных: отказ всему запросу. Поле, доступное лишь в новых или лишь в
/// существующих записях, при `upsert` не отказ: решает строка. Колонка `read_only_key` —
/// ключ, который роли не дают задать новой записи, — не отказ: по ней запись ищется.
/// `denied` — строкам и так откажут по правам на объект: здесь отказывает только поле,
/// которое не меняет никто.
fn check_columns(
    rows: &[Map<String, Value>],
    obj: &ObjectMeta,
    fields: &HashMap<String, ImportField>,
    mode: Mode,
    read_only_key: Option<&str>,
    denied: bool,
) -> Result<(), ApiError> {
    for (key, value) in rows.iter().flatten() {
        cell(value, key)?;
        if key == "id" && mode == Mode::Upsert {
            continue;
        }
        let field = fields.get(key).ok_or_else(|| {
            ApiError::bad_request("unknown_field", format!("unknown field \"{key}\"")).with_field(key)
        })?;
        let writable = if denied {
            obj.field(key).is_some_and(|f| !f.read_only)
        } else {
            field.writable(Saving::New) || (mode == Mode::Upsert && field.writable(Saving::Existing))
        };
        if !writable && read_only_key != Some(key.as_str()) {
            return Err(ApiError::bad_request("read_only_field", format!("field \"{key}\" is read-only")).with_field(key));
        }
    }
    Ok(())
}

/// Текст ячейки как есть; `null` — то же, что пустая ячейка.
fn cell<'a>(value: &'a Value, key: &str) -> Result<&'a str, ApiError> {
    match value {
        Value::Null => Ok(""),
        Value::String(text) => Ok(text),
        _ => Err(ApiError::bad_request("invalid_body", format!("the value of \"{key}\" must be text")).with_field(key)),
    }
}

/// Приводит ячейки строки к значениям и находит её запись; ошибка — ошибка строки до сохранения.
async fn prepare_row(conn: &mut PgConnection, ctx: &mut Context<'_>, row: &Map<String, Value>) -> Result<Prepared, ApiError> {
    let id = match (ctx.mode, row.get("id")) {
        (Mode::Upsert, Some(value)) => Some(cell(value, "id")?.trim()).filter(|id| !id.is_empty()),
        _ => None,
    };
    let mut values = Map::new();
    for (key, raw) in row {
        if key == "id" {
            continue;
        }
        let text = cell(raw, key)?;
        if text.trim().is_empty() {
            continue;
        }
        if let Some(value) = convert(conn, ctx, key, text).await.map_err(|e| e.with_field(key))? {
            values.insert(key.clone(), value);
        }
    }

    if let Some(key) = ctx.key.clone() {
        // Пустой ключ, как и пустой Id, — новая запись.
        let Some(value) = values.get(&key).cloned() else { return create_row(ctx, values) };
        let Some(id) = find_by_key(conn, ctx, &key, &value).await? else {
            if ctx.read_only_key {
                return Err(unsettable_key(ctx, &key));
            }
            return create_row(ctx, values);
        };
        // Ключ не пишется: регистр и пробелы из файла не меняют хранимое значение.
        values.remove(&key);
        return update_row(conn, ctx, &id, values, &key).await;
    }
    match id {
        Some(id) => {
            if !is_record_id(id) {
                return Err(ApiError::not_found(format!("record \"{id}\" not found")).with_field("id"));
            }
            update_row(conn, ctx, id, values, "id").await
        }
        None => create_row(ctx, values),
    }
}

/// Правка записи `id` значениями строки; `matched_by` — поле, по которому её нашли
/// (`id` или ключ): к нему относится ответ «записи нет».
async fn update_row(
    conn: &mut PgConnection,
    ctx: &mut Context<'_>,
    id: &str,
    values: Map<String, Value>,
    matched_by: &str,
) -> Result<Prepared, ApiError> {
    let (obj, access) = (ctx.obj, ctx.access);
    let body = Value::Object(values);
    check_own_user(ctx.user, obj, id, Some(&body))?;
    // Записи нет или её не видно — это про колонку, по которой её искали.
    require_record(conn, access, obj, id, Action::Edit, false)
        .await
        .map_err(|e| if e.status == StatusCode::NOT_FOUND { e.with_field(matched_by) } else { e })?;
    if body.as_object().is_some_and(Map::is_empty) {
        return Ok(Prepared::Done(json!({ "id": id, "action": "unchanged" })));
    }
    let current = raw_record(conn, obj, id).await?.unwrap_or(Value::Null);
    check_dependencies(ctx, &body, Some(&current))?;
    Ok(Prepared::Save(Entry { id: Some(id.to_string()), body }))
}

fn create_row(ctx: &Context<'_>, values: Map<String, Value>) -> Result<Prepared, ApiError> {
    let mut body = Value::Object(values);
    // Умолчания пиклистов, которых нет в строке, ставит не база, а форма новой записи —
    // импорт ставит их по общему с пачкой правилу (`crate::picklists`): кандидаты — пиклисты,
    // которые пользователь видит и вправе менять; управляющее поле, скрытое от него, неизвестно.
    let candidates = ctx.fields.values().filter(|f| f.writable(Saving::New)).map(|f| f.name.as_str());
    ctx.picklists.add_defaults(&mut body, candidates, |name| ctx.fields.contains_key(name));
    check_dependencies(ctx, &body, None)?;
    Ok(Prepared::Save(Entry { id: None, body }))
}

/// Сравнение колонки-ключа `t.<column>` с параметром `$<n>`; как видит индекс — `records::key_equals`.
fn key_matches(column: &str, field_type: &str, n: usize) -> String {
    let cast = if field_type == "text" { "text" } else { "bigint" };
    crate::records::key_equals(field_type, &format!("t.{}", quote_ident(column)), &format!("${n}::{cast}"))
}

/// Ошибка строки при поиске по ключу, который роли не дают задать новой записи: записи, которую она вправе
/// править, нет, а создать запись с ключом она не может. Одна и та же для записи, которой нет,
/// которую роли не видно, которую она не вправе править и которая в корзине: иначе ответ
/// раскрыл бы, есть ли запись с таким ключом (создать её роль не может, довод про уникальный
/// индекс к ней не относится).
fn unsettable_key(ctx: &Context<'_>, key: &str) -> ApiError {
    let label = ctx.obj.field(key).map_or(key, |f| f.label.as_str());
    ApiError::bad_request(
        "read_only_field",
        format!("no record that you can edit has this {label}, and you cannot set the {label} of a new record"),
    )
    .with_field(key)
}

/// Запись строки по значению ключа `key`, уже приведённому к типу поля. Ищется без
/// условия доступа и с корзиной: ключ уникален по всей таблице, поэтому запись,
/// которую нельзя менять или которая в корзине, — ошибка строки, а не новая запись.
async fn find_by_key(conn: &mut PgConnection, ctx: &Context<'_>, key: &str, value: &Value) -> Result<Option<String>, ApiError> {
    let (obj, access) = (ctx.obj, ctx.access);
    let field = obj.field(key).ok_or_else(|| ApiError::bad_request("invalid_key", "unknown key").with_field("key"))?;
    let text = match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    let readable = access.row_condition(&obj.name, Action::Read);
    let sql = format!(
        "SELECT t.id::text, t.is_deleted, coalesce(({readable}) AND CASE
                    WHEN t.is_deleted THEN {} AND NOT EXISTS (SELECT 1 FROM crm.cascade_delete x WHERE x.record_id = t.id)
                    ELSE {} END, false)
           FROM {} t WHERE {} LIMIT 1",
        // Как в самой корзине (`recycle_bin.rs`): записи, которые пользователь вправе удалить,
        // кроме ушедших вслед за главной — их по отдельности ни видно, ни вернуть.
        access.row_condition(&obj.name, Action::Delete),
        access.row_condition(&obj.name, Action::Edit),
        obj.table(),
        key_matches(key, &field.field_type, 1)
    );
    let found: Option<(String, bool, bool)> =
        sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(&text).fetch_optional(&mut *conn).await?;
    match found {
        None => Ok(None),
        Some((_, true, _) | (_, false, false)) if ctx.read_only_key => Err(unsettable_key(ctx, key)),
        // О корзине — только тому, кому запись в ней видна (MC-20): остальным удалённая и
        // недоступная запись неразличимы.
        Some((_, true, true)) => Err(ApiError::conflict(
            "deleted_record",
            format!("the record with this {} is in the Recycle Bin; restore it or change the key", field.label),
        )
        .with_field(key)),
        Some((_, _, false)) => Err(ApiError::forbidden(format!(
            "a record with this {} exists, but you cannot edit it",
            field.label
        ))
        .with_field(key)),
        Some((id, false, true)) => Ok(Some(id)),
    }
}

fn invalid(message: impl Into<String>) -> ApiError {
    ApiError::bad_request("invalid_value", message)
}

/// Текст ячейки — значением поля для тела сохранения; `None` — значения нет
/// (мульти-пиклист из одних `;`). Текст полей-строк берётся как есть, у
/// остальных пробелы по краям не в счёт. Апостроф, который экспорт ставит перед
/// «формулой», снимается у всех.
async fn convert(conn: &mut PgConnection, ctx: &mut Context<'_>, key: &str, raw: &str) -> Result<Option<Value>, ApiError> {
    let field = &ctx.fields[key];
    let text = unescape_formula(raw.trim());
    let value = match field.field_type.as_str() {
        "integer" => parse_integer(text).map(Value::from),
        "decimal" if ctx.decimal_comma && dot_may_group(text) => Err(invalid(format!(
            "\"{text}\" is ambiguous: other numbers in the file have a decimal comma. Write it without the dot, or as \"{text}0\" if the dot is decimal"
        ))),
        "decimal" => parse_decimal(text, field.precision, field.scale).map(Value::String),
        "checkbox" => parse_checkbox(text).map(Value::Bool),
        "date" => parse_date(text).map(Value::String),
        "datetime" => {
            let (local, zone) = parse_datetime(text)?;
            match zone {
                Some(zone) => Ok(Value::String(format!("{local}{zone}"))),
                None => Ok(sqlx::query_scalar("SELECT to_jsonb(($1::timestamp AT TIME ZONE $2))")
                    .bind(&local)
                    .bind(&ctx.time_zone)
                    .fetch_one(conn)
                    .await?),
            }
        }
        "picklist" => picklist_value(&ctx.obj.name, field, text).map(Value::String),
        attributes::FIELD_TYPE => attributes::parse(&Value::from(text), &field.name).map(Value::Object),
        "multipicklist" => {
            let mut chosen: Vec<String> = Vec::new();
            for part in text.split(';').map(str::trim).filter(|p| !p.is_empty()) {
                let value = picklist_value(&ctx.obj.name, field, part)?;
                if !chosen.contains(&value) {
                    chosen.push(value);
                }
            }
            if chosen.is_empty() {
                return Ok(None);
            }
            Ok(Value::from(chosen))
        }
        "lookup" | "masterdetail" => match field.references.clone() {
            Some(target) => resolve_reference(conn, ctx, &target, text).await.map(Value::String),
            None => Ok(Value::String(text.to_string())),
        },
        _ => {
            let text = unescape_formula(raw);
            if let Some(length) = field.length
                && text.chars().count() as i64 > length
            {
                return Err(invalid(format!("the text is longer than {length} characters")));
            }
            Ok(Value::String(text.to_string()))
        }
    };
    value.map(Some)
}

/// Экспорт ставит апостроф перед текстом, который Excel принял бы за формулу.
fn unescape_formula(text: &str) -> &str {
    match text.strip_prefix('\'') {
        Some(rest) if rest.starts_with(['=', '+', '-', '@', '\t', '\r']) => rest,
        _ => text,
    }
}

/// Цифры без пробелов внутри (в том числе неразрывных): «1 234» → «1234».
fn without_spaces(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace() && *c != '\u{a0}' && *c != '\u{202f}').collect()
}

fn parse_integer(text: &str) -> Result<i64, ApiError> {
    without_spaces(text).parse::<i64>().map_err(|_| invalid(format!("\"{text}\" is not a whole number")))
}

/// Число, по которому видно, что запятая в файле отделяет дробную часть, а точка — тысячи: «12,5», «1.234,56», «1.234.567».
/// То же правило — у клиента (`usesDecimalComma`, `web/src/lib/csvImport.ts`).
fn uses_decimal_comma(text: &str) -> bool {
    let compact = without_spaces(text);
    let digits = compact.strip_prefix(['-', '+']).unwrap_or(&compact);
    if !digits.starts_with(|c: char| c.is_ascii_digit()) || !digits.bytes().all(|b| b.is_ascii_digit() || b == b'.' || b == b',') {
        return false;
    }
    match digits.split_once(',') {
        // «12,500» само неоднозначно.
        Some((whole, fraction)) => !fraction.is_empty() && !fraction.contains([',', '.']) && (whole.contains('.') || fraction.len() != 3),
        None => digits.matches('.').count() > 1,
    }
}

/// «12.500»: точка может отделять тысячи. У «0.500» и «1234.500» — нет.
fn dot_may_group(text: &str) -> bool {
    let compact = without_spaces(text);
    let digits = compact.strip_prefix(['-', '+']).unwrap_or(&compact);
    let all_digits = |part: &str| part.bytes().all(|b| b.is_ascii_digit());
    digits.split_once('.').is_some_and(|(whole, fraction)| {
        (1..=3).contains(&whole.len()) && !whole.starts_with('0') && fraction.len() == 3 && all_digits(whole) && all_digits(fraction)
    })
}

/// Десятичное число как текст для базы. Дробная часть — после `.` или `,`; если
/// есть оба знака, дробный — последний, а другой разделяет тысячи.
fn parse_decimal(text: &str, precision: Option<i64>, scale: Option<i64>) -> Result<String, ApiError> {
    let compact = without_spaces(text);
    let decimal_mark = match (compact.rfind('.'), compact.rfind(',')) {
        (Some(dot), Some(comma)) => Some(if dot > comma { '.' } else { ',' }),
        (Some(_), None) => Some('.'),
        (None, Some(_)) => Some(','),
        (None, None) => None,
    };
    let normalized: String = match decimal_mark {
        Some(mark) => {
            let grouping = if mark == '.' { ',' } else { '.' };
            compact.chars().filter(|c| *c != grouping).map(|c| if c == mark { '.' } else { c }).collect()
        }
        None => compact.clone(),
    };
    let not_number = || invalid(format!("\"{text}\" is not a number"));
    // «12,500»: тысячи по-английски или 12,5 по-русски — не угадывать.
    if let (None, Some(comma)) = (compact.find('.'), compact.find(','))
        && compact.rfind(',') == Some(comma)
        && compact.len() - comma - 1 == 3
    {
        return Err(invalid(format!("\"{text}\" is ambiguous: write it without the comma or with a decimal point")));
    }
    let digits = normalized.strip_prefix(['-', '+']).unwrap_or(&normalized);
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    if whole.is_empty() && fraction.is_empty()
        || !whole.bytes().all(|b| b.is_ascii_digit())
        || !fraction.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(not_number());
    }
    if let (Some(precision), Some(scale)) = (precision, scale) {
        let significant = whole.trim_start_matches('0');
        // База округлит дробную часть до scale знаков: 99.999 при scale 2 — уже 100.00.
        let kept = fraction.get(..scale.max(0) as usize).unwrap_or(fraction);
        let rounds_up = fraction.as_bytes().get(kept.len()).is_some_and(|d| *d >= b'5');
        let carry = rounds_up && kept.len() == scale.max(0) as usize && kept.bytes().all(|d| d == b'9');
        let grows = carry && significant.bytes().all(|d| d == b'9');
        let whole_digits = (significant.len() + usize::from(grows)) as i64;
        if whole_digits > precision - scale {
            return Err(invalid(format!("\"{text}\" is too large: at most {} digits before the decimal point", precision - scale)));
        }
    }
    Ok(normalized)
}

fn parse_checkbox(text: &str) -> Result<bool, ApiError> {
    match text.to_lowercase().as_str() {
        "true" | "yes" | "y" | "1" | "да" => Ok(true),
        "false" | "no" | "n" | "0" | "нет" => Ok(false),
        _ => Err(invalid(format!("\"{text}\" is not yes or no"))),
    }
}

fn parse_date(text: &str) -> Result<String, ApiError> {
    let (y, m, d) = date_parts(text)
        .ok_or_else(|| invalid(format!("\"{text}\" is not a date: use YYYY-MM-DD or DD.MM.YYYY")))?;
    Ok(format!("{y:04}-{m:02}-{d:02}"))
}

/// Дата со временем: `YYYY-MM-DDTHH:MM:SS` и пояс, если он указан (`Z`, `+03:00`).
fn parse_datetime(text: &str) -> Result<(String, Option<String>), ApiError> {
    let error = || {
        invalid(format!("\"{text}\" is not a date and time: use YYYY-MM-DD HH:MM[:SS] or DD.MM.YYYY HH:MM[:SS]"))
    };
    let (date, rest) = text.split_once(['T', 't', ' ']).ok_or_else(error)?;
    let (y, m, d) = date_parts(date).ok_or_else(error)?;
    let rest = rest.trim();
    let zone_at = rest.find(['Z', 'z', '+', '-']);
    let (time, zone) = match zone_at {
        Some(at) => (&rest[..at], Some(&rest[at..])),
        None => (rest, None),
    };
    let parts: Vec<&str> = time.trim().split(':').collect();
    let number = |part: &str, short: bool| {
        let fits = part.len() == 2 || short && part.len() == 1;
        (fits && part.bytes().all(|b| b.is_ascii_digit())).then(|| part.parse::<u32>().ok()).flatten()
    };
    // Час бывает одной цифрой: так время пишет русский Excel («9:30»).
    let (h, min, s) = match parts[..] {
        [h, min] => (number(h, true), number(min, false), Some(0)),
        [h, min, s] => (number(h, true), number(min, false), number(s.split('.').next().unwrap_or(s), false)),
        _ => (None, None, None),
    };
    let (Some(h), Some(min), Some(s)) = (h, min, s) else { return Err(error()) };
    if h > 23 || min > 59 || s > 59 {
        return Err(error());
    }
    let zone = match zone {
        None => None,
        Some("Z" | "z") => Some("Z".to_string()),
        Some(zone) => {
            let sign = &zone[..1];
            let mut digits = zone[1..].replace(':', "");
            if digits.len() == 2 {
                digits.push_str("00");
            }
            let valid = digits.len() == 4 && digits.bytes().all(|b| b.is_ascii_digit());
            if !valid || digits[..2].parse::<u32>().unwrap_or(99) > 14 || digits[2..].parse::<u32>().unwrap_or(99) > 59 {
                return Err(error());
            }
            Some(format!("{sign}{}:{}", &digits[..2], &digits[2..]))
        }
    };
    Ok((format!("{y:04}-{m:02}-{d:02}T{h:02}:{min:02}:{s:02}"), zone))
}

/// Значение пиклиста по API-значению, затем по подписи без учёта регистра;
/// только активные.
fn picklist_value(object: &str, field: &ImportField, text: &str) -> Result<String, ApiError> {
    let values: Vec<&PicklistValue> = field.picklist_values.iter().flatten().filter(|v| v.active).collect();
    let lower = text.to_lowercase();
    // Два значения с одинаковым переводом: какое из них в файле, не узнать, а первое попавшееся испортило бы запись.
    let translated: Vec<&&PicklistValue> =
        values.iter().filter(|v| language::value(object, &field.name, &v.value, &v.label).to_lowercase() == lower).collect();
    values
        .iter()
        .find(|v| v.value == text)
        .or_else(|| values.iter().find(|v| v.label.to_lowercase() == lower))
        // Файл, выгруженный на языке пользователя, загружается им же.
        .or_else(|| if translated.len() == 1 { Some(translated[0]) } else { None })
        .or_else(|| values.iter().find(|v| v.value.to_lowercase() == lower))
        .map(|v| v.value.clone())
        .ok_or_else(|| {
            invalid(if translated.len() > 1 { format!("\"{text}\" is the name of several values of this picklist") } else { format!("\"{text}\" is not a value of this picklist") })
        })
}

/// Значения зависимых пиклистов должны быть разрешены значением управляющего
/// поля в итоговой записи: из строки, иначе из записи до правки, а у новой —
/// значение по умолчанию (у флажка; у пиклиста его ставит форма, а не база).
///
/// Проверяются зависимые поля из строки, а при правке — и те, что остаются как
/// были, если строка меняет их управляющее поле.
fn check_dependencies(ctx: &Context<'_>, body: &Value, current: Option<&Value>) -> Result<(), ApiError> {
    let mut names: Vec<&String> = ctx.fields.keys().collect();
    names.sort();
    for name in names {
        let field = &ctx.fields[name];
        let (Some(controlling), Some(dependencies)) = (&field.controlling_field, &field.dependencies) else {
            continue;
        };
        // Управляющее поле скрыто от пользователя: значения зависимого не проверяются,
        // иначе ошибка выдала бы, какие значения оно разрешает.
        if !ctx.fields.contains_key(controlling) {
            continue;
        }
        let value = match (body.get(name), current) {
            (Some(value), _) => value,
            (None, Some(current)) if body.get(controlling).is_some() => &current[name.as_str()],
            _ => continue,
        };
        let allowed = ctx.picklists.controlling_key(controlling, body, current).and_then(|key| dependencies.get(&key));
        let chosen = picklists::chosen(value);
        if let Some(bad) = chosen.iter().find(|v| !allowed.is_some_and(|a| a.iter().any(|x| x == *v))) {
            let label = ctx.fields[name].picklist_values.iter().flatten().find(|v| v.value == *bad).map_or(*bad, |v| &v.label);
            return Err(invalid(format!(
                "\"{label}\" is not allowed for the value of the controlling field \"{controlling}\""
            ))
            .with_field(name));
        }
    }
    Ok(())
}

/// Ключи объекта `target`, видимые пользователю: (колонка, тип) — один раз на пачку.
/// По скрытому от него ключу запись не ищется.
async fn target_keys(conn: &mut PgConnection, ctx: &mut Context<'_>, target: &str) -> Result<Vec<(String, String)>, ApiError> {
    if let Some(keys) = ctx.keys.get(target) {
        return Ok(keys.clone());
    }
    let mut keys: Vec<(String, String)> = sqlx::query_as(
        "SELECT column_name, type FROM crm.field
          WHERE object_rel = ('crm.' || quote_ident($1))::regclass AND is_external_id
          ORDER BY column_name",
    )
    .bind(target)
    .fetch_all(&mut *conn)
    .await?;
    keys.retain(|(column, _)| !ctx.access.field_hidden(target, column));
    ctx.keys.insert(target.to_string(), keys.clone());
    Ok(keys)
}

/// Id записи объекта `target` по её Id, по ключам объекта (External ID) или
/// названию (у пользователей — ещё и по логину). Ищется среди видимых пользователю
/// записей не из корзины. Целочисленный ключ участвует, только если текст — целое.
async fn resolve_reference(
    conn: &mut PgConnection,
    ctx: &mut Context<'_>,
    target: &str,
    text: &str,
) -> Result<String, ApiError> {
    if is_record_id(text) {
        // Невидимая запись и запись в корзине — как несуществующие: ответ не выдаёт, что они есть.
        let sql = format!(
            "SELECT EXISTS (SELECT 1 FROM crm.{} t WHERE t.id = $1 AND NOT t.is_deleted AND {})",
            quote_ident(target),
            ctx.access.row_condition(target, Action::Read)
        );
        let exists: bool = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(text).fetch_one(&mut *conn).await?;
        if exists {
            // Можно ли менять главную запись master-detail, проверит сохранение.
            return Ok(text.to_string());
        }
    }
    let key = (target.to_string(), text.to_lowercase());
    if let Some(id) = ctx.names.get(&key) {
        return Ok(id.clone());
    }
    let label = ctx.access.label(target).to_string();

    // Целочисленный ключ — только если текст — целое число; параметры — по порядку:
    // текст, затем число (неиспользованный параметр база не примет).
    let number = parse_integer(text).ok();
    let keys: Vec<(String, String)> = target_keys(conn, ctx, target)
        .await?
        .into_iter()
        .filter(|(_, field_type)| field_type == "text" || number.is_some())
        .collect();
    let mut binds: Vec<String> = Vec::new();
    if keys.iter().any(|(_, t)| t == "text") {
        binds.push(text.to_string());
    }
    if let Some(number) = number.filter(|_| keys.iter().any(|(_, t)| t != "text")) {
        binds.push(number.to_string());
    }
    let matches: Vec<String> = keys
        .iter()
        .map(|(column, field_type)| {
            let n = if field_type == "text" { 1 } else { binds.len() };
            key_matches(column, field_type, n)
        })
        .collect();
    if !matches.is_empty() {
        // У каждого ключа не больше одной записи; разные ключи могут найти разные.
        let sql = format!(
            "SELECT DISTINCT t.id::text FROM crm.{} t
              WHERE NOT t.is_deleted AND ({}) AND {}
              LIMIT 2",
            quote_ident(target),
            matches.join(" OR "),
            ctx.access.condition(target, Action::Read)
        );
        let mut query = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false);
        for value in &binds {
            query = query.bind(value);
        }
        let found: Vec<String> = query.fetch_all(&mut *conn).await?;
        match &found[..] {
            [id] => {
                ctx.names.insert(key, id.clone());
                return Ok(id.clone());
            }
            [] => {}
            _ => {
                return Err(ApiError::bad_request(
                    "ambiguous_reference",
                    format!("\"{text}\" matches several {label} records by different keys; use the Id"),
                ));
            }
        }
    }

    let by_login = if target == USER_OBJECT { " OR lower(t.username) = lower($1)" } else { "" };
    let sql = format!(
        "SELECT t.id::text FROM crm.{} t
          WHERE NOT t.is_deleted AND (lower(t.name) = lower($1){by_login}) AND {}
          ORDER BY t.id LIMIT 2",
        quote_ident(target),
        ctx.access.condition(target, Action::Read)
    );
    let found: Vec<String> = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(text).fetch_all(&mut *conn).await?;
    match &found[..] {
        [id] => {
            ctx.names.insert(key, id.clone());
            Ok(id.clone())
        }
        [] => Err(ApiError::bad_request("invalid_reference", format!("no {label} named \"{text}\""))),
        _ => Err(ApiError::bad_request(
            "ambiguous_reference",
            format!("several {label} records are named \"{text}\"; use the Id"),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decimals() {
        assert_eq!(parse_decimal("1 234,50", Some(18), Some(2)).unwrap(), "1234.50");
        assert_eq!(parse_decimal("1,234.5", None, None).unwrap(), "1234.5");
        assert_eq!(parse_decimal("1.234,5", None, None).unwrap(), "1234.5");
        assert_eq!(parse_decimal("-0.5", None, None).unwrap(), "-0.5");
        assert_eq!(parse_decimal("12", None, None).unwrap(), "12");
        assert!(parse_decimal("12a", None, None).is_err());
        assert!(parse_decimal("-", None, None).is_err());
        assert!(parse_decimal("1.2.3", None, None).is_err());
        assert!(parse_decimal("1000", Some(4), Some(2)).is_err());
        assert_eq!(parse_decimal("99.994", Some(4), Some(2)).unwrap(), "99.994");
        // Округлится до 100.00 — не помещается.
        assert!(parse_decimal("99.995", Some(4), Some(2)).is_err());
        assert_eq!(parse_decimal("9.995", Some(4), Some(2)).unwrap(), "9.995");
        assert!(parse_decimal("12,500", None, None).is_err());
        assert_eq!(parse_decimal("12,50", None, None).unwrap(), "12.50");
        assert_eq!(parse_decimal("12,500.5", None, None).unwrap(), "12500.5");
        for text in ["12,5", "-0,25", "1.234,56", "1 234,5", "1.234.567", "1,2345"] {
            assert!(uses_decimal_comma(text), "{text}");
        }
        for text in ["12,500", "12.5", "1,234.5", "1,234,567", "a,b", ",", "", "2026,"] {
            assert!(!uses_decimal_comma(text), "{text}");
        }
        for (text, may) in [("12.500", true), ("-1.000", true), ("0.500", false), ("1234.500", false), ("12.50", false), ("1.234.567", false)] {
            assert_eq!(dot_may_group(text), may, "{text}");
        }
    }

    #[test]
    fn integers_and_checkboxes() {
        assert_eq!(parse_integer("1\u{a0}200").unwrap(), 1200);
        assert_eq!(parse_integer("-7").unwrap(), -7);
        assert!(parse_integer("1.5").is_err());
        assert!(parse_checkbox("Yes").unwrap());
        assert!(!parse_checkbox("НЕТ").unwrap());
        assert!(parse_checkbox("maybe").is_err());
    }

    #[test]
    fn dates() {
        assert_eq!(parse_date("2026-02-28").unwrap(), "2026-02-28");
        assert_eq!(parse_date("5.3.2024").unwrap(), "2024-03-05");
        assert_eq!(parse_date("29.02.2024").unwrap(), "2024-02-29");
        assert!(parse_date("29.02.2023").is_err());
        assert!(parse_date("2026-13-01").is_err());
        assert!(parse_date("03/05/2024").is_err());
    }

    #[test]
    fn datetimes() {
        assert_eq!(parse_datetime("2026-12-15 09:30").unwrap(), ("2026-12-15T09:30:00".into(), None));
        assert_eq!(parse_datetime("2026-12-15T09:30:05Z").unwrap(), ("2026-12-15T09:30:05".into(), Some("Z".into())));
        assert_eq!(
            parse_datetime("15.12.2026 09:30:05 +0300").unwrap(),
            ("2026-12-15T09:30:05".into(), Some("+03:00".into()))
        );
        assert_eq!(
            parse_datetime("2026-12-15T09:30:05.123-05:30").unwrap(),
            ("2026-12-15T09:30:05".into(), Some("-05:30".into()))
        );
        assert!(parse_datetime("2026-12-15").is_err());
        assert!(parse_datetime("2026-12-15 24:00").is_err());
        assert_eq!(parse_datetime("15.12.2026 9:05").unwrap(), ("2026-12-15T09:05:00".into(), None));
        assert_eq!(parse_datetime("2026-12-15 09:30+03").unwrap(), ("2026-12-15T09:30:00".into(), Some("+03:00".into())));
        assert!(parse_datetime("2026-12-15 9:5").is_err());
    }

    #[test]
    fn formula_escape() {
        assert_eq!(unescape_formula("'=SUM(A1)"), "=SUM(A1)");
        assert_eq!(unescape_formula("'-5"), "-5");
        assert_eq!(unescape_formula("'quoted'"), "'quoted'");
        assert_eq!(unescape_formula("plain"), "plain");
    }
}
