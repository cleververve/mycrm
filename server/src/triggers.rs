//! Пользовательские триггеры: скрипты, которые выполняются при создании,
//! изменении, удалении и восстановлении записей.
//!
//! Вызывают их операции модуля [`crate::records`], поэтому триггеры срабатывают
//! на любую запись через сервер: из формы, из конвертации лида, из другого
//! триггера. Не срабатывают они на то, что база делает сама: каскадное удаление
//! дочерних записей и пересчёт сводных полей.
//!
//! Скрипт выполняется в транзакции операции: ошибка в нём отменяет всё, что было
//! сделано. Внутри него доступны все записи, какие бы права ни были у
//! пользователя; автором изменений остаётся пользователь.

use std::collections::{HashMap, HashSet};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, Connection, PgConnection};
use tokio::sync::{mpsc, oneshot};

use crate::access::Access;
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::filter::Filter;
use crate::meta::{ObjectMeta, load_object};
use crate::records::{self, Selection};
use crate::rules::ClientTimeZone;
use crate::script::{self, Outcome, ScriptError};
use crate::{AppState, begin_as};

/// Время на все триггеры одного запроса, вместе с их обращениями к базе.
const TIME_LIMIT: Duration = Duration::from_secs(10);
/// Обращений к базе из триггеров за один запрос.
const MAX_CALLS: usize = 1000;
/// Глубина, на которой триггеры могут вызывать друг друга.
const MAX_DEPTH: usize = 10;
const MAX_QUERY: i64 = 500;
const MAX_LOG: usize = 500;
const MAX_LOG_CHARS: usize = 2000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Timing {
    Before,
    After,
}

impl Timing {
    fn name(self) -> &'static str {
        match self {
            Timing::Before => "before",
            Timing::After => "after",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    Insert,
    Update,
    Delete,
    Undelete,
}

impl Event {
    fn name(self) -> &'static str {
        match self {
            Event::Insert => "insert",
            Event::Update => "update",
            Event::Delete => "delete",
            Event::Undelete => "undelete",
        }
    }
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct Trigger {
    /// Пусто у черновика, который ещё не сохраняли.
    id: Option<String>,
    label: String,
    timing: String,
    events: Vec<String>,
    source: String,
}

/// Ход одного запроса: сколько времени и обращений потратили триггеры, как
/// глубоко они вложены. Создаётся на каждый запрос, меняющий записи.
pub struct Run {
    user_id: String,
    user: Option<Value>,
    system: Option<Arc<Access>>,
    objects: HashMap<String, Arc<ObjectMeta>>,
    triggers: HashMap<String, Arc<Vec<Trigger>>>,
    deadline: Option<Instant>,
    calls: usize,
    depth: usize,
    /// Записи, которые сейчас обрабатывают before-триггеры.
    saving: Vec<String>,
    /// Проверяемый черновик: его объект и сам триггер.
    draft: Option<(String, Trigger)>,
    /// Что скрипты написали в консоль: (триггер, текст).
    log: Vec<(String, String)>,
    /// Ошибка черновика, чтобы показать её строку в редакторе.
    draft_error: Option<ScriptError>,
    /// Часовой пояс клиента: в нём правила проверки считают дни и периоды дат.
    pub(crate) time_zone: String,
    /// Действующие правила проверки объектов, см. [`crate::rules`].
    pub(crate) rules: HashMap<String, Arc<Vec<crate::rules::Rule>>>,
}

impl Run {
    pub fn new(user: &CurrentUser) -> Self {
        Run {
            user_id: user.id.clone(),
            user: None,
            system: None,
            objects: HashMap::new(),
            triggers: HashMap::new(),
            deadline: None,
            calls: 0,
            depth: 0,
            saving: Vec::new(),
            draft: None,
            log: Vec::new(),
            draft_error: None,
            time_zone: "UTC".to_string(),
            rules: HashMap::new(),
        }
    }

    /// Тот же ход в часовом поясе клиента.
    pub fn in_time_zone(mut self, zone: &str) -> Self {
        self.time_zone = zone.to_string();
        self
    }

    /// Права, с которыми работают скрипты и конвертация: доступны все записи.
    pub async fn system_access(&mut self, conn: &mut PgConnection) -> Result<Arc<Access>, ApiError> {
        if let Some(access) = &self.system {
            return Ok(access.clone());
        }
        let everyone = CurrentUser { id: self.user_id.clone(), is_admin: true };
        let access = Arc::new(Access::load(conn, &everyone).await?);
        self.system = Some(access.clone());
        Ok(access)
    }

    async fn object(&mut self, conn: &mut PgConnection, name: &str) -> Result<Arc<ObjectMeta>, ApiError> {
        if let Some(obj) = self.objects.get(name) {
            return Ok(obj.clone());
        }
        let obj = Arc::new(load_object(conn, name).await?);
        self.objects.insert(name.to_string(), obj.clone());
        Ok(obj)
    }

    async fn user(&mut self, conn: &mut PgConnection) -> Result<Value, ApiError> {
        if let Some(user) = &self.user {
            return Ok(user.clone());
        }
        let user: Value = sqlx::query_scalar(
            "SELECT jsonb_build_object('id', u.id, 'name', u.name, 'username', u.username,
                                       'is_admin', u.is_admin, 'role', r.name)
               FROM crm.app_user u LEFT JOIN crm.role r ON r.id = u.role_id WHERE u.id = $1",
        )
        .bind(&self.user_id)
        .fetch_one(conn)
        .await?;
        self.user = Some(user.clone());
        Ok(user)
    }

    /// Действующие триггеры объекта в порядке выполнения.
    async fn triggers(
        &mut self,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
    ) -> Result<Arc<Vec<Trigger>>, ApiError> {
        if let Some(triggers) = self.triggers.get(&obj.name) {
            return Ok(triggers.clone());
        }
        let mut triggers: Vec<Trigger> = sqlx::query_as(
            "SELECT id::text, label, timing, events, source FROM crm.record_trigger
              WHERE object_rel = $1::regclass AND (is_active OR id::text = $2)
              ORDER BY sort_order, lower(label)",
        )
        .bind(obj.table())
        .bind(self.draft.as_ref().and_then(|(_, t)| t.id.as_deref()))
        .fetch_all(conn)
        .await?;
        if let Some((object, draft)) = &self.draft
            && *object == obj.name
        {
            match triggers.iter_mut().find(|t| t.id.is_some() && t.id == draft.id) {
                Some(saved) => *saved = draft.clone(),
                None => triggers.push(draft.clone()),
            }
        }
        let triggers = Arc::new(triggers);
        self.triggers.insert(obj.name.clone(), triggers.clone());
        Ok(triggers)
    }

    /// Есть ли у объекта триггеры на это событие.
    pub async fn has(
        &mut self,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
        timing: Timing,
        event: Event,
    ) -> Result<bool, ApiError> {
        Ok(self.triggers(conn, obj).await?.iter().any(|t| t.fires(timing, event)))
    }

    /// Выполняет триггеры объекта на событие. `record` — запись после операции,
    /// `old` — до неё. Возвращает запись с изменениями, которые сделали
    /// before-триггеры вставки и обновления.
    pub async fn fire(
        &mut self,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
        timing: Timing,
        event: Event,
        mut record: Value,
        old: Option<&Value>,
    ) -> Result<Value, ApiError> {
        let triggers = self.triggers(conn, obj).await?;
        let editable = timing == Timing::Before && event != Event::Delete;
        for trigger in triggers.iter().filter(|t| t.fires(timing, event)) {
            if self.depth >= MAX_DEPTH {
                return Err(ApiError::bad_request(
                    "trigger_failed",
                    format!(
                        "trigger \"{}\" was not run: triggers call each other more than {MAX_DEPTH} levels deep",
                        trigger.label
                    ),
                ));
            }
            let writable: Option<Vec<&str>> = editable
                .then(|| obj.fields.iter().filter(|f| !f.read_only).map(|f| f.name.as_str()).collect());
            let input = json!({
                "object": obj.name,
                "timing": timing.name(),
                "event": event.name(),
                "record": record,
                "old": old,
                "writable": writable,
                "user": self.user(conn).await?,
            });
            let saving = (timing == Timing::Before).then(|| record["id"].as_str().map(str::to_string)).flatten();
            self.depth += 1;
            let pushed = saving.map(|id| self.saving.push(id)).is_some();
            let outcome = self.execute(conn, trigger, input).await;
            if pushed {
                self.saving.pop();
            }
            self.depth -= 1;
            let changes = self.settle(trigger, outcome?)?;
            if editable && changes.as_object().is_some_and(|c| !c.is_empty()) {
                // Следующий триггер получит значения такими, какими их сохранит база.
                let typed = records::typed(conn, obj, &changes).await.map_err(|e| trigger.blame(e))?;
                for (name, value) in typed {
                    record[name] = value;
                }
            }
        }
        Ok(record)
    }

    /// Превращает итог скрипта в изменения полей или в ошибку операции.
    fn settle(&mut self, trigger: &Trigger, outcome: Outcome) -> Result<Value, ApiError> {
        match outcome {
            Outcome::Done(changes) => Ok(serde_json::from_str(&changes).expect("the prelude returns JSON")),
            Outcome::Rejected { message, field } => {
                let mut error = ApiError::bad_request("trigger_rejected", message);
                error.field = field;
                Err(error)
            }
            Outcome::Failed(error) => {
                let place = error.line.map(|line| format!(" on line {line}")).unwrap_or_default();
                let message = format!("trigger \"{}\" failed{place}: {}", trigger.label, error.message);
                tracing::warn!("{message}");
                self.note_draft_error(trigger, error);
                Err(ApiError::bad_request("trigger_failed", message))
            }
            Outcome::Nested(error) => {
                let message = error.message.clone();
                self.note_draft_error(trigger, error);
                Err(ApiError::bad_request("trigger_failed", message))
            }
        }
    }

    fn note_draft_error(&mut self, trigger: &Trigger, error: ScriptError) {
        if self.draft.as_ref().is_some_and(|(_, draft)| draft.id == trigger.id) {
            self.draft_error = Some(error);
        }
    }

    /// Выполняет скрипт в отдельном потоке и отвечает на его обращения к базе.
    async fn execute(
        &mut self,
        conn: &mut PgConnection,
        trigger: &Trigger,
        input: Value,
    ) -> Result<Outcome, ApiError> {
        let compiled = match script::compile(&trigger.source) {
            Ok(compiled) => compiled,
            Err(error) => return Ok(Outcome::Failed(error)),
        };
        let deadline = match self.deadline {
            Some(deadline) => deadline,
            None => {
                // Запрос к базе из скрипта тоже не должен длиться дольше.
                sqlx::query("SELECT set_config('statement_timeout', $1, true)")
                    .bind(TIME_LIMIT.as_millis().to_string())
                    .execute(&mut *conn)
                    .await?;
                *self.deadline.insert(Instant::now() + TIME_LIMIT)
            }
        };
        let (sender, mut requests) = mpsc::unbounded_channel::<(String, oneshot::Sender<String>)>();
        let running = tokio::task::spawn_blocking(move || {
            script::execute(&compiled, &input.to_string(), deadline, TIME_LIMIT, move |request| {
                let (reply, answer) = oneshot::channel();
                sender.send((request, reply)).ok()?;
                answer.blocking_recv().ok()
            })
        });
        // Канал закроется, когда скрипт закончит. Если прервут сам запрос, скрипт
        // не дождётся ответа и остановится.
        while let Some((request, reply)) = requests.recv().await {
            let answer = match self.call(conn, trigger, &request).await {
                Ok(value) => json!({ "value": value }),
                Err(e) => json!({ "error": { "message": e.message, "code": e.code, "field": e.field } }),
            };
            let _ = reply.send(answer.to_string());
        }
        running.await.map_err(|e| {
            tracing::error!(error = %e, trigger = %trigger.label, "the script engine crashed");
            ApiError::bad_request("trigger_failed", format!("trigger \"{}\" crashed", trigger.label))
        })
    }

    /// Одно обращение скрипта. Точка сохранения оставляет транзакцию годной, если
    /// скрипт перехватит ошибку, и отменяет то, что успела сделать неудавшаяся операция.
    ///
    /// Тип записан явно, потому что вызов рекурсивный: операция запускает свои триггеры.
    fn call<'a>(
        &'a mut self,
        conn: &'a mut PgConnection,
        trigger: &'a Trigger,
        request: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Value, ApiError>> + Send + 'a>> {
        Box::pin(async move {
            let call: Call = serde_json::from_str(request)
                .map_err(|e| ApiError::bad_request("invalid_body", format!("wrong arguments: {e}")))?;
            if let Call::Log { text } = call {
                self.write_log(&trigger.label, text);
                return Ok(Value::Null);
            }
            self.calls += 1;
            if self.calls > MAX_CALLS {
                return Err(ApiError::bad_request(
                    "trigger_limit",
                    format!("one save may make at most {MAX_CALLS} db calls in triggers"),
                ));
            }
            let mut savepoint = conn.begin().await?;
            let result = self.perform(&mut savepoint, call).await;
            match result {
                Ok(value) => {
                    savepoint.commit().await?;
                    Ok(value)
                }
                Err(e) => {
                    savepoint.rollback().await?;
                    Err(e)
                }
            }
        })
    }

    async fn perform(&mut self, conn: &mut PgConnection, call: Call) -> Result<Value, ApiError> {
        let access = self.system_access(conn).await?;
        let check_free = |run: &Run, id: &str| {
            if run.saving.iter().any(|s| s == id) {
                return Err(ApiError::bad_request(
                    "trigger_failed",
                    "this record is being saved right now: change the fields of `record` instead",
                ));
            }
            Ok(())
        };
        match call {
            Call::Log { .. } => unreachable!("handled before"),
            Call::Get { object, id } => {
                let obj = self.object(conn, &object).await?;
                Ok(records::raw_record(conn, &obj, &id).await?.unwrap_or(Value::Null))
            }
            Call::Query { object, selection } => {
                let obj = self.object(conn, &object).await?;
                let limit = selection.limit.unwrap_or(MAX_QUERY);
                if !(1..=MAX_QUERY).contains(&limit) {
                    return Err(ApiError::bad_request(
                        "invalid_parameter",
                        format!("limit must be between 1 and {MAX_QUERY}"),
                    ));
                }
                let offset = selection.offset.unwrap_or(0).max(0);
                let sort = selection.sort.clone().unwrap_or_else(|| "name".to_string());
                let (wanted, filter) = selection.filters()?;
                let found = Selection::new(&obj, &access)
                    .filter(conn, &wanted, "UTC")
                    .await?
                    .filter(conn, &filter, "UTC")
                    .await?
                    .sort(conn, &sort)
                    .await?
                    .fetch(conn, limit, offset)
                    .await?;
                Ok(Value::Array(found))
            }
            Call::Count { object, selection } => {
                let obj = self.object(conn, &object).await?;
                let (wanted, filter) = selection.filters()?;
                let count = Selection::new(&obj, &access)
                    .filter(conn, &wanted, "UTC")
                    .await?
                    .filter(conn, &filter, "UTC")
                    .await?
                    .count(conn)
                    .await?;
                Ok(count.into())
            }
            Call::Insert { object, values } => {
                let obj = self.object(conn, &object).await?;
                Ok(without_access(records::insert_record(conn, self, &access, &obj, &values).await?))
            }
            Call::Update { object, id, values } => {
                check_free(self, &id)?;
                let obj = self.object(conn, &object).await?;
                Ok(without_access(records::update_record(conn, self, &access, &obj, &id, &values).await?))
            }
            Call::Delete { object, id } => {
                check_free(self, &id)?;
                let obj = self.object(conn, &object).await?;
                records::delete_record(conn, self, &access, &obj, &id).await?;
                Ok(Value::Null)
            }
        }
    }

    fn write_log(&mut self, trigger: &str, text: String) {
        let text: String = text.chars().take(MAX_LOG_CHARS).collect();
        tracing::info!(trigger, "{text}");
        if self.log.len() < MAX_LOG {
            self.log.push((trigger.to_string(), text));
        }
    }
}

/// Ключ `_access` — для клиента, скрипту он не нужен.
fn without_access(mut record: Value) -> Value {
    if let Some(fields) = record.as_object_mut() {
        fields.remove("_access");
    }
    record
}

impl Trigger {
    fn fires(&self, timing: Timing, event: Event) -> bool {
        self.timing == timing.name() && self.events.iter().any(|e| e == event.name())
    }

    /// Ошибка в значениях, которые поставил триггер, — ошибка триггера.
    fn blame(&self, error: ApiError) -> ApiError {
        ApiError { message: format!("trigger \"{}\": {}", self.label, error.message), ..error }
    }
}

/// Обращение скрипта к серверу, см. `prelude.js`.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Call {
    Log {
        text: String,
    },
    Get {
        object: String,
        id: String,
    },
    Query {
        object: String,
        #[serde(flatten)]
        selection: CallSelection,
    },
    Count {
        object: String,
        #[serde(flatten)]
        selection: CallSelection,
    },
    Insert {
        object: String,
        values: Value,
    },
    Update {
        object: String,
        id: String,
        values: Value,
    },
    Delete {
        object: String,
        id: String,
    },
}

#[derive(Deserialize)]
struct CallSelection {
    #[serde(rename = "where")]
    wanted: Value,
    filter: Value,
    sort: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

impl CallSelection {
    fn filters(self) -> Result<(Filter, Filter), ApiError> {
        Ok((Filter::from_json(json!({ "conditions": self.wanted }))?, Filter::from_json(self.filter)?))
    }
}

// ---------------------------------------------------------------------------
// Настройка триггеров; всё — только для администратора
// ---------------------------------------------------------------------------

const TRIGGER_JSON: &str = "jsonb_build_object(
    'id', t.id, 'label', t.label, 'active', t.is_active, 'timing', t.timing, 'events', t.events,
    'order', t.sort_order, 'source', t.source, 'last_modified_date', t.last_modified_date,
    'last_modified_by', (SELECT u.name FROM crm.app_user u WHERE u.id = t.last_modified_by_id))";

fn yes() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TriggerBody {
    label: String,
    #[serde(default = "yes")]
    active: bool,
    /// `before` или `after`.
    timing: String,
    /// `insert`, `update`, `delete`, `undelete`.
    events: Vec<String>,
    /// Порядок среди триггеров объекта.
    #[serde(default)]
    order: i32,
    source: String,
}

fn invalid(message: impl Into<String>, field: &str) -> ApiError {
    ApiError::bad_request("validation_failed", message).with_field(field)
}

/// Негодный скрипт обнаружится при сохранении, а не у пользователя.
fn check_source(source: &str) -> Result<(), ApiError> {
    if source.chars().count() > 100_000 {
        return Err(invalid("the code is longer than 100000 characters", "source"));
    }
    script::compile(source)
        .map(|_| ())
        .map_err(|e| ApiError::bad_request("invalid_script", e.to_string()).with_field("source"))
}

fn check_moment(timing: &str, events: &[String]) -> Result<(), ApiError> {
    if !matches!(timing, "before" | "after") {
        return Err(invalid("timing must be \"before\" or \"after\"", "timing"));
    }
    if events.is_empty() {
        return Err(invalid("choose at least one event", "events"));
    }
    let mut seen = HashSet::new();
    for event in events {
        if !matches!(event.as_str(), "insert" | "update" | "delete" | "undelete") {
            return Err(invalid(format!("unknown event \"{event}\""), "events"));
        }
        if !seen.insert(event) {
            return Err(invalid(format!("event \"{event}\" is listed twice"), "events"));
        }
    }
    if timing == "before" && seen.contains(&"undelete".to_string()) {
        return Err(invalid("\"undelete\" is only available after the record is restored", "events"));
    }
    Ok(())
}

impl TriggerBody {
    /// Проверяет всё и возвращает имя без лишних пробелов.
    fn check(&self) -> Result<String, ApiError> {
        let label = self.label.trim().to_string();
        if !(1..=80).contains(&label.chars().count()) {
            return Err(invalid("the name must have 1 to 80 characters", "label"));
        }
        check_moment(&self.timing, &self.events)?;
        check_source(&self.source)?;
        Ok(label)
    }
}

fn trigger_not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("trigger \"{id}\" not found"))
}

fn save_error(err: sqlx::Error, label: &str) -> ApiError {
    if err.as_database_error().and_then(|e| e.constraint()) == Some("record_trigger_label_key") {
        return ApiError::conflict("duplicate_value", format!("a trigger named \"{label}\" already exists"))
            .with_field("label");
    }
    err.into()
}

pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let triggers: Value = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT coalesce(jsonb_agg({TRIGGER_JSON} ORDER BY t.sort_order, lower(t.label)), '[]'::jsonb)
           FROM crm.record_trigger t WHERE t.object_rel = $1::regclass"
    )))
    .bind(obj.table())
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "triggers": triggers })))
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<TriggerBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_admin()?;
    let label = body.check()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let created: Value = sqlx::query_scalar(AssertSqlSafe(format!(
        "INSERT INTO crm.record_trigger AS t
                (object_rel, label, is_active, timing, events, sort_order, source, last_modified_by_id)
         VALUES ($1::regclass, $2, $3, $4, $5, $6, $7, $8)
         RETURNING {TRIGGER_JSON}"
    )))
    .bind(obj.table())
    .bind(&label)
    .bind(body.active)
    .bind(&body.timing)
    .bind(&body.events)
    .bind(body.order)
    .bind(&body.source)
    .bind(&user.id)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| save_error(e, &label))?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(created)))
}

pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
    ApiJson(body): ApiJson<TriggerBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let label = body.check()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let updated: Option<Value> = sqlx::query_scalar(AssertSqlSafe(format!(
        "UPDATE crm.record_trigger AS t
            SET label = $3, is_active = $4, timing = $5, events = $6, sort_order = $7, source = $8,
                last_modified_by_id = $9, last_modified_date = now()
          WHERE t.id::text = $1 AND t.object_rel = $2::regclass
         RETURNING {TRIGGER_JSON}"
    )))
    .bind(&id)
    .bind(obj.table())
    .bind(&label)
    .bind(body.active)
    .bind(&body.timing)
    .bind(&body.events)
    .bind(body.order)
    .bind(&body.source)
    .bind(&user.id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| save_error(e, &label))?;
    tx.commit().await?;
    updated.map(Json).ok_or_else(|| trigger_not_found(&id))
}

pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let deleted =
        sqlx::query("DELETE FROM crm.record_trigger WHERE id::text = $1 AND object_rel = $2::regclass")
            .bind(&id)
            .bind(obj.table())
            .execute(&mut *tx)
            .await?
            .rows_affected();
    tx.commit().await?;
    if deleted == 0 { Err(trigger_not_found(&id)) } else { Ok(StatusCode::NO_CONTENT) }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TestBody {
    /// Id сохранённого триггера, вместо которого выполняется черновик.
    id: Option<String>,
    timing: String,
    /// Событие, которое надо воспроизвести.
    event: String,
    source: String,
    /// Запись: её меняют, удаляют или, при `insert`, берут за образец новой.
    record_id: Option<String>,
    /// Новые значения полей — для `insert` и `update`.
    #[serde(default)]
    values: Map<String, Value>,
}

/// `POST /api/objects/{object}/triggers/test` — выполняет настоящую операцию с
/// черновиком вместо сохранённого триггера, показывает итог и всё отменяет.
/// Остальные действующие триггеры при этом тоже срабатывают.
pub async fn test(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<TestBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    check_moment(&body.timing, std::slice::from_ref(&body.event))?;
    if let Err(error) = script::compile(&body.source) {
        return Ok(Json(json!({
            "error": { "message": error.message, "line": error.line, "field": null }, "log": [], "changes": [],
        })));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    let sample = match body.record_id.as_deref().filter(|id| !id.is_empty()) {
        Some(id) => Some(records::raw_record(&mut tx, &obj, id).await?.ok_or_else(|| {
            ApiError::not_found(format!("record \"{id}\" not found")).with_field("record_id")
        })?),
        None if body.event == "insert" => None,
        None => return Err(invalid("choose a record to test on", "record_id")),
    };
    let id = sample.as_ref().and_then(|r| r["id"].as_str()).unwrap_or_default().to_string();
    if body.event == "undelete" {
        // Удаление — только подготовка: его триггеры к проверке не относятся.
        sqlx::query("SELECT crm.delete_record($1)").bind(&id).execute(&mut *tx).await?;
    }

    let mut run = Run::new(&user).in_time_zone(&zone);
    let draft = Trigger {
        id: body.id,
        label: "Draft".to_string(),
        timing: body.timing,
        events: vec![body.event.clone()],
        source: body.source,
    };
    run.draft = Some((obj.name.clone(), draft));
    let mut values = body.values;
    let result = match body.event.as_str() {
        "insert" => {
            // Новая запись — копия образца: всё, что можно задать самому.
            for field in obj.fields.iter().filter(|f| !f.read_only) {
                if let Some(value) = sample.as_ref().and_then(|s| s.get(&field.name)).filter(|v| !v.is_null()) {
                    values.entry(&field.name).or_insert_with(|| value.clone());
                }
            }
            records::insert_record(&mut tx, &mut run, &access, &obj, &Value::Object(values)).await.map(Some)
        }
        "update" => {
            // Без новых значений — сохранение записи такой, какая она есть.
            if values.is_empty()
                && let Some(field) = obj.fields.iter().find(|f| !f.read_only)
                && let Some(value) = sample.as_ref().and_then(|s| s.get(&field.name))
            {
                values.insert(field.name.clone(), value.clone());
            }
            records::update_record(&mut tx, &mut run, &access, &obj, &id, &Value::Object(values)).await.map(Some)
        }
        "delete" => records::delete_record(&mut tx, &mut run, &access, &obj, &id).await.map(|()| None),
        _ => records::undelete_record(&mut tx, &mut run, &access, &obj, &id).await.map(|_| None),
    };
    // Проверка ничего не сохраняет.
    tx.rollback().await?;

    let log: Vec<Value> =
        run.log.iter().map(|(trigger, text)| json!({ "trigger": trigger, "text": text })).collect();
    let (changes, error) = match result {
        Ok(saved) => {
            let before = if body.event == "insert" { None } else { sample.as_ref() };
            let changes: Vec<Value> = obj
                .fields
                .iter()
                .filter(|f| !f.system || f.name == "name")
                .filter_map(|f| {
                    let to = saved.as_ref()?.get(&f.name).cloned().unwrap_or_default();
                    let from = before.and_then(|b| b.get(&f.name)).cloned().unwrap_or_default();
                    (from != to).then(|| json!({ "field": f.name, "from": from, "to": to }))
                })
                .collect();
            (changes, Value::Null)
        }
        Err(e) => {
            // Ошибку черновика мог перехватить другой скрипт, а помешало что-то ещё.
            let own = run.draft_error.filter(|own| e.message.ends_with(&own.message));
            let line = own.as_ref().and_then(|own| own.line);
            let message = own.map_or(e.message, |own| own.message);
            (Vec::new(), json!({ "message": message, "line": line, "field": e.field }))
        }
    };
    Ok(Json(json!({ "error": error, "log": log, "changes": changes })))
}
