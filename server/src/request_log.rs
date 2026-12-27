//! Журнал запросов и их номера (MC-82, `docs/server-log.md`).
//!
//! Номер — в заголовке ответа, в теле ошибки 5xx и в каждой строке журнала, которую пишет запрос: по номеру из жалобы находят причину.
//! Своей задаче запроса (`tokio::spawn`) номер передаёт `in_current_span`. Ни адреса целиком, ни тела, ни заголовков в журнале нет: там
//! имена и почта клиентов, пароли и токены.

use std::time::{Duration, Instant};

use axum::extract::Request;
use axum::http::{HeaderName, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::Response;
use tracing::field::{Empty, display};
use tracing::{Instrument, Span};

use crate::seats;

const HEADER: HeaderName = HeaderName::from_static("x-request-id");
/// Запрос дольше этого попадает в журнал, чем бы он ни кончился.
const SLOW: Duration = Duration::from_secs(1);

tokio::task_local! {
    static ID: String;
}

/// Номер нынешнего запроса.
pub(crate) fn id() -> Option<String> {
    ID.try_with(String::clone).ok()
}

/// Чей это запрос: известно становится, когда уже проверен вход.
pub(crate) fn by_user(id: &str) {
    Span::current().record("user", display(id));
}

/// Номер, который прислал клиент, не нужен: по чужому в журнале ничего не найти.
pub(crate) async fn with_id(request: Request, next: Next) -> Response {
    let id = format!("{:08x}", getrandom::u32().unwrap_or_default());
    let route = Some(seats::path(&request)).filter(|path| !path.is_empty()).unwrap_or("none");
    // Уровень — чтобы номер был у строки и тогда, когда в журнал пишут одни ошибки.
    let span = tracing::error_span!("request", %id, method = %request.method(), route, user = Empty);
    let number = HeaderValue::from_str(&id).expect("the id is hexadecimal");
    let answer = async {
        let mut line = Line { started: Instant::now(), status: None };
        let mut response = next.run(request).await;
        line.status = Some(response.status());
        response.headers_mut().insert(HEADER, number);
        response
    };
    ID.scope(id, answer.instrument(span)).await
}

/// Строка о конце запроса. Пишется и тогда, когда ответа никто не дождался.
struct Line {
    started: Instant,
    status: Option<StatusCode>,
}

impl Drop for Line {
    fn drop(&mut self) {
        let took = self.started.elapsed();
        let ms = took.as_millis();
        match self.status {
            Some(status) if status.is_server_error() => tracing::error!("answered {} in {ms} ms", status.as_u16()),
            Some(status) if took >= SLOW => tracing::warn!("answered {} in {ms} ms", status.as_u16()),
            Some(status) => tracing::debug!("answered {} in {ms} ms", status.as_u16()),
            None if std::thread::panicking() => tracing::error!("broke down in {ms} ms"),
            None if took >= SLOW => tracing::warn!("given up by the client in {ms} ms"),
            None => tracing::debug!("given up by the client in {ms} ms"),
        }
    }
}
