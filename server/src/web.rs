//! Страница CRM и HTTPS (MC-56, `docs/https.md`): собранный клиент (`npm run build` в `web/`) и шифрованный вход.
//!
//! Клиент читается в память при запуске: сервер отдаёт ровно ту сборку, с которой его выпустили, а путь из запроса до файлов не
//! доходит.

use std::collections::HashMap;
use std::io;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::connect_info::Connected;
use axum::extract::{ConnectInfo, Request};
use axum::http::header::{
    ACCEPT_ENCODING, ALLOW, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_SECURITY_POLICY, CONTENT_TYPE, REFERRER_POLICY, VARY, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::serve::{IncomingStream, Listener};
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, PrivateKeyDer};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Semaphore, mpsc};
use tokio_rustls::TlsAcceptor;
use tokio_rustls::rustls::ServerConfig;
use tokio_rustls::rustls::crypto::aws_lc_rs;
use tokio_rustls::server::TlsStream;

// ---------------------------------------------------------------------------
// Собранный клиент
// ---------------------------------------------------------------------------

/// Стили страница добавляет сама (редактор кода, ширины таблиц); PDF открывается во фрейме из `blob:`.
const POLICY: &str = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-src blob:; \
                      object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const INDEX: &str = "index.html";

struct File {
    kind: &'static str,
    plain: Bytes,
    gzip: Option<Bytes>,
}

/// Файлы собранного клиента по пути от его корня.
pub struct Client(HashMap<String, File>);

impl Client {
    pub fn load(dir: &Path) -> io::Result<Self> {
        let mut files = HashMap::new();
        let mut folders = vec![dir.to_path_buf()];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(&folder)? {
                let path = entry?.path();
                if path.is_dir() {
                    folders.push(path);
                    continue;
                }
                let Some(kind) = path.extension().and_then(|e| e.to_str()).and_then(kind) else { continue };
                let name = path.strip_prefix(dir).expect("the file is inside").to_string_lossy().replace('\\', "/");
                let mut packed = path.clone().into_os_string();
                packed.push(".gz");
                let gzip = std::fs::read(packed).ok().map(Bytes::from);
                files.insert(name, File { kind, plain: std::fs::read(&path)?.into(), gzip });
            }
        }
        if !files.contains_key(INDEX) {
            return Err(io::Error::new(io::ErrorKind::NotFound, format!("{} has no {INDEX}: build the client first (npm run build in web/)", dir.display())));
        }
        Ok(Self(files))
    }

    fn answer(&self, request: &Request) -> Response {
        if !matches!(*request.method(), Method::GET | Method::HEAD) {
            return (StatusCode::METHOD_NOT_ALLOWED, [(ALLOW, "GET, HEAD")]).into_response();
        }
        let path = request.uri().path().trim_start_matches('/');
        // Адреса страниц разбирает сам клиент; а файла прежней сборки больше нет, и страница вместо него сбила бы с толку.
        let name = if self.0.contains_key(path) { path } else { INDEX };
        if name == INDEX && path.starts_with("assets/") {
            return StatusCode::NOT_FOUND.into_response();
        }
        let file = &self.0[name];
        // Имена файлов сборки меняются вместе с содержимым.
        let cache = if name.starts_with("assets/") { "public, max-age=31536000, immutable" } else { "no-cache" };
        let headers = [
            (CONTENT_TYPE, file.kind),
            (CACHE_CONTROL, cache),
            (CONTENT_SECURITY_POLICY, POLICY),
            (REFERRER_POLICY, "same-origin"),
            (X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (VARY, "accept-encoding"),
        ];
        let packs = request.headers().get_all(ACCEPT_ENCODING).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).any(|v| v.trim() == "gzip");
        match &file.gzip {
            Some(gzip) if packs => (headers, [(CONTENT_ENCODING, "gzip")], gzip.clone()).into_response(),
            _ => (headers, file.plain.clone()).into_response(),
        }
    }
}

fn kind(extension: &str) -> Option<&'static str> {
    Some(match extension {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        _ => return None,
    })
}

/// API и страница на одном адресе.
pub fn with_client(api: Router, client: Client) -> Router {
    let client = Arc::new(client);
    api.layer(axum::middleware::from_fn(move |request: Request, next: Next| {
        let client = client.clone();
        async move { if request.uri().path().starts_with("/api/") { next.run(request).await } else { client.answer(&request) } }
    }))
}

// ---------------------------------------------------------------------------
// HTTPS
// ---------------------------------------------------------------------------

/// Сколько ждать рукопожатия и сколько их идёт сразу: молчащие соединения не должны занять вход.
const HANDSHAKE: Duration = Duration::from_secs(10);
const HANDSHAKES: usize = 256;

/// Порт HTTPS. Обычный HTTP на нём получает перевод на `https://`: старая закладка продолжает работать.
pub struct Tls {
    ready: mpsc::Receiver<(TlsStream<TcpStream>, SocketAddr)>,
    address: SocketAddr,
}

impl Tls {
    /// `cert` — сертификат сервера и цепочка, `key` — его ключ; PEM.
    pub async fn bind(address: &str, cert: &Path, key: &Path) -> Result<Self, Box<dyn std::error::Error>> {
        let named = |path: &Path, e: &dyn std::fmt::Display| format!("{}: {e}", path.display());
        let chain = CertificateDer::pem_file_iter(cert).and_then(Iterator::collect::<Result<Vec<_>, _>>).map_err(|e| named(cert, &e))?;
        let secret = PrivateKeyDer::from_pem_file(key).map_err(|e| named(key, &e))?;
        let config = ServerConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(chain, secret)
            .map_err(|e| named(cert, &e))?;
        let listener = TcpListener::bind(address).await.map_err(|e| format!("{address}: {e}"))?;
        let address = listener.local_addr()?;
        let (send, ready) = mpsc::channel(64);
        tokio::spawn(accept(listener, TlsAcceptor::from(Arc::new(config)), send));
        Ok(Self { ready, address })
    }

    pub fn address(&self) -> SocketAddr {
        self.address
    }
}

async fn accept(listener: TcpListener, tls: TlsAcceptor, ready: mpsc::Sender<(TlsStream<TcpStream>, SocketAddr)>) {
    let turns = Arc::new(Semaphore::new(HANDSHAKES));
    loop {
        let turn = turns.clone().acquire_owned().await.expect("the semaphore is never closed");
        let (stream, from) = tokio::select! {
            () = ready.closed() => return,
            accepted = listener.accept() => match accepted {
                Ok(accepted) => accepted,
                Err(e) => {
                    // Обычно кончились дескрипторы: подождать, пока закроются другие соединения.
                    tracing::warn!(error = %e, "accept failed");
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                }
            },
        };
        let (tls, ready) = (tls.clone(), ready.clone());
        tokio::spawn(async move {
            let shaken = tokio::time::timeout(HANDSHAKE, async {
                let mut first = [0];
                // 22 — рукопожатие TLS; с другого байта начинается обычный HTTP.
                if stream.peek(&mut first).await? == 1 && first != [22] {
                    redirect(stream).await?;
                    return Ok(None);
                }
                tls.accept(stream).await.map(Some)
            });
            let shaken: Result<io::Result<Option<_>>, _> = shaken.await;
            drop(turn);
            if let Ok(Ok(Some(stream))) = shaken {
                let _ = ready.send((stream, from)).await;
            }
        });
    }
}

/// Отвечает на обычный HTTP переводом на `https://` того же адреса.
async fn redirect(mut stream: TcpStream) -> io::Result<()> {
    let mut head = Vec::new();
    while !head.windows(4).any(|w| w == b"\r\n\r\n") && head.len() < 8192 {
        if stream.read_buf(&mut head).await? == 0 {
            break;
        }
    }
    let text = String::from_utf8_lossy(&head);
    let mut lines = text.split("\r\n");
    let path = lines.next().and_then(|l| l.split(' ').nth(1)).filter(|p| p.starts_with('/')).unwrap_or("/");
    let host = lines.filter_map(|l| l.split_once(':')).find(|(name, _)| name.eq_ignore_ascii_case("host")).map(|(_, value)| value.trim());
    let host = host.filter(|h| !h.is_empty() && h.bytes().all(|b| b.is_ascii_alphanumeric() || b".-:[]".contains(&b)));
    let answer = match host {
        Some(host) => format!("HTTP/1.1 307 Temporary Redirect\r\nLocation: https://{host}{path}\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
        None => "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
    };
    stream.write_all(answer.as_bytes()).await?;
    stream.shutdown().await
}

impl Listener for Tls {
    type Io = TlsStream<TcpStream>;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.ready.recv().await {
            Some(ready) => ready,
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        Ok(self.address)
    }
}

/// Кто на другом конце соединения HTTPS.
#[derive(Clone)]
pub struct Peer(SocketAddr);

impl Connected<IncomingStream<'_, Tls>> for Peer {
    fn connect_info(stream: IncomingStream<'_, Tls>) -> Self {
        Self(*stream.remote_addr())
    }
}

/// Запрос пришёл по HTTPS: cookie сессии получает признак `Secure`.
#[derive(Clone, Copy)]
pub struct Encrypted;

/// Отмечает запросы порта HTTPS; адрес отправителя — там же, где у обычного порта.
pub async fn over_https(mut request: Request, next: Next) -> Response {
    if let Some(ConnectInfo(Peer(address))) = request.extensions_mut().remove() {
        request.extensions_mut().insert(ConnectInfo(address));
    }
    request.extensions_mut().insert(Encrypted);
    next.run(request).await
}
