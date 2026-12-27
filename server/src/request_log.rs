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

use crate::error::Reason;
use crate::{health, seats};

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

/// Место паники — в журнал с номером запроса; её текст, как и раньше, печатается отдельно: в нём бывают значения.
pub fn note_panics() {
    let usual = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |panic| {
        let place = panic.location().map(ToString::to_string).unwrap_or_default();
        tracing::error!("panicked at {place}");
        if may_show(&place, panic.payload().is::<&'static str>()) {
            usual(panic);
        }
    }));
}

/// Можно ли печатать текст паники. Собранный на ходу в чужом коде несёт данные флоу: оттуда годится только записанный в коде.
fn may_show(place: &str, is_written: bool) -> bool {
    is_written || place.starts_with("src/")
}

/// Номер, который прислал клиент, не нужен: по чужому в журнале ничего не найти.
pub(crate) async fn with_id(request: Request, next: Next) -> Response {
    let id = format!("{:08x}", getrandom::u32().unwrap_or_default());
    let route = Some(seats::path(&request)).filter(|path| !path.is_empty()).unwrap_or("none");
    // Уровень — чтобы номер был у строки и тогда, когда в журнал пишут одни ошибки.
    let span = tracing::error_span!("request", %id, method = %request.method(), route, user = Empty);
    // О беде пишет сама проверка, и один раз: спрашивают часто, а отвечает она 503, пока беда не кончится.
    let quiet = route == health::PATH;
    let number = HeaderValue::from_str(&id).expect("the id is hexadecimal");
    let answer = async {
        let mut line = Line { started: Instant::now(), quiet, status: None, reason: None };
        let mut response = next.run(request).await;
        line.status = Some(response.status());
        line.reason = response.extensions_mut().remove();
        response.headers_mut().insert(HEADER, number);
        response
    };
    ID.scope(id, answer.instrument(span)).await
}

/// Строка о конце запроса. Пишется и тогда, когда ответа никто не дождался.
struct Line {
    started: Instant,
    quiet: bool,
    status: Option<StatusCode>,
    reason: Option<Reason>,
}

impl Drop for Line {
    fn drop(&mut self) {
        let took = self.started.elapsed();
        let ms = took.as_millis();
        match self.status {
            Some(status) if status.is_server_error() && !self.quiet => {
                let reason = self.reason.as_ref().map(|Reason(code)| format!(": {code}")).unwrap_or_default();
                tracing::error!("answered {} in {ms} ms{reason}", status.as_u16());
            }
            Some(status) if took >= SLOW && !self.quiet => tracing::warn!("answered {} in {ms} ms", status.as_u16()),
            Some(status) => tracing::debug!("answered {} in {ms} ms", status.as_u16()),
            None if std::thread::panicking() => tracing::error!("broke down in {ms} ms"),
            None if took >= SLOW => tracing::warn!("given up by the client in {ms} ms"),
            None => tracing::debug!("given up by the client in {ms} ms"),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use std::sync::{Arc, Mutex};

    use axum::Router;
    use axum::body::Body;
    use axum::routing::get;
    use tower::ServiceExt;

    use super::*;

    #[derive(Clone, Default)]
    struct Log(Arc<Mutex<Vec<u8>>>);

    impl Write for Log {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().write(bytes)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn the_text_of_a_panic_outside_of_the_crm_is_not_shown() {
        let ours = std::panic::Location::caller().to_string();
        assert!(may_show(&ours, false), "{ours}");
        for place in ["/home/u/.cargo/git/checkouts/flowman-1/2/rust/server/src/a.rs:1:1", "/rustc/1/library/core/src/str/mod.rs:1:1"] {
            assert_eq!((may_show(place, false), may_show(place, true)), (false, true), "{place}");
        }
    }

    #[tokio::test]
    async fn a_panic_is_found_by_the_number_of_its_request() {
        note_panics();
        let log = Log::default();
        let writer = log.clone();
        let _ours = tracing::subscriber::set_default(tracing_subscriber::fmt().with_ansi(false).with_writer(move || writer.clone()).finish());
        let broken = get(async || -> &'static str { panic!("a secret value") });
        let app = Router::new().route("/api/broken", broken).layer(axum::middleware::from_fn(with_id));
        let request = Request::get("/api/broken").body(Body::empty()).unwrap();
        // Поток у этого теста один: задача пишет в тот же журнал.
        assert!(tokio::spawn(app.oneshot(request)).await.unwrap_err().is_panic());
        let text = String::from_utf8(log.0.lock().unwrap().clone()).unwrap();
        let lines: Vec<_> = text.lines().collect();
        assert!(lines.len() == 2 && lines[0].contains("panicked at src/request_log.rs:") && lines[1].contains("broke down in "), "{text}");
        let numbers: Vec<_> = lines.iter().map(|line| line.split("id=").nth(1).unwrap().split(' ').next().unwrap()).collect();
        assert!(numbers[0] == numbers[1] && numbers[0].len() == 8, "{text}");
        assert!(!text.contains("secret"), "{text}");
    }
}
