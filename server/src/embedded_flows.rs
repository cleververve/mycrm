//! Встроенный Flowman (MC-84, `docs/embedded-flows.md`): движок флоу, их расписания, webhook и редактор — в этой же программе, под
//! [`PATH`], со своей схемой `flowman` в базе CRM.
//!
//! Не запустился — CRM работает без него: причина в журнале, а `/api/health` о нём скажет.

use std::net::{IpAddr, Ipv4Addr};
use std::num::NonZeroUsize;
use std::panic::AssertUnwindSafe;
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use axum::Router;
use axum::extract::{FromRequestParts, Request, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::middleware::from_fn;
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use flowman_server::{Cause, Config, Embedded, Ended, Ends, Host, People, Person, Proof, Records, Stranger};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use sqlx::PgPool;
use tower::ServiceExt;

use crate::attempts::sender;
use crate::auth::{self, CurrentUser};
use crate::error::{self, ApiError, Work};
use crate::flowman::{Chain, Flowman};
use crate::record_flows::{self, RunEnd};
use crate::tokens::{self, Program};
use crate::{compress, request_log};

pub const PATH: &str = "/flowman";
/// Пустую её заводит миграция 0098, таблицы в ней — сам Flowman.
const SCHEMA: &str = "flowman";

/// Настройки, у которых здесь своё имя; остальные `FLOWMAN_X` зовутся `CRM_FLOWS_X`.
const RENAMED: [(&str, &str); 4] =
    [("FLOWMAN_DATABASE_URL", "DATABASE_URL"), ("FLOWMAN_ENCRYPTION_KEY", KEY), ("FLOWMAN_UI_DIR", "CRM_FLOWS_UI"), ("FLOWMAN_BASE_URL", ADDRESS)];
const KEY: &str = "CRM_FLOWS_KEY";
/// Адрес CRM в браузере: на него возвращают провайдеры OAuth2.
const ADDRESS: &str = "CRM_URL";

/// Что у Flowman внутри CRM не такое, как у отдельного.
const DEFAULTS: [(&str, &str); 4] = [
    // Рядом с пулом CRM; у базы их сто на всех.
    ("CRM_FLOWS_DATABASE_MAX_OPEN_CONNS", "12"),
    // Сколько занимает вся программа, прежде чем флоу начнут ждать и отказывать.
    ("CRM_FLOWS_MEMORY_LIMIT", "1073741824"),
    ("CRM_FLOWS_RETENTION_ENABLED", "true"),
    // Остановка длится не дольше двух таких сроков и восьми секунд: выкатка ждёт сервер полминуты.
    ("CRM_FLOWS_SHUTDOWN_TIMEOUT", "5s"),
];

#[derive(Clone)]
pub enum Flows {
    /// Ключа нет: флоу здесь не нужны.
    Off,
    /// Не запустился.
    Failed,
    Work(Arc<Embedded>),
}

/// Что решает запуск сервера.
pub struct Start {
    /// Можно ли применить новые миграции Flowman.
    pub may_migrate: bool,
    /// Проба на копии базы: в ней те же расписания и очередь, и ни один флоу начаться не должен.
    pub is_rehearsal: bool,
}

impl Flows {
    /// `crm` — приложение CRM: к нему идут шаги `mycrm`. `flowman` — его же, `AppState::flowman`: через него записи найдут эти
    /// флоу. `var` — переменные окружения. Зовётся внутри tokio.
    pub async fn start(db: &PgPool, flowman: &Flowman, crm: Router, start: Start, var: impl Fn(&str) -> Option<String>) -> Self {
        flowman.starts();
        let flows = Self::started(db, crm, start, var).await;
        flowman.started(if let Self::Work(engine) = &flows { Some(engine.clone()) } else { None });
        flows
    }

    async fn started(db: &PgPool, crm: Router, start: Start, var: impl Fn(&str) -> Option<String>) -> Self {
        match var(KEY) {
            Some(key) if !key.is_empty() => {}
            // Пустой ключ — выключены нарочно, а пропавший при живых флоу — беда.
            None if has_flows(db).await => {
                tracing::error!("flows do not work: {KEY} is gone from the settings; set the one they were saved with");
                return Self::Failed;
            }
            _ => {
                tracing::info!("flows are off: {KEY} is not set");
                return Self::Off;
            }
        }
        let host = Host {
            people: Arc::new(Administrators(db.clone())),
            records: Some(Arc::new(OwnRecords { db: db.clone(), crm })),
            ends: Some(Arc::new(Runs(db.clone()))),
            schema: SCHEMA.to_owned(),
            may_migrate: start.may_migrate,
            threads: half_of_cores(),
            is_rehearsal: start.is_rehearsal,
        };
        let started = async { Embedded::start(Config::from_env(|name| Ok(setting(name, &var)))?, host).await };
        match started.await {
            Ok(flowman) => Self::Work(Arc::new(flowman)),
            Err(why) => {
                tracing::error!("flows do not work: {}", in_own_words(why));
                Self::Failed
            }
        }
    }

    /// Работают ли; `None` — выключены.
    pub fn work(&self) -> Option<bool> {
        match self {
            Self::Off => None,
            Self::Failed => Some(false),
            Self::Work(_) => Some(true),
        }
    }

    /// Останавливает запуски, сохранив их состояние. Звать, пока сервер отвечает на начатые запросы: их ответов она ждёт.
    pub async fn stop(&self) {
        if let Self::Work(flowman) = self {
            flowman.stop().await;
        }
    }
}

/// Есть ли в базе флоу; таблицы может и не быть.
async fn has_flows(db: &PgPool) -> bool {
    let sql = "SELECT EXISTS (SELECT 1 FROM flowman.flows)";
    sqlx::query_scalar(sql).fetch_one(db).await.unwrap_or(false)
}

/// Остальные ядра — запросам CRM и её базе.
fn half_of_cores() -> NonZeroUsize {
    let cores = std::thread::available_parallelism().map_or(1, NonZeroUsize::get);
    NonZeroUsize::new(cores / 2).unwrap_or(NonZeroUsize::MIN)
}

/// Настройка Flowman из переменных CRM.
fn setting(name: &str, var: &impl Fn(&str) -> Option<String>) -> Option<String> {
    let name = own_name(name);
    let given = var(&name).filter(|value| !value.is_empty());
    if name == ADDRESS {
        let address = given.unwrap_or_else(|| "http://localhost:8080".to_owned());
        return Some(format!("{}{PATH}", address.trim_end_matches('/')));
    }
    given.or_else(|| DEFAULTS.iter().find(|(known, _)| *known == name).map(|(_, value)| (*value).to_owned()))
}

fn own_name(name: &str) -> String {
    let renamed = RENAMED.iter().find(|(theirs, _)| *theirs == name);
    renamed.map_or_else(|| name.replace("FLOWMAN_", "CRM_FLOWS_"), |(_, ours)| (*ours).to_owned())
}

/// Причина, которая называет переменные так, как их зовут здесь.
fn in_own_words(why: String) -> String {
    RENAMED.iter().fold(why, |why, (theirs, ours)| why.replace(theirs, ours)).replace("FLOWMAN_", "CRM_FLOWS_")
}

/// С флоу работают только администраторы. Право читается на каждый запрос, как и у всей CRM.
struct Administrators(PgPool);

impl People for Administrators {
    fn who<'a>(&'a self, proof: Proof, method: &'a Method, headers: &'a HeaderMap) -> BoxFuture<'a, Result<Person, Stranger>> {
        async move {
            let user = match proof {
                Proof::Browser if auth::is_cross_site(method, headers) => return Err(Stranger::NotAllowed),
                Proof::Browser => auth::by_session(&self.0, headers).await,
                Proof::Program => tokens::by_token(&self.0, headers).await,
            };
            let CurrentUser { id, is_admin } = user.map_err(stranger)?;
            if !is_admin {
                return Err(Stranger::NotAllowed);
            }
            let name = sqlx::query_scalar("SELECT coalesce(username, id) FROM crm.app_user WHERE id = $1").bind(&id).fetch_one(&self.0);
            let name = name.await.map_err(|error| stranger(error.into()))?;
            Ok(Person { id, name })
        }
        .boxed()
    }
}

/// Записи CRM для шага `mycrm`: те же обработчики, места и сроки, что у программы с токеном, но без сети, а права — полные, как у
/// триггеров.
struct OwnRecords {
    db: PgPool,
    crm: Router,
}

/// Кто правит: названный запуском, а нет никого или его уже отключили — служебный пользователь.
pub(crate) const EDITOR: &str = "SELECT coalesce((SELECT id FROM crm.app_user WHERE id = $1 AND is_active AND NOT is_deleted), crm.system_user_id())::text";

/// Вместо Id токена: места у всех флоу общие, и всех мест программ они не займут.
const SEATS: &str = "flows";

impl Records for OwnRecords {
    fn answer<'a>(&'a self, cause: &'a Cause, mut request: Request) -> BoxFuture<'a, Response> {
        async move {
            let id = sqlx::query_scalar(EDITOR).bind(cause.author.as_deref()).fetch_one(&self.db);
            let id = match error::working(Work::Reads, id).await {
                Ok(id) => id,
                Err(error) => return ApiError::from(error).into_response(),
            };
            request.extensions_mut().insert(Chain::new(cause.chain.clone()));
            request.extensions_mut().insert(Program { user: CurrentUser { id, is_admin: true }, token: SEATS.to_owned() });
            // Паника обработчика по сети была бы обрывом связи; здесь она оборвала бы весь запуск, мимо его `try`.
            match AssertUnwindSafe(self.crm.clone().oneshot(request)).catch_unwind().await {
                Ok(Ok(response)) => response,
                Err(_) => error::internal("a request of a flow", "the handler panicked").into_response(),
            }
        }
        .boxed()
    }
}

/// Концы запусков, которые начали записи.
pub struct Runs(pub PgPool);

impl Ends for Runs {
    fn ended<'a>(&'a self, call: &'a str, ended: Ended) -> BoxFuture<'a, bool> {
        async move {
            // Вызова, о котором CRM уже забыла, она не вспомнит: повторять незачем.
            let kept = record_flows::note_end(&self.0, call, &RunEnd::from(ended)).await;
            kept.inspect_err(|error| tracing::error!("the end of a run of a flow is not saved: {error}")).is_ok()
        }
        .boxed()
    }
}

impl From<Ended> for RunEnd {
    fn from(ended: Ended) -> Self {
        let at = ended.ended_at.duration_since(UNIX_EPOCH).unwrap_or_default();
        let error = ended.error.map(|error| record_flows::error_text([error.kind, error.title, error.detail]));
        let status = if ended.is_cancelled { "cancelled" } else if error.is_some() { "failed" } else { "completed" };
        Self { run: ended.execution_id, status, error: error.flatten(), at: at.as_secs_f64() }
    }
}

/// Причину сбоя пишет в журнал сама ошибка.
fn stranger(error: ApiError) -> Stranger {
    match error.status {
        StatusCode::UNAUTHORIZED => Stranger::Unknown,
        StatusCode::FORBIDDEN => Stranger::NotAllowed,
        _ => Stranger::Unchecked,
    }
}

/// Флоу и CRM на одном адресе. Слои CRM — права, места, язык — запросов к Flowman не касаются: у него свои.
pub fn with_flows(crm: Router, flows: Flows) -> Router {
    Router::new()
        .route(PATH, any(answer))
        .route(&format!("{PATH}/"), any(answer))
        .route(&format!("{PATH}/{{*rest}}"), any(answer))
        .route(&format!("{PATH}/assets/{{*file}}"), any(answer).layer(from_fn(compress::assets)))
        .layer(from_fn(request_log::with_id))
        .with_state(flows)
        .fallback_service(crm)
}

struct Sender(IpAddr);

impl<S: Sync> FromRequestParts<S> for Sender {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut axum::http::request::Parts, _: &S) -> Result<Self, Self::Rejection> {
        Ok(Self(sender(parts).unwrap_or(Ipv4Addr::UNSPECIFIED.into())))
    }
}

async fn answer(State(flows): State<Flows>, Sender(from): Sender, request: Request) -> Response {
    match flows {
        Flows::Work(flowman) => flowman.answer(from, request).await,
        Flows::Off => refusal("Flows are off on this server: its settings have no CRM_FLOWS_KEY."),
        Flows::Failed => refusal("Flows do not work on this server: the reason is in its log."),
    }
}

fn refusal(why: &'static str) -> Response {
    (StatusCode::SERVICE_UNAVAILABLE, why).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_have_names_of_the_crm() {
        let given = |name: &str| match name {
            "DATABASE_URL" => Some("postgres://here".to_owned()),
            KEY => Some("the key".to_owned()),
            ADDRESS => Some("https://crm.test:5173/".to_owned()),
            "CRM_FLOWS_EGRESS_ALLOW" => Some("10.0.0.1".to_owned()),
            "CRM_FLOWS_MEMORY_LIMIT" => Some(String::new()),
            _ => None,
        };
        let read = |name: &str| setting(name, &given);
        assert_eq!(read("FLOWMAN_DATABASE_URL").as_deref(), Some("postgres://here"));
        assert_eq!(read("FLOWMAN_ENCRYPTION_KEY").as_deref(), Some("the key"));
        assert_eq!(read("FLOWMAN_BASE_URL").as_deref(), Some("https://crm.test:5173/flowman"));
        assert_eq!(read("FLOWMAN_EGRESS_ALLOW").as_deref(), Some("10.0.0.1"));
        // Пустая — как не заданная.
        assert_eq!(read("FLOWMAN_MEMORY_LIMIT").as_deref(), Some("1073741824"));
        assert_eq!(read("FLOWMAN_UI_DIR"), None);
        assert_eq!(setting("FLOWMAN_BASE_URL", &|_| None).as_deref(), Some("http://localhost:8080/flowman"));
        // Все свои умолчания Flowman понимает.
        assert!(Config::from_env(|name| Ok(setting(name, &given).filter(|_| name != "FLOWMAN_ENCRYPTION_KEY"))).is_ok());
    }

    #[test]
    fn a_reason_names_the_settings_as_they_are_called_here() {
        let why = "FLOWMAN_ENCRYPTION_KEY must be a 32-byte key; FLOWMAN_MEMORY_LIMIT must be a number of bytes".to_owned();
        assert_eq!(in_own_words(why), "CRM_FLOWS_KEY must be a 32-byte key; CRM_FLOWS_MEMORY_LIMIT must be a number of bytes");
    }
}
