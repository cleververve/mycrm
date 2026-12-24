//! Шаблоны планов действий (MC-45, контракт — `docs/action-plans.md`): хранение и проверка. Начинает и ведёт планы
//! [`crate::action_plans`].

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::action_plans::{self, TASK};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::meta::{ObjectMeta, load_object};
use crate::{AppState, begin_as};

const MAX_TEMPLATES: i64 = 100;
const MAX_TASKS: usize = 100;
const MAX_AFTER: usize = 10;
const MAX_DAYS: i32 = 3650;
const MAX_COUNT: i32 = 500;

/// Кому достаётся задача.
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Assignee {
    RecordOwner,
    PlanOwner,
    User { id: String },
}

/// От чего считается срок.
#[derive(Deserialize, Serialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DaysFrom {
    #[default]
    Start,
    Previous,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Unit {
    Day,
    Week,
    Month,
    Completion,
}

/// Число или `"last"`: день месяца, номер недели в нём.
#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(untagged)]
enum Place {
    Number(i32),
    Last(Last),
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Last {
    Last,
}

impl Place {
    fn within(self, max: i32) -> bool {
        !matches!(self, Place::Number(n) if !(1..=max).contains(&n))
    }
}

/// Повторение; даты по нему считает база (`crm.repeat_next`).
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct Repeat {
    unit: Unit,
    every: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    weekdays: Option<Vec<i32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    day: Option<Place>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    nth: Option<Place>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    weekday: Option<i32>,
    /// Сколько раз всего; нет — пока план не остановят.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    count: Option<i32>,
}

impl Repeat {
    /// Чего не хватает или что лишнее.
    fn problem(&mut self) -> Option<String> {
        let max = match self.unit {
            Unit::Day | Unit::Completion => 365,
            Unit::Week => 52,
            Unit::Month => 60,
        };
        if !(1..=max).contains(&self.every) {
            return Some(format!("repeat.every must be from 1 to {max}"));
        }
        if self.count.is_some_and(|n| !(1..=MAX_COUNT).contains(&n)) {
            return Some(format!("repeat.count must be from 1 to {MAX_COUNT}"));
        }
        if self.unit != Unit::Week && self.weekdays.is_some() {
            return Some("repeat.weekdays is only for weeks".to_string());
        }
        if self.unit != Unit::Month && (self.day.is_some() || self.nth.is_some() || self.weekday.is_some()) {
            return Some("repeat.day, repeat.nth and repeat.weekday are only for months".to_string());
        }
        match self.unit {
            Unit::Week => {
                let days = self.weekdays.get_or_insert_default();
                days.sort_unstable();
                days.dedup();
                if days.is_empty() || days.iter().any(|d| !(1..=7).contains(d)) {
                    return Some("repeat.weekdays must list days from 1 (Monday) to 7 (Sunday)".to_string());
                }
            }
            Unit::Month => match (self.day, self.nth, self.weekday) {
                (Some(day), None, None) if day.within(31) => {}
                (None, Some(nth), Some(weekday)) if nth.within(4) && (1..=7).contains(&weekday) => {}
                _ => {
                    let text = "a monthly repeat needs either day (1 to 31 or \"last\") or both nth (1 to 4 or \"last\") and weekday (1 to 7)";
                    return Some(text.to_string());
                }
            },
            Unit::Day | Unit::Completion => {}
        }
        None
    }
}

/// Задача в запросе и в базе.
#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
pub struct TaskBody {
    pub id: String,
    pub subject: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub priority: Option<String>,
    /// Задачи, которые надо выполнить раньше.
    #[serde(default)]
    pub after: Vec<String>,
    #[serde(default)]
    pub days: i32,
    #[serde(default)]
    pub days_from: DaysFrom,
    pub assignee: Assignee,
    #[serde(default)]
    pub required: bool,
    #[serde(default)]
    pub repeat: Option<Repeat>,
    /// Ставит сервер: задача, вместе с которой эта повторяется; у повторяющейся — она сама.
    #[serde(default)]
    pub series: Option<String>,
}

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct TemplateBody {
    label: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    active: bool,
    #[serde(default)]
    pub skip_weekends: bool,
    pub tasks: Vec<TaskBody>,
}

fn invalid(message: impl Into<String>, field: impl Into<String>) -> ApiError {
    ApiError::bad_request("validation_failed", message).with_field(field)
}

fn trimmed(text: &mut Option<String>) {
    *text = text.take().map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
}

impl TemplateBody {
    pub fn label(&self) -> &str {
        &self.label
    }

    /// Проверяет шаблон и ставит задачам `series`. Поле ошибки задачи — `tasks.<номер>.<свойство>`: по нему её
    /// показывает редактор.
    pub async fn check(&mut self, conn: &mut PgConnection) -> Result<(), ApiError> {
        self.label = self.label.trim().to_string();
        if self.label.is_empty() || self.label.chars().count() > 80 {
            return Err(invalid("the name must have 1 to 80 characters", "label"));
        }
        trimmed(&mut self.description);
        if self.description.as_ref().is_some_and(|d| d.chars().count() > 1000) {
            return Err(invalid("the description can have at most 1000 characters", "description"));
        }
        if self.tasks.is_empty() || self.tasks.len() > MAX_TASKS {
            return Err(invalid(format!("a template needs from 1 to {MAX_TASKS} tasks"), "tasks"));
        }
        let mut priorities = HashSet::new();
        let mut users = HashSet::new();
        let mut ids = HashSet::new();
        for (n, task) in self.tasks.iter_mut().enumerate() {
            let at = |property: &str| format!("tasks.{n}.{property}");
            if task.id.is_empty() || task.id.chars().count() > 40 {
                return Err(invalid("a task id must have 1 to 40 characters", at("id")));
            }
            if !ids.insert(task.id.clone()) {
                return Err(invalid(format!("two tasks have the id \"{}\"", task.id), at("id")));
            }
            task.subject = task.subject.trim().to_string();
            if task.subject.is_empty() || task.subject.chars().count() > 255 {
                return Err(invalid("the subject must have 1 to 255 characters", at("subject")));
            }
            trimmed(&mut task.description);
            if task.description.as_ref().is_some_and(|d| d.chars().count() > 10_000) {
                return Err(invalid("the description can have at most 10000 characters", at("description")));
            }
            trimmed(&mut task.priority);
            priorities.extend(task.priority.clone());
            if let Assignee::User { id } = &task.assignee {
                users.insert(id.clone());
            }
            if !(0..=MAX_DAYS).contains(&task.days) {
                return Err(invalid(format!("days must be from 0 to {MAX_DAYS}"), at("days")));
            }
            if task.after.len() > MAX_AFTER {
                return Err(invalid(format!("a task can wait for at most {MAX_AFTER} others"), at("after")));
            }
            if task.days_from == DaysFrom::Previous && task.after.is_empty() {
                return Err(invalid("days are counted from the previous tasks, but none is chosen", at("days_from")));
            }
            if let Some(problem) = task.repeat.as_mut().and_then(Repeat::problem) {
                return Err(invalid(problem, at("repeat")));
            }
        }
        self.order()?;
        let known: Vec<String> = sqlx::query_scalar(
            "SELECT value FROM crm.picklist_value
              WHERE object_rel = 'crm.task'::regclass AND column_name = 'priority' AND is_active AND value = ANY ($1)",
        )
        .bind(priorities.iter().collect::<Vec<_>>())
        .fetch_all(&mut *conn)
        .await?;
        let active: Vec<String> =
            sqlx::query_scalar("SELECT id::text FROM crm.app_user WHERE id = ANY ($1) AND is_active AND NOT is_deleted")
                .bind(users.iter().collect::<Vec<_>>())
                .fetch_all(&mut *conn)
                .await?;
        for (n, task) in self.tasks.iter().enumerate() {
            if let Some(priority) = task.priority.as_ref().filter(|p| !known.contains(p)) {
                return Err(invalid(format!("\"{priority}\" is not a priority of a task"), format!("tasks.{n}.priority")));
            }
            if matches!(&task.assignee, Assignee::User { id } if !active.contains(id)) {
                return Err(invalid("choose an active user", format!("tasks.{n}.assignee")));
            }
        }
        Ok(())
    }

    /// Задачи после тех, которых ждут: номера в `tasks`. Попутно находит круги и ставит `series`.
    pub fn order(&mut self) -> Result<Vec<usize>, ApiError> {
        let places: HashMap<String, usize> = self.tasks.iter().enumerate().map(|(n, t)| (t.id.clone(), n)).collect();
        let mut order: Vec<usize> = Vec::with_capacity(self.tasks.len());
        for (n, task) in self.tasks.iter().enumerate() {
            let mut seen = HashSet::new();
            for id in &task.after {
                if !places.contains_key(id) || !seen.insert(id) {
                    return Err(invalid(format!("\"{id}\" is not another task of this template"), format!("tasks.{n}.after")));
                }
            }
        }
        while order.len() < self.tasks.len() {
            let ready = |n: &usize| !order.contains(n) && self.tasks[*n].after.iter().all(|id| order.contains(&places[id]));
            let Some(next) = (0..self.tasks.len()).find(ready) else {
                let n = (0..self.tasks.len()).find(|n| !order.contains(n)).unwrap_or_default();
                let text = format!("\"{}\" waits for itself through other tasks", self.tasks[n].subject);
                return Err(invalid(text, format!("tasks.{n}.after")));
            };
            order.push(next);
        }
        for &n in &order {
            let series: HashSet<String> =
                self.tasks[n].after.iter().filter_map(|id| self.tasks[places[id]].series.clone()).collect();
            let task = &mut self.tasks[n];
            let field = format!("tasks.{n}.after");
            if task.repeat.is_some() && !series.is_empty() {
                let text = format!("\"{}\" already repeats with the task it waits for: it cannot have a repeat of its own", task.subject);
                return Err(invalid(text, field));
            }
            if series.len() > 1 {
                let text = format!("\"{}\" waits for tasks that repeat differently", task.subject);
                return Err(invalid(text, field));
            }
            task.series = if task.repeat.is_some() { Some(task.id.clone()) } else { series.into_iter().next() };
        }
        Ok(order)
    }
}

const TEMPLATE_JSON: &str = "jsonb_build_object(
    'id', x.id, 'label', x.label, 'description', x.description, 'active', x.is_active, 'skip_weekends', x.skip_weekends,
    'tasks', (SELECT jsonb_agg(t - 'series' ORDER BY n) FROM jsonb_array_elements(x.tasks) WITH ORDINALITY AS e (t, n)),
    'running', (SELECT count(*) FROM crm.action_plan p WHERE p.template_id = x.id AND p.status = 'active'),
    'users', coalesce((SELECT jsonb_object_agg(u.id, u.name) FROM crm.app_user u
                        WHERE u.id IN (SELECT t -> 'assignee' ->> 'id' FROM jsonb_array_elements(x.tasks) t)), '{}'))";

async fn read(conn: &mut PgConnection, obj: &ObjectMeta, id: Option<&str>) -> Result<Vec<Value>, ApiError> {
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT {TEMPLATE_JSON} FROM crm.action_plan_template x
          WHERE x.object_rel = $1::regclass AND ($2::text IS NULL OR x.id::text = $2) ORDER BY lower(x.label)"
    )))
    .bind(obj.table())
    .bind(id)
    .fetch_all(conn)
    .await?)
}

async fn read_one(conn: &mut PgConnection, obj: &ObjectMeta, id: &str) -> Result<Value, ApiError> {
    read(conn, obj, Some(id)).await?.pop().ok_or_else(|| ApiError::not_found(format!("action plan template \"{id}\" not found")))
}

/// Объект, к записям которого задача умеет привязаться.
async fn object(conn: &mut PgConnection, name: &str) -> Result<ObjectMeta, ApiError> {
    let obj = load_object(conn, name).await?;
    if action_plans::link_field(conn, &obj).await?.is_none() {
        let text = format!("a task cannot refer to \"{}\": add a lookup field to the object {TASK} first", obj.name);
        return Err(ApiError::bad_request("no_task_lookup", text));
    }
    Ok(obj)
}

async fn save(
    conn: &mut PgConnection,
    user: &CurrentUser,
    obj: &ObjectMeta,
    id: Option<&str>,
    body: &mut TemplateBody,
) -> Result<Value, ApiError> {
    // Предел числа шаблонов считается по всем: правки объекта идут по очереди.
    sqlx::query("SELECT 1 FROM crm.object_type WHERE rel = $1::regclass FOR NO KEY UPDATE").bind(obj.table()).execute(&mut *conn).await?;
    body.check(conn).await?;
    let sql = match id {
        Some(id) => {
            read_one(conn, obj, id).await?;
            "UPDATE crm.action_plan_template
                SET label = $2, description = $3, is_active = $4, skip_weekends = $5, tasks = $6, last_modified_by_id = $7,
                    last_modified_date = now()
              WHERE object_rel = $1::regclass AND id::text = $8 RETURNING id::text"
        }
        None => {
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.action_plan_template WHERE object_rel = $1::regclass")
                .bind(obj.table())
                .fetch_one(&mut *conn)
                .await?;
            if count >= MAX_TEMPLATES {
                let text = format!("an object can have at most {MAX_TEMPLATES} action plan templates");
                return Err(ApiError::bad_request("too_many_templates", text));
            }
            "INSERT INTO crm.action_plan_template
                    (object_rel, label, description, is_active, skip_weekends, tasks, last_modified_by_id)
             SELECT $1::regclass, $2, $3, $4, $5, $6, $7 WHERE $8::text IS NULL RETURNING id::text"
        }
    };
    let id: String = sqlx::query_scalar(sql)
        .bind(obj.table())
        .bind(&body.label)
        .bind(&body.description)
        .bind(body.active)
        .bind(body.skip_weekends)
        .bind(json!(body.tasks))
        .bind(&user.id)
        .bind(id)
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| {
            if e.as_database_error().and_then(|e| e.constraint()) == Some("action_plan_template_label_key") {
                let text = format!("an action plan template named \"{}\" already exists", body.label);
                return ApiError::conflict("duplicate_value", text).with_field("label");
            }
            e.into()
        })?;
    read_one(conn, obj, &id).await
}

/// `GET /api/objects/{object}/action-plan-templates`.
pub async fn list(State(state): State<AppState>, user: CurrentUser, Path(name): Path<String>) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &name).await?;
    Ok(Json(json!({
        "available": action_plans::link_field(&mut tx, &obj).await?.is_some(),
        "templates": read(&mut tx, &obj, None).await?,
    })))
}

/// `POST /api/objects/{object}/action-plan-templates`.
pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(name): Path<String>,
    ApiJson(mut body): ApiJson<TemplateBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = object(&mut tx, &name).await?;
    let saved = save(&mut tx, &user, &obj, None, &mut body).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(saved)))
}

/// `PUT /api/objects/{object}/action-plan-templates/{id}` — заменяет шаблон целиком; начатые планы идут по-прежнему.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((name, id)): Path<(String, String)>,
    ApiJson(mut body): ApiJson<TemplateBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = object(&mut tx, &name).await?;
    let saved = save(&mut tx, &user, &obj, Some(&id), &mut body).await?;
    tx.commit().await?;
    Ok(Json(saved))
}

/// `DELETE /api/objects/{object}/action-plan-templates/{id}`. Начатые планы идут до конца.
pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((name, id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &name).await?;
    read_one(&mut tx, &obj, &id).await?;
    sqlx::query("DELETE FROM crm.action_plan_template WHERE id::text = $1").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PreviewBody {
    template: TemplateBody,
    start_date: Option<String>,
}

/// `POST /api/objects/{object}/action-plan-templates/preview` — даты несохранённого шаблона.
pub async fn preview(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(name): Path<String>,
    ApiJson(mut body): ApiJson<PreviewBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    load_object(&mut tx, &name).await?;
    body.template.check(&mut tx).await?;
    let start = action_plans::start_date(&mut tx, body.start_date.as_deref()).await?;
    Ok(Json(action_plans::dates(&mut tx, &mut body.template, &start).await?))
}
