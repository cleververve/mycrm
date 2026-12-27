//! Сроки запросов к базе (MC-80, `docs/flows.md`, «Соединения»): соединений немного, и ни медленный, ни застрявший запрос не держит
//! своего без конца.
//!
//! Чтение получает сроки вместе со своей транзакцией ([`crate::begin_as`]): с ней они и кончаются, и соединение возвращается в пул без
//! них. Общие для всех — у самого соединения ([`Limits::connect`]). Миграции и команды сервера идут без сроков (`main.rs`).

use std::time::Duration;

use axum::extract::{Request, State};
use axum::middleware::Next;
use axum::response::Response;
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};

use crate::seats::{self, CONNECTIONS, PEOPLE, PROGRAMS};
use crate::triggers::TIME_LIMIT;

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// Один запрос к базе у того, кто только читает. Сохранения живут по сроку триггеров, у отчётов срок свой.
    pub read: Duration,
    /// Сколько читающий ждёт замка: правка поля запирает таблицу и от него.
    pub read_lock: Duration,
    /// Сколько ждёт замка правка полей и объектов: за ней стоят все, кто открывает записи.
    pub change: Duration,
    /// Сколько ждут замка остальные: сохранения и фоновая работа сервера.
    pub lock: Duration,
    /// Сколько транзакция молчит между запросами. Дольше — она брошена: база закрывает её и отпускает замки.
    pub idle: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self { read: Duration::from_secs(30), read_lock: CONNECTION_WAIT, change: CHANGE, lock: LOCK, idle: IDLE }
    }
}

/// Сколько ждут соединения из пула. Читающий ждёт замка не дольше: тем временем отказали бы и всем, кому не хватило соединения.
const CONNECTION_WAIT: Duration = Duration::from_secs(10);
/// Правка берёт до двух таблиц — свою и связанную: читающий, который стоит за ней, дождётся, пока она отступит.
const CHANGE: Duration = Duration::from_secs(4);
/// Обычная очередь к записи: перед последним — сохранения на всех остальных местах, у каждого срок флоу и триггеров. Импорт и повторы
/// пачки держат её и дольше: тогда последнему отказ, и ничего не сохранено.
const LONGEST_QUEUE: u64 = (PEOPLE + PROGRAMS - 1) as u64 * TIME_LIMIT.as_secs();
const LOCK: Duration = Duration::from_secs(150);
/// Законные паузы внутри транзакции — ответ флоу (5 с) и работа скрипта (срок триггеров); документ печатают и письмо шлют вне её.
const IDLE: Duration = Duration::from_secs(60);

const _: () = assert!(2 * CHANGE.as_secs() < CONNECTION_WAIT.as_secs());
const _: () = assert!(LOCK.as_secs() > LONGEST_QUEUE);
const _: () = assert!(IDLE.as_secs() >= 3 * TIME_LIMIT.as_secs());
// Кто ждёт брошенной транзакции, дождётся её конца и сохранится.
const _: () = assert!(IDLE.as_secs() < LOCK.as_secs());

/// Выгрузки: база считает их столько, сколько нужно, и замка они ждут, как сохранения.
const EXPORTS: [&str; 4] =
    ["/api/accounting-exports/preview", "/api/accounting-exports/{number}/{file}", "/api/group-members", "/api/role-assignments"];

/// Меняют таблицы записей и запирают их целиком: видимость записи — это столбец, первый процесс согласования заводит поле, а правка стадий
/// останавливает сохранения сделок. У подписок флоу срок такой же и свой (`flows.rs`).
const CHANGES: [&str; 8] = [
    "/api/objects",
    "/api/objects/{object}",
    "/api/objects/{object}/fields",
    "/api/objects/{object}/fields/{field}",
    "/api/objects/{object}/fields/{field}/picklist-values",
    "/api/objects/{object}/owner",
    "/api/objects/{object}/sharing",
    "/api/objects/{object}/approval-processes",
];

impl Limits {
    /// Сроки, которые есть у каждого соединения сервера. Свои в `options` строки подключения остаются в силе.
    pub fn connect(&self, options: PgConnectOptions) -> PgConnectOptions {
        let options = unless_set(options, "lock_timeout", &milliseconds(self.lock));
        unless_set(options, "idle_in_transaction_session_timeout", &milliseconds(self.idle))
    }
}

/// Пул работающего сервера.
pub fn pool() -> PgPoolOptions {
    PgPoolOptions::new().max_connections(CONNECTIONS).acquire_timeout(CONNECTION_WAIT)
}

/// Ставит настройку соединениям, если строка подключения не назвала её сама.
pub fn unless_set(options: PgConnectOptions, name: &str, value: &str) -> PgConnectOptions {
    if options.get_options().is_some_and(|o| o.contains(&format!("{name}="))) { options } else { options.options([(name, value)]) }
}

/// Как срок понимает база; ноль у неё — «без срока».
fn milliseconds(limit: Duration) -> String {
    limit.as_millis().max(1).to_string()
}

tokio::task_local! {
    /// Сроки запроса к базе и ожидания замка.
    static OWN: (Option<Duration>, Duration);
}

/// Помнит до конца запроса его сроки, если они не те, что у соединения: он только читает или правит поля и объекты.
pub(crate) async fn with_limits(State(limits): State<Limits>, request: Request, next: Next) -> Response {
    let path = seats::path(&request);
    let own = match seats::is_reader(&request) {
        true if !EXPORTS.contains(&path) => (Some(limits.read), limits.read_lock),
        false if CHANGES.contains(&path) => (None, limits.change),
        _ => return next.run(request).await,
    };
    OWN.scope(own, next.run(request)).await
}

/// Срок запроса к базе и ожидания замка для этой транзакции; пусто — как у соединения.
pub(crate) fn of_request() -> (String, String) {
    OWN.try_with(|(statement, lock)| (statement.map(milliseconds).unwrap_or_default(), milliseconds(*lock))).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_connection_has_limits_unless_its_string_sets_them() {
        let options = |url: &str| Limits::default().connect(url.parse().unwrap()).get_options().unwrap_or_default().to_string();
        assert_eq!(options("postgres://localhost/mycrm"), "-c lock_timeout=150000 -c idle_in_transaction_session_timeout=60000");
        assert_eq!(
            options("postgres://localhost/mycrm?options=-c%20lock_timeout%3D5s"),
            "-c lock_timeout=5s -c idle_in_transaction_session_timeout=60000"
        );
        assert_eq!((pool().get_max_connections(), pool().get_acquire_timeout()), (24, Duration::from_secs(10)));
    }
}
