//! Флоу на карточке записи (MC-71, контракт — `docs/flows.md`): кнопки, последние запуски и сообщение Flowman о конце запуска.
//! Нажатие — та же доставка, что и событие записи: отправляет её [`crate::flow_worker`].

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::flows::{RUN_STATUS, said, wake};
use crate::meta::{ObjectMeta, load_object};
use crate::records::record_not_found;
use crate::tokens::Program;
use crate::{AppState, begin_as};

const SHOWN_RUNS: i64 = 10;
const MAX_ERROR: usize = 1000;

/// Видна ли человеку `$1` кнопка `s`; `$2` — администратор ли он.
const VISIBLE: &str = "s.kind = 'button' AND ($2 OR EXISTS (SELECT 1 FROM crm.flow_subscription_role r
    WHERE r.subscription_id = s.id AND r.role_id IN (SELECT crm.user_role_ids($1))))";

/// Запись `t` из `$1` — не в корзине и открыта этому пользователю.
fn readable(access: &Access, obj: &ObjectMeta) -> String {
    format!("t.id = $1 AND NOT t.is_deleted AND {}", access.row_condition(&obj.name, Action::Read))
}

/// Нажатие кнопки `s` на записи, которое ещё не доставлено.
fn waiting(record: &str) -> String {
    format!("EXISTS (SELECT 1 FROM crm.flow_delivery d
                      WHERE d.record_id = {record} AND d.subscription_id = s.id AND d.event = 'requested' AND d.status IN ('pending', 'sending'))")
}

/// `GET /api/records/{object}/{id}/flows` — кнопки этого человека и последние запуски записи, новые сверху. Причины отказов и
/// запуски от событий — только администратору.
pub async fn of_record(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    let sql = format!("SELECT EXISTS (SELECT 1 FROM {} t WHERE {})", obj.table(), readable(&access, &obj));
    if !sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(&id).fetch_one(&mut *tx).await? {
        return Err(record_not_found(&id));
    }
    let buttons: Value = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'label', s.label, 'busy', {}) ORDER BY lower(s.label), s.id), '[]')
           FROM crm.flow_subscription s WHERE s.object_rel = $3::regclass AND s.is_active AND {VISIBLE}",
        waiting("$4")
    )))
    .bind(&user.id)
    .bind(user.is_admin)
    .bind(obj.table())
    .bind(&id)
    .fetch_one(&mut *tx)
    .await?;
    let runs = runs(&mut tx, &user, &id).await?;
    Ok(Json(json!({ "buttons": buttons, "runs": runs })))
}

async fn runs(conn: &mut PgConnection, user: &CurrentUser, record: &str) -> Result<Vec<Value>, ApiError> {
    // `id` — порядковый номер, а не номер доставки: тем сообщают о конце запуска, и знать его остальным незачем. От адреса
    // webhook виден один узел, и страницы отдельного запуска, известной по его номеру, у редактора Flowman нет.
    // Свой запрос у каждого из двух: по условию «администратор или нажатие» индекс нажатий не взять.
    let seen = if user.is_admin { "true".to_string() } else { format!("d.event = 'requested' AND {VISIBLE}") };
    let mut runs: Vec<Value> = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT jsonb_build_object(
                    'id', d.number, 'flow', jsonb_build_object('id', s.id, 'label', s.label), 'event', d.event,
                    'user', (SELECT jsonb_build_object('id', u.id, 'name', u.name) FROM crm.app_user u WHERE u.id = d.user_id),
                    'created_date', d.created_date, 'is_recent', d.created_date > now() - interval '1 hour',
                    'status', d.status, 'run_status', {RUN_STATUS}, 'run_ended_at', d.run_ended_at)
                || CASE WHEN $2 THEN jsonb_build_object('error', d.error, 'run_error', d.run_error, 'run_id', d.run_id,
                                                        'flowman_url', CASE WHEN s.is_own THEN '/flowman/'
                                                                            ELSE coalesce(substring(s.url FROM '^https?://[^/]+/'), (SELECT rtrim(url, '/') || '/' FROM crm.flowman_connection)) END || 'executions') ELSE '{{}}' END
           FROM crm.flow_delivery d JOIN crm.flow_subscription s ON s.id = d.subscription_id
          WHERE d.record_id = $3 AND d.status <> 'skipped' AND {seen}
          ORDER BY d.number DESC LIMIT $4"
    )))
    .bind(&user.id)
    .bind(user.is_admin)
    .bind(record)
    .bind(SHOWN_RUNS)
    .fetch_all(conn)
    .await?;
    for run in &mut runs {
        crate::language::put(run, "error", said);
    }
    Ok(runs)
}

/// Кнопки нет, она не этого объекта, выключена, не для этого человека, или запись ему недоступна: чего именно, не говорят.
fn no_button() -> ApiError {
    ApiError::not_found("there is no such button on this record")
}

/// `POST /api/records/{object}/{id}/flows/{button}` — нажать кнопку: 202 и `{"id"}`, номер запуска в списке карточки.
pub async fn press(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id, button)): Path<(String, String, String)>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    // Нажатия одной кнопки — по очереди: второе из двух разом увидит доставку первого.
    let button: String = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT s.id::text FROM crm.flow_subscription s
          WHERE s.id::text = $3 AND s.object_rel = $4::regclass AND s.is_active AND {VISIBLE} FOR NO KEY UPDATE OF s"
    )))
    .bind(&user.id)
    .bind(user.is_admin)
    .bind(&button)
    .bind(obj.table())
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(no_button)?;
    // Значения — как у событий: `to_jsonb` строки таблицы, какие поля видит нажавший, неважно. Окончательное удаление записи
    // ждёт этой транзакции и увидит её доставку.
    let sql = format!(
        "SELECT (SELECT coalesce(jsonb_object_agg(f, to_jsonb(t) -> f), '{{}}') FROM unnest(s.sent_fields) f)::text, {}
           FROM {} t, crm.flow_subscription s WHERE {} AND s.id = $2::uuid FOR KEY SHARE OF t",
        waiting("t.id"),
        obj.table(),
        readable(&access, &obj)
    );
    let found: Option<(String, bool)> =
        sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(&id).bind(&button).fetch_optional(&mut *tx).await?;
    let (payload, is_waiting) = found.ok_or_else(no_button)?;
    if is_waiting {
        return Err(ApiError::conflict("already_requested", "this flow is already requested for this record and is not delivered yet"));
    }
    let number: i64 = sqlx::query_scalar(
        "INSERT INTO crm.flow_delivery (subscription_id, object_rel, record_id, event, was, changed, payload, user_id, status)
         VALUES ($1::uuid, $2::regclass, $3, 'requested', 'live', '{}', $4::jsonb, $5, 'pending') RETURNING number",
    )
    .bind(&button)
    .bind(obj.table())
    .bind(&id)
    .bind(&payload)
    .bind(&user.id)
    .fetch_one(&mut *tx)
    .await?;
    wake(&mut tx).await?;
    tx.commit().await?;
    Ok((StatusCode::ACCEPTED, Json(json!({ "id": number }))))
}

/// Чем кончился запуск, по словам Flowman (`onEnd`). Ключи, которых CRM не читает (`started_at` и будущие), не мешают.
#[derive(Deserialize)]
pub struct Ended {
    execution_id: i64,
    status: Status,
    #[serde(default)]
    error: Option<RunError>,
    ended_at: String,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Completed,
    Failed,
    Cancelled,
}

impl Status {
    fn name(self) -> &'static str {
        match self {
            Status::Completed => "completed",
            Status::Failed => "failed",
            Status::Cancelled => "cancelled",
        }
    }
}

/// Конец запуска в том виде, в каком его хранят доставки.
pub(crate) struct RunEnd {
    pub run: i64,
    /// `completed`, `failed` или `cancelled`.
    pub status: &'static str,
    pub error: Option<String>,
    /// Секунды от начала 1970 года.
    pub at: f64,
}

#[derive(Deserialize)]
struct RunError {
    #[serde(rename = "type")]
    kind: Option<String>,
    title: Option<String>,
    detail: Option<String>,
}

/// Название (а нет его — вид) ошибки и подробности одной строкой, без управляющих знаков и не длиннее [`MAX_ERROR`]; сказать нечего — `None`.
pub(crate) fn error_text([kind, title, detail]: [Option<String>; 3]) -> Option<String> {
    let clean = |part: Option<String>| {
        let text: String = part.iter().flat_map(|part| part.chars()).map(|c| if c.is_whitespace() { ' ' } else { c }).filter(|c| !c.is_control()).collect();
        Some(text.trim().to_string()).filter(|text| !text.is_empty())
    };
    let parts: Vec<String> = [clean(title).or_else(|| clean(kind)), clean(detail)].into_iter().flatten().collect();
    let text = parts.join(": ");
    if text.chars().count() <= MAX_ERROR {
        return Some(text).filter(|text| !text.is_empty());
    }
    Some(text.chars().take(MAX_ERROR - 1).chain(['…']).collect())
}

/// `POST /api/flow-runs/{call}` — запуск этого вызова кончился: 204.
pub async fn ended(
    State(state): State<AppState>,
    _program: Program,
    Path(call): Path<String>,
    ApiJson(body): ApiJson<Ended>,
) -> Result<StatusCode, ApiError> {
    let Some(at) = seconds(&state.db, &body.ended_at).await? else {
        return Err(ApiError::bad_request("validation_failed", "ended_at must be a date and time").with_field("ended_at"));
    };
    let error = body.error.and_then(|error| error_text([error.kind, error.title, error.detail]));
    let end = RunEnd { run: body.execution_id, status: body.status.name(), error, at };
    if note_end(&state.db, &call, &end).await? {
        return Ok(StatusCode::NO_CONTENT);
    }
    Err(ApiError::not_found("this delivery does not exist: it may be too old"))
}

/// Меняет только состояние запуска у всех доставок вызова; `false` — такого вызова нет. Сообщение приходит дважды, не по порядку и
/// раньше ответа на сам вызов. Номера запусков растут, поэтому верно сообщение о большем номере, а об одном запуске — то, что позже.
pub(crate) async fn note_end(db: &PgPool, call: &str, end: &RunEnd) -> Result<bool, sqlx::Error> {
    if !is_uuid(call) {
        return Ok(false);
    }
    sqlx::query_scalar(
        // По записям: в том же порядке их берёт окончательное удаление.
        "WITH d AS (SELECT id FROM crm.flow_delivery WHERE call_id = $1::uuid AND status <> 'skipped' ORDER BY record_id FOR NO KEY UPDATE),
              changed AS (UPDATE crm.flow_delivery x SET run_id = $2, run_status = $3, run_ended_at = to_timestamp($5),
                                                              -- В словах Flowman могут быть данные записи, а её больше нет.
                                                              run_error = CASE WHEN NOT x.record_gone THEN $4 END
                            FROM d WHERE x.id = d.id AND (x.run_id IS NULL OR x.run_id < $2 OR
                                   x.run_id = $2 AND (x.run_ended_at IS NULL OR x.run_ended_at < to_timestamp($5))))
         SELECT EXISTS (SELECT 1 FROM d)",
    )
    .bind(call)
    .bind(end.run)
    .bind(end.status)
    .bind(&end.error)
    .bind(end.at)
    .fetch_one(db)
    .await
}

/// Время в секундах; `None` — это не время. База понимает и «infinity» с «tomorrow»: такой конец был бы верен навсегда. Поэтому
/// время начинается с цифры.
async fn seconds(db: &PgPool, text: &str) -> Result<Option<f64>, sqlx::Error> {
    if !text.starts_with(|c: char| c.is_ascii_digit()) || text.contains('\0') {
        return Ok(None);
    }
    let sql = "SELECT CASE WHEN pg_input_is_valid($1, 'timestamptz') THEN extract(epoch FROM $1::timestamptz)::float8 END";
    sqlx::query_scalar(sql).bind(text).fetch_one(db).await
}

/// Похож ли текст на номер вызова: сравнивать `call_id::text` значило бы читать всю таблицу.
fn is_uuid(text: &str) -> bool {
    text.len() == 36 && text.bytes().enumerate().all(|(i, b)| if matches!(i, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() })
}
