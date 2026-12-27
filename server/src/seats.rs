//! Места сохранений у соединений с базой (MC-74, `docs/flows.md`, «Соединения»).
//!
//! Сохранение ждёт чужого замка, не отпуская соединения, а флоу до сохранения держит замок секундами: десяток сохранений той же записи
//! забирал весь пул, и стояли даже те, кто только читает, и шаги самого флоу. Поэтому запросы, которые пишут, берут место раньше
//! соединения, а мест меньше, чем соединений. У программ места свои, и один токен всех не займёт: флоу пишет в CRM и тогда, когда его
//! ждут люди и другие программы.

use std::collections::HashMap;
use std::ops::{Deref, DerefMut};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use axum::extract::{MatchedPath, Request, State};
use axum::http::Method;
use axum::middleware::Next;
use axum::response::Response;
use sqlx::{PgConnection, PgPool, Postgres, SqlSafeStr, Transaction};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::timeout;

use crate::error::{ApiError, Work, working};
use crate::tokens::Program;

/// Соединений с базой у сервера.
pub const CONNECTIONS: u32 = 24;
pub const PEOPLE: usize = 8;
pub const PROGRAMS: usize = 7;
/// Из них одному токену.
pub const ONE_PROGRAM: usize = 4;
/// Сколько ждут места. Долго: стоящие впереди сохраняются по очереди, и каждое может ждать своего флоу.
const PATIENCE: Duration = Duration::from_secs(30);

const _: () = assert!(ONE_PROGRAM < PROGRAMS);
// Прочие — читателям и самому серверу: три расчёта отчётов, слушатель и проход фоновой работы, а с четырьмя обходятся и остальные.
const _: () = assert!(PEOPLE + PROGRAMS + 9 <= CONNECTIONS as usize);

/// Не GET, но только читают.
const READERS: [&str; 5] = [
    "/api/names",
    "/api/reports/run",
    "/api/objects/{object}/formula-check",
    "/api/objects/{object}/action-plan-templates/preview",
    "/api/quote-templates/preview",
];

/// Записывают и откатывают, проверяют почту или вход: сохранённого после них искать нечего. Места им нужны, как всем.
const REHEARSALS: [&str; 5] =
    ["/api/objects/{object}/triggers/test", "/api/price-rules/try", "/api/price-procedures/try", "/api/mail/check", "/api/auth/login"];

/// Пишут, но записей не запирают: очередь не для них.
const UNQUEUED: [&str; 4] = ["/api/flow-runs/{call}", "/api/auth/login", "/api/auth/logout", "/api/auth/password"];

pub(crate) fn path(request: &Request) -> &str {
    request.extensions().get::<MatchedPath>().map_or("", MatchedPath::as_str)
}

/// Запрос только читает.
pub(crate) fn is_reader(request: &Request) -> bool {
    [Method::GET, Method::HEAD].contains(request.method()) || READERS.contains(&path(request))
}

/// Что делает запрос. Пробный прогон, который просят в самом запросе (`preview`), называет себя сам.
pub(crate) fn work_of(request: &Request) -> Work {
    match () {
        () if is_reader(request) => Work::Reads,
        () if REHEARSALS.contains(&path(request)) => Work::Rehearses,
        () => Work::Writes,
    }
}

/// Места людей и программ.
#[derive(Clone)]
pub struct Seats {
    people: Arc<Semaphore>,
    programs: Arc<Semaphore>,
    /// Места токенов, которыми сейчас пишут, по их Id.
    by_token: Arc<Mutex<HashMap<String, Arc<Semaphore>>>>,
    patience: Duration,
}

impl Default for Seats {
    fn default() -> Self {
        Self::waited_for(PATIENCE)
    }
}

/// Место запроса: общее, а у программы — и среди мест её токена.
struct Seat {
    _own: Option<OwnedSemaphorePermit>,
    _common: Option<OwnedSemaphorePermit>,
}

impl Seats {
    /// Места, которых ждут самое большее столько.
    pub fn waited_for(patience: Duration) -> Self {
        Self { people: Arc::new(Semaphore::new(PEOPLE)), programs: Arc::new(Semaphore::new(PROGRAMS)), by_token: Arc::default(), patience }
    }

    fn of_token(&self, token: &str) -> Arc<Semaphore> {
        let mut tokens = self.by_token.lock().unwrap_or_else(PoisonError::into_inner);
        // Кто пишет или ждёт, держит свои места и сам: прочие записи не нужны.
        tokens.retain(|_, seats| Arc::strong_count(seats) > 1);
        tokens.entry(token.to_string()).or_insert_with(|| Arc::new(Semaphore::new(ONE_PROGRAM))).clone()
    }

    async fn take(&self, token: Option<&str>) -> Result<Seat, ApiError> {
        let seat = async {
            // Сначала среди своих: в общей очереди один токен не должен стоять весь.
            let own = match token {
                Some(token) => self.of_token(token).acquire_owned().await.ok(),
                None => None,
            };
            let common = if token.is_some() { &self.programs } else { &self.people };
            Seat { _own: own, _common: common.clone().acquire_owned().await.ok() }
        };
        timeout(self.patience, seat).await.map_err(|_| {
            let who = if token.is_some() { "a program" } else { "a person" };
            tracing::warn!("a save of {who} is refused: it has waited {} s for the saves before it", self.patience.as_secs());
            // Тот же код, что у столкновения: ничего не сохранено, и повторить можно.
            ApiError::conflict("conflict", "too many saves are waiting for each other: try again in a few seconds")
        })
    }
}

/// Запрос, который пишет.
#[derive(Clone)]
struct Saving {
    seats: Seats,
    /// Токен программы; нет — пишет человек.
    token: Option<String>,
}

tokio::task_local! {
    static SAVING: Saving;
}

/// Помнит, что запрос пишет, до его конца; само место возьмёт [`begin`]: тело запроса к тому времени уже получено.
pub(crate) async fn with_seats(State(seats): State<Seats>, request: Request, next: Next) -> Response {
    if is_reader(&request) || UNQUEUED.contains(&path(&request)) {
        return next.run(request).await;
    }
    let token = request.extensions().get::<Program>().map(|program| program.token.clone());
    SAVING.scope(Saving { seats, token }, next.run(request)).await
}

/// Транзакция запроса и его место.
pub struct Tx {
    /// Пусто — уже закончена.
    tx: Option<Transaction<'static, Postgres>>,
    seat: Option<Seat>,
}

/// Начинает транзакцию; запрос, который пишет, сначала дождётся места. Вне запроса мест нет: сервер сам себя не ждёт.
pub(crate) async fn begin(db: &PgPool, statement: impl SqlSafeStr) -> Result<Tx, ApiError> {
    let seat = match SAVING.try_with(Saving::clone) {
        Ok(saving) => Some(saving.seats.take(saving.token.as_deref()).await?),
        Err(_) => None,
    };
    // Связь оборвалась раньше первой записи: проверять, сохранилось ли, нечего.
    let tx = working(Work::Rehearses, async { Ok::<_, ApiError>(db.begin_with(statement).await?) }).await?;
    Ok(Tx { tx: Some(tx), seat })
}

impl Tx {
    pub async fn commit(mut self) -> Result<(), sqlx::Error> {
        match self.tx.take() {
            Some(tx) => tx.commit().await,
            None => Ok(()),
        }
    }

    pub async fn rollback(mut self) -> Result<(), sqlx::Error> {
        match self.tx.take() {
            Some(tx) => tx.rollback().await,
            None => Ok(()),
        }
    }
}

/// Клиент ушёл, а запрос ждёт замка: соединение вернётся в пул, лишь когда база его дождётся. Место занято столько же, иначе
/// оборванные сохранения забрали бы все соединения.
impl Drop for Tx {
    fn drop(&mut self) {
        let (Some(tx), Some(seat)) = (self.tx.take(), self.seat.take()) else { return };
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                // Не вышло — соединение потеряно, и держать больше нечего.
                let _ = tx.rollback().await;
                drop(seat);
            });
        }
    }
}

impl Deref for Tx {
    type Target = PgConnection;

    fn deref(&self) -> &PgConnection {
        // Забирают её только `commit` и `rollback`, а с ними и саму `Tx`.
        let Some(tx) = &self.tx else { unreachable!() };
        tx
    }
}

impl DerefMut for Tx {
    fn deref_mut(&mut self) -> &mut PgConnection {
        let Some(tx) = &mut self.tx else { unreachable!() };
        tx
    }
}
