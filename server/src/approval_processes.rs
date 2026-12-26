//! Настройка процессов согласования (MC-33, контракт — `docs/approvals.md`): хранение и проверка. Исполняет их
//! [`crate::approvals`].

use std::collections::{BTreeSet, HashSet};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, is_admin_object};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::filter::Filter;
use crate::meta::{ObjectMeta, load_object};
use crate::price_rules::{OrderBody, check_condition, invalid, no_conditions, split, walk};
use crate::records::{check_references, typed};
use crate::{AppState, begin_as};

/// Процессов у объекта: условие каждого проверяется при отправке и сохранении.
const MAX_PROCESSES: i64 = 20;
const MAX_LEVELS: usize = 20;
/// Полей, за которыми уровень следит сверх условия.
const MAX_WATCHED: usize = 20;

/// Когда процесс меняет поля записи.
const STEPS: [&str; 4] = ["submit", "approve", "reject", "withdraw"];

/// Кто решает на уровне.
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Approver {
    User { id: String },
    Role { id: String },
    Group { id: String },
    /// Руководитель отправителя.
    Manager,
    /// Пользователь из поля записи.
    Field { field: String },
}

/// Уровень в запросе и в базе.
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct LevelBody {
    /// Ставит сервер; по нему уровень узнают при повторной отправке.
    #[serde(default)]
    pub id: Option<String>,
    pub label: String,
    /// Когда уровень нужен; ни одного — всегда.
    #[serde(default = "no_conditions")]
    pub condition: Value,
    /// Поля, смена которых требует согласовать заново, кроме тех, что в условии.
    #[serde(default)]
    pub watch: Vec<String>,
    pub approver: Approver,
    /// Нужны решения всех, а не одного.
    #[serde(default)]
    pub everyone: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProcessBody {
    label: String,
    #[serde(default)]
    active: bool,
    #[serde(default = "no_conditions")]
    condition: Value,
    levels: Vec<LevelBody>,
    #[serde(default)]
    updates: Map<String, Value>,
}

fn label(text: &str, field: &str) -> Result<String, ApiError> {
    let text = text.trim();
    if (1..=80).contains(&text.chars().count()) {
        return Ok(text.to_string());
    }
    Err(invalid("the name must have 1 to 80 characters", field))
}

/// Условие процесса или уровня.
async fn check_filter(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    condition: &Value,
    used: &mut BTreeSet<(String, String)>,
) -> Result<bool, ApiError> {
    let filter = Filter::conditions_from_json(condition.clone())?;
    if filter.is_personal() {
        let message = "the condition cannot depend on who looks at the record: compare with a user instead of \"me\"";
        return Err(ApiError::bad_request("invalid_filter", message));
    }
    check_condition(conn, access, obj, condition, used).await?;
    Ok(filter.is_empty())
}

impl ProcessBody {
    /// Проверяет процесс и отдаёт поля, которые он называет. `known` — Id уровней, какие у него уже есть.
    async fn check(
        &mut self,
        conn: &mut PgConnection,
        access: &Access,
        obj: &ObjectMeta,
        known: &HashSet<String>,
    ) -> Result<BTreeSet<(String, String)>, ApiError> {
        self.label = label(&self.label, "label")?;
        let mut used = BTreeSet::new();
        check_filter(conn, access, obj, &self.condition, &mut used).await?;
        if self.levels.is_empty() || self.levels.len() > MAX_LEVELS {
            return Err(invalid(format!("a process has 1 to {MAX_LEVELS} levels"), "levels"));
        }
        let mut seen = HashSet::new();
        for (index, level) in self.levels.iter_mut().enumerate() {
            check_level(conn, access, obj, level, &mut used).await.map_err(|error| ApiError {
                message: format!("level {}: {}", index + 1, error.message),
                field: Some("levels".to_string()),
                ..error
            })?;
            if !level.id.as_ref().is_some_and(|id| known.contains(id) && !seen.contains(id)) {
                level.id = Some(sqlx::query_scalar("SELECT gen_random_uuid()::text").fetch_one(&mut *conn).await?);
            }
            seen.extend(level.id.clone());
        }
        for (step, values) in &self.updates {
            if !STEPS.contains(&step.as_str()) {
                return Err(invalid(format!("unknown step \"{step}\": use {}", STEPS.join(", ")), "updates"));
            }
            let values = values.as_object().ok_or_else(|| invalid("the updates must be fields and their values", "updates"))?;
            for name in values.keys() {
                let field = obj.field(name).ok_or_else(|| invalid(format!("unknown field \"{name}\""), "updates"))?;
                // Главную запись меняют переносом, а не согласованием.
                if field.read_only || field.system || field.field_type == "masterdetail" {
                    return Err(invalid(format!("the process cannot change the field \"{}\"", field.label), "updates"));
                }
                used.insert((obj.name.clone(), name.clone()));
            }
            let values = Value::Object(values.clone());
            check_references(conn, access, obj, &values, None).await.map_err(|e| ApiError { field: Some("updates".into()), ..e })?;
            // Последним: негодное значение отвергает база, и транзакция на этом кончается.
            typed(conn, obj, &values).await.map_err(|e| ApiError { field: Some("updates".into()), ..e })?;
        }
        Ok(used)
    }
}

async fn check_level(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    level: &mut LevelBody,
    used: &mut BTreeSet<(String, String)>,
) -> Result<(), ApiError> {
    level.label = label(&level.label, "levels")?;
    let always = check_filter(conn, access, obj, &level.condition, used).await?;
    let mut names = HashSet::new();
    level.watch.retain(|path| names.insert(path.clone()));
    if level.watch.len() > MAX_WATCHED {
        return Err(invalid(format!("watch at most {MAX_WATCHED} fields"), "levels"));
    }
    for path in &level.watch {
        walk(conn, access, obj, path, used).await?;
    }
    if always && level.watch.is_empty() {
        let message = "add a condition or a field to watch: otherwise the approval would survive any change of the record";
        return Err(invalid(message, "levels"));
    }
    let missing = |message: &str| Err(invalid(message, "levels"));
    match &level.approver {
        Approver::User { id } => {
            let sql = "SELECT EXISTS (SELECT 1 FROM crm.app_user WHERE id = $1 AND NOT is_deleted AND id <> crm.system_user_id())";
            if !sqlx::query_scalar::<_, bool>(sql).bind(id).fetch_one(&mut *conn).await? {
                return missing("choose the user who approves");
            }
        }
        Approver::Role { id } => {
            let sql = "SELECT EXISTS (SELECT 1 FROM crm.role WHERE id = $1 AND NOT is_deleted)";
            if !sqlx::query_scalar::<_, bool>(sql).bind(id).fetch_one(&mut *conn).await? {
                return missing("choose the role who approves");
            }
        }
        Approver::Group { id } => {
            let sql = "SELECT EXISTS (SELECT 1 FROM crm.user_group WHERE id = $1 AND NOT is_deleted)";
            if !sqlx::query_scalar::<_, bool>(sql).bind(id).fetch_one(&mut *conn).await? {
                return missing("choose the group who approves");
            }
        }
        Approver::Manager => {}
        Approver::Field { field } => {
            let (_, found) = walk(conn, access, obj, field, used).await?;
            if found.references.as_deref() != Some("app_user") {
                return Err(invalid(format!("the field \"{}\" does not hold a user", found.label), "levels"));
            }
        }
    }
    if level.everyone && !matches!(level.approver, Approver::Role { .. } | Approver::Group { .. }) {
        return Err(invalid("only a role or a group can need the decisions of everyone", "levels"));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// API: только администратор.
// ---------------------------------------------------------------------------

/// Уровень вместе с названием согласующего.
const LEVELS_JSON: &str = "(SELECT jsonb_agg(CASE WHEN x.level -> 'approver' ->> 'kind' IN ('user', 'role', 'group')
        THEN jsonb_set(x.level, '{approver,name}', coalesce(to_jsonb(CASE x.level -> 'approver' ->> 'kind'
            WHEN 'user' THEN (SELECT u.name FROM crm.app_user u WHERE u.id = x.level -> 'approver' ->> 'id')
            WHEN 'role' THEN (SELECT r.name FROM crm.role r WHERE r.id = x.level -> 'approver' ->> 'id')
            ELSE (SELECT g.name FROM crm.user_group g WHERE g.id = x.level -> 'approver' ->> 'id') END), 'null'))
        ELSE x.level END ORDER BY x.n)
   FROM jsonb_array_elements(p.levels) WITH ORDINALITY AS x (level, n))";

/// Процессы объекта по порядку; `id` — один из них.
async fn read(conn: &mut PgConnection, obj: &ObjectMeta, id: Option<&str>) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT jsonb_build_object('id', p.id, 'label', p.label, 'active', p.is_active, 'condition', p.condition,
                    'levels', {LEVELS_JSON}, 'updates', p.updates, 'last_modified_date', p.last_modified_date,
                    'last_modified_by', (SELECT u.name FROM crm.app_user u WHERE u.id = p.last_modified_by_id))
           FROM crm.approval_process p
          WHERE p.object_rel = $1::regclass AND ($2::text IS NULL OR p.id::text = $2)
          ORDER BY p.position, lower(p.label)"
    );
    Ok(sqlx::query_scalar(AssertSqlSafe(sql)).bind(obj.table()).bind(id).fetch_all(conn).await?)
}

async fn read_one(conn: &mut PgConnection, obj: &ObjectMeta, id: &str) -> Result<Value, ApiError> {
    read(conn, obj, Some(id))
        .await?
        .pop()
        .ok_or_else(|| ApiError::not_found(format!("approval process \"{id}\" not found")))
}

/// Правки процессов объекта идут по очереди: порядок и предел числа считаются по всем. С правкой формул — тоже
/// ([`moving`] видит и те, и другие).
async fn lock(conn: &mut PgConnection, obj: &ObjectMeta) -> Result<(), ApiError> {
    crate::formula::lock(conn).await?;
    sqlx::query("SELECT 1 FROM crm.object_type WHERE rel = $1::regclass FOR NO KEY UPDATE")
        .bind(obj.table())
        .execute(conn)
        .await?;
    Ok(())
}

/// Записывает процесс; `id` нет — новый, последним. Ответ — его Id.
async fn save(
    conn: &mut PgConnection,
    user: &CurrentUser,
    obj: &ObjectMeta,
    id: Option<&str>,
    body: &mut ProcessBody,
) -> Result<String, ApiError> {
    let access = Access::load(conn, user).await?;
    let known: HashSet<String> = match id {
        None => HashSet::new(),
        Some(id) => read_one(conn, obj, id).await?["levels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|level| level["id"].as_str().map(str::to_string))
            .collect(),
    };
    let used = body.check(conn, &access, obj, &known).await?;
    if id.is_none() {
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.approval_process WHERE object_rel = $1::regclass")
            .bind(obj.table())
            .fetch_one(&mut *conn)
            .await?;
        if count >= MAX_PROCESSES {
            let text = format!("an object can have at most {MAX_PROCESSES} approval processes");
            return Err(ApiError::bad_request("too_many_processes", text));
        }
        sqlx::query("SELECT crm.add_approval_status($1::regclass)").bind(obj.table()).execute(&mut *conn).await?;
    }
    let sql = match id {
        None => {
            "INSERT INTO crm.approval_process (label, is_active, condition, levels, updates, last_modified_by_id, object_rel, position)
             VALUES ($1, $2, $3, $4, $5, $6, $7::regclass,
                     (SELECT coalesce(max(position), 0) + 1 FROM crm.approval_process WHERE object_rel = $7::regclass))
             RETURNING id::text, $8::text"
        }
        Some(_) => {
            "UPDATE crm.approval_process
                SET label = $1, is_active = $2, condition = $3, levels = $4, updates = $5, last_modified_by_id = $6,
                    last_modified_date = now()
              WHERE object_rel = $7::regclass AND id::text = $8 RETURNING id::text, $8::text"
        }
    };
    let (id, _): (String, Option<String>) = sqlx::query_as(sql)
        .bind(&body.label)
        .bind(body.active)
        .bind(&body.condition)
        .bind(json!(body.levels))
        .bind(json!(body.updates))
        .bind(&user.id)
        .bind(obj.table())
        .bind(id)
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| {
            if e.as_database_error().and_then(|e| e.constraint()) == Some("approval_process_label_key") {
                let text = format!("an approval process named \"{}\" already exists", body.label);
                return ApiError::conflict("duplicate_value", text).with_field("label");
            }
            e.into()
        })?;
    let (rels, columns) = split(&used);
    sqlx::query("DELETE FROM crm.approval_process_field WHERE process_id = $1::uuid").bind(&id).execute(&mut *conn).await?;
    sqlx::query(
        "INSERT INTO crm.approval_process_field (process_id, used_rel, used_column)
         SELECT $1::uuid, u.rel::regclass, u.col FROM unnest($2::text[], $3::text[]) AS u (rel, col)",
    )
    .bind(&id)
    .bind(rels)
    .bind(columns)
    .execute(&mut *conn)
    .await?;
    if let Some((_, field)) = moving(conn).await? {
        let text = format!("\"{field}\" changes with time, so a decision about it would not last: compare the date itself instead");
        return Err(ApiError::bad_request("validation_failed", text).with_field(field));
    }
    Ok(id)
}

/// Процесс и его поле, которое зависит от `TODAY()` или `NOW()`: такое меняется само, и завтра согласованное вчера уже
/// считалось бы другим.
pub async fn moving(conn: &mut PgConnection) -> Result<Option<(String, String)>, ApiError> {
    Ok(sqlx::query_as(
        "SELECT p.label, u.used_column
           FROM crm.approval_process p JOIN crm.approval_process_field u ON u.process_id = p.id
          WHERE EXISTS (SELECT 1 FROM crm.fields_behind(ARRAY[u.used_rel], ARRAY[u.used_column]) b
                          JOIN crm.formula x ON x.object_rel = b.used_rel AND x.column_name = b.used_column
                         WHERE strpos(x.sql, 'now()') > 0)
          ORDER BY p.label, u.used_column LIMIT 1",
    )
    .fetch_optional(conn)
    .await?)
}

/// Объект, записи которого согласуют. Пользователей, роли и группы ведёт администратор, и согласовывать там нечего.
async fn object(conn: &mut PgConnection, name: &str) -> Result<ObjectMeta, ApiError> {
    let obj = load_object(conn, name).await?;
    if is_admin_object(&obj.name) {
        return Err(ApiError::bad_request("validation_failed", "only administrators change these records: they need no approval"));
    }
    Ok(obj)
}

/// `GET /api/objects/{object}/approval-processes`.
pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(name): Path<String>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &name).await?;
    Ok(Json(json!({ "processes": read(&mut tx, &obj, None).await? })))
}

/// `POST /api/objects/{object}/approval-processes`.
pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(name): Path<String>,
    ApiJson(mut body): ApiJson<ProcessBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = object(&mut tx, &name).await?;
    lock(&mut tx, &obj).await?;
    let id = save(&mut tx, &user, &obj, None, &mut body).await?;
    let process = read_one(&mut tx, &obj, &id).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(process)))
}

/// `PUT /api/objects/{object}/approval-processes/{id}` — заменяет процесс целиком.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((name, id)): Path<(String, String)>,
    ApiJson(mut body): ApiJson<ProcessBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = object(&mut tx, &name).await?;
    lock(&mut tx, &obj).await?;
    save(&mut tx, &user, &obj, Some(&id), &mut body).await?;
    let process = read_one(&mut tx, &obj, &id).await?;
    tx.commit().await?;
    Ok(Json(process))
}

/// `DELETE /api/objects/{object}/approval-processes/{id}`. Начатые запросы идут до конца.
pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((name, id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &name).await?;
    read_one(&mut tx, &obj, &id).await?;
    sqlx::query("DELETE FROM crm.approval_process WHERE id::text = $1").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `PUT /api/objects/{object}/approval-processes/order` — в каком порядке запись ищет свой процесс: Id всех.
pub async fn reorder(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(name): Path<String>,
    ApiJson(body): ApiJson<OrderBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &name).await?;
    lock(&mut tx, &obj).await?;
    let known: Vec<String> = sqlx::query_scalar("SELECT id::text FROM crm.approval_process WHERE object_rel = $1::regclass")
        .bind(obj.table())
        .fetch_all(&mut *tx)
        .await?;
    if !body.lists(&known) {
        return Err(ApiError::conflict("processes_changed", "the list of approval processes has changed: reload it and try again"));
    }
    sqlx::query(
        "UPDATE crm.approval_process p SET position = x.n
           FROM unnest($1::text[]) WITH ORDINALITY AS x (id, n) WHERE p.id::text = x.id",
    )
    .bind(&body.ids)
    .execute(&mut *tx)
    .await?;
    let processes = read(&mut tx, &obj, None).await?;
    tx.commit().await?;
    Ok(Json(json!({ "processes": processes })))
}
