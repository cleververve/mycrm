//! Жив ли сервер (MC-82, `docs/server-log.md`): ответила ли база и работает ли фоновый работник.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::{Connection, PgConnection, PgPool};
use tokio::time::timeout;

use crate::{AppState, action_plans};

/// Сколько ждут базы.
const PATIENCE: Duration = Duration::from_secs(2);
/// Сколько верят прежнему ответу базы: спрашивают без входа, и сколько угодно раз.
const FRESH: Duration = Duration::from_secs(5);
/// Два прохода пропущены — работник стоит. Сам проход бывает долгим: счета, сводные суммы.
const RECENT: Duration = Duration::from_secs(3 * action_plans::TICK.as_secs());

#[derive(Clone, Default)]
pub struct Health {
    /// Когда фоновый работник закончил последний проход.
    passed: Arc<Mutex<Option<Instant>>>,
    /// Когда спрашивали базу и ответила ли она.
    asked: Arc<tokio::sync::Mutex<Option<(Instant, bool)>>>,
}

impl Health {
    pub(crate) fn worker_passed(&self) {
        *self.passed.lock().unwrap_or_else(PoisonError::into_inner) = Some(Instant::now());
    }

    fn worker(&self) -> bool {
        self.passed.lock().unwrap_or_else(PoisonError::into_inner).is_some_and(|at| at.elapsed() < RECENT)
    }

    /// Спрашивает один, остальные ждут его ответа. Соединение своё: пул — запросам, и занятый целиком он ещё не беда.
    async fn database(&self, db: &PgPool) -> bool {
        let mut asked = self.asked.lock().await;
        if let Some((at, answered)) = *asked
            && at.elapsed() < FRESH
        {
            return answered;
        }
        let answer = async {
            let mut own = PgConnection::connect_with(&db.connect_options()).await?;
            sqlx::query("SELECT 1").execute(&mut own).await?;
            own.close().await
        };
        let answered = answer.await.inspect_err(|error| tracing::warn!("the database does not answer: {error}")).is_ok();
        *asked = Some((Instant::now(), answered));
        answered
    }
}

/// `GET /api/health` — `{"ok", "database", "worker"}`, 200 или 503. Без входа, поэтому ни версии, ни причин.
pub async fn show(State(state): State<AppState>) -> (StatusCode, Json<Value>) {
    let database = timeout(PATIENCE, state.health.database(&state.db)).await.unwrap_or(false);
    let worker = state.health.worker();
    let ok = database && worker;
    let status = if ok { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE };
    (status, Json(json!({ "ok": ok, "database": database, "worker": worker })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_worker_that_stopped_is_noticed() {
        let health = Health::default();
        assert!(!health.worker());
        health.worker_passed();
        assert!(health.worker());
        *health.passed.lock().unwrap() = Instant::now().checked_sub(RECENT);
        assert!(!health.worker());
    }
}
