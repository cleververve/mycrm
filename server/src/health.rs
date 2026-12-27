//! Жив ли сервер (MC-82, `docs/server-log.md`): ответила ли база, работают ли фоновый работник и флоу.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::State;
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::{Connection, PgConnection, PgPool};
use tokio::time::timeout;
use tracing::Instrument;

use crate::{AppState, action_plans};

pub const PATH: &str = "/api/health";
/// Сколько ждут базы.
const PATIENCE: Duration = Duration::from_secs(2);
/// Сколько верят прежнему ответу базы: спрашивают без входа, и сколько угодно раз.
const FRESH: Duration = Duration::from_secs(5);
/// Два прохода пропущены — работник стоит. Сам проход бывает долгим: счета, сводные суммы.
const RECENT: Duration = Duration::from_secs(3 * action_plans::TICK.as_secs());

#[derive(Clone, Default)]
pub struct Health {
    /// Когда фоновый работник закончил последний проход, в котором ничего не сорвалось.
    passed: Arc<Mutex<Option<Instant>>>,
    /// Когда спрашивали базу и ответила ли она.
    asked: Arc<tokio::sync::Mutex<Option<(Instant, bool)>>>,
    /// Запустились ли флоу; `None` — они выключены.
    flows: Option<bool>,
}

impl Health {
    pub fn with_flows(flows: Option<bool>) -> Self {
        Self { flows, ..Self::default() }
    }

    pub(crate) fn flows(&self) -> Option<bool> {
        self.flows
    }

    pub(crate) fn worker_passed(&self) {
        *self.passed.lock().unwrap_or_else(PoisonError::into_inner) = Some(Instant::now());
    }

    fn worker(&self) -> bool {
        self.passed.lock().unwrap_or_else(PoisonError::into_inner).is_some_and(|at| at.elapsed() < RECENT)
    }

    /// Спрашивает один, остальные ждут его ответа. Соединение своё: пул — запросам, и занятый целиком он ещё не беда.
    async fn database(&self, db: &PgPool) -> bool {
        let mut asked = self.asked.clone().lock_owned().await;
        if let Some((at, answered)) = *asked
            && at.elapsed() < FRESH
        {
            return answered;
        }
        let options = db.connect_options();
        let answer = async move {
            let mut own = PgConnection::connect_with(&options).await?;
            sqlx::query("SELECT 1").execute(&mut own).await?;
            own.close().await
        };
        // Своей задачей: спросивший уйдёт, а ответ достанется следующему.
        let check = async move {
            let trouble = match timeout(PATIENCE, answer).await {
                Ok(Ok(())) => None,
                Ok(Err(error)) => Some(error.to_string()),
                Err(_) => Some(format!("no answer in {} s", PATIENCE.as_secs())),
            };
            // О той же беде не напоминаем: спрашивают часто.
            if let Some(trouble) = trouble.as_ref().filter(|_| asked.is_none_or(|(_, answered)| answered)) {
                tracing::error!("the database does not answer: {trouble}");
            }
            *asked = Some((Instant::now(), trouble.is_none()));
            trouble.is_none()
        };
        tokio::spawn(check.in_current_span()).await.unwrap_or(false)
    }
}

/// `GET /api/health` — `{"ok", "database", "worker", "flows"}`, 200 или 503; `flows` — `null`, когда они выключены. Без входа, поэтому ни версии, ни причин.
pub async fn show(State(state): State<AppState>) -> (StatusCode, Json<Value>) {
    let database = state.health.database(&state.db).await;
    let worker = state.health.worker();
    let flows = state.health.flows();
    let ok = database && worker && flows != Some(false);
    let status = if ok { StatusCode::OK } else { StatusCode::SERVICE_UNAVAILABLE };
    (status, Json(json!({ "ok": ok, "database": database, "worker": worker, "flows": flows })))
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
