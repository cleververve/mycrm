//! Сжатие ответов API (MC-82, `docs/server-log.md`): списки уходят по сети в несколько раз меньшими.

use std::io::Write;

use axum::body::{Body, Bytes, HttpBody, to_bytes};
use axum::extract::Request;
use axum::http::header::{ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, VARY};
use axum::http::{HeaderMap, HeaderValue, Method};
use axum::middleware::Next;
use axum::response::Response;
use flate2::Compression;
use flate2::write::GzEncoder;

use crate::seats;

/// Меньшее сжимать незачем: ответ и так уходит одним пакетом.
const WORTH: u64 = 1024;
/// Ответы, в которых есть секрет: по длине сжатого его угадывают (BREACH).
const SECRETS: [&str; 2] = ["/api/auth/login", "/api/users/{id}/tokens"];

/// Просит ли клиент gzip.
pub(crate) fn takes_gzip(headers: &HeaderMap) -> bool {
    let mut offers = headers.get_all(ACCEPT_ENCODING).iter().filter_map(|value| value.to_str().ok()).flat_map(|value| value.split(','));
    offers.any(|offer| {
        let (name, weight) = offer.split_once(';').unwrap_or((offer, "q=1"));
        let refused = weight.trim().strip_prefix("q=").and_then(|q| q.parse::<f32>().ok()).is_some_and(|q| q <= 0.0);
        name.trim().eq_ignore_ascii_case("gzip") && !refused
    })
}

/// Нужного вида и целиком лежит в памяти; у потока длины нет.
fn is_worth_it(response: &Response, kinds: &[&str]) -> bool {
    let kind = response.headers().get(CONTENT_TYPE).and_then(|kind| kind.to_str().ok()).unwrap_or_default();
    kinds.iter().any(|text| kind.starts_with(text))
        && !response.headers().contains_key(CONTENT_ENCODING)
        && response.body().size_hint().exact().is_some_and(|size| size >= WORTH)
}

pub async fn compressed(request: Request, next: Next) -> Response {
    let secret = SECRETS.contains(&seats::path(&request));
    packed(request, next, if secret { &[] } else { &["application/json", "text/csv"] }).await
}

/// Программа и стили редактора флоу: сам он их не сжимает.
pub(crate) async fn assets(request: Request, next: Next) -> Response {
    packed(request, next, &["text/javascript", "text/css"]).await
}

async fn packed(request: Request, next: Next, kinds: &[&str]) -> Response {
    let packs = takes_gzip(request.headers()) && request.method() != Method::HEAD;
    let mut response = next.run(request).await;
    if !is_worth_it(&response, kinds) {
        return response;
    }
    response.headers_mut().append(VARY, HeaderValue::from_static("accept-encoding"));
    if !packs {
        return response;
    }
    let (mut parts, body) = response.into_parts();
    let plain = to_bytes(body, usize::MAX).await.expect("the body is in memory");
    let source = plain.clone();
    // Большой список сжимается миллисекунды: остальные запросы этого потока их не ждут.
    match tokio::task::spawn_blocking(move || gzip(&source)).await {
        Ok(Ok(packed)) => {
            parts.headers.remove(CONTENT_LENGTH);
            parts.headers.insert(CONTENT_ENCODING, HeaderValue::from_static("gzip"));
            Response::from_parts(parts, Body::from(packed))
        }
        _ => Response::from_parts(parts, Body::from(plain)),
    }
}

fn gzip(plain: &Bytes) -> std::io::Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::with_capacity(plain.len() / 4), Compression::fast());
    encoder.write_all(plain)?;
    encoder.finish()
}
