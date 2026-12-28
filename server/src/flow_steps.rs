//! Шаги `mycrm` во флоу до сохранения (MC-84, `docs/flows.md`): их исполняет само ожидающее сохранение, на своём соединении и в своей
//! транзакции, как `db.*` триггеров. Поэтому флоу видит то, что ещё не записано, не ждёт запертых им же записей, а отказ сохранения
//! отменяет и сделанное флоу.

use std::borrow::Cow;
use std::pin::Pin;
use std::sync::Arc;

use axum::Json;
use axum::body::to_bytes;
use axum::extract::{Query, Request};
use axum::http::request::Parts;
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use flowman_server::{Cause, Records};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use percent_encoding::percent_decode_str;
use serde::de::DeserializeOwned;
use sqlx::{Acquire, PgConnection};
use tokio::sync::{mpsc, oneshot};

use crate::auth::CurrentUser;
use crate::batch::{self, BatchRequest, DeleteRequest};
use crate::by_key::{self, Address};
use crate::error::ApiError;
use crate::flowman::Chain;
use crate::triggers::Run;
use crate::{RECORD_BATCH, language, records};

/// Просьба шага: запрос к API записей и куда на него ответить.
pub(crate) struct Asked {
    cause: Cause,
    parts: Parts,
    body: Vec<u8>,
    answer: oneshot::Sender<Response>,
}

/// Записи для шагов одного решения.
struct Steps(mpsc::Sender<Asked>);

pub(crate) fn steps() -> (Arc<dyn Records>, mpsc::Receiver<Asked>) {
    let (ask, asked) = mpsc::channel(1);
    (Arc::new(Steps(ask)), asked)
}

/// Шаг хочет изменить запись, которую сейчас сохраняют.
pub(crate) const BEING_SAVED: &str = "this record is being saved right now: answer with \"set\" instead";

/// Сохранение флоу уже не ждёт: ничего не записано.
fn over() -> Response {
    ApiError::conflict("conflict", "the save does not wait for this flow any more").into_response()
}

impl Records for Steps {
    fn answer<'a>(&'a self, cause: &'a Cause, request: Request) -> BoxFuture<'a, Response> {
        async move {
            let (parts, body) = request.into_parts();
            // Прежде чем просить: сохранение тела не ждёт.
            let Ok(body) = to_bytes(body, RECORD_BATCH).await else {
                return ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "invalid_body", "the request is too large").into_response();
            };
            let (answer, answered) = oneshot::channel();
            if self.0.send(Asked { cause: cause.clone(), parts, body: body.into(), answer }).await.is_err() {
                return over();
            }
            answered.await.unwrap_or_else(|_| over())
        }
        .boxed()
    }
}

/// Исполняет просьбу на соединении сохранения `run`. Не вышло — от неё ничего не остаётся, а соединение годно дальше.
pub(crate) async fn answer(run: &mut Run, conn: &mut PgConnection, asked: Asked) {
    let Asked { cause, parts, body, answer } = asked;
    // Шаг бросили, пока просьба ждала очереди: проиграл в `fork` или вышел его срок.
    if answer.is_closed() {
        return;
    }
    // Каким языком пользуется тот, кто сохраняет, флоу не касается.
    let answered = async { within(run, conn, &cause, &parts, &body).await.unwrap_or_else(IntoResponse::into_response) };
    let answered = language::source(answered).await;
    // Шага уже нет — и ответ не нужен.
    let _ = answer.send(answered);
}

async fn within(run: &mut Run, conn: &mut PgConnection, cause: &Cause, parts: &Parts, body: &[u8]) -> Result<Response, ApiError> {
    run.count_call()?;
    if !run.descend() {
        let error = ApiError::bad_request("trigger_failed", "flows and triggers call each other too deep: this step was not run");
        run.exceed(error.clone());
        return Err(error);
    }
    let writes = run.writes();
    let outer = run.flowman.clone();
    run.flowman = outer.with_chain(Chain::new(cause.chain.clone()));
    let done = attempt(run, conn, parts, body).await;
    run.flowman = outer;
    run.ascend();
    run.settle_call(writes, done.as_ref().map(|_| parts.method != "GET"));
    done
}

/// В точке сохранения и с настройками шага, а не сохранения: своя цепочка флоу и исходный язык.
async fn attempt(run: &mut Run, conn: &mut PgConnection, parts: &Parts, body: &[u8]) -> Result<Response, ApiError> {
    const SET: &str = "SELECT set_config('crm.flow_chain', $1, true), set_config('crm.language', $2, true), set_config('crm.entry_words', $3, true)";
    let mut savepoint = conn.begin().await?;
    let done = async {
        let settings = "SELECT coalesce(current_setting('crm.flow_chain', true), ''), coalesce(current_setting('crm.language', true), ''),
                               coalesce(current_setting('crm.entry_words', true), '')";
        let (chain, language, words): (String, String, String) = sqlx::query_as(settings).fetch_one(&mut *savepoint).await?;
        let own = run.flowman.chain().text();
        sqlx::query(SET).bind(own).bind("").bind(language::entry_words()).execute(&mut *savepoint).await?;
        let response = perform(run, &mut savepoint, parts, body).await?;
        sqlx::query(SET).bind(chain).bind(language).bind(words).execute(&mut *savepoint).await?;
        Ok(response)
    };
    // Настройки прежние и после отката.
    match done.await {
        Ok(response) => {
            savepoint.commit().await?;
            Ok(response)
        }
        Err(error) => {
            savepoint.rollback().await?;
            Err(error)
        }
    }
}

/// Те же запросы и ответы, что у API записей (`docs/program-access.md`), с полными правами. Другие шагу не нужны.
///
/// Тип записан явно, потому что вызов рекурсивный: сохранение запускает свои флоу.
fn perform<'a>(
    run: &'a mut Run,
    conn: &'a mut PgConnection,
    parts: &'a Parts,
    body: &'a [u8],
) -> Pin<Box<dyn Future<Output = Result<Response, ApiError>> + Send + 'a>> {
    Box::pin(async move {
        let user = CurrentUser { id: run.user_id().to_string(), is_admin: true };
        let path = segments(&parts.uri)?;
        let path: Vec<&str> = path.iter().map(Cow::as_ref).collect();
        let response = match (parts.method.as_str(), path.as_slice()) {
            ("GET", [object]) => Json(records::list_in(conn, &user, object, &query(&parts.uri)?).await?).into_response(),
            ("GET", [object, id]) => Json(records::get_in(conn, &user, object, id).await?).into_response(),
            ("POST", [object]) => (StatusCode::CREATED, Json(records::create_in(conn, run, &user, object, &json(body)?).await?)).into_response(),
            ("PATCH", [object, id]) => {
                run.check_free(id, BEING_SAVED)?;
                Json(records::update_in(conn, run, &user, (object, id), &json(body)?).await?).into_response()
            }
            ("DELETE", [object, id]) => {
                run.check_free(id, BEING_SAVED)?;
                records::delete_in(conn, run, &user, (object, id), &query(&parts.uri)?).await?;
                StatusCode::NO_CONTENT.into_response()
            }
            ("POST", [object, "batch"]) => {
                let mut request: BatchRequest = json(body)?;
                let entries = request.entries()?;
                for id in entries.iter().filter_map(|entry| entry.id.as_deref()) {
                    run.check_free(id, BEING_SAVED)?;
                }
                Json(batch::save_in(conn, run, &user, object, request.all_or_none(), &entries).await?).into_response()
            }
            ("POST", [object, "batch-delete"]) => {
                let request: DeleteRequest = json(body)?;
                request.check()?;
                for id in request.ids() {
                    run.check_free(id, BEING_SAVED)?;
                }
                Json(batch::delete_in(conn, run, &user, object, request).await?).into_response()
            }
            ("PUT", [object, "by", field, value]) => {
                let address = Address { object: object.to_string(), field: field.to_string(), value: value.to_string() };
                let (status, record) = by_key::put_in(conn, run, &user, &address, json(body)?).await?;
                (status, Json(record)).into_response()
            }
            _ => return Err(ApiError::not_found("a step of a flow before a save works only with records")),
        };
        Ok(response)
    })
}

/// Части пути после `/api/records/`.
fn segments(uri: &Uri) -> Result<Vec<Cow<'_, str>>, ApiError> {
    let rest = uri.path().strip_prefix("/api/records/").unwrap_or_default();
    let decoded: Result<_, _> = rest.split('/').map(|part| percent_decode_str(part).decode_utf8()).collect();
    decoded.map_err(|_| ApiError::bad_request("invalid_parameter", "the path is not text"))
}

fn query<T: DeserializeOwned>(uri: &Uri) -> Result<T, ApiError> {
    let Query(query) = Query::try_from_uri(uri).map_err(|error| ApiError::bad_request("invalid_parameter", error.body_text()))?;
    Ok(query)
}

fn json<T: DeserializeOwned>(body: &[u8]) -> Result<T, ApiError> {
    serde_json::from_slice(body).map_err(|error| ApiError::bad_request("invalid_body", format!("the request body is not valid: {error}")))
}
