//! События записей запускают флоу (MC-64, `docs/flows.md`): настоящий PostgreSQL и заглушка Flowman на 127.0.0.1.
//!
//! Заглушка отдаёт каждый вызов тесту и ждёт, чем ему ответить: порядок событий проверяется без пауз.

use std::collections::HashMap;
use std::fmt::Write;
use std::net::SocketAddr;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::Body;
use axum::extract::{Request as AxumRequest, State};
use axum::http::{HeaderMap, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use http_body_util::BodyExt;
use mycrm_server::flow_worker::{LEASE, keep_going, roots};
use mycrm_server::triggers::TIME_LIMIT;
use mycrm_server::web::Https;
use mycrm_server::{AppState, app, auth};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{AssertSqlSafe, PgPool};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tower::ServiceExt;

const SECRET: &str = "made-up secret for the tests";
const HOOK: &str = "made-up-webhook-id";
const LONGEST: Duration = Duration::from_secs(60);
/// Кто-то ждёт замка другой транзакции.
const WAITS: &str = "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock')";

async fn soon<T>(what: &str, future: impl Future<Output = T>) -> T {
    tokio::time::timeout(LONGEST, future).await.unwrap_or_else(|_| panic!("it takes too long: {what}"))
}

/// `root` — администратор, остальные — с ролью «Standard User».
struct Crm {
    app: Router,
    db: PgPool,
    cookies: HashMap<&'static str, String>,
    ids: HashMap<&'static str, String>,
}

impl Crm {
    async fn new(db: &PgPool) -> Self {
        let app = app(AppState { db: db.clone(), secure_cookies: true, trigger_time: TIME_LIMIT, printer: env!("CARGO_BIN_EXE_mycrm-server").into(), backups: None });
        let (mut cookies, mut ids) = (HashMap::new(), HashMap::new());
        for name in ["root", "dana"] {
            let mut tx = db.begin().await.unwrap();
            sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await.unwrap();
            let id: String = sqlx::query_scalar(
                "INSERT INTO crm.app_user (name, username, is_admin, role_id)
                 SELECT $1, $1, $1 = 'root', id FROM crm.role WHERE name = 'Standard User' RETURNING id::text",
            )
            .bind(name)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            tx.commit().await.unwrap();
            let token = auth::create_session(db, &id).await.unwrap();
            cookies.insert(name, format!("{}={token}", auth::SESSION_COOKIE));
            ids.insert(name, id);
        }
        Crm { app, db: db.clone(), cookies, ids }
    }

    async fn call(&self, who: &str, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(format!("/api/{path}"))
            .header("cookie", &self.cookies[who])
            .header("content-type", "application/json")
            .body(Body::from(body.map(|b| b.to_string()).unwrap_or_default()))
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        // Ни один ответ, удачный или нет, не выдаёт ни адреса, ни секрета.
        assert!(!text.contains(HOOK) && !text.contains(SECRET) && !text.contains("/webhook/a"), "{method} {path}: {text}");
        (status, if text.is_empty() { Value::Null } else { serde_json::from_str(&text).unwrap() })
    }

    async fn ok(&self, who: &str, method: &str, path: &str, body: Option<Value>) -> Value {
        let (status, answer) = self.call(who, method, path, body).await;
        assert!(status.is_success(), "{who} {method} {path}: {status} {answer}");
        answer
    }

    async fn refused(&self, method: &str, path: &str, body: Option<Value>) -> (u16, String, Value) {
        let (status, answer) = self.call("root", method, path, body).await;
        assert!(!status.is_success(), "{method} {path}: {answer}");
        (status.as_u16(), answer["error"]["code"].as_str().unwrap().to_string(), answer["error"]["field"].clone())
    }

    async fn account(&self, name: &str) -> String {
        self.ok("dana", "POST", "records/account", Some(json!({ "name": name }))).await["id"].as_str().unwrap().to_string()
    }

    async fn phone(&self, account: &str, phone: &str) {
        self.ok("dana", "PATCH", &format!("records/account/{account}"), Some(json!({ "phone": phone }))).await;
    }

    /// Подписка на объект; отдаёт путь к ней.
    async fn flow(&self, object: &str, body: Value) -> String {
        let made = self.ok("root", "POST", &format!("objects/{object}/flows"), Some(body)).await;
        format!("objects/{object}/flows/{}", made["id"].as_str().unwrap())
    }

    async fn rows(&self, flow: &str) -> Vec<Value> {
        self.ok("root", "GET", &format!("{flow}/deliveries"), None).await["rows"].as_array().unwrap().clone()
    }

    /// Команды одной транзакцией от имени пользователя, мимо пути записи.
    async fn transaction(&self, who: &str, sql: &str) {
        let mut tx = self.db.begin().await.unwrap();
        sqlx::query("SELECT set_config('crm.user_id', $1, true)").bind(&self.ids[who]).execute(&mut *tx).await.unwrap();
        sqlx::raw_sql(AssertSqlSafe(sql.to_string())).execute(&mut *tx).await.unwrap_or_else(|e| panic!("{sql}: {e}"));
        tx.commit().await.unwrap();
    }

    async fn sql(&self, sql: &str) {
        sqlx::raw_sql(AssertSqlSafe(sql.to_string())).execute(&self.db).await.unwrap_or_else(|e| panic!("{sql}: {e}"));
    }

    /// Не ждать, пока подойдёт срок.
    async fn hurry(&self, change: &str) {
        self.sql(&format!("UPDATE crm.flow_delivery SET {change} WHERE status IN ('pending', 'sending'); SELECT pg_notify('crm_flows', '')")).await;
    }

    /// Ждёт, пока запрос не ответит `true`.
    async fn until(&self, sql: &str) {
        soon(sql, async {
            while !sqlx::query_scalar::<_, bool>(AssertSqlSafe(sql.to_string())).fetch_one(&self.db).await.unwrap() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;
    }

    async fn status(&self, record: &str, status: &str) {
        self.until(&format!("SELECT coalesce(bool_and(status = '{status}'), false) FROM crm.flow_delivery WHERE record_id = '{record}'")).await;
    }
}

struct Call {
    path: String,
    headers: HeaderMap,
    text: String,
    body: Value,
    answer: oneshot::Sender<Response>,
}

impl Call {
    fn reply(self, status: u16, body: impl Into<String>) {
        self.reply_with(status, body, &[]);
    }

    fn reply_with(self, status: u16, body: impl Into<String>, headers: &[(&str, &str)]) {
        let mut response = Response::builder().status(status);
        for (name, value) in headers {
            response = response.header(*name, *value);
        }
        let _ = self.answer.send(response.body(Body::from(body.into())).unwrap());
    }

    fn accept(self, run: i64) {
        self.reply(202, json!({ "status": "accepted", "executionId": run }).to_string());
    }

    /// Соединение рвётся, когда запрос уже получен.
    fn cut(self) {}

    fn about(&self) -> (String, String) {
        (self.body["record_id"].as_str().unwrap().to_string(), self.body["event"].as_str().unwrap().to_string())
    }
}

struct Flowman {
    url: String,
    calls: mpsc::UnboundedReceiver<Call>,
}

async fn receive(State(calls): State<mpsc::UnboundedSender<Call>>, request: AxumRequest) -> Response {
    let (head, body) = request.into_parts();
    let text = String::from_utf8(body.collect().await.unwrap().to_bytes().to_vec()).unwrap();
    let (answer, answered) = oneshot::channel();
    let body = serde_json::from_str(&text).unwrap();
    let _ = calls.send(Call { path: head.uri.to_string(), headers: head.headers, text, body, answer });
    match answered.await {
        Ok(response) => response.into_response(),
        Err(_) => panic!("the test cuts this connection"),
    }
}

impl Flowman {
    fn app() -> (Router, mpsc::UnboundedReceiver<Call>) {
        let (sender, calls) = mpsc::unbounded_channel();
        (Router::new().fallback(receive).with_state(sender), calls)
    }

    async fn new() -> Self {
        let (app, calls) = Self::app();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(axum::serve(listener, app).into_future());
        Self { url, calls }
    }

    async fn next(&mut self) -> Call {
        soon("a call", self.calls.recv()).await.unwrap()
    }

    fn is_quiet(&mut self) -> bool {
        self.calls.try_recv().is_err()
    }

    /// Подписка на всё, с этими отличиями.
    fn flow(&self, changes: Value) -> Value {
        let mut flow = json!({
            "label": "To Flowman", "is_active": true, "events": ["created", "changed", "deleted", "restored"], "watched_fields": [],
            "sent_fields": ["name", "phone"], "ignored_user_id": null, "url": format!("{}/webhook/{HOOK}", self.url), "secret": SECRET,
        });
        flow.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
        flow
    }
}

/// Работник, как у сервера; с концом теста уходит.
struct Worker(tokio::task::JoinHandle<()>);

impl Worker {
    fn new(db: &PgPool) -> Self {
        Self::with(db, Vec::new(), LEASE)
    }

    fn with(db: &PgPool, roots: Vec<Vec<u8>>, lease: Duration) -> Self {
        Self(tokio::spawn(keep_going(db.clone(), roots, lease, std::future::pending())))
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// HMAC-SHA256 по определению: проверка не должна пользоваться тем же кодом, что и подпись.
fn hmac(key: &str, text: &str) -> String {
    let mut block = [0u8; 64];
    block[..key.len()].copy_from_slice(key.as_bytes());
    let pad = |with: u8| block.map(|byte| byte ^ with);
    let inner = Sha256::new().chain_update(pad(0x36)).chain_update(text).finalize();
    let outer = Sha256::new().chain_update(pad(0x5c)).chain_update(inner).finalize();
    outer.iter().fold(String::new(), |mut hex, byte| {
        write!(hex, "{byte:02x}").unwrap();
        hex
    })
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_change_reaches_the_flow_signed_and_exact(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::new().await;
    let _worker = Worker::new(&db);
    let digits = json!({ "name": "size", "type": "decimal", "label": "Size", "precision": 38, "scale": 10 });
    crm.ok("root", "POST", "objects/account/fields", Some(digits)).await;
    let flow = crm.flow("account", flowman.flow(json!({ "sent_fields": ["name", "phone", "size", "created_by_id"] }))).await;

    let acme = crm.account("Acme").await;
    let call = flowman.next().await;
    assert_eq!(call.path, format!("/webhook/{HOOK}"));
    assert_eq!(call.headers["content-type"], "application/json");
    assert_eq!(call.headers["x-hub-signature-256"], format!("sha256={}", hmac(SECRET, &call.text)));
    let (id, at) = (call.body["id"].clone(), call.body["at"].as_str().unwrap().to_string());
    assert_eq!(
        call.body,
        json!({ "id": id, "object": "account", "event": "created", "record_id": acme, "changed": [], "user_id": crm.ids["dana"], "at": at,
            "record": { "name": "Acme", "phone": null, "size": null, "created_by_id": crm.ids["dana"] } })
    );
    assert!(at.len() == 27 && at.ends_with('Z') && at.as_bytes()[10] == b'T', "{at}");
    let row = &crm.rows(&flow).await[0];
    assert_eq!((&row["id"], &row["status"], &row["attempts"]), (&id, &json!("sending"), &json!(1)));
    call.accept(41);
    crm.status(&acme, "done").await;
    let row = &crm.rows(&flow).await[0];
    assert_eq!((&row["run_id"], &row["error"], &row["record_name"], &row["next_try_at"]), (&json!(41), &Value::Null, &json!("Acme"), &Value::Null));
    assert_ne!(row["finished_date"], Value::Null);
    let kept: Value = sqlx::query_scalar("SELECT payload FROM crm.flow_delivery").fetch_one(&db).await.unwrap();
    assert_eq!(kept, json!({}), "the values are not kept once they are sent");

    // 25 значащих цифр.
    crm.transaction("root", &format!("UPDATE crm.account SET size = 123456789012345.1234567891 WHERE id = '{acme}'")).await;
    let call = flowman.next().await;
    assert!(call.text.contains("\"size\": 123456789012345.1234567891"), "{}", call.text);
    assert_eq!((&call.body["changed"], &call.body["user_id"]), (&json!(["size"]), &json!(crm.ids["root"])));
    // Флоу ответил своим выходом: номера запуска в нём нет.
    call.reply(200, "{\"anything\": true}");
    crm.status(&acme, "done").await;
    assert_eq!(crm.rows(&flow).await[0]["error"], "the flow answers with its output: set respond: accepted");

    let path = format!("records/account/{acme}");
    crm.ok("dana", "DELETE", &path, None).await;
    let call = flowman.next().await;
    assert_eq!((call.about().1.as_str(), &call.body["changed"]), ("deleted", &json!([])));
    call.accept(42);
    crm.ok("dana", "POST", &format!("{path}/undelete"), None).await;
    let call = flowman.next().await;
    assert_eq!(call.about().1, "restored");
    call.accept(43);
    crm.until("SELECT count(*) = 4 FROM crm.flow_delivery WHERE status = 'done'").await;
    let shown = &crm.ok("root", "GET", "objects/account/flows", None).await["flows"][0];
    assert_eq!((&shown["counts"], &shown["host"]), (&json!({ "pending": 0, "failed": 0 }), &json!(flowman.url.strip_prefix("http://").unwrap())));
    assert_ne!(shown["last_done_at"], Value::Null);
    let runs: Vec<Value> = crm.rows(&flow).await.iter().map(|row| row["run_id"].clone()).collect();
    assert_eq!(runs, [json!(43), json!(42), Value::Null, json!(41)], "new ones first");
    let page = crm.ok("root", "GET", &format!("{flow}/deliveries?status=done&limit=1&offset=1"), None).await;
    assert_eq!((&page["total"], &page["rows"][0]["run_id"], page["rows"].as_array().unwrap().len()), (&json!(4), &json!(42), 1));
    assert_eq!(crm.ok("root", "GET", &format!("{flow}/deliveries?status=failed"), None).await, json!({ "total": 0, "rows": [] }));
}

/// Все сочетания внутри одной транзакции, для подписки на всё и для подписок на одно событие: те получают итог или ничего.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn one_transaction_is_one_event(db: PgPool) {
    let crm = Crm::new(&db).await;
    let flowman = Flowman::new().await;
    let kinds = ["all", "created", "changed", "deleted", "restored"];
    for kind in kinds {
        let mut flow = flowman.flow(json!({ "label": kind }));
        if kind != "all" {
            flow["events"] = json!([kind]);
        }
        crm.flow("account", flow).await;
    }
    let new = "INSERT INTO crm.account (name, owner_id) VALUES ('{name}', crm.system_user_id())";
    let phone = "UPDATE crm.account SET phone = '1' WHERE name = '{name}'";
    let site = "UPDATE crm.account SET website = 'x.example' WHERE name = '{name}'";
    let back = "UPDATE crm.account SET phone = NULL WHERE name = '{name}'";
    let same = "UPDATE crm.account SET phone = phone WHERE name = '{name}'";
    let bin = "UPDATE crm.account SET is_deleted = true WHERE name = '{name}'";
    let unbin = "UPDATE crm.account SET is_deleted = false WHERE name = '{name}'";
    let undone = format!("SAVEPOINT s; {site}; ROLLBACK TO s");
    // До транзакции; в ней; что в итоге: событие, изменённые поля, телефон.
    type Net<'a> = Option<(&'a str, &'a [&'a str], Option<&'a str>)>;
    let cases: Vec<(Vec<&str>, Vec<&str>, Net)> = vec![
        (vec![], vec![new], Some(("created", &[], None))),
        (vec![], vec![new, phone, site], Some(("created", &[], Some("1")))),
        (vec![], vec![new, bin], None),
        (vec![], vec![new, phone, bin, unbin], Some(("created", &[], Some("1")))),
        (vec![new], vec![same], None),
        (vec![new], vec![phone, phone], Some(("changed", &["phone"], Some("1")))),
        (vec![new], vec![site, phone], Some(("changed", &["phone", "website"], Some("1")))),
        (vec![new], vec![phone, back], Some(("changed", &["phone"], None))),
        (vec![new], vec![phone, &undone], Some(("changed", &["phone"], Some("1")))),
        (vec![new], vec![phone, bin], Some(("deleted", &[], Some("1")))),
        (vec![new], vec![bin, unbin], None),
        (vec![new], vec![bin, unbin, phone], Some(("changed", &["phone"], Some("1")))),
        (vec![new], vec![phone, bin, unbin], Some(("changed", &["phone"], Some("1")))),
        (vec![new], vec![phone, bin, unbin, bin], Some(("deleted", &[], Some("1")))),
        (vec![new, bin], vec![unbin], Some(("restored", &[], None))),
        (vec![new, bin], vec![unbin, phone], Some(("restored", &[], Some("1")))),
        (vec![new, bin], vec![unbin, phone, bin], None),
        (vec![new, bin], vec![unbin, bin, unbin], Some(("restored", &[], None))),
    ];
    for (n, (before, inside, net)) in cases.into_iter().enumerate() {
        let name = format!("Case {n}");
        let whole = |statements: &[&str]| statements.join("; ").replace("{name}", &name);
        for statement in &before {
            crm.transaction("dana", &whole(&[*statement])).await;
        }
        crm.sql("DELETE FROM crm.flow_delivery").await;
        crm.transaction("dana", &whole(&inside)).await;
        let made: Vec<(String, String, Vec<String>, Option<String>)> = sqlx::query_as(
            "SELECT s.label, d.event, CASE WHEN d.event = 'changed' THEN d.changed ELSE '{}' END, d.payload ->> 'phone'
               FROM crm.flow_delivery d JOIN crm.flow_subscription s ON s.id = d.subscription_id WHERE d.status <> 'skipped'",
        )
        .fetch_all(&db)
        .await
        .unwrap();
        for kind in kinds {
            let of_kind: Vec<_> = made.iter().filter(|row| row.0 == kind).map(|(_, event, changed, phone)| (event.as_str(), changed.iter().map(String::as_str).collect(), phone.as_deref())).collect();
            let expected: Vec<(&str, Vec<&str>, Option<&str>)> =
                net.iter().filter(|(event, ..)| kind == "all" || kind == *event).map(|(event, changed, phone)| (*event, changed.to_vec(), *phone)).collect();
            assert_eq!(of_kind, expected, "{kind}: {before:?} then {inside:?}");
        }
    }

    // Откат уносит и событие; служебных строк после уборки не остаётся.
    crm.sql("DELETE FROM crm.flow_delivery").await;
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(new.replace("{name}", "Never"))).execute(&mut *tx).await.unwrap();
    tx.rollback().await.unwrap();
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.flow_delivery").fetch_one(&db).await.unwrap();
    assert_eq!(left, 0);
    crm.transaction("dana", &[new, bin].map(|s| s.replace("{name}", "Kept")).join("; ")).await;
    crm.transaction("dana", &new.replace("{name}", "Kept 2")).await;
    crm.sql("DELETE FROM crm.flow_delivery").await;
    crm.transaction("dana", &bin.replace("{name}", "Kept 2")).await;
    let skipped = "SELECT count(*) = 0 FROM crm.flow_delivery WHERE status = 'skipped'";
    let clean: bool = sqlx::query_scalar(AssertSqlSafe(skipped)).fetch_one(&db).await.unwrap();
    assert!(!clean, "the flow that listens to restored records remembers where the record was");
    let _worker = Worker::new(&db);
    crm.until(skipped).await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_flow_listens_to_what_it_asked_for(db: PgPool) {
    let crm = Crm::new(&db).await;
    let flowman = Flowman::new().await;
    let acme = crm.account("Acme").await;
    let watched = crm.flow("account", flowman.flow(json!({ "events": ["changed"], "watched_fields": ["phone", "phone"] }))).await;
    let careful = crm.flow("account", flowman.flow(json!({ "ignored_user_id": crm.ids["dana"] }))).await;
    let path = format!("records/account/{acme}");

    crm.ok("dana", "PATCH", &path, Some(json!({ "website": "a.example" }))).await;
    assert!(crm.rows(&watched).await.is_empty() && crm.rows(&careful).await.is_empty());
    let mut listener = sqlx::postgres::PgListener::connect_with(&db).await.unwrap();
    listener.listen("crm_flows").await.unwrap();
    crm.ok("root", "PATCH", &path, Some(json!({ "website": "b.example", "phone": "1" }))).await;
    soon("the call of the worker", listener.recv()).await.unwrap();
    crm.ok("dana", "PATCH", &path, Some(json!({ "phone": "2" }))).await;
    let changed = async |flow: &str| -> Vec<Vec<String>> {
        sqlx::query_scalar("SELECT changed FROM crm.flow_delivery WHERE subscription_id = $1::uuid ORDER BY number")
            .bind(flow.rsplit('/').next().unwrap())
            .fetch_all(&db)
            .await
            .unwrap()
    };
    assert_eq!(changed(&watched).await, [["phone"], ["phone"]]);
    assert_eq!(changed(&careful).await, [["phone", "website"]]);

    // Правка, отклонённая после записи строки, события не оставляет.
    let rule = json!({ "label": "No threes", "description": "For the test", "active": true, "message": "no", "error_field": null,
        "condition": { "conditions": [{ "field": "phone", "op": "eq", "value": "3" }] } });
    crm.ok("root", "POST", "objects/account/rules", Some(rule)).await;
    assert_eq!(crm.refused("PATCH", &path, Some(json!({ "phone": "3" }))).await.1, "validation_failed");
    assert_eq!((changed(&watched).await.len(), changed(&careful).await.len()), (2, 1));

    // Выключенная новых событий не собирает, а собранные остаются.
    crm.ok("root", "PUT", &watched, Some(flowman.flow(json!({ "is_active": false, "events": ["changed"] })))).await;
    crm.ok("root", "PATCH", &path, Some(json!({ "phone": "4" }))).await;
    assert_eq!((changed(&watched).await.len(), changed(&careful).await.len()), (2, 2));
}

/// Медленный первый ответ задерживает следующие события своей записи и ничего больше. Соединения с базой отправка не держит.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn events_of_one_record_go_in_turn(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::new().await;
    let flow = crm.flow("account", flowman.flow(json!({}))).await;
    let one = sqlx::postgres::PgPoolOptions::new().max_connections(1).connect_with((*db.connect_options()).clone()).await.unwrap();
    let _worker = Worker::new(&one);

    let first = crm.account("First").await;
    let slow = flowman.next().await;
    assert_eq!(slow.about(), (first.clone(), "created".into()));
    crm.phone(&first, "1").await;
    crm.phone(&first, "2").await;
    let second = crm.account("Second").await;
    let other = flowman.next().await;
    assert_eq!(other.about(), (second.clone(), "created".into()), "another record does not wait");
    drop(soon("a free connection", one.acquire()).await.unwrap());

    // Больше двух сразу одной подписке не шлют: третья запись ждёт места. Работник её уже видел: другой подписке он её послал.
    let mut free = Flowman::new().await;
    crm.flow("account", free.flow(json!({ "events": ["created"] }))).await;
    let third = crm.account("Third").await;
    free.next().await.accept(9);
    let waiting = &crm.rows(&flow).await[0];
    assert_eq!((&waiting["record_id"], &waiting["status"]), (&json!(third), &json!("pending")));
    other.accept(1);
    let other = flowman.next().await;
    assert_eq!(other.about(), (third.clone(), "created".into()), "the changes of the first record still wait");
    assert!(flowman.is_quiet());
    // Прежнее ждёт повтора — следующие за ним тоже, хотя их срок уже подошёл.
    slow.reply(503, "busy");
    let again = flowman.next().await;
    assert_eq!(again.about(), (first.clone(), "created".into()), "the later events wait for the repeat");
    again.accept(2);
    let next = flowman.next().await;
    assert_eq!((next.about(), &next.body["record"]["phone"]), ((first.clone(), "changed".into()), &json!("1")));
    next.accept(3);
    let next = flowman.next().await;
    assert_eq!(next.body["record"]["phone"], "2");
    next.accept(4);
    other.accept(5);
    for record in [first, second, third] {
        crm.status(&record, "done").await;
    }
    assert!(flowman.is_quiet());
}

/// Флоу, который молчит, не занимает мест остальных.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_silent_flow_does_not_hold_the_others(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut silent = Flowman::new().await;
    let mut lively = Flowman::new().await;
    // Четырёх молчащих хватает на все восемь мест.
    for _ in 0..4 {
        crm.flow("account", silent.flow(json!({}))).await;
    }
    for n in 0..5 {
        crm.account(&format!("Old {n}")).await;
    }
    let _worker = Worker::new(&db);
    let mut held = Vec::new();
    for _ in 0..8 {
        held.push(silent.next().await);
    }
    crm.flow("account", lively.flow(json!({}))).await;
    let new = crm.account("New").await;
    // Освободилось одно место — его получает тот, у кого не занято ни одного, хотя прочие ждут дольше.
    held.pop().unwrap().accept(1);
    let call = lively.next().await;
    assert_eq!(call.about().0, new);
    call.accept(2);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_delivery_is_repeated_until_it_is_taken(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::new().await;
    let flow = crm.flow("account", flowman.flow(json!({}))).await;
    let _worker = Worker::new(&db);
    let acme = crm.account("Acme").await;
    // Сколько ждать следующей попытки, целых секунд с округлением вверх.
    let wait = async || -> i32 {
        crm.status(&acme, "pending").await;
        sqlx::query_scalar("SELECT ceil(extract(epoch FROM next_try_at - now()))::int4 FROM crm.flow_delivery").fetch_one(&db).await.unwrap()
    };

    let call = flowman.next().await;
    let id = call.body["id"].clone();
    call.cut();
    assert!((1..=5).contains(&wait().await));
    let row = &crm.rows(&flow).await[0];
    assert!(row["error"].as_str().unwrap().contains("did not answer") && row["next_try_at"] != Value::Null, "{row}");
    // Первый повтор — без подсказки: срок подходит сам.
    for (status, seconds) in [(503, 6..=10), (408, 11..=20), (502, 30..=40), (504, 60..=80)] {
        let call = flowman.next().await;
        assert_eq!(call.body["id"], id, "every attempt has the same key");
        call.reply(status, "busy");
        let waits = wait().await;
        assert!(seconds.contains(&waits), "{status}: {waits}");
        crm.hurry("next_try_at = now()").await;
    }
    // Удачный код без конца ответа: запуск начат, а каков он — не узнать.
    flowman.next().await.reply(200, "{\"status\": \"acc");
    crm.until("SELECT bool_and(status = 'pending' AND attempts = 6) FROM crm.flow_delivery").await;
    crm.hurry("next_try_at = now()").await;
    let call = flowman.next().await;
    assert_eq!(call.body["id"], id);
    call.reply(200, "{\"status\": \"duplicate\"}");
    crm.status(&acme, "done").await;
    assert_eq!(crm.rows(&flow).await[0]["attempts"], 7);

    // Никого по адресу — тоже повтор; пауза не длиннее часа.
    let gone = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap();
    crm.ok("root", "PUT", &flow, Some(flowman.flow(json!({ "url": format!("http://{gone}/webhook/{HOOK}") })))).await;
    crm.sql("DELETE FROM crm.flow_delivery").await;
    crm.phone(&acme, "1").await;
    crm.until("SELECT bool_and(status = 'pending' AND attempts = 1) FROM crm.flow_delivery").await;
    crm.hurry("next_try_at = now(), pause = interval '50 minutes'").await;
    crm.until("SELECT bool_and(status = 'pending' AND attempts = 2 AND pause = interval '1 hour') FROM crm.flow_delivery").await;
    assert!(crm.rows(&flow).await[0]["error"].as_str().unwrap().contains("not reached"));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_refused_delivery_waits_for_retry(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::new().await;
    let flow = crm.flow("account", flowman.flow(json!({}))).await;
    let _worker = Worker::new(&db);
    let acme = crm.account("Acme").await;
    crm.phone(&acme, "1").await;

    // Ответ цитирует адрес и секрет, один — разорванным: в причине их нет (это проверяет и `call` на каждом ответе).
    let (start, end) = SECRET.split_at(5);
    flowman.next().await.reply(404, json!({ "message": format!("no \u{0}/webhook/{HOOK}\u{1b} for {start}\u{0}\n{end}") }).to_string());
    // Неудача следующего события не задерживает.
    let next = flowman.next().await;
    assert_eq!(next.about().1, "changed");
    next.accept(7);
    crm.until("SELECT count(*) = 1 FROM crm.flow_delivery WHERE status = 'done'").await;
    let failed = crm.ok("root", "GET", &format!("{flow}/deliveries?status=failed"), None).await["rows"][0].clone();
    assert_eq!((&failed["error"], &failed["event"]), (&json!("Flowman refused with 404: no /webhook/… for …"), &json!("created")));
    let kept: String = sqlx::query_scalar("SELECT error FROM crm.flow_delivery WHERE status = 'failed'").fetch_one(&db).await.unwrap();
    assert!(!kept.contains(HOOK) && !kept.contains(SECRET), "{kept}");

    let done = crm.rows(&flow).await[0]["id"].as_str().unwrap().to_string();
    let retry = |id: &str| format!("{flow}/deliveries/{id}/retry");
    let id = failed["id"].as_str().unwrap();
    assert_eq!(crm.refused("POST", &retry(&done), None).await.1, "not_failed");
    for missing in ["nope", "00000000-0000-0000-0000-000000000000"] {
        assert_eq!(crm.refused("POST", &retry(missing), None).await.0, 404);
    }
    // Возраст — от самой первой попытки; отказы 403 и 413 тоже не повторяются.
    crm.sql("UPDATE crm.flow_delivery SET first_try_at = now() - interval '6 days 1 minute' WHERE status = 'failed'").await;
    let (status, code, _) = crm.refused("POST", &retry(id), None).await;
    assert_eq!((status, code.as_str()), (409, "too_old"));
    assert_eq!(crm.ok("root", "POST", &format!("{flow}/retry-failed"), None).await, json!({ "retried": 0 }));
    crm.sql("UPDATE crm.flow_delivery SET first_try_at = now() - interval '5 days 23 hours' WHERE status = 'failed'").await;
    crm.ok("root", "POST", &retry(id), None).await;
    let call = flowman.next().await;
    assert_eq!(call.body["id"], id);
    call.reply(403, "authorization denied");
    crm.until("SELECT count(*) = 1 FROM crm.flow_delivery WHERE status = 'failed' AND error LIKE '%403%'").await;
    assert_eq!(crm.ok("root", "POST", &format!("{flow}/retry-failed"), None).await, json!({ "retried": 1 }));
    // И 500: упавший запуск повтор начал бы заново.
    for status in [413, 500, 501] {
        flowman.next().await.reply(status, "not now");
        crm.until(&format!("SELECT count(*) = 1 FROM crm.flow_delivery WHERE status = 'failed' AND error LIKE '%{status}%'")).await;
        assert_eq!(crm.ok("root", "POST", &format!("{flow}/retry-failed"), None).await, json!({ "retried": 1 }));
    }
    flowman.next().await.accept(8);
    crm.until("SELECT bool_and(status = 'done') FROM crm.flow_delivery").await;
}

/// Попытки идут трое суток серии, но не дольше 6,5 суток от самой первой: дальше Flowman мог забыть ключ.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn attempts_end_before_the_key_is_forgotten(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::new().await;
    let flow = crm.flow("account", flowman.flow(json!({}))).await;
    let _worker = Worker::new(&db);
    let acme = crm.account("Acme").await;
    flowman.next().await.reply(503, "not ready");
    crm.status(&acme, "pending").await;
    // Начало серии и самая первая попытка — столько часов назад; что стало после ещё одного отказа (пауза 10 с).
    for (series, first, status) in [(71, 71, "pending"), (72, 72, "failed"), (1, 155, "pending"), (1, 156, "failed")] {
        crm.sql(&format!(
            "UPDATE crm.flow_delivery SET status = 'pending', finished_date = NULL, next_try_at = now(), pause = interval '10 seconds',
                    series_from = now() - interval '{series} hours' + interval '5 seconds', first_try_at = now() - interval '{first} hours' + interval '5 seconds';
             SELECT pg_notify('crm_flows', '')"
        ))
        .await;
        flowman.next().await.reply(503, "not ready");
        crm.status(&acme, status).await;
    }

    // Сервер не работал, и срок прошёл без него: опоздавшую попытку он не делает.
    crm.sql("UPDATE crm.flow_delivery SET status = 'pending', finished_date = NULL, next_try_at = now(), error = 'the last reason',
                    series_from = now() - interval '1 hour', first_try_at = now() - interval '157 hours';
             SELECT pg_notify('crm_flows', '')").await;
    crm.status(&acme, "failed").await;
    assert_eq!(crm.rows(&flow).await[0]["error"], "the last reason");
    assert!(flowman.is_quiet());

    // Retry начинает серию заново, а самую первую попытку помнит.
    crm.sql("UPDATE crm.flow_delivery SET first_try_at = now() - interval '100 hours', series_from = now() - interval '100 hours'").await;
    crm.ok("root", "POST", &format!("{flow}/retry-failed"), None).await;
    let call = flowman.next().await;
    let ages: (bool, bool) = sqlx::query_as("SELECT first_try_at < now() - interval '99 hours', series_from > now() - interval '1 hour' FROM crm.flow_delivery")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(ages, (true, true));
    call.reply(503, "not ready");
    crm.status(&acme, "pending").await;

    // Законченные живут тридцать дней.
    drop(_worker);
    crm.sql("UPDATE crm.flow_delivery SET status = 'failed', finished_date = now() - interval '31 days'").await;
    let _worker = Worker::new(&db);
    crm.until("SELECT count(*) = 0 FROM crm.flow_delivery").await;
}

/// Аренда кончилась — доставка уходит снова, а опоздавший ответ прежней попытки её исхода не меняет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_late_answer_does_not_change_the_result(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::new().await;
    crm.flow("account", flowman.flow(json!({}))).await;
    // Сколько раз исход пытались записать: оператор, не нашедший строки, виден только так.
    crm.sql(
        "CREATE TABLE finished (query text);
         CREATE FUNCTION note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
             IF current_query() LIKE '%run_id = $5%' THEN INSERT INTO finished VALUES (current_query()); END IF; RETURN NULL; END $$;
         CREATE TRIGGER note AFTER UPDATE ON crm.flow_delivery FOR EACH STATEMENT EXECUTE FUNCTION note()",
    )
    .await;
    // Аренда кончается только по воле теста: сам работник продлил бы её не скоро.
    let _worker = Worker::with(&db, Vec::new(), Duration::from_secs(3600));
    let acme = crm.account("Acme").await;
    for late_first in [true, false] {
        let first = flowman.next().await;
        crm.hurry("leased_until = now() - interval '1 second'").await;
        let second = flowman.next().await;
        assert_eq!(first.body, second.body);
        let written: i64 = sqlx::query_scalar("SELECT count(*) FROM finished").fetch_one(&db).await.unwrap();
        let finished = async |n: i64| crm.until(&format!("SELECT count(*) = {} FROM finished", written + n)).await;
        if late_first {
            first.reply(404, "Flow not found");
            finished(1).await;
            crm.status(&acme, "sending").await;
            second.accept(2);
            finished(2).await;
            crm.status(&acme, "done").await;
            crm.phone(&acme, "1").await;
        } else {
            second.accept(3);
            finished(1).await;
            first.reply(404, "Flow not found");
            finished(2).await;
            crm.status(&acme, "done").await;
        }
    }
    let runs: Vec<Option<i64>> = sqlx::query_scalar("SELECT run_id FROM crm.flow_delivery ORDER BY number").fetch_all(&db).await.unwrap();
    assert_eq!(runs, [Some(2), Some(3)]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn two_workers_do_not_send_twice(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::new().await;
    crm.flow("account", flowman.flow(json!({}))).await;
    let accounts = 20;
    let made = "INSERT INTO crm.account (name, owner_id) SELECT 'A' || n, crm.system_user_id() FROM generate_series(1, 20) n";
    crm.transaction("dana", made).await;
    crm.transaction("dana", "UPDATE crm.account SET phone = '1'").await;
    // Доставку берут не мгновенно: остальные работники смотрят в очередь, пока первый ещё не зафиксировал свою аренду.
    crm.sql("CREATE FUNCTION public.slow() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(0.05); RETURN NEW; END'").await;
    crm.sql(
        "CREATE TRIGGER slow BEFORE UPDATE ON crm.flow_delivery FOR EACH ROW
         WHEN (NEW.status = 'sending' AND OLD.status = 'pending') EXECUTE FUNCTION public.slow()",
    )
    .await;
    let _workers = [Worker::new(&db), Worker::new(&db), Worker::new(&db)];
    let mut seen: HashMap<String, Vec<String>> = HashMap::new();
    for n in 0..accounts * 2 {
        let call = flowman.next().await;
        let (record, event) = call.about();
        seen.entry(record).or_default().push(event);
        call.accept(n);
    }
    crm.until("SELECT bool_and(status = 'done') FROM crm.flow_delivery").await;
    assert_eq!(seen.len(), accounts as usize);
    assert!(seen.values().all(|events| events == &["created", "changed"]), "{seen:?}");
    let attempts: i64 = sqlx::query_scalar("SELECT sum(attempts) FROM crm.flow_delivery").fetch_one(&db).await.unwrap();
    assert_eq!((attempts, flowman.is_quiet()), (i64::from(accounts as i32) * 2, true));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn flows_are_set_up_by_administrators(db: PgPool) {
    let crm = Crm::new(&db).await;
    let flowman = Flowman::new().await;
    let good = || flowman.flow(json!({}));
    let made = crm.ok("root", "POST", "objects/account/flows", Some(flowman.flow(json!({
        "label": "  Accounts ", "events": ["deleted", "created", "created"], "watched_fields": ["name", "phone"], "ignored_user_id": crm.ids["dana"] })))).await;
    let id = made["id"].as_str().unwrap();
    let expected = json!({
        "id": id, "label": "Accounts", "is_active": true, "events": ["created", "deleted"], "watched_fields": ["name", "phone"],
        "sent_fields": ["name", "phone"], "ignored_user": { "id": crm.ids["dana"], "name": "dana" }, "host": flowman.url.strip_prefix("http://").unwrap(),
        "counts": { "pending": 0, "failed": 0 }, "last_done_at": null });
    assert_eq!(made, expected);
    let path = format!("objects/account/flows/{id}");

    let nobody = "00000000-0000-0000-0000-000000000000";
    for (method, path, body) in [
        ("GET", "objects/account/flows".to_string(), None),
        ("POST", "objects/account/flows".to_string(), Some(good())),
        ("PUT", path.clone(), Some(good())),
        ("DELETE", path.clone(), None),
        ("GET", format!("{path}/deliveries"), None),
        ("POST", format!("{path}/deliveries/{nobody}/retry"), None),
        ("POST", format!("{path}/retry-failed"), None),
    ] {
        let (status, answer) = crm.call("dana", method, &path, body.clone()).await;
        assert_eq!((status, &answer["error"]["code"]), (StatusCode::FORBIDDEN, &json!("forbidden")), "{method} {path}");
        // Чужая подписка — у другого объекта её нет.
        if path.contains(id) {
            assert_eq!(crm.refused(method, &path.replace("account", "contact"), body).await.0, 404, "{method} {path}");
        }
    }

    crm.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "twice", "type": "formula", "label": "Twice", "formula": { "expression": "name", "result": "text" } }))).await;
    let field = |field: &str| Value::from(field);
    for (change, wrong) in [
        (json!({ "label": " " }), "label"),
        (json!({ "label": "x".repeat(81) }), "label"),
        (json!({ "events": [] }), "events"),
        (json!({ "events": ["touched"] }), "events"),
        (json!({ "watched_fields": ["nope"] }), "watched_fields"),
        (json!({ "watched_fields": ["last_modified_date"] }), "watched_fields"),
        (json!({ "watched_fields": ["twice"] }), "watched_fields"),
        (json!({ "sent_fields": ["twice"] }), "sent_fields"),
        (json!({ "sent_fields": ["last_viewed_date"] }), "sent_fields"),
        (json!({ "ignored_user_id": "nobody" }), "ignored_user_id"),
        (json!({ "url": null }), "url"),
        (json!({ "url": "not an address" }), "url"),
        (json!({ "url": "ftp://flows.example/webhook/a" }), "url"),
        (json!({ "url": "https://flows.example/webhook/" }), "url"),
        (json!({ "url": "https://flows.example/webhook/a/b" }), "url"),
        (json!({ "url": "https://flows.example/webhook/a%2Fb" }), "url"),
        (json!({ "url": "https://flows.example/api/webhook/a" }), "url"),
        (json!({ "url": "https://flows.example/webhook/a?x=1" }), "url"),
        (json!({ "url": "https://flows.example/webhook/a#x" }), "url"),
        (json!({ "url": "https://me:pass@flows.example/webhook/a" }), "url"),
        (json!({ "secret": null }), "secret"),
        (json!({ "secret": "x".repeat(15) }), "secret"),
        (json!({ "secret": "x".repeat(201) }), "secret"),
    ] {
        let refused = crm.refused("POST", "objects/account/flows", Some(flowman.flow(change.clone()))).await;
        assert_eq!(refused, (400, "validation_failed".into(), field(wrong)), "{change}");
    }
    // Пропущенный ключ — не «по умолчанию»: правка иначе сама включила бы подписку или забыла, кого не слушать.
    for key in ["label", "is_active", "events", "watched_fields", "sent_fields", "ignored_user_id"] {
        let mut body = good();
        body.as_object_mut().unwrap().remove(key);
        assert_eq!(crm.refused("PUT", &path, Some(body)).await.1, "invalid_body", "{key}");
    }
    for wrong in [json!({ "secret": [SECRET] }), json!({ "url": { "made": HOOK } }), json!({ "surprise": 1 }), json!({ "watched_fields": null })] {
        assert_eq!(crm.refused("POST", "objects/account/flows", Some(flowman.flow(wrong))).await.0, 422);
    }

    // Без адреса и секрета остаются прежние, пустые — то же самое.
    let stored = async || -> (String, String) { sqlx::query_as("SELECT url, secret FROM crm.flow_subscription").fetch_one(&db).await.unwrap() };
    let before = stored().await;
    assert_eq!(before, (format!("{}/webhook/{HOOK}", flowman.url), SECRET.to_string()));
    for change in [json!({ "url": null, "secret": null }), json!({ "url": " ", "secret": "" })] {
        crm.ok("root", "PUT", &path, Some(flowman.flow(change))).await;
        assert_eq!(stored().await, before);
    }
    let mut body = good();
    body.as_object_mut().unwrap().retain(|key, _| key != "url" && key != "secret");
    assert_eq!(crm.ok("root", "PUT", &path, Some(body)).await["ignored_user"], Value::Null);
    assert_eq!(stored().await, before);
    let changed = flowman.flow(json!({ "url": " HTTPS://Flows.Example/webhook/a-new_1 ", "secret": "another made-up secret" }));
    assert_eq!(crm.ok("root", "PUT", &path, Some(changed)).await["host"], "flows.example");
    assert_eq!(stored().await, ("https://flows.example/webhook/a-new_1".to_string(), "another made-up secret".to_string()));

    for (query, code) in [("status=skipped", "invalid_parameter"), ("limit=201", "invalid_parameter"), ("limit=0", "invalid_parameter")] {
        assert_eq!(crm.refused("GET", &format!("{path}/deliveries?{query}"), None).await.1, code, "{query}");
    }
    for _ in 1..20 {
        crm.flow("account", good()).await;
    }
    assert_eq!(crm.refused("POST", "objects/account/flows", Some(good())).await.1, "too_many_flows");
    crm.ok("root", "PUT", &path, Some(good())).await;
    crm.flow("contact", flowman.flow(json!({ "sent_fields": ["name"] }))).await;
    for object in ["app_user", "role", "user_group"] {
        let refused = crm.refused("POST", &format!("objects/{object}/flows"), Some(flowman.flow(json!({ "sent_fields": ["name"] })))).await;
        assert_eq!((refused.0, refused.1.as_str()), (400, "validation_failed"), "{object}");
    }
}

/// Возврат сделки каскадом возвращает продукты, и сумма пересчитывается внутри той же команды: событие — о возврате, с
/// суммой на конец транзакции, а у ушедшей в корзину — с прежней.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_deal_comes_back_with_its_products(db: PgPool) {
    let crm = Crm::new(&db).await;
    let flowman = Flowman::new().await;
    let create = async |object: &str, body: Value| crm.ok("root", "POST", &format!("records/{object}"), Some(body)).await["id"].as_str().unwrap().to_string();
    let book = crm.ok("root", "GET", "records/pricebook", None).await["records"][0]["id"].clone();
    let product = create("product", json!({ "name": "Laptop" })).await;
    let entry = create("pricebook_entry", json!({ "pricebook_id": book, "product_id": product, "unit_price": 1000 })).await;
    let deal = create("opportunity", json!({ "name": "Big deal", "close_date": "2027-03-31", "stage": "Prospecting", "pricebook_id": book })).await;
    let line = create("opportunity_product", json!({ "opportunity_id": deal, "pricebook_entry_id": entry, "quantity": 2 })).await;

    for (object, label, events, sent) in [
        ("opportunity", "all", json!(["created", "changed", "deleted", "restored"]), "amount"),
        ("opportunity", "restored", json!(["restored"]), "amount"),
        ("opportunity_product", "lines", json!(["created", "changed", "deleted", "restored"]), "quantity"),
    ] {
        crm.flow(object, flowman.flow(json!({ "label": label, "events": events, "sent_fields": [sent] }))).await;
    }
    let made = async || -> Vec<(String, String, String, f64)> {
        sqlx::query_as(
            "WITH gone AS (DELETE FROM crm.flow_delivery RETURNING *)
             SELECT s.label, d.event, d.record_id::text, coalesce(d.payload ->> 'amount', d.payload ->> 'quantity')::float8
               FROM gone d JOIN crm.flow_subscription s ON s.id = d.subscription_id WHERE d.status <> 'skipped' ORDER BY s.label",
        )
        .fetch_all(&db)
        .await
        .unwrap()
    };
    let row = |label: &str, event: &str, record: &str, value: f64| (label.to_string(), event.to_string(), record.to_string(), value);
    let path = format!("records/opportunity/{deal}");
    crm.ok("root", "DELETE", &path, None).await;
    assert_eq!(made().await, [row("all", "deleted", &deal, 2000.0), row("lines", "deleted", &line, 2.0)]);
    crm.ok("root", "POST", &format!("{path}/undelete"), None).await;
    assert_eq!(made().await, [row("all", "restored", &deal, 2000.0), row("lines", "restored", &line, 2.0), row("restored", "restored", &deal, 2000.0)]);
}

/// Работник пропал посреди отправки: его доставки держат места подписки не дольше аренды.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_dead_worker_holds_the_queue_no_longer_than_its_lease(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::new().await;
    crm.flow("account", flowman.flow(json!({}))).await;
    let lease = Duration::from_secs(3);
    let dead = Worker::with(&db, Vec::new(), lease);
    let mut lost = Vec::new();
    for name in ["One", "Two"] {
        crm.account(name).await;
        lost.push(flowman.next().await);
    }
    for name in ["Three", "Four", "Five"] {
        crm.account(name).await;
    }
    drop(dead);
    let since = Instant::now();
    let _worker = Worker::with(&db, Vec::new(), lease);
    let mut seen = Vec::new();
    for run in 0..5 {
        let call = flowman.next().await;
        // Раньше, чем работник посмотрел бы в очередь сам.
        assert!(run > 0 || since.elapsed() < Duration::from_secs(10), "{:?}", since.elapsed());
        seen.push(call.body["id"].clone());
        call.accept(run);
    }
    crm.until("SELECT count(*) = 5 AND sum(attempts) = 7 FROM crm.flow_delivery WHERE status = 'done'").await;
    assert!(lost.iter().all(|call| seen.contains(&call.body["id"])), "the same keys");
}

/// Флоу отвечает дольше аренды: её продлевают, и второй раз доставка не уходит.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_long_answer_keeps_its_lease(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::new().await;
    crm.flow("account", flowman.flow(json!({}))).await;
    let _worker = Worker::with(&db, Vec::new(), Duration::from_secs(3));
    let acme = crm.account("Acme").await;
    let call = flowman.next().await;
    crm.until("SELECT leased_until > first_try_at + interval '9 seconds' FROM crm.flow_delivery").await;
    // Строка занята другой транзакцией: работник её обходит, а остальные доставки идут.
    let mut other = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crm.flow_delivery FOR UPDATE").execute(&mut *other).await.unwrap();
    crm.until("SELECT leased_until < now() FROM crm.flow_delivery").await;
    // Обходит — но не без остановки.
    let queries = async || {
        let count = "SELECT xact_commit FROM pg_stat_database WHERE datname = current_database()";
        sqlx::query_scalar::<_, i64>(count).fetch_one(&db).await.unwrap()
    };
    let before = queries().await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    // Статистика запаздывает, и сюда попадает опрос выше — сотни запросов; без остановки их были бы тысячи.
    let made = queries().await - before;
    assert!(made < 1000, "{made} queries in three seconds");
    let next = crm.account("Next").await;
    let quick = flowman.next().await;
    assert_eq!(quick.about().0, next);
    quick.accept(1);
    crm.status(&next, "done").await;
    call.accept(2);
    crm.until(WAITS).await;
    other.commit().await.unwrap();
    crm.status(&acme, "done").await;
}

/// Остановка сервера: начатое, что успело, — записано, остальное — сразу в очереди. Настоящий процесс, как его останавливает
/// выкатка.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_stopped_server_leaves_nothing_leased(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::new().await;
    crm.flow("account", flowman.flow(json!({}))).await;
    let url = std::env::var("DATABASE_URL").unwrap();
    let database: String = sqlx::query_scalar("SELECT current_database()").fetch_one(&db).await.unwrap();
    let mut server = tokio::process::Command::new(env!("CARGO_BIN_EXE_mycrm-server"))
        .env_remove("CRM_MIGRATE")
        .env("DATABASE_URL", format!("{}/{database}", url.rsplit_once('/').unwrap().0))
        .env("CRM_BIND", "127.0.0.1:0")
        .env("RUST_LOG", "info")
        .env("NO_COLOR", "1")
        .stdout(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut log = BufReader::new(server.stdout.take().unwrap()).lines();
    let address = soon("the start of the server", async {
        loop {
            let line = log.next_line().await.unwrap().expect("the server did not start");
            if let Some((_, address)) = line.split_once("listening on http://") {
                break address.trim().to_string();
            }
        }
    })
    .await;
    // Остальной журнал читают до конца, иначе сервер остановится на полном канале.
    tokio::spawn(async move { while let Ok(Some(_)) = log.next_line().await {} });
    let (quick, slow) = (crm.account("Quick").await, crm.account("Slow").await);
    let mut calls = [flowman.next().await, flowman.next().await];
    calls.sort_by_key(|call| call.about().0 != quick);
    let waiting = crm.account("Waiting").await;
    let killed = Command::new("kill").arg("-TERM").arg(server.id().unwrap().to_string()).status().unwrap();
    assert!(killed.success());
    // Порт закрыт — остановка началась, и место, которое сейчас освободится, занимать уже нельзя.
    soon("the end of listening", async {
        while tokio::net::TcpStream::connect(&address).await.is_ok() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    let [first, second] = calls;
    first.accept(1);
    crm.status(&quick, "done").await;
    assert!(soon("the end of the server", server.wait()).await.unwrap().success());
    let left: Vec<(String, String, i32)> = sqlx::query_as("SELECT record_id::text, status, attempts FROM crm.flow_delivery ORDER BY number").fetch_all(&db).await.unwrap();
    assert_eq!(left, [(quick, "done".into(), 1), (slow, "pending".into(), 1), (waiting, "pending".into(), 0)]);
    drop(second);
    assert!(flowman.is_quiet(), "a stopping server starts nothing new");
}

/// Предел у Flowman — на адрес: ждёт вся подписка, а срок доставок от этого не идёт.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_busy_flowman_pauses_the_whole_flow(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::new().await;
    let flow = crm.flow("account", flowman.flow(json!({}))).await;
    let _worker = Worker::new(&db);
    for status in [425, 429] {
        crm.sql("DELETE FROM crm.flow_delivery").await;
        let acme = crm.account("Acme").await;
        let call = flowman.next().await;
        let id = call.body["id"].clone();
        call.reply_with(status, "slow down", &[("retry-after", "600")]);
        crm.status(&acme, "pending").await;
        let kept: (bool, bool, bool) = sqlx::query_as(
            "SELECT d.pause = interval '5 seconds', d.series_from IS NULL, s.paused_until BETWEEN now() + interval '500 seconds' AND now() + interval '600 seconds'
               FROM crm.flow_delivery d JOIN crm.flow_subscription s ON s.id = d.subscription_id",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(kept, (true, true, true), "{status}");
        let row = &crm.rows(&flow).await[0];
        let far: bool = sqlx::query_scalar("SELECT $1::timestamptz > now() + interval '500 seconds'").bind(row["next_try_at"].as_str()).fetch_one(&db).await.unwrap();
        assert!(far && row["error"].as_str().unwrap().contains("slow down"), "{row}");
        // Сохранение подписки паузу снимает.
        crm.ok("root", "PUT", &flow, Some(flowman.flow(json!({})))).await;
        let call = flowman.next().await;
        assert_eq!(call.body["id"], id);
        // Срок не назван — секунда.
        let refused = Instant::now();
        call.reply(status, "slow down");
        let call = flowman.next().await;
        assert!(refused.elapsed() >= Duration::from_millis(900), "{:?}", refused.elapsed());
        call.accept(1);
        crm.status(&acme, "done").await;
    }

    // Дольше часа не ждут.
    let paused = "SELECT coalesce(max(paused_until) > now() + interval '59 minutes', false) AND max(paused_until) < now() + interval '61 minutes'
                    FROM crm.flow_subscription";
    crm.account("Patient").await;
    flowman.next().await.reply_with(429, "slow down", &[("retry-after", "2000000")]);
    crm.until(paused).await;
    // Отказ прежнего адреса нового не останавливает.
    crm.ok("root", "PUT", &flow, Some(flowman.flow(json!({})))).await;
    let late = flowman.next().await;
    let moved = format!("{}/webhook/{HOOK}2", flowman.url);
    crm.ok("root", "PUT", &flow, Some(flowman.flow(json!({ "url": moved })))).await;
    late.reply_with(429, "slow down", &[("retry-after", "600")]);
    let call = flowman.next().await;
    assert!(call.path.ends_with('2'), "{}", call.path);
    call.accept(1);
    crm.ok("root", "PUT", &flow, Some(flowman.flow(json!({})))).await;
    crm.until("SELECT bool_and(status = 'done') FROM crm.flow_delivery").await;

    // По пять в секунду; остальным — 429.
    crm.sql("DELETE FROM crm.flow_delivery").await;
    crm.transaction("dana", "INSERT INTO crm.account (name, owner_id) SELECT 'A' || n, crm.system_user_id() FROM generate_series(1, 30) n").await;
    let started = Instant::now();
    let (mut window, mut left, mut windows, mut refused) = (Instant::now(), 5, 1, 0);
    let mut taken = Vec::new();
    while taken.len() < 30 {
        let call = flowman.next().await;
        if window.elapsed() >= Duration::from_secs(1) {
            (window, left, windows) = (Instant::now(), 5, windows + 1);
        }
        if left == 0 {
            refused += 1;
            // Срок назван не всегда: тогда ждут ту же секунду.
            call.reply_with(429, "slow down", if refused % 2 == 0 { &[("retry-after", "1")] } else { &[] });
        } else {
            left -= 1;
            taken.push(call.about().0);
            call.accept(1);
        }
    }
    crm.until("SELECT count(*) = 30 AND bool_and(status = 'done' AND pause <= interval '10 seconds') FROM crm.flow_delivery").await;
    taken.sort();
    taken.dedup();
    assert_eq!(taken.len(), 30);
    // Отказов — не больше, чем доставок в пути: следующие ждали, а не пробовали.
    assert!(refused > 0 && refused <= 2 * windows && started.elapsed() < Duration::from_secs(40), "{refused} in {windows}, {:?}", started.elapsed());
}

/// Записи больше нет: неудачная доставка её данных не хранит, и повторить её нельзя.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_failed_delivery_forgets_a_purged_record(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::new().await;
    let flow = crm.flow("account", flowman.flow(json!({}))).await;
    let _worker = Worker::new(&db);
    let acme = crm.account("Acme").await;
    let created = flowman.next().await;
    crm.ok("dana", "DELETE", &format!("records/account/{acme}"), None).await;
    crm.transaction("root", &format!("SELECT crm.purge_record('{acme}')")).await;
    created.reply(404, "Flow not found");
    let deleted = flowman.next().await;
    assert_eq!((deleted.about().1.as_str(), &deleted.body["record"]["name"]), ("deleted", &json!("Acme")));
    let failed = crm.ok("root", "GET", &format!("{flow}/deliveries?status=failed"), None).await["rows"][0]["id"].as_str().unwrap().to_string();
    let kept: Value = sqlx::query_scalar("SELECT payload FROM crm.flow_delivery WHERE status = 'failed'").fetch_one(&db).await.unwrap();
    assert_eq!(kept, json!({}));
    let (status, code, _) = crm.refused("POST", &format!("{flow}/deliveries/{failed}/retry"), None).await;
    assert_eq!((status, code.as_str()), (409, "record_gone"));
    assert_eq!(crm.ok("root", "POST", &format!("{flow}/retry-failed"), None).await, json!({ "retried": 0 }));
    // Нет связи — ждёт с данными, пока не кончатся попытки.
    deleted.cut();
    crm.until("SELECT count(*) = 1 FROM crm.flow_delivery WHERE status = 'pending' AND payload ->> 'name' = 'Acme'").await;
}

/// Долгая транзакция держит таблицу: подписку не сохранить, но сохранения записей не встают за ней надолго.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_long_transaction_does_not_stop_the_object(db: PgPool) {
    let crm = Crm::new(&db).await;
    let flowman = Flowman::new().await;
    let long = async || {
        let mut tx = db.begin().await.unwrap();
        sqlx::raw_sql("LOCK TABLE crm.account IN ROW EXCLUSIVE MODE").execute(&mut *tx).await.unwrap();
        tx
    };
    let held = long().await;
    let refused = crm.refused("POST", "objects/account/flows", Some(flowman.flow(json!({}))));
    let (status, code, _) = soon("the refusal", refused).await;
    assert_eq!((status, code.as_str()), (409, "object_busy"));
    crm.account("Meanwhile").await;
    assert_eq!(crm.ok("root", "GET", "objects/account/flows", None).await, json!({ "flows": [] }));
    held.rollback().await.unwrap();

    let flow = crm.flow("account", flowman.flow(json!({}))).await;
    let held = long().await;
    assert_eq!(soon("the refusal", crm.refused("DELETE", &flow, None)).await.1, "object_busy");
    crm.account("Collected").await;
    assert_eq!(crm.rows(&flow).await.len(), 1, "the flow is still there and still works");
    held.rollback().await.unwrap();

    // Триггер нужен другой подписке, и ждать приходится саму строку: событие ещё не записано до конца.
    let other = crm.flow("account", flowman.flow(json!({ "label": "Other" }))).await;
    let mut held = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crm.flow_subscription FOR KEY SHARE").execute(&mut *held).await.unwrap();
    assert_eq!(soon("the refusal", crm.refused("DELETE", &flow, None)).await.1, "object_busy");
    held.rollback().await.unwrap();
    for flow in [flow, other] {
        crm.ok("root", "DELETE", &flow, None).await;
    }
}

/// Чем подписка держит поле, что уходит с объектом и записью и когда уходит триггер.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_flow_leaves_nothing_behind(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::new().await;
    let stands = async |object: &str| -> bool {
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = '_a_flow_event' AND tgrelid = ('crm.' || $1)::regclass)")
            .bind(object)
            .fetch_one(&db)
            .await
            .unwrap()
    };
    crm.ok("root", "POST", "objects", Some(json!({ "name": "gizmo", "label": "Gizmo" }))).await;
    for name in ["code", "place", "spare"] {
        crm.ok("root", "POST", "objects/gizmo/fields", Some(json!({ "name": name, "type": "text", "label": name, "length": 20 }))).await;
    }
    assert!(!stands("gizmo").await);
    let sleeping = crm.flow("gizmo", flowman.flow(json!({ "is_active": false, "sent_fields": ["place"], "label": "Sleeping" }))).await;
    assert!(!stands("gizmo").await);
    let flow = crm.flow("gizmo", flowman.flow(json!({ "watched_fields": ["code"], "sent_fields": ["name"], "label": "Lively" }))).await;
    let both = crm.flow("gizmo", flowman.flow(json!({ "sent_fields": [], "events": ["created"] }))).await;
    assert!(stands("gizmo").await && !stands("account").await);

    for (name, label) in [("code", "Lively"), ("place", "Sleeping")] {
        let path = format!("objects/gizmo/fields/{name}");
        let expected = format!("flow \"{label}\" uses it");
        assert_eq!(crm.ok("root", "GET", &format!("{path}/usage"), None).await["blockers"], json!([expected]));
        let (status, answer) = crm.call("root", "DELETE", &path, None).await;
        assert!(status == StatusCode::BAD_REQUEST && answer["error"]["message"].as_str().unwrap().contains(&expected), "{answer}");
    }
    crm.ok("root", "DELETE", "objects/gizmo/fields/spare", None).await;

    let gizmo = async |name: &str| crm.ok("root", "POST", "records/gizmo", Some(json!({ "name": name }))).await["id"].as_str().unwrap().to_string();
    let one = gizmo("One").await;
    let worker = Worker::new(&db);
    for _ in 0..2 {
        flowman.next().await.accept(1);
    }
    crm.status(&one, "done").await;
    drop(worker);

    // Из корзины название не показано; окончательное удаление стирает законченное, а ждущее уходит и без записи.
    assert_eq!(crm.rows(&flow).await[0]["record_name"], "One");
    crm.ok("root", "DELETE", &format!("records/gizmo/{one}"), None).await;
    let rows = crm.rows(&flow).await;
    assert_eq!(rows.iter().map(|r| (r["event"].as_str().unwrap(), r["record_name"].clone())).collect::<Vec<_>>(), [("deleted", Value::Null), ("created", Value::Null)]);
    crm.transaction("root", &format!("SELECT crm.purge_record('{one}')")).await;
    assert_eq!(crm.rows(&both).await, Vec::<Value>::new());
    let rows = crm.rows(&flow).await;
    assert_eq!((rows.len(), &rows[0]["status"], &rows[0]["record_name"]), (1, &json!("pending"), &Value::Null));
    let worker = Worker::new(&db);
    let call = flowman.next().await;
    assert_eq!((call.about(), &call.body["record"]), ((one.clone(), "deleted".into()), &json!({ "name": "One" })));
    call.accept(2);
    crm.status(&one, "done").await;
    drop(worker);

    // Триггер уходит с последней включённой подпиской: удалённой или выключенной.
    crm.ok("root", "DELETE", &both, None).await;
    assert!(stands("gizmo").await);
    gizmo("Two").await;
    let off = flowman.flow(json!({ "is_active": false, "sent_fields": [] }));
    crm.ok("root", "PUT", &flow, Some(off)).await;
    assert!(!stands("gizmo").await);
    crm.ok("root", "PUT", &flow, Some(flowman.flow(json!({ "sent_fields": [] })))).await;
    assert!(stands("gizmo").await);
    crm.ok("root", "DELETE", &flow, None).await;
    assert!(!stands("gizmo").await);
    assert_eq!(crm.refused("DELETE", &flow, None).await.0, 404);
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.flow_delivery").fetch_one(&db).await.unwrap();
    assert_eq!(left, 0, "the deliveries go with the flow");

    crm.ok("root", "PUT", &sleeping, Some(flowman.flow(json!({ "sent_fields": [] })))).await;
    gizmo("Three").await;
    assert_eq!(crm.ok("root", "GET", "objects/gizmo/usage", None).await["flows"], 1);
    crm.ok("root", "DELETE", "objects/gizmo", None).await;
    let left: i64 = sqlx::query_scalar("SELECT (SELECT count(*) FROM crm.flow_subscription) + (SELECT count(*) FROM crm.flow_delivery)").fetch_one(&db).await.unwrap();
    assert_eq!(left, 0);
    assert!(flowman.is_quiet());
}

/// Подписку удаляют, пока запись сохраняют: ни взаимной блокировки, ни отказа тому, кто сохраняет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_save_and_the_end_of_a_flow_do_not_clash(db: PgPool) {
    let crm = Crm::new(&db).await;
    let flowman = Flowman::new().await;
    crm.account("Old").await;
    // Создания третья подписка не слушает: сохранение держит таблицу, но самой подписки ещё не коснулось.
    let all = json!(["created", "changed"]);
    for (is_last, events) in [(true, &all), (false, &all), (true, &json!(["changed"]))] {
        let flow = crm.flow("account", flowman.flow(json!({ "events": events }))).await;
        let other = match is_last {
            true => None,
            false => Some(crm.flow("account", flowman.flow(json!({}))).await),
        };
        // Запись изменена, но не зафиксирована: удаление ждёт её, а она успевает изменить ещё одну.
        let mut save = db.begin().await.unwrap();
        sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *save).await.unwrap();
        sqlx::raw_sql("INSERT INTO crm.account (name, owner_id) VALUES ('New', crm.system_user_id())").execute(&mut *save).await.unwrap();
        let delete = tokio::spawn({
            let request = Request::builder().method("DELETE").uri(format!("/api/{flow}")).header("cookie", &crm.cookies["root"]).body(Body::empty()).unwrap();
            crm.app.clone().oneshot(request)
        });
        crm.until(WAITS).await;
        let change = sqlx::raw_sql("UPDATE crm.account SET phone = concat(phone, '1') WHERE name = 'Old'");
        soon("the same transaction", change.execute(&mut *save)).await.unwrap();
        save.commit().await.unwrap();
        assert_eq!(soon("the deletion", delete).await.unwrap().unwrap().status(), StatusCode::NO_CONTENT);
        if let Some(other) = other {
            crm.ok("root", "DELETE", &other, None).await;
        }
    }

    // Наоборот: подписка уже удалена, но не зафиксирована — сохранение ждёт и обходится без неё.
    let flow = crm.flow("account", flowman.flow(json!({}))).await;
    let mut delete = db.begin().await.unwrap();
    sqlx::query("DELETE FROM crm.flow_subscription WHERE id::text = $1").bind(flow.rsplit('/').next().unwrap()).execute(&mut *delete).await.unwrap();
    let save = tokio::spawn({
        let body = Body::from(json!({ "name": "Third" }).to_string());
        let request = Request::builder().method("POST").uri("/api/records/account").header("cookie", &crm.cookies["root"]).header("content-type", "application/json").body(body).unwrap();
        crm.app.clone().oneshot(request)
    });
    crm.until(WAITS).await;
    delete.commit().await.unwrap();
    assert_eq!(soon("the save", save).await.unwrap().unwrap().status(), StatusCode::CREATED);
}

/// HTTPS со своим центром. Сервер CRM (aws-lc-rs) и клиент Flowman (ring) шифруют в одном процессе.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_flow_is_called_over_https_with_an_own_authority(db: PgPool) {
    let crm = Crm::new(&db).await;
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join("flows-https");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../deploy/https/make-cert.sh");
    let made = Command::new("bash").arg(script).arg(&dir).output().unwrap();
    assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
    let https = Https::bind("127.0.0.1:0", &dir.join("server.crt"), &dir.join("server.key")).await.unwrap();
    let address: SocketAddr = https.address();
    let (app, calls) = Flowman::app();
    tokio::spawn(https.serve(app, std::future::pending()));
    let mut flowman = Flowman { url: format!("https://localhost:{}", address.port()), calls };
    crm.flow("account", flowman.flow(json!({}))).await;
    let acme = crm.account("Acme").await;

    // Без своего центра сервер — чужой: ничего не послано.
    let worker = Worker::new(&db);
    crm.until("SELECT bool_and(status = 'pending' AND attempts = 1 AND error LIKE '%not reached%certificate%') FROM crm.flow_delivery").await;
    drop(worker);
    assert!(flowman.is_quiet());
    let own = roots(&dir.join("mycrm-ca.crt")).unwrap();
    let _worker = Worker::with(&db, own, LEASE);
    crm.hurry("next_try_at = now()").await;
    flowman.next().await.accept(1);
    crm.status(&acme, "done").await;

    assert!(roots(&dir.join("server.key")).unwrap_err().contains("no certificates"));
    assert!(roots(&dir.join("missing.pem")).is_err());
}
