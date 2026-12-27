//! Страница и HTTPS (MC-56): настоящий порт и сертификат из `deploy/https/make-cert.sh`. База не нужна.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ConnectInfo;
use axum::routing::get;
use axum::{Extension, Router};
use mycrm_server::web::{Client, Encrypted, Https, with_client};
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, ServerName};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpSocket, TcpStream};
use tokio::sync::oneshot;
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

async fn soon<T>(what: impl Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(8), what).await.expect("it takes too long")
}

#[tokio::test]
async fn https_is_served_and_plain_http_is_sent_there() {
    let dir = folder("https");
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../deploy/https/make-cert.sh");
    let made = Command::new("bash").arg(&script).arg(&dir).output().unwrap();
    assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
    // Добавленный адрес остаётся и при следующем выпуске, а чужой сайт этим центром не подделать.
    let make = |name: &str| Command::new("bash").arg(&script).arg(&dir).args((!name.is_empty()).then_some(name)).output().unwrap();
    assert!(make("10.1.2.3").status.success());
    assert!(!make("example.com").status.success());
    let made = make("");
    assert!(made.status.success() && String::from_utf8_lossy(&made.stdout).contains("IP:10.1.2.3"), "{made:?}");

    let mut https = Https::bind("127.0.0.1:0", &dir.join("server.crt"), &dir.join("server.key")).await.unwrap();
    https.silence = Duration::from_secs(1);
    let address = https.address();
    let (stop, stopped) = oneshot::channel::<()>();
    let served = tokio::spawn(https.serve(with_client(api(), client("secure")), async { drop(stopped.await) }));

    let mut roots = RootCertStore::empty();
    roots.add(CertificateDer::from_pem_file(dir.join("mycrm-ca.crt")).unwrap()).unwrap();
    let config = ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider())).with_safe_default_protocol_versions().unwrap();
    let connector = TlsConnector::from(Arc::new(config.with_root_certificates(roots).with_no_client_auth()));
    // Адрес отправителя — любой из 127.0.0.0/8: для сервера это разные компьютеры.
    let from = async |ip: &str| {
        let socket = TcpSocket::new_v4().unwrap();
        socket.bind(SocketAddr::new(ip.parse().unwrap(), 0)).unwrap();
        socket.connect(address).await.unwrap()
    };
    let secure = async |ip: &str, name: &'static str| connector.connect(ServerName::try_from(name).unwrap(), from(ip).await).await;

    // Один компьютер занял все свои места молчащими соединениями — остальные этого не замечают.
    let mut silent = Vec::new();
    for _ in 0..300 {
        silent.push(from("127.0.0.2").await);
    }
    let answer = soon(async { ask(secure("127.0.0.1", "127.0.0.1").await.unwrap(), "GET /api/who HTTP/1.1").await }).await;
    assert_eq!(answer.1, "127.0.0.1 true");
    assert!(soon(secure("127.0.0.2", "localhost")).await.is_err());
    drop(silent);
    let answer = soon(async {
        loop {
            match secure("127.0.0.2", "localhost").await {
                Ok(stream) => break ask(stream, "GET /api/who HTTP/1.1").await,
                Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
    });
    assert_eq!(answer.await.1, "127.0.0.2 true");
    assert_eq!(ask(secure("127.0.0.1", "localhost").await.unwrap(), "GET / HTTP/1.1").await.1, "<p>page</p>");
    assert!(secure("127.0.0.1", "other.local").await.is_err());

    // Замолчавшее соединение закрывается — и до первого запроса, и после ответа.
    for request in ["", "GET /api/who HTTP/1.1\r\nhost: crm\r\n\r\n"] {
        let mut stream = secure("127.0.0.1", "localhost").await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut answer = Vec::new();
        let _ = soon(stream.read_to_end(&mut answer)).await;
        assert_eq!(answer.ends_with(b"127.0.0.1 true"), !request.is_empty());
    }

    let (head, _) = ask(TcpStream::connect(address).await.unwrap(), "GET /o/lead?view=1 HTTP/1.1").await;
    assert!(head.starts_with("http/1.1 307") && head.contains("location: https://crm:5173/o/lead?view=1\r\n"), "{head}");

    // Остановка не ждёт молчащих.
    let _idle = (secure("127.0.0.1", "localhost").await.unwrap(), from("127.0.0.1").await);
    stop.send(()).unwrap();
    soon(served).await.unwrap();
}

#[tokio::test]
async fn an_open_page_still_gets_the_parts_of_its_build() {
    let builds = folder("builds");
    for (build, file) in [("0123456789abcdef", "old.js"), ("fedcba9876543210", "new.js"), ("0123456789abcdef.partial", "half.js"), ("notes", "other.js")] {
        std::fs::create_dir_all(builds.join(build).join("assets")).unwrap();
        for (name, text) in [("index.html".to_string(), build), (format!("assets/{file}"), file), ("assets/same.js".into(), build)] {
            std::fs::write(builds.join(build).join(name), text).unwrap();
        }
    }
    // Служба запускает CRM по ссылке, выкатка — по самой папке.
    std::os::unix::fs::symlink("fedcba9876543210", builds.join("current")).unwrap();
    for start in ["current", "fedcba9876543210"] {
        let app = with_client(api(), Client::load(&builds.join(start)).unwrap());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).into_future());
        let ask = async |path: &str| ask(TcpStream::connect(address).await.unwrap(), &format!("GET {path} HTTP/1.1")).await;
        for (path, text) in [("/", "fedcba9876543210"), ("/assets/new.js", "new.js"), ("/assets/old.js", "old.js"), ("/assets/same.js", "fedcba9876543210")] {
            let (head, body) = ask(path).await;
            assert!(head.starts_with("http/1.1 200") && body.contains(text), "{start} {path}: {head} {body}");
        }
        for path in ["/assets/half.js", "/assets/other.js"] {
            assert!(ask(path).await.0.starts_with("http/1.1 404"), "{start} {path}");
        }
    }
}
