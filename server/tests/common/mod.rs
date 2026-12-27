//! Общее для наборов тестов.

use std::time::Duration;

use sqlx::PgPool;

/// Ждёт, пока запрос `task` встанет на блокировку; падает, если он закончился
/// раньше: тест гонки тогда ничего не проверил бы.
pub async fn wait_for_lock<T>(db: &PgPool, task: &tokio::task::JoinHandle<T>) {
    let mut polls = 0;
    loop {
        assert!(!task.is_finished(), "the request finished without waiting for the lock");
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                             WHERE datname = current_database() AND wait_event_type = 'Lock')",
        )
        .fetch_one(db)
        .await
        .unwrap();
        if waiting {
            return;
        }
        polls += 1;
        tokio::time::sleep(Duration::from_millis(5)).await;
        assert!(polls < 2_000, "the request neither waits nor finishes");
    }
}
