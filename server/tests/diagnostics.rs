//! Журнал запросов, проверка «жив ли сервер», сжатие ответов (MC-82, `docs/server-log.md`) и как часто работает фоновый работник.

use std::io::Read;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::{Body, Bytes, HttpBody};
use axum::http::{HeaderMap, Request, StatusCode};
use axum::routing::get;
use http_body_util::BodyExt;
use hyper::body::Frame;
use mycrm_server::action_plans::keep_going;
use mycrm_server::health::Health;
use mycrm_server::triggers::TIME_LIMIT;
use mycrm_server::{AppState, app, auth, compress};
use serde_json::{Value, json};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use tower::ServiceExt;

/// Журнал — один на все тесты набора: свою строку тест узнаёт по номеру запроса.
#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Строки сервера, в которых есть `mark`; что пишет sqlx, не в счёт.
fn logged(mark: &str) -> Vec<String> {
    let bytes = log().0.lock().unwrap_or_else(PoisonError::into_inner).clone();
    let text = String::from_utf8(bytes).unwrap();
    text.lines().filter(|line| line.contains(mark) && line.contains(": mycrm_server::")).map(String::from).collect()
}

fn log() -> &'static Log {
    static LOG: OnceLock<Log> = OnceLock::new();
    LOG.get_or_init(|| {
        let log = Log::default();
        let writer = log.clone();
        tracing_subscriber::fmt().with_max_level(tracing::Level::DEBUG).with_ansi(false).with_writer(move || writer.clone()).init();
        log
    })
}

fn state(db: &PgPool) -> AppState {
    AppState { db: db.clone(), secure_cookies: true, trigger_time: TIME_LIMIT, printer: env!("CARGO_BIN_EXE_mycrm-server").into(), backups: None, mail: Default::default(), flowman: Default::default(), seats: Default::default(), limits: Default::default(), health: Default::default() }
}

struct Crm {
    app: Router,
    cookie: String,
    root: String,
}

struct Answer {
    status: StatusCode,
    headers: HeaderMap,
    bytes: Vec<u8>,
}

impl Answer {
    fn id(&self) -> &str {
        self.headers["x-request-id"].to_str().unwrap()
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.bytes).unwrap()
    }

    fn packing(&self) -> Option<&str> {
        self.headers.get("content-encoding").map(|value| value.to_str().unwrap())
    }

    fn unpacked(&self) -> Vec<u8> {
        let mut plain = Vec::new();
        flate2::read::GzDecoder::new(&*self.bytes).read_to_end(&mut plain).unwrap();
        plain
    }
}

async fn ask(app: &Router, method: &str, path: &str, headers: &[(&str, &str)], body: Option<Value>) -> Answer {
    let mut request = Request::builder().method(method).uri(path).header("content-type", "application/json");
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let request = request.body(Body::from(body.map(|b| b.to_string()).unwrap_or_default())).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let (parts, body) = response.into_parts();
    Answer { status: parts.status, headers: parts.headers, bytes: body.collect().await.unwrap().to_bytes().to_vec() }
}

impl Crm {
    /// `name` — имя администратора; оно же — его логин.
    async fn new(db: &PgPool, name: &str) -> Self {
        log();
        let mut tx = db.begin().await.unwrap();
        sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await.unwrap();
        let root: String = sqlx::query_scalar("INSERT INTO crm.app_user (name, username, is_admin) VALUES ($1, $1, true) RETURNING id::text")
            .bind(name)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let cookie = format!("{}={}", auth::SESSION_COOKIE, auth::create_session(db, &root).await.unwrap());
        Self { app: app(state(db)), cookie, root }
    }

    async fn ask(&self, method: &str, path: &str, headers: &[(&str, &str)], body: Option<Value>) -> Answer {
        let headers: Vec<_> = [("cookie", self.cookie.as_str())].into_iter().chain(headers.iter().copied()).collect();
        ask(&self.app, method, path, &headers, body).await
    }
}

/// `/api/me` теперь начинается с этого.
async fn me_does(db: &PgPool, what: &str) {
    let sql = format!("CREATE OR REPLACE FUNCTION crm.exports_accounting(p_user text) RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN {what}; RETURN true; END $$");
    sqlx::raw_sql(sqlx::AssertSqlSafe(sql)).execute(db).await.unwrap();
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_failure_is_found_by_its_number(db: PgPool) {
    let crm = Crm::new(&db, "root").await;
    me_does(&db, "RAISE EXCEPTION 'out of luck' USING ERRCODE = 'XX000'").await;
    let failed = crm.ask("GET", "/api/me?token=hidden", &[("x-request-id", "chosen-by-client")], None).await;
    assert_eq!((failed.status, failed.id().len()), (StatusCode::INTERNAL_SERVER_ERROR, 8));
    assert_eq!(failed.json()["error"]["request_id"], failed.id());
    let lines = logged(failed.id());
    let context = format!("request{{id={} method=GET route=\"/api/me\" user={}}}", failed.id(), crm.root);
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert!(lines.iter().all(|line| line.contains(" ERROR ") && line.contains(&context)), "{lines:?}");
    assert!(lines[0].contains("out of luck") && lines[1].contains("answered 500 in ") && lines[1].ends_with(" ms: internal_error"), "{lines:?}");
    // Ни адреса целиком, ни номера от клиента, ни токена сессии.
    let (_, session) = crm.cookie.split_once('=').unwrap();
    for secret in ["hidden", "chosen-by-client", session] {
        assert_eq!(logged(secret), [""; 0], "{secret}");
    }
    assert_ne!(crm.ask("GET", "/api/me", &[], None).await.id(), failed.id());

    // Отказ в самом запросе — не ошибка сервера: строка о нём только подробная, а в теле номера нет.
    let refused = crm.ask("PUT", "/api/records/contact/by/email/anna@example.com", &[], Some(json!({}))).await;
    assert!(refused.status.is_client_error() && refused.json()["error"]["request_id"].is_null(), "{}", refused.status);
    let lines = logged(refused.id());
    assert!(lines.len() == 1 && lines[0].contains("DEBUG") && lines[0].contains("route=\"/api/records/{object}/by/{field}/{value}\""), "{lines:?}");
    assert_eq!(logged("anna@"), [""; 0]);
    // Адреса нет — номер всё равно есть, а чужой путь в журнал не идёт.
    let nowhere = ask(&crm.app, "GET", "/api/anna", &[], None).await;
    assert!(nowhere.status == StatusCode::NOT_FOUND && logged(nowhere.id())[0].contains("route=\"none\""));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_slow_request_is_in_the_log_even_without_an_answer(db: PgPool) {
    let crm = Crm::new(&db, "root").await;
    me_does(&db, "PERFORM pg_sleep(1.2)").await;
    let slow = crm.ask("GET", "/api/me", &[], None).await;
    let lines = logged(slow.id());
    assert!(slow.status == StatusCode::OK && lines.len() == 1 && lines[0].contains(" WARN ") && lines[0].contains("answered 200 in "), "{lines:?}");

    // Клиент ушёл раньше ответа. HEAD — чтобы узнать строку: номера тут не получить.
    me_does(&db, "PERFORM pg_sleep(30)").await;
    let left = tokio::time::timeout(Duration::from_millis(1300), crm.ask("HEAD", "/api/me", &[], None)).await;
    let lines = logged("method=HEAD");
    assert!(left.is_err() && lines.len() == 1 && lines[0].contains(" WARN ") && lines[0].contains("given up by the client"), "{lines:?}");
}

/// Отчёт считает своя задача: номер запроса есть и у её строк.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_task_of_a_request_keeps_its_number(db: PgPool) {
    let crm = Crm::new(&db, "root").await;
    let made = crm.ask("POST", "/api/records/account", &[], Some(json!({ "name": "Acme" }))).await;
    assert_eq!(made.status, StatusCode::CREATED);
    sqlx::raw_sql(
        "CREATE FUNCTION crm.unlucky() RETURNS boolean LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'the calculation broke' USING ERRCODE = 'XX000'; END $$;
         DO $$ BEGIN EXECUTE format('CREATE OR REPLACE VIEW crm.v_account AS SELECT * FROM (%s) x WHERE crm.unlucky()', rtrim(pg_get_viewdef('crm.v_account'::regclass), ';')); END $$",
    )
    .execute(&db)
    .await
    .unwrap();
    let report = json!({ "object": "account", "chart": "number", "measure": { "function": "count" } });
    let failed = crm.ask("POST", "/api/reports/run", &[], Some(report)).await;
    assert_eq!(failed.status, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(logged(failed.id()).iter().any(|line| line.contains("the calculation broke")), "{:?}", logged(failed.id()));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn health_is_about_the_database_and_the_worker(db: PgPool) {
    log();
    let health = Health::default();
    // Все соединения сервера заняты — это очередь, а не поломка.
    let busy = PgPoolOptions::new().max_connections(1).connect_with((*db.connect_options()).clone()).await.unwrap();
    let _taken = busy.acquire().await.unwrap();
    let app = app(AppState { health: health.clone(), ..state(&busy) });
    let answer = ask(&app, "GET", "/api/health", &[], None).await;
    assert_eq!((answer.status, answer.json()), (StatusCode::SERVICE_UNAVAILABLE, json!({ "ok": false, "database": true, "worker": false, "flows": null })));

    // Флоу, которые не запустились, — поломка, а выключенные — нет.
    for (flows, status) in [(None, StatusCode::OK), (Some(true), StatusCode::OK), (Some(false), StatusCode::SERVICE_UNAVAILABLE)] {
        let health = Health::with_flows(flows);
        let app = mycrm_server::app(AppState { health: health.clone(), ..state(&busy) });
        let worker = tokio::spawn(keep_going(db.clone(), health));
        let started = Instant::now();
        let answer = loop {
            let answer = ask(&app, "GET", "/api/health", &[], None).await;
            if answer.json()["worker"] == true || started.elapsed() > Duration::from_secs(60) {
                break answer;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        };
        worker.abort();
        assert_eq!((answer.status, answer.json()), (status, json!({ "ok": status == StatusCode::OK, "database": true, "worker": true, "flows": flows })));
    }
}

/// База, которая не отвечает: `accepted` — сколько раз к ней пришли, `drops` — обрывает ли она разговор сразу.
async fn silent_database(drops: bool) -> (PgPool, Arc<Mutex<usize>>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let options = format!("postgres://nobody@{}/nothing?sslmode=disable", listener.local_addr().unwrap()).parse().unwrap();
    let accepted = Arc::new(Mutex::new(0));
    let count = accepted.clone();
    tokio::spawn(async move {
        let mut open = Vec::new();
        while let Ok((stream, _)) = listener.accept().await {
            *count.lock().unwrap() += 1;
            if !drops {
                open.push(stream);
            }
        }
    });
    (PgPoolOptions::new().connect_lazy_with(options), accepted)
}

#[tokio::test]
async fn health_neither_waits_long_nor_asks_the_database_each_time() {
    log();
    let (silent, accepted) = silent_database(false).await;
    let app_of_silent = app(state(&silent));
    let started = Instant::now();
    let answers = tokio::join!(ask(&app_of_silent, "GET", "/api/health", &[], None), ask(&app_of_silent, "GET", "/api/health", &[], None));
    let took = started.elapsed();
    for answer in [answers.0, answers.1] {
        assert_eq!((answer.status, &answer.json()["database"]), (StatusCode::SERVICE_UNAVAILABLE, &json!(false)));
    }
    assert!((Duration::from_secs(2)..Duration::from_millis(3500)).contains(&took), "{took:?}");
    // Второй получил ответ первого, а не спросил сам.
    assert_eq!(*accepted.lock().unwrap(), 1);
    // Спросивший ушёл раньше ответа: ответ запомнен всё равно.
    let (left, accepted) = silent_database(false).await;
    let app_of_left = app(state(&left));
    let gone = tokio::time::timeout(Duration::from_millis(500), ask(&app_of_left, "GET", "/api/health", &[], None)).await;
    assert!(gone.is_err());
    ask(&app_of_left, "GET", "/api/health", &[], None).await;
    assert_eq!(*accepted.lock().unwrap(), 1);

    let (broken, accepted) = silent_database(true).await;
    let app_of_broken = app(state(&broken));
    for _ in 0..50 {
        assert_eq!(ask(&app_of_broken, "GET", "/api/health", &[], None).await.status, StatusCode::SERVICE_UNAVAILABLE);
    }
    let asked = *accepted.lock().unwrap();
    // На загруженной машине полсотни вопросов могут занять и больше пяти секунд.
    assert!((1..5).contains(&asked), "{asked}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn long_answers_are_compressed_for_those_who_ask(db: PgPool) {
    // Имя такой длины делает и ответ на вход больше порога сжатия.
    let name = "𝄞".repeat(255);
    let crm = Crm::new(&db, &name).await;
    auth::set_password(&db, &crm.root, "correct horse", crm.cookie.split_once('=').map(|(_, session)| session)).await.unwrap();
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT set_config('crm.user_id', $1, true)").bind(&crm.root).execute(&mut *tx).await.unwrap();
    sqlx::query("INSERT INTO crm.account (name, phone, owner_id) SELECT 'Account ' || n, n, $1 FROM generate_series(1, 200) n").bind(&crm.root).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();

    let packed = [("accept-encoding", "deflate, gzip;q=0.8, br")];
    let list = "/api/records/account?limit=200";
    let whole = crm.ask("GET", list, &[], None).await;
    assert_eq!(whole.status, StatusCode::OK, "{}", whole.json());
    assert_eq!((whole.packing(), whole.json()["records"].as_array().unwrap().len()), (None, 200));
    let short = crm.ask("GET", list, &packed, None).await;
    assert_eq!((short.packing(), &short.headers["vary"]), (Some("gzip"), &"accept-encoding".parse().unwrap()));
    assert!(short.unpacked() == whole.bytes && short.bytes.len() * 5 < whole.bytes.len(), "{} {}", short.bytes.len(), whole.bytes.len());
    assert_eq!(crm.ask("GET", list, &[("accept-encoding", "gzip;q=0, br")], None).await.packing(), None);
    assert_eq!(crm.ask("GET", "/api/nothing", &packed, None).await.packing(), None);

    // В этих ответах секрет: их длина о нём ничего говорить не должна.
    let body = json!({ "username": name, "password": "correct horse" });
    let entered = ask(&crm.app, "POST", "/api/auth/login", &packed, Some(body)).await;
    assert_eq!((entered.status, entered.packing()), (StatusCode::OK, None));
    let token = crm.ask("POST", &format!("/api/users/{}/tokens", crm.root), &packed, Some(json!({ "name": "x", "expires_in_days": null }))).await;
    assert_eq!((token.status, token.packing()), (StatusCode::CREATED, None));
    assert!(entered.bytes.len() > 1024 && token.bytes.len() > 1024, "{} {}", entered.bytes.len(), token.bytes.len());
}

#[tokio::test]
async fn only_whole_json_and_csv_are_compressed() {
    let text = "a,b\r\n".repeat(1000);
    let kind = |kind: &'static str| { let text = text.clone(); get(async move || ([("content-type", kind)], text)) };
    let already = text.clone();
    let stream = get(async || ([("content-type", "application/json")], Body::new(Stream(5))));
    let app = Router::new()
        .route("/csv", kind("text/csv; charset=utf-8"))
        .route("/json", kind("application/json"))
        .route("/pdf", kind("application/pdf"))
        .route("/png", kind("image/png"))
        .route("/packed", get(async move || ([("content-type", "text/csv"), ("content-encoding", "br")], already)))
        .route("/stream", stream)
        .layer(axum::middleware::from_fn(compress::compressed));
    for (path, packing) in [("/csv", Some("gzip")), ("/json", Some("gzip")), ("/pdf", None), ("/png", None), ("/packed", Some("br")), ("/stream", None)] {
        assert_eq!(ask(&app, "GET", path, &[("accept-encoding", "gzip")], None).await.packing(), packing, "{path}");
    }
}

/// Поток: сколько в нём ещё, заранее не известно.
struct Stream(usize);

impl HttpBody for Stream {
    type Data = Bytes;
    type Error = std::convert::Infallible;

    fn poll_frame(mut self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        self.0 = self.0.saturating_sub(1);
        Poll::Ready((self.0 > 0).then(|| Ok(Frame::data(Bytes::from_static(&[b'1'; 1000])))))
    }
}

/// Вести, которые идут одна за другой, — один проход; но если они не кончаются, проход их конца не ждёт.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn the_worker_answers_many_calls_at_once(db: PgPool) {
    // Каждый проход один раз спрашивает, пересчитаны ли сегодня суммы по курсам.
    sqlx::raw_sql(
        "CREATE SEQUENCE crm.passes;
         CREATE FUNCTION crm.count_pass() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM nextval('crm.passes'); RETURN NULL; END $$;
         CREATE TRIGGER count_pass BEFORE UPDATE ON crm.currency_settings FOR EACH STATEMENT EXECUTE FUNCTION crm.count_pass()",
    )
    .execute(&db)
    .await
    .unwrap();
    let passes = async || -> i64 { sqlx::query_scalar("SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM crm.passes").fetch_one(&db).await.unwrap() };
    let call = async || {
        sqlx::query("SELECT pg_notify('crm_billing', '')").execute(&db).await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let until = async |enough: i64| {
        let started = Instant::now();
        while passes().await < enough {
            assert!(started.elapsed() < Duration::from_secs(60), "there is no pass");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    let worker = tokio::spawn(keep_going(db.clone(), Health::default()));
    until(1).await;
    for _ in 0..20 {
        call().await;
    }
    until(2).await;
    tokio::time::sleep(Duration::from_millis(2500)).await;
    let made = passes().await;
    // На загруженной машине вести бывают и реже раза в секунду: тогда проходов больше, но не по одному на каждую.
    assert!((2..8).contains(&made), "{made}");

    let started = Instant::now();
    while passes().await == made {
        assert!(started.elapsed() < Duration::from_secs(20), "the worker waits for silence without an end");
        call().await;
    }
    worker.abort();
}
