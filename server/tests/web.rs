//! Страница и HTTPS (MC-56): настоящий порт и сертификат из `deploy/https/make-cert.sh`. База не нужна.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ConnectInfo;
use axum::routing::get;
use axum::{Extension, Router};
use mycrm_server::web::{Client, Encrypted, Peer, Tls, over_https, with_client};
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, ServerName};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_rustls::rustls::{ClientConfig, RootCertStore, crypto::aws_lc_rs};

/// Папка теста; прежняя такая же убирается.
fn folder(name: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn client(name: &str) -> Client {
    let dir = folder(name);
    std::fs::create_dir(dir.join("assets")).unwrap();
    for (file, text) in [("index.html", "<p>page</p>"), ("assets/app.js", "app()"), ("assets/app.js.gz", "packed"), ("notes.txt", "secret")] {
        std::fs::write(dir.join(file), text).unwrap();
    }
    Client::load(&dir).unwrap()
}

fn api() -> Router {
    let who = async |ConnectInfo(from): ConnectInfo<SocketAddr>, encrypted: Option<Extension<Encrypted>>| format!("{} {}", from.ip(), encrypted.is_some());
    Router::new().route("/api/who", get(who))
}

/// Ответ целиком: заголовки строчными буквами, потом тело.
async fn ask(mut stream: impl AsyncRead + AsyncWrite + Unpin, request: &str) -> (String, String) {
    stream.write_all(format!("{request}\r\nhost: crm:5173\r\nconnection: close\r\n\r\n").as_bytes()).await.unwrap();
    let mut answer = Vec::new();
    let _ = stream.read_to_end(&mut answer).await;
    let answer = String::from_utf8(answer).unwrap();
    let (head, body) = answer.split_once("\r\n\r\n").unwrap();
    (head.to_lowercase(), body.to_string())
}

#[tokio::test]
async fn the_page_and_the_api_share_an_address() {
    let app = with_client(api(), client("page"));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).into_future());
    let ask = async |request: &str| ask(TcpStream::connect(address).await.unwrap(), request).await;

    // Адрес страницы — любой: его разбирает клиент.
    for path in ["/", "/o/lead?view=1", "/notes.txt", "/../../etc/passwd"] {
        let (head, body) = ask(&format!("GET {path} HTTP/1.1")).await;
        assert!(head.starts_with("http/1.1 200") && head.contains("cache-control: no-cache"), "{path}: {head}");
        assert!(head.contains("content-type: text/html") && head.contains("frame-ancestors 'none'"), "{path}: {head}");
        assert_eq!(body, "<p>page</p>", "{path}");
    }
    let (head, body) = ask("GET /assets/app.js HTTP/1.1").await;
    assert!(head.contains("immutable") && head.contains("text/javascript") && !head.contains("content-encoding"), "{head}");
    assert_eq!(body, "app()");
    let (head, body) = ask("GET /assets/app.js HTTP/1.1\r\naccept-encoding: br, gzip").await;
    assert!(head.contains("content-encoding: gzip"), "{head}");
    assert_eq!(body, "packed");
    // Файла прежней сборки нет — и страница вместо него не придёт.
    assert!(ask("GET /assets/old.js HTTP/1.1").await.0.starts_with("http/1.1 404"));
    assert!(ask("POST / HTTP/1.1").await.0.starts_with("http/1.1 405"));
    assert_eq!(ask("GET /api/who HTTP/1.1").await.1, "127.0.0.1 false");
    assert!(ask("GET /api/nothing HTTP/1.1").await.0.starts_with("http/1.1 404"));

    assert!(Client::load(&folder("empty")).is_err());
}

#[tokio::test]
async fn https_is_served_and_plain_http_is_sent_there() {
    let dir = folder("https");
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../deploy/https/make-cert.sh");
    let made = Command::new("bash").arg(&script).arg(&dir).output().unwrap();
    assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
    // Чужой сайт этим центром не подделать.
    assert!(!Command::new("bash").arg(&script).arg(&dir).arg("example.com").output().unwrap().status.success());

    let tls = Tls::bind("127.0.0.1:0", &dir.join("server.crt"), &dir.join("server.key")).await.unwrap();
    let address = tls.address();
    let app = with_client(api(), client("secure")).layer(axum::middleware::from_fn(over_https));
    tokio::spawn(axum::serve(tls, app.into_make_service_with_connect_info::<Peer>()).into_future());

    let mut roots = RootCertStore::empty();
    roots.add(CertificateDer::from_pem_file(dir.join("mycrm-ca.crt")).unwrap()).unwrap();
    let config = ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider())).with_safe_default_protocol_versions().unwrap();
    let connector = TlsConnector::from(Arc::new(config.with_root_certificates(roots).with_no_client_auth()));
    let secure = async |name: &'static str| connector.connect(ServerName::try_from(name).unwrap(), TcpStream::connect(address).await.unwrap()).await;

    // Молчащие соединения никого не задерживают.
    let mut silent = Vec::new();
    for _ in 0..50 {
        silent.push(TcpStream::connect(address).await.unwrap());
    }
    for name in ["127.0.0.1", "localhost"] {
        let answer = tokio::time::timeout(Duration::from_secs(8), ask(secure(name).await.unwrap(), "GET /api/who HTTP/1.1")).await.unwrap();
        assert_eq!(answer.1, "127.0.0.1 true");
    }
    assert_eq!(ask(secure("localhost").await.unwrap(), "GET / HTTP/1.1").await.1, "<p>page</p>");
    assert!(secure("other.local").await.is_err());

    let (head, _) = ask(TcpStream::connect(address).await.unwrap(), "GET /o/lead?view=1 HTTP/1.1").await;
    assert!(head.starts_with("http/1.1 307") && head.contains("location: https://crm:5173/o/lead?view=1\r\n"), "{head}");
}
