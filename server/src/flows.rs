//! Флоу Flowman, встроенного или отдельного, которые запускают события записей (MC-64, контракт — `docs/flows.md`) и кнопки на карточке (MC-71): подписки
//! объекта и их доставки. Событие пишет триггер базы `_a_flow_event` (миграция `0088`), нажатие — [`crate::record_flows`],
//! отправляет и то, и другое [`crate::flow_worker`].

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::http::header::CONTENT_TYPE;
use axum::response::IntoResponse;
use flowman_client::{Client, Error, Settings, Webhook};
use serde::de::Error as _;
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};
use url::Url;

use crate::access::{Access, is_admin_object};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::flow_worker::{NOT_ACCEPTED, NOT_CHECKED, OUT_OF_TIME, TOO_LONG_CHAIN};
use crate::flowman::{link, not_connected};
use crate::meta::{ObjectMeta, load_object};
use crate::records::page_bounds_within;
use crate::{AppState, begin_as, flow_condition, formula};

const MAX_FLOWS: i64 = 20;
const MAX_SENT: usize = 100;
const EVENTS: [&str; 4] = ["created", "changed", "deleted", "restored"];

/// Адрес webhook, секрет подписи или токен. Ни `Debug`, ни значения в ошибке разбора: каждое из них — право на вызов флоу.
pub struct Hidden(pub(crate) String);

impl<'de> Deserialize<'de> for Hidden {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        match Value::deserialize(deserializer)? {
            Value::String(text) => Ok(Self(text)),
            _ => Err(D::Error::custom("url, secret and token must be text")),
        }
    }
}

/// Что запускает флоу.
#[derive(Clone, Copy, Default, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    /// События записей объекта.
    #[default]
    Events,
    /// Сохранение записи: оно ждёт ответа флоу.
    Before,
    /// Кнопка на карточке записи.
    Button,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Events => "events",
            Self::Before => "before",
            Self::Button => "button",
        }
    }
}

/// Что делать с записью, когда флоу до сохранения не ответил, упал или ответил не то.
#[derive(Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum OnFailure {
    /// Не сохранять.
    Refuse,
    /// Сохранить без него.
    Skip,
}

/// Подписка целиком: чего в запросе нет, о том не догадываются. Не прислать можно `url` и `secret` — останутся прежние — и то,
/// что есть не у каждой: `kind`, `roles`, `on_failure`, `condition`, `flow_id` и `flow_name`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FlowBody {
    #[serde(default)]
    kind: Kind,
    label: String,
    is_active: bool,
    events: Vec<String>,
    watched_fields: Vec<String>,
    sent_fields: Vec<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    ignored_user_id: Option<String>,
    /// Только у флоу до сохранения; по умолчанию — `refuse`.
    #[serde(default)]
    on_failure: Option<OnFailure>,
    /// Id ролей, которым видна кнопка.
    #[serde(default)]
    roles: Vec<String>,
    /// Условия на поля записи, как у правил проверки; `null` — без условий.
    #[serde(default)]
    condition: Option<Value>,
    /// Флоу из списка; тогда адреса и секрета нет.
    #[serde(default)]
    flow_id: Option<i64>,
    /// Он из списка встроенного Flowman, а не подключённого: номера у них свои.
    #[serde(default)]
    is_own: bool,
    #[serde(default)]
    flow_name: Option<String>,
    #[serde(default)]
    url: Option<Hidden>,
    #[serde(default)]
    secret: Option<Hidden>,
}

pub(crate) fn invalid(message: impl Into<String>, field: &str) -> ApiError {
    ApiError::bad_request("validation_failed", message).with_field(field)
}

/// Webhook по его адресу. Этим же путём адрес проверяют при сохранении, поэтому принятый всегда годится для отправки.
pub fn webhook(url: &str, secret: &str, settings: Settings) -> Result<Webhook, Error> {
    let invalid = |why: &str| Error::Invalid(why.to_string());
    let mut base = Url::parse(url).map_err(|_| invalid("the webhook address"))?;
    let id = base.path().strip_prefix("/webhook/").ok_or_else(|| invalid("the path of the webhook address"))?.to_string();
    base.set_path("");
    Client::new(base.as_str(), settings)?.webhook(&id)?.signed("X-Hub-Signature-256", secret)
}

impl FlowBody {
    /// Чего у подписки этого вида быть не может. Роли — только у кнопки, а событий у неё нет.
    async fn check_kind(&mut self, conn: &mut PgConnection) -> Result<(), ApiError> {
        if self.kind == Kind::Before {
            if self.flow_id.is_none() {
                return Err(invalid("a flow before a save is chosen from the list", "flow_id"));
            }
            if self.events.iter().any(|event| event == "restored") {
                return Err(invalid("a flow before a save cannot start when a record is restored", "events"));
            }
            self.on_failure.get_or_insert(OnFailure::Refuse);
        } else if self.on_failure.is_some() {
            return Err(invalid("only a flow before a save has this choice", "on_failure"));
        }
        if self.kind != Kind::Button {
            return if self.roles.is_empty() { Ok(()) } else { Err(invalid("only a button has roles", "roles")) };
        }
        let set = [(!self.events.is_empty(), "events"), (!self.watched_fields.is_empty(), "watched_fields"), (self.ignored_user_id.is_some(), "ignored_user_id"), (self.condition.is_some(), "condition")];
        if let Some((_, field)) = set.iter().find(|(is_set, _)| *is_set) {
            return Err(invalid("a button is pressed by a person: it has no events, no fields to watch, no conditions and no ignored user", field));
        }
        if self.roles.is_empty() {
            return Err(invalid("choose at least one role", "roles"));
        }
        let known: Vec<String> = sqlx::query_scalar("SELECT id::text FROM crm.role WHERE id::text = ANY ($1) AND NOT is_deleted FOR KEY SHARE")
            .bind(&self.roles)
            .fetch_all(conn)
            .await?;
        match self.roles.iter().find(|role| !known.contains(role)) {
            Some(role) => Err(invalid(format!("role \"{role}\" not found"), "roles")),
            None => Ok(()),
        }
    }

    /// Проверяет и приводит к виду, в котором подписка хранится. `needs_address` — прежних адреса и секрета нет.
    async fn check(&mut self, conn: &mut PgConnection, user: &CurrentUser, obj: &ObjectMeta, needs_address: bool) -> Result<(), ApiError> {
        self.label = self.label.trim().to_string();
        if self.label.is_empty() || self.label.chars().count() > 80 {
            return Err(invalid("the name must have 1 to 80 characters", "label"));
        }
        self.check_kind(conn).await?;
        if let Some(event) = self.events.iter().find(|e| !EVENTS.contains(&e.as_str())) {
            return Err(invalid(format!("\"{event}\" is not an event: use {}", EVENTS.join(", ")), "events"));
        }
        let chosen: Vec<String> = EVENTS.iter().filter(|e| self.events.iter().any(|c| c == *e)).map(|e| e.to_string()).collect();
        self.events = chosen;
        if self.kind != Kind::Button && self.events.is_empty() {
            return Err(invalid("choose at least one event", "events"));
        }

        // Формулы здесь нет: колонки у неё нет. Нет и отметок просмотра.
        let columns: Vec<(String, bool)> = sqlx::query_as(
            "SELECT f.column_name, f.is_system AND f.column_name <> 'name'
               FROM crm.field f JOIN pg_attribute a ON a.attrelid = f.object_rel AND a.attname = f.column_name AND NOT a.attisdropped
              WHERE f.object_rel = $1::regclass",
        )
        .bind(obj.table())
        .fetch_all(&mut *conn)
        .await?;
        for (fields, name) in [(&mut self.watched_fields, "watched_fields"), (&mut self.sent_fields, "sent_fields")] {
            let mut seen = std::collections::HashSet::new();
            fields.retain(|field| seen.insert(field.clone()));
            for field in fields.iter() {
                let Some((_, is_system)) = columns.iter().find(|(column, _)| column == field) else {
                    let text = match obj.field(field) {
                        Some(_) => format!("field \"{field}\" is calculated when it is read: a flow cannot use it"),
                        None => format!("\"{}\" has no field \"{field}\"", obj.name),
                    };
                    return Err(invalid(text, name));
                };
                if *is_system && name == "watched_fields" {
                    return Err(invalid(format!("field \"{field}\" is set by the system: it cannot be watched"), name));
                }
            }
        }
        if self.sent_fields.len() > MAX_SENT {
            return Err(invalid(format!("at most {MAX_SENT} fields can be sent"), "sent_fields"));
        }

        if let Some(user) = &self.ignored_user_id {
            // И пользователь из корзины: уйдя туда, он не мешает менять остальное.
            let known: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM crm.app_user WHERE id = $1::text)").bind(user).fetch_one(&mut *conn).await?;
            if !known {
                return Err(invalid("this user does not exist", "ignored_user_id"));
            }
        }

        if let Some(condition) = &self.condition {
            let access = Access::load(&mut *conn, user).await?;
            flow_condition::check(&mut *conn, &access, obj, condition).await?;
        }
        if self.flow_id.is_some() { self.check_flow(conn).await } else { self.check_address(needs_address) }
    }

    /// Флоу из списка. Есть ли он ещё, Flowman не спрашивают: настройка не должна зависеть от того, работает ли он сейчас.
    async fn check_flow(&mut self, conn: &mut PgConnection) -> Result<(), ApiError> {
        if self.flow_id.is_some_and(|id| id < 1) {
            return Err(invalid("choose a flow from the list", "flow_id"));
        }
        let name = self.flow_name.take().unwrap_or_default().trim().to_string();
        if name.is_empty() || name.chars().count() > 500 {
            return Err(invalid("the name of the flow must have 1 to 500 characters", "flow_name"));
        }
        self.flow_name = Some(name);
        for (is_given, field) in [(self.url.is_some(), "url"), (self.secret.is_some(), "secret")] {
            if is_given {
                return Err(invalid("a flow chosen from the list has no webhook address and no secret of its own", field));
            }
        }
        if self.is_own || link(conn).await?.is_some() { Ok(()) } else { Err(not_connected()) }
    }

    fn check_address(&mut self, is_required: bool) -> Result<(), ApiError> {
        if self.flow_name.is_some() {
            return Err(invalid("the name goes only with a flow chosen from the list", "flow_name"));
        }
        if self.is_own {
            return Err(invalid("choose a flow from the list", "flow_id"));
        }
        for (given, name, required) in [(&mut self.url, "url", "the url is required"), (&mut self.secret, "secret", "the secret is required")] {
            given.take_if(|value| value.0.trim().is_empty());
            if is_required && given.is_none() {
                return Err(invalid(required, name));
            }
        }
        if let Some(secret) = &self.secret
            && !(16..=200).contains(&secret.0.chars().count())
        {
            return Err(invalid("the secret must have 16 to 200 characters", "secret"));
        }
        if let Some(url) = &mut self.url {
            if url.0.chars().count() > 2000 || webhook(&url.0, "any secret", Settings::default()).is_err() {
                let text = "the address must look like https://<server>/webhook/<id>, with nothing after the id and no user name";
                return Err(invalid(text, "url"));
            }
            // Каким его понял разбор: без пробелов по краям и со строчным узлом.
            url.0 = Url::parse(&url.0).map(String::from).unwrap_or_default();
        }
        Ok(())
    }
}

/// Подписка в ответе. От адреса — один узел, секрета нет совсем.
const FLOW_JSON: &str = "jsonb_build_object(
    'id', s.id, 'kind', s.kind, 'label', s.label, 'is_active', s.is_active, 'events', s.events, 'watched_fields', s.watched_fields,
    'sent_fields', s.sent_fields, 'flow_id', s.flow_id, 'is_own', s.is_own, 'flow_name', s.flow_name, 'on_failure', s.on_failure, 'condition', s.condition,
    'host', CASE WHEN NOT s.is_own THEN substring(coalesce(s.url, (SELECT url FROM crm.flowman_connection)) FROM '://([^/]+)/') END,
    'ignored_user', (SELECT jsonb_build_object('id', u.id, 'name', u.name) FROM crm.app_user u WHERE u.id = s.ignored_user_id),
    'roles', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name) ORDER BY lower(r.name), r.id), '[]')
                FROM crm.flow_subscription_role x JOIN crm.role r ON r.id = x.role_id AND NOT r.is_deleted WHERE x.subscription_id = s.id),
    'counts', jsonb_build_object(
        'pending', (SELECT count(*) FROM crm.flow_delivery d WHERE d.subscription_id = s.id AND d.status = 'pending'),
        'failed', (SELECT count(*) FROM crm.flow_delivery d WHERE d.subscription_id = s.id AND d.status = 'failed')),
    'last_done_at', (SELECT max(d.finished_date) FROM crm.flow_delivery d WHERE d.subscription_id = s.id AND d.status = 'done'))";

async fn read(conn: &mut PgConnection, obj: &ObjectMeta, id: Option<&str>) -> Result<Vec<Value>, ApiError> {
    Ok(sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT {FLOW_JSON} FROM crm.flow_subscription s
          WHERE s.object_rel = $1::regclass AND ($2::text IS NULL OR s.id::text = $2) ORDER BY lower(s.label), s.id"
    )))
    .bind(obj.table())
    .bind(id)
    .fetch_all(conn)
    .await?)
}

async fn read_one(conn: &mut PgConnection, obj: &ObjectMeta, id: &str) -> Result<Value, ApiError> {
    read(conn, obj, Some(id)).await?.pop().ok_or_else(|| ApiError::not_found(format!("flow \"{id}\" not found")))
}

/// Правки подписок объекта идут по очереди: по всем считаются предел и нужен ли триггер. С удалением поля — тоже.
async fn lock(conn: &mut PgConnection, obj: &ObjectMeta) -> Result<(), ApiError> {
    formula::lock(conn).await?;
    sqlx::query("SELECT 1 FROM crm.object_type WHERE rel = $1::regclass FOR NO KEY UPDATE").bind(obj.table()).execute(conn).await?;
    Ok(())
}

/// `id` нет — новая подписка.
async fn save(
    conn: &mut PgConnection,
    user: &CurrentUser,
    obj: &ObjectMeta,
    id: Option<&str>,
    mut body: FlowBody,
) -> Result<Value, ApiError> {
    lock(conn, obj).await?;
    let mut had_address = false;
    let sql = match id {
        Some(id) => {
            had_address = read_one(conn, obj, id).await?["flow_id"].is_null();
            "UPDATE crm.flow_subscription
                SET label = $3, is_active = $4, events = $5, watched_fields = $6, sent_fields = $7, ignored_user_id = $8, paused_until = NULL,
                    url = CASE WHEN $13::bigint IS NULL THEN coalesce($9, url) END, secret = CASE WHEN $13::bigint IS NULL THEN coalesce($10, secret) END,
                    last_modified_by_id = $11, last_modified_date = now(), kind = $12, flow_id = $13, flow_name = $14, on_failure = $15, condition = $16, is_own = $17
              WHERE object_rel = $1::regclass AND id::text = $2 RETURNING id::text"
        }
        None => {
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.flow_subscription WHERE object_rel = $1::regclass")
                .bind(obj.table())
                .fetch_one(&mut *conn)
                .await?;
            if count >= MAX_FLOWS {
                return Err(ApiError::bad_request("too_many_flows", format!("an object can have at most {MAX_FLOWS} flows")));
            }
            "INSERT INTO crm.flow_subscription
                    (object_rel, label, is_active, events, watched_fields, sent_fields, ignored_user_id, url, secret, created_by_id, last_modified_by_id, kind,
                     flow_id, flow_name, on_failure, condition, is_own)
             SELECT $1::regclass, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $12, $13, $14, $15, $16, $17 WHERE $2::text IS NULL RETURNING id::text"
        }
    };
    body.check(conn, user, obj, !had_address).await?;
    let id: String = sqlx::query_scalar(sql)
        .bind(obj.table())
        .bind(id)
        .bind(&body.label)
        .bind(body.is_active)
        .bind(&body.events)
        .bind(&body.watched_fields)
        .bind(&body.sent_fields)
        .bind(&body.ignored_user_id)
        .bind(body.url.map(|url| url.0))
        .bind(body.secret.map(|secret| secret.0))
        .bind(&user.id)
        .bind(body.kind.name())
        .bind(body.flow_id)
        .bind(&body.flow_name)
        .bind(body.on_failure.map(|choice| if choice == OnFailure::Skip { "skip" } else { "refuse" }))
        .bind(&body.condition)
        .bind(body.is_own)
        .fetch_one(&mut *conn)
        .await?;
    sqlx::query("DELETE FROM crm.flow_subscription_role WHERE subscription_id = $1::uuid").bind(&id).execute(&mut *conn).await?;
    sqlx::query("INSERT INTO crm.flow_subscription_role (subscription_id, role_id) SELECT DISTINCT $1::uuid, r FROM unnest($2::text[]) r")
        .bind(&id)
        .bind(&body.roles)
        .execute(&mut *conn)
        .await?;
    set_trigger(conn, obj).await?;
    // Пауза снята, и ждать нечего.
    wake(conn).await?;
    read_one(conn, obj, &id).await
}

/// Объект, за записями которого следят. Пользователей, роли и группы ведёт администратор, и это не данные для флоу.
async fn object(conn: &mut PgConnection, name: &str) -> Result<ObjectMeta, ApiError> {
    let obj = load_object(conn, name).await?;
    if is_admin_object(&obj.name) {
        return Err(ApiError::bad_request("validation_failed", "only administrators change these records: they start no flows"));
    }
    Ok(obj)
}

async fn set_trigger(conn: &mut PgConnection, obj: &ObjectMeta) -> Result<(), ApiError> {
    let set = sqlx::query("SELECT crm.set_flow_trigger($1::regclass)").bind(obj.table()).execute(conn).await;
    set.map(drop).map_err(|error| busy(error, obj))
}

/// lock_not_available: таблицу или подписку держит чья-то долгая транзакция.
fn busy(error: sqlx::Error, obj: &ObjectMeta) -> ApiError {
    if error.as_database_error().and_then(|error| error.code()).as_deref() != Some("55P03") {
        return error.into();
    }
    let text = format!("records of \"{}\" are being changed by a long operation: try again in a minute", obj.name);
    ApiError::conflict("object_busy", text)
}

/// `GET /api/objects/{object}/flows`.
pub async fn list(State(state): State<AppState>, user: CurrentUser, Path(name): Path<String>) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &name).await?;
    Ok(Json(json!({ "flows": read(&mut tx, &obj, None).await? })))
}

/// `POST /api/objects/{object}/flows`.
pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(name): Path<String>,
    ApiJson(body): ApiJson<FlowBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = object(&mut tx, &name).await?;
    let saved = save(&mut tx, &user, &obj, None, body).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(saved)))
}

/// `PUT /api/objects/{object}/flows/{id}` — подписка целиком; без `url` и `secret` остаются прежние.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((name, id)): Path<(String, String)>,
    ApiJson(body): ApiJson<FlowBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = object(&mut tx, &name).await?;
    let saved = save(&mut tx, &user, &obj, Some(&id), body).await?;
    tx.commit().await?;
    Ok(Json(saved))
}

/// `DELETE /api/objects/{object}/flows/{id}` — вместе с доставками.
pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((name, id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &name).await?;
    lock(&mut tx, &obj).await?;
    read_one(&mut tx, &obj, &id).await?;
    // Сначала триггер, потом строка: удаляемую ждало бы сохранение, которого ждёт снятие триггера.
    sqlx::query("UPDATE crm.flow_subscription SET is_active = false WHERE id::text = $1").bind(&id).execute(&mut *tx).await?;
    set_trigger(&mut tx, &obj).await?;
    // Её держит каждая транзакция, которая записала событие. Ждут недолго: всё это время стоят и правки формул.
    sqlx::query("SET LOCAL lock_timeout = '5s'").execute(&mut *tx).await?;
    let deleted = sqlx::query("DELETE FROM crm.flow_subscription WHERE id::text = $1").bind(&id).execute(&mut *tx).await;
    deleted.map_err(|error| busy(error, &obj))?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Состояние запуска доставки `d`. Начат он, если Flowman её принял; дальше — его слова.
pub(crate) const RUN_STATUS: &str = "coalesce(d.run_status, CASE WHEN d.status = 'done' THEN 'started' END)";

/// Причина у доставки на языке запроса. Остальные, кроме этих, — слова Flowman: они остаются как есть.
pub(crate) fn said(error: &str) -> String {
    if [NOT_ACCEPTED, NOT_CHECKED, OUT_OF_TIME, TOO_LONG_CHAIN].contains(&error) { crate::language::message(error) } else { error.to_string() }
}

#[derive(Deserialize)]
pub struct DeliveryParams {
    status: Option<String>,
    offset: Option<i64>,
    limit: Option<i64>,
}

/// `GET /api/objects/{object}/flows/{id}/deliveries?status&offset&limit` — новые сверху. У записи из корзины названия нет:
/// открыть её нельзя.
pub async fn deliveries(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((name, id)): Path<(String, String)>,
    Query(params): Query<DeliveryParams>,
) -> Result<impl IntoResponse, ApiError> {
    user.require_admin()?;
    let (limit, offset) = page_bounds_within(params.limit, params.offset, 50, 200)?;
    if params.status.as_ref().is_some_and(|s| !["pending", "sending", "done", "failed"].contains(&s.as_str())) {
        return Err(ApiError::bad_request("invalid_parameter", "status must be pending, sending, done or failed"));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &name).await?;
    read_one(&mut tx, &obj, &id).await?;
    let page: String = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT jsonb_build_object(
            'total', (SELECT count(*) FROM crm.flow_delivery WHERE subscription_id = $1::uuid AND status <> 'skipped' AND ($2::text IS NULL OR status = $2)),
            'rows', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                'id', d.id, 'call_id', d.call_id, 'event', d.event, 'record_id', d.record_id, 'record_name', t.name, 'status', d.status,
                                'attempts', d.attempts, 'next_try_at', CASE WHEN d.status = 'pending' THEN greatest(d.next_try_at, (SELECT paused_until FROM crm.flow_subscription WHERE id = $1::uuid)) END,
                                'error', d.error, 'run_id', d.run_id, 'run_status', {RUN_STATUS}, 'run_error', d.run_error, 'run_ended_at', d.run_ended_at,
                                'created_date', d.created_date, 'finished_date', d.finished_date)
                                ORDER BY d.number DESC), '[]')
                       FROM (SELECT * FROM crm.flow_delivery
                              WHERE subscription_id = $1::uuid AND status <> 'skipped' AND ($2::text IS NULL OR status = $2)
                              ORDER BY number DESC LIMIT $3 OFFSET $4) d
                       LEFT JOIN {} t ON t.id = d.record_id AND NOT t.is_deleted))::text",
        obj.table()
    )))
    .bind(&id)
    .bind(&params.status)
    .bind(limit)
    .bind(offset)
    .fetch_one(&mut *tx)
    .await?;
    if !crate::language::translates() {
        return Ok(([(CONTENT_TYPE, "application/json")], page));
    }
    let mut page: Value = serde_json::from_str(&page).expect("the database made this JSON");
    for row in page["rows"].as_array_mut().into_iter().flatten() {
        crate::language::put(row, "error", said);
    }
    Ok(([(CONTENT_TYPE, "application/json")], page.to_string()))
}

/// Что меняет Retry: очередь, паузы и трое суток — заново, счёт попыток — дальше.
const REQUEUE: &str = "status = 'pending', finished_date = NULL, next_try_at = now(), pause = DEFAULT, series_from = NULL";
/// Дольше Flowman мог забыть ключ повтора, и флоу начался бы второй раз.
const TOO_OLD: &str = "coalesce(first_try_at < now() - interval '6 days', false)";

fn not_failed() -> ApiError {
    ApiError::conflict("not_failed", "only a failed delivery can be retried")
}

/// `POST /api/objects/{object}/flows/{id}/deliveries/{delivery}/retry` — повторяет весь вызов, в котором ушла доставка.
pub async fn retry(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((name, id, delivery)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &name).await?;
    read_one(&mut tx, &obj, &id).await?;
    let found: Option<(bool, bool, bool)> = sqlx::query_as(AssertSqlSafe(format!(
        "SELECT status = 'failed', record_gone, {TOO_OLD} FROM crm.flow_delivery
          WHERE id::text = $1 AND subscription_id = $2::uuid AND status <> 'skipped'"
    )))
    .bind(&delivery)
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?;
    match found {
        None => return Err(ApiError::not_found(format!("delivery \"{delivery}\" not found"))),
        Some((false, ..)) => return Err(not_failed()),
        Some((_, true, _)) => {
            let text = "the record was deleted for good, and its values are not kept: this delivery cannot be retried";
            return Err(ApiError::conflict("record_gone", text));
        }
        Some((.., true)) => {
            let text = "this delivery is older than six days: the flow could run twice, so it cannot be retried";
            return Err(ApiError::conflict("too_old", text));
        }
        Some(_) => {}
    }
    let sql = format!(
        "UPDATE crm.flow_delivery SET {REQUEUE}
          WHERE id IN (SELECT o.id FROM crm.flow_delivery d JOIN crm.flow_delivery o ON o.id = d.id OR o.call_id = d.call_id
                        WHERE d.id = $1::uuid AND o.status = 'failed' AND NOT o.record_gone ORDER BY o.record_id FOR NO KEY UPDATE OF o)"
    );
    let requeued = sqlx::query(AssertSqlSafe(sql)).bind(&delivery).execute(&mut *tx).await?.rows_affected();
    if requeued == 0 {
        // Тем временем её повторил другой запрос.
        return Err(not_failed());
    }
    wake(&mut tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/objects/{object}/flows/{id}/retry-failed`.
pub async fn retry_failed(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((name, id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &name).await?;
    read_one(&mut tx, &obj, &id).await?;
    let sql = format!(
        "UPDATE crm.flow_delivery SET {REQUEUE}
          WHERE id IN (SELECT id FROM crm.flow_delivery
                        WHERE subscription_id = $1::uuid AND status = 'failed' AND NOT record_gone AND NOT {TOO_OLD} ORDER BY record_id FOR NO KEY UPDATE)"
    );
    let retried = sqlx::query(AssertSqlSafe(sql)).bind(&id).execute(&mut *tx).await?.rows_affected();
    wake(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "retried": retried })))
}

pub(crate) async fn wake(conn: &mut PgConnection) -> Result<(), ApiError> {
    sqlx::query("SELECT pg_notify($1, '')").bind(crate::flow_worker::CHANNEL).execute(conn).await?;
    Ok(())
}
