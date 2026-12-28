use std::borrow::Cow;

use axum::Json;
use axum::extract::{FromRequest, Request};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde::de::DeserializeOwned;
use serde_json::json;
use sqlx::postgres::PgDatabaseError;

/// Ошибка API. Тело ответа: `{"error": {"code", "message", "field"}}`, а когда
/// ошибок несколько (сработали правила проверки), ещё и `"errors": [{"message", "field"}]`; у 5xx — `"request_id"`.
#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: StatusCode,
    /// Код ошибки; обычно постоянный, но код отказа базы приходит в HINT (см. `From<sqlx::Error>`).
    pub code: Cow<'static, str>,
    pub message: String,
    pub field: Option<String>,
    /// Все ошибки по отдельности; пусто — ошибка одна, `message` и `field`.
    pub errors: Vec<FieldError>,
    /// Номер записи в массиве `db.insert`/`db.update`, на которой упала пачка; в ответ
    /// API не попадает.
    pub index: Option<usize>,
    /// Текст написал администратор (отказ триггера `fail()`, правило проверки), а не сервер:
    /// при сокрытии поля он остаётся как есть. В ответ API не попадает.
    pub authored: bool,
    /// Конец текста, который CRM не писала, — слова движка JavaScript или триггера: они не переводятся. В ответ API не попадает.
    pub foreign: Option<String>,
    /// Строка кода, на которой споткнулся разбор (`invalid_script`); в ответе — `line`.
    pub line: Option<usize>,
    /// Отказала база, а не сам сервер: транзакция могла оборваться. В ответ API не попадает.
    pub from_base: bool,
}

/// Одна из нескольких ошибок: сообщение и поле, к которому оно относится.
#[derive(Debug, Clone, serde::Serialize)]
pub struct FieldError {
    pub message: String,
    pub field: Option<String>,
    /// Текст написал администратор, см. [`ApiError::authored`]. В ответ API не попадает.
    #[serde(skip)]
    pub authored: bool,
    /// Id правила проверки, чей это текст: его перевод подставляют в ответ, а сохраняют и пишут в журнал исходный.
    #[serde(skip)]
    pub rule: Option<String>,
}

impl FieldError {
    fn said(&self) -> String {
        if let Some(rule) = &self.rule {
            return crate::language::setup("rule", rule, "message", &self.message);
        }
        if self.authored { self.message.clone() } else { crate::language::message(&self.message) }
    }
}

impl ApiError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self { status, code: Cow::Borrowed(code), message: message.into(), field: None, errors: Vec::new(), index: None, authored: false, foreign: None, line: None, from_base: false }
    }

    /// Несколько ошибок разом: `message` — все сообщения через `; `, `field` — поле первой.
    pub fn several(code: &'static str, errors: Vec<FieldError>) -> Self {
        let message = errors.iter().map(|e| e.message.as_str()).collect::<Vec<_>>().join("; ");
        let field = errors.first().and_then(|e| e.field.clone());
        Self { status: StatusCode::BAD_REQUEST, code: Cow::Borrowed(code), message, field, errors, index: None, authored: false, foreign: None, line: None, from_base: false }
    }

    /// Та же ошибка без полей: они относятся не к той форме, что её покажет.
    pub fn without_fields(mut self) -> Self {
        self.field = None;
        for error in &mut self.errors {
            error.field = None;
        }
        self
    }

    /// Та же ошибка с текстом администратора: скрытое поле уберёт, текст оставит.
    pub fn authored(mut self) -> Self {
        self.authored = true;
        self
    }

    /// Текст для того, кто поля и значения записи видеть не обязан: слова администратора — как есть, остальное — общо.
    /// Так, в отличие от [`crate::access::Access::without_hidden_fields`], прячут ошибку, которую прочитают многие.
    pub fn public_text(&self, other: &str) -> String {
        if self.errors.is_empty() {
            return if self.authored { self.message.clone() } else { other.to_string() };
        }
        let mut texts: Vec<&str> = self.errors.iter().filter(|e| e.authored).map(|e| e.message.as_str()).collect();
        if texts.len() < self.errors.len() {
            texts.push(other);
        }
        texts.join("; ")
    }

    pub fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, code, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, "not_found", message)
    }

    pub fn conflict(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, code, message)
    }

    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "unauthorized", message)
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, "forbidden", message)
    }

    pub fn with_field(mut self, field: impl Into<String>) -> Self {
        self.field = Some(field.into());
        self
    }
}

impl ApiError {
    /// Тело ошибки так, как его отдаёт ответ: `{"code", "message", "field", "errors"?}`.
    /// Им же описана ошибка записи в ответе пакетного сохранения.
    pub fn body(&self) -> serde_json::Value {
        let mut body = json!({ "code": self.code, "message": self.said(), "field": self.field });
        if !self.errors.is_empty() {
            let errors = self.errors.iter().map(|e| json!({ "message": e.said(), "field": e.field }));
            body["errors"] = errors.collect();
        }
        if let Some(line) = self.line {
            body["line"] = line.into();
        }
        body
    }

    /// Сообщение на языке запроса; слова администратора — какими он их написал (их перевод — уже в них).
    pub fn said(&self) -> String {
        if !self.errors.is_empty() {
            let joined = self.errors.iter().map(|e| e.message.as_str()).collect::<Vec<_>>().join("; ");
            // Вокруг ошибок бывает и своё начало: «the change makes the rule … : …». Переводится оно, а на место ошибок встают их переводы.
            if let Some(start) = self.message.strip_suffix(&joined) {
                let said = self.errors.iter().map(FieldError::said).collect::<Vec<_>>().join("; ");
                return if start.is_empty() { said } else { crate::language::around(|end| format!("{start}{end}"), &said) };
            }
        }
        if self.authored { self.message.clone() } else { crate::language::but(&self.message, self.foreign.as_deref()) }
    }

    /// Чужие слова в конце сообщения — чтобы и обёрнутое оно их не перевело.
    pub fn foreign_text(&self) -> Option<String> {
        if self.authored || self.errors.iter().any(|e| e.authored) { Some(self.message.clone()) } else { self.foreign.clone() }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        answer(self.status, self.body())
    }
}

/// Ответ с ошибкой; у 5xx в нём и номер запроса — его называют, когда жалуются.
pub(crate) fn answer(status: StatusCode, mut error: serde_json::Value) -> Response {
    let reason = status.is_server_error().then(|| Reason(error["code"].as_str().unwrap_or_default().to_string()));
    if reason.is_some()
        && let Some(id) = crate::request_log::id()
    {
        error["request_id"] = id.into();
    }
    let mut response = (status, Json(json!({ "error": error }))).into_response();
    if let Some(reason) = reason {
        response.extensions_mut().insert(reason);
    }
    response
}

/// Код ошибки 5xx — для строки журнала об ответе.
#[derive(Clone)]
pub(crate) struct Reason(pub String);

/// Поломка сервера: причина — в журнал, а не в ответ.
pub(crate) fn internal(what: &str, error: impl std::fmt::Display) -> ApiError {
    tracing::error!("{what} failed: {error}");
    ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "internal server error")
}

/// JSON-тело запроса. В отличие от `axum::Json`, отвечает на негодное тело
/// ошибкой в общем формате API, а не текстом.
pub struct ApiJson<T>(pub T);

impl<S, T> FromRequest<S> for ApiJson<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &S) -> Result<Self, ApiError> {
        match Json::<T>::from_request(req, state).await {
            Ok(Json(value)) => Ok(ApiJson(value)),
            Err(rejection) => {
                Err(ApiError::new(rejection.status(), "invalid_body", rejection.body_text()))
            }
        }
    }
}

/// Ошибки базы, вызванные данными запроса, становятся ответами 4xx;
/// всё остальное — 500 с записью в журнал.
impl From<sqlx::Error> for ApiError {
    fn from(err: sqlx::Error) -> Self {
        Self { from_base: true, ..Self::of_base(err) }
    }
}

impl ApiError {
    fn of_base(err: sqlx::Error) -> Self {
        if let sqlx::Error::Database(db) = &err {
            let code = db.code().map(|c| c.into_owned()).unwrap_or_default();
            let message = db.message().to_string();
            let column = db
                .try_downcast_ref::<PgDatabaseError>()
                .and_then(|e| e.column())
                .map(str::to_string);

            match code.as_str() {
                // not_null_violation
                "23502" => {
                    let mut e = ApiError::bad_request("required_field", message);
                    if let Some(column) = column {
                        e.message = format!("field \"{column}\" is required");
                        e.field = Some(column);
                    }
                    return e;
                }
                // check_violation
                "23514" => return ApiError::bad_request("validation_failed", message),
                // exclusion_violation: сроки двух цен одного продукта.
                "23P01" => {
                    let message = "the dates overlap with another price of this product";
                    return ApiError::bad_request("validation_failed", message).with_field("valid_from");
                }
                // foreign_key_violation: неверная ссылка либо запись, на которую ссылаются
                "23503" => {
                    return if message.starts_with("insert or update") {
                        ApiError::bad_request("invalid_reference", message)
                    } else {
                        ApiError::conflict("record_in_use", message)
                    };
                }
                // unique_violation. Дубль своего ключа (External ID) поле и сообщение
                // получают в batch.rs (`write_error`): там есть соединение.
                "23505" => return ApiError::conflict("duplicate_value", message),
                // deadlock_detected, serialization_failure: параллельная запись столкнулась
                // с другой (например, импорты с одними ключами в разном порядке).
                "40P01" | "40001" => {
                    return ApiError::conflict("conflict", "the save collided with another one; try again");
                }
                // query_canceled: сработал statement_timeout; у сохранения, и пробного тоже, это срок триггеров на пачку.
                "57014" if work() == Work::Reads => {
                    let message = "the answer takes too long: narrow it down with conditions, or try again later";
                    return ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "too_slow", message);
                }
                "57014" => return ApiError::bad_request("trigger_limit", "the save took too long"),
                // lock_not_available: сработал lock_timeout. Код — как у столкновения: ничего не сохранено, и пачка с импортом
                // повторят один раз, а не станут ждать на каждой записи.
                "55P03" => {
                    let message = "someone else is still changing the same data: try again in a minute";
                    return ApiError::conflict("conflict", message);
                }
                // duplicate_table, duplicate_column
                "42P07" | "42701" => return ApiError::conflict("already_exists", message),
                // undefined_table: ссылка на несуществующий объект
                "42P01" => return ApiError::bad_request("unknown_object", message),
                // RAISE EXCEPTION из функций и триггеров схемы crm. HINT одним словом
                // (`manager_cycle`) — код ошибки, COLUMN — поле; HINT-фраза — подсказка
                // человеку, код тогда `rejected`.
                "P0001" => {
                    let hint = db.try_downcast_ref::<PgDatabaseError>().and_then(|p| p.hint());
                    let mut e = ApiError::bad_request("rejected", message);
                    if let Some(hint) = hint.filter(|h| is_error_code(h)) {
                        e.code = Cow::Owned(hint.to_string());
                    }
                    e.field = column;
                    return e;
                }
                // класс 22 — ошибки данных: неверный формат, переполнение и т. п.
                c if c.starts_with("22") => {
                    return ApiError::bad_request("invalid_value", message);
                }
                // База ещё не поднялась или не даёт соединений; сама закрыла транзакцию, которая замолчала (idle_in_transaction_session_timeout).
                "57P03" | "53300" | "25P03" => return unavailable(&err),
                // Остановилась посреди работы.
                "57P01" | "57P02" => return broken_off(&err),
                _ => {}
            }
        }
        match err {
            sqlx::Error::PoolTimedOut | sqlx::Error::PoolClosed => return unavailable(&err),
            sqlx::Error::Io(_) => return broken_off(&err),
            _ => {}
        }
        tracing::error!(error = %err, "database error");
        ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "internal server error")
    }
}

/// Соединения с базой не досталось: её нет или все заняты; или она отменила начатое. Не сделано ничего.
fn unavailable(err: &sqlx::Error) -> ApiError {
    tracing::error!(error = %err, "the database is unavailable");
    let message = "the server is overloaded or cannot reach its database: try again in a minute";
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "unavailable", message)
}

/// Соединение оборвалось на полпути. Мог потеряться и ответ на `COMMIT`: запись тогда сохранена, и совет просто повторить завёл бы вторую.
fn broken_off(err: &sqlx::Error) -> ApiError {
    if work() != Work::Writes {
        return unavailable(err);
    }
    tracing::error!(error = %err, "the connection to the database broke off");
    let message = "the connection to the database broke off: check whether this was saved before you try again";
    ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "connection_lost", message)
}

/// Что делает запрос: истёкший срок и обрыв связи у каждого называют по-своему.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Work {
    Reads,
    /// Сохраняет, но откатит: пробный прогон.
    Rehearses,
    Writes,
}

tokio::task_local! {
    static WORK: Work;
}

fn work() -> Work {
    WORK.try_with(|work| *work).unwrap_or(Work::Writes)
}

/// Помнит до конца запроса, читает он или пишет.
pub(crate) async fn with_work(request: Request, next: Next) -> Response {
    working(crate::seats::work_of(&request), next.run(request)).await
}

/// То же для части запроса — или для его отдельной задачи: внутрь `tokio::spawn` это само не переходит.
pub(crate) fn working<F: Future>(work: Work, part: F) -> impl Future<Output = F::Output> {
    WORK.scope(work, part)
}

/// Код ошибки в HINT: строчные латинские буквы и подчёркивания, без пробелов.
fn is_error_code(hint: &str) -> bool {
    !hint.is_empty() && hint.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
}
