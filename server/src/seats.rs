//! Места сохранений у соединений с базой (MC-74, `docs/flows.md`, «Соединения»).
//!
//! Сохранение ждёт чужого замка, не отпуская соединения, а флоу до сохранения держит замок секундами: десяток сохранений той же записи
//! забирал весь пул, и стояли даже те, кто только читает, и шаги самого флоу. Поэтому запросы, которые пишут, берут место раньше
//! соединения, а мест меньше, чем соединений. У программ места свои: флоу пишет в CRM и тогда, когда его ждут люди.

use std::ops::{Deref, DerefMut};
use std::sync::Arc;

use axum::extract::{FromRequestParts, MatchedPath, RawPathParams, Request, State};
use axum::http::Method;
use axum::middleware::Next;
use axum::response::Response;
use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use tokio::sync::{OnceCell, OwnedSemaphorePermit, Semaphore};

use crate::error::ApiError;
use crate::flowman::{self, Flowman};
use crate::{before_flows, tokens};

/// Соединений с базой у сервера.
pub const CONNECTIONS: u32 = 20;
const PEOPLE: usize = 8;
const PROGRAMS: usize = 5;

// Флоу ждут самое большее столько сохранений, и у программ остаётся место для того, что пишет сам флоу.
const _: () = assert!(PROGRAMS > flowman::PLACES);
// Прочие соединения — читателям и работе самого сервера.
const _: () = assert!(PEOPLE + PROGRAMS + 5 < CONNECTIONS as usize);

/// Не GET, но записей не запирают: очередь не для них.
const READERS: [&str; 7] = [
    "/api/names",
    "/api/reports/run",
    "/api/objects/{object}/formula-check",
    "/api/flow-runs/{call}",
    "/api/auth/login",
    "/api/auth/logout",
    "/api/auth/password",
];

/// Места людей и программ.
#[derive(Clone)]
pub(crate) struct Seats {
    people: Arc<Semaphore>,
    programs: Arc<Semaphore>,
}

impl Default for Seats {
    fn default() -> Self {
        Self { people: Arc::new(Semaphore::new(PEOPLE)), programs: Arc::new(Semaphore::new(PROGRAMS)) }
    }
}

/// Запрос, который пишет.
#[derive(Clone)]
struct Saving {
    seats: Arc<Semaphore>,
    /// Объект, записи которого сохраняет программа.
    object: Option<String>,
    /// Место среди ждущих флоу, взятое заранее, — до конца запроса.
    place: Arc<OnceCell<OwnedSemaphorePermit>>,
}

tokio::task_local! {
    static SAVING: Saving;
}

/// Помнит, что запрос пишет, до его конца; само место возьмёт [`begin`]: тело запроса к тому времени уже получено.
pub(crate) async fn with_seats(State(seats): State<Seats>, request: Request, next: Next) -> Response {
    let path = request.extensions().get::<MatchedPath>().cloned();
    let path = path.as_ref().map_or("", MatchedPath::as_str);
    if [Method::GET, Method::HEAD].contains(request.method()) || READERS.contains(&path) {
        return next.run(request).await;
    }
    let is_program = request.extensions().get::<tokens::Program>().is_some();
    let (mut parts, body) = request.into_parts();
    let params = if is_program && path.starts_with("/api/records/") { RawPathParams::from_request_parts(&mut parts, &()).await.ok() } else { None };
    let object = params.as_ref().and_then(|params| params.iter().find(|(name, _)| *name == "object"));
    let saving = Saving {
        seats: if is_program { seats.programs } else { seats.people },
        object: object.map(|(_, object)| object.to_string()),
        place: Arc::default(),
    };
    SAVING.scope(saving, next.run(Request::from_parts(parts, body))).await
}

/// Взял ли запрос место среди ждущих флоу заранее.
pub(crate) fn has_place() -> bool {
    SAVING.try_with(|saving| saving.place.initialized()).unwrap_or(false)
}

/// Транзакция запроса и его место.
pub struct Tx {
    tx: Transaction<'static, Postgres>,
    /// Освобождается после транзакции.
    _seat: Option<OwnedSemaphorePermit>,
}

/// Начинает транзакцию; запрос, который пишет, сначала дождётся места. Вне запроса мест нет: сервер сам себя не ждёт.
pub(crate) async fn begin(db: &PgPool, user_id: &str) -> Result<Tx, ApiError> {
    let seat = match SAVING.try_with(Saving::clone) {
        Ok(saving) => saving.seat(db, user_id).await?,
        Err(_) => None,
    };
    Ok(Tx { tx: db.begin().await?, _seat: seat })
}

impl Saving {
    /// Сохранения программ, у чьих объектов есть флоу до сохранения, — ещё и в пределе ждущих флоу: иначе они заняли бы все места
    /// программ в очереди к одной записи, а флоу, который её держит, свою запись не сохранил бы. Людям это не нужно: места у них свои.
    async fn seat(self, db: &PgPool, user_id: &str) -> Result<Option<OwnedSemaphorePermit>, ApiError> {
        if let Some(object) = &self.object
            && !self.place.initialized()
            && before_flows::listen_to(db, object, user_id).await?
        {
            let flowman = Flowman::current();
            self.place.get_or_try_init(|| flowman.place()).await?;
        }
        Ok(self.seats.acquire_owned().await.ok())
    }
}

impl Tx {
    pub async fn commit(self) -> Result<(), sqlx::Error> {
        self.tx.commit().await
    }

    pub async fn rollback(self) -> Result<(), sqlx::Error> {
        self.tx.rollback().await
    }
}

impl Deref for Tx {
    type Target = PgConnection;

    fn deref(&self) -> &PgConnection {
        &self.tx
    }
}

impl DerefMut for Tx {
    fn deref_mut(&mut self) -> &mut PgConnection {
        &mut self.tx
    }
}
