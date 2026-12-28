//! События записей и кнопки на карточке запускают флоу (MC-64, MC-71, `docs/flows.md`): настоящий PostgreSQL и заглушка Flowman.
//!
//! Заглушка отдаёт каждый вызов тесту и ждёт, чем ему ответить: порядок событий проверяется без пауз. Настоящий Flowman — в
//! `embedded_flows`.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use flowman_server::{Cause, EndError, Ended, Ends, Records, Refused};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use http_body_util::BodyExt;
use mycrm_server::embedded_flows::Runs;
use mycrm_server::flow_worker::{LEASE, keep_going};
use mycrm_server::flowman::{self, Engine};
use mycrm_server::limits::{self, Limits};
use mycrm_server::seats::{CONNECTIONS, ONE_PROGRAM, PEOPLE, PROGRAMS, Seats};
use mycrm_server::triggers::TIME_LIMIT;
use mycrm_server::{AppState, app, auth};
use serde_json::{Value, json};
use sqlx::postgres::PgPoolOptions;
use sqlx::{AssertSqlSafe, PgPool};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tower::ServiceExt;

const LONGEST: Duration = Duration::from_secs(60);
/// Кто-то ждёт замка другой транзакции.
const WAITS: &str = "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock')";

async fn soon<T>(what: &str, future: impl Future<Output = T>) -> T {
    tokio::time::timeout(LONGEST, future).await.unwrap_or_else(|_| panic!("it takes too long: {what}"))
}

/// Журнал сервера, пока тест слушает: он и сервер — в одном потоке.
#[derive(Clone, Default)]
struct Log(Arc<std::sync::Mutex<Vec<u8>>>);

impl std::io::Write for Log {
    fn write(&mut self, text: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().write(text)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Log {
    fn listen(&self) -> tracing::subscriber::DefaultGuard {
        let writer = self.clone();
        tracing::subscriber::set_default(tracing_subscriber::fmt().with_ansi(false).with_writer(move || writer.clone()).finish())
    }

    fn text(&self) -> String {
        String::from_utf8(self.0.lock().unwrap().clone()).unwrap()
    }
}

/// `root` — администратор, остальные — с ролью «Standard User».
struct Crm {
    app: Router,
    db: PgPool,
    /// Флоу этого сервера: их ведёт заглушка, как только тест её заведёт.
    flows: flowman::Flowman,
    cookies: HashMap<&'static str, String>,
    ids: HashMap<&'static str, String>,
    /// Часовой пояс запросов; пусто — UTC.
    zone: &'static str,
}

impl Crm {
    async fn new(db: &PgPool) -> Self {
        Self::hurried(db, TIME_LIMIT).await
    }

    /// Как работающий сервер: столько же соединений с теми же сроками, и места ждут столько. Сам тест смотрит на базу мимо них.
    async fn served(db: &PgPool, seats: Seats) -> Self {
        let own = limits::pool().connect_with(Limits::default().connect((*db.connect_options()).clone())).await.unwrap();
        Crm { db: db.clone(), ..Self::with(&own, TIME_LIMIT, seats).await }
    }

    /// С этим сроком триггеров и флоу до сохранения.
    async fn hurried(db: &PgPool, trigger_time: Duration) -> Self {
        Self::with(db, trigger_time, Seats::default()).await
    }

    async fn with(db: &PgPool, trigger_time: Duration, seats: Seats) -> Self {
        let flows = flowman::Flowman::default();
        let app = app(AppState { db: db.clone(), secure_cookies: true, trigger_time, printer: env!("CARGO_BIN_EXE_mycrm-server").into(), backups: None, mail: Default::default(), flowman: flows.clone(), seats, limits: Default::default(), health: Default::default() });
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
        Crm { app, db: db.clone(), flows, cookies, ids, zone: "" }
    }

    async fn call(&self, who: &str, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        self.send(("cookie", &self.cookies[who]), method, path, body).await
    }

    /// Запрос с этим входом: cookie или токен.
    async fn send(&self, entry: (&str, &str), method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        self.request(entry, method, path, body).await
    }

    /// То же, чтобы запрос шёл сам по себе, пока тест отвечает за Flowman.
    fn request(&self, entry: (&str, &str), method: &str, path: &str, body: Option<Value>) -> impl Future<Output = (StatusCode, Value)> + Send + use<> {
        let request = Request::builder()
            .method(method)
            .uri(format!("/api/{path}"))
            .header(entry.0, entry.1)
            .header("content-type", "application/json")
            .header("x-time-zone", self.zone)
            .body(Body::from(body.map(|b| b.to_string()).unwrap_or_default()))
            .unwrap();
        let app = self.app.clone();
        async move {
            let response = app.oneshot(request).await.unwrap();
            let status = response.status();
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            let text = String::from_utf8(bytes.to_vec()).unwrap();
            (status, if text.is_empty() { Value::Null } else { serde_json::from_str(&text).unwrap() })
        }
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

    /// Сохраняет клиентов одной пачкой, всё или ничего; отдаёт их Id по порядку.
    async fn batch(&self, records: Vec<Value>) -> Vec<String> {
        let saved = self.ok("dana", "POST", "records/account/batch", Some(json!({ "all_or_none": true, "records": records }))).await;
        saved["results"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap_or_else(|| panic!("{r}")).to_string()).collect()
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

/// Кнопки и запуски на карточке, конец запуска.
impl Crm {
    async fn role(&self, name: &str) -> String {
        sqlx::query_scalar("SELECT id::text FROM crm.role WHERE name = $1").bind(name).fetch_one(&self.db).await.unwrap()
    }

    async fn new_role(&self, name: &str) -> String {
        self.ok("root", "POST", "records/role", Some(json!({ "name": name }))).await["id"].as_str().unwrap().to_string()
    }

    /// Кнопка на карточках клиентов: её Id и путь к подписке.
    async fn button(&self, roles: &[&str], changes: Value) -> (String, String) {
        let path = self.flow("account", Flowman::button(roles, changes)).await;
        (path.rsplit('/').next().unwrap().to_string(), path)
    }

    async fn press(&self, who: &str, record: &str, button: &str) -> (u16, Value) {
        let (status, answer) = self.call(who, "POST", &format!("records/account/{record}/flows/{button}"), None).await;
        (status.as_u16(), if status.is_success() { answer["id"].clone() } else { answer["error"]["code"].clone() })
    }

    async fn card(&self, who: &str, record: &str) -> Value {
        self.ok(who, "GET", &format!("records/account/{record}/flows"), None).await
    }

    /// Токен пользователя заголовком.
    async fn token(&self, who: &str) -> String {
        let made = self.ok("root", "POST", &format!("users/{}/tokens", self.ids[who]), Some(json!({ "name": "Flowman", "expires_in_days": 1 }))).await;
        format!("Bearer {}", made["token"].as_str().unwrap())
    }

    /// Flowman сообщает о конце запуска этого вызова.
    async fn ended(&self, call: &str, ended: Ended) {
        assert!(Runs(self.db.clone()).ended(call, ended).await, "the message would come again and again");
    }
}

/// Конец запуска в эту минуту полудня: `completed`, `failed` или `cancelled`.
fn end(run: i64, status: &str, minute: u64) -> Ended {
    let noon = 1_798_286_400;
    Ended {
        execution_id: run,
        is_cancelled: status == "cancelled",
        error: (status == "failed").then(EndError::default),
        ended_at: SystemTime::UNIX_EPOCH + Duration::new(noon + minute * 60, 123_456_789),
    }
}

/// Вызов флоу, который ждёт ответа теста; без ответа флоу молчит.
struct Call {
    flow: i64,
    cause: Cause,
    text: String,
    body: Value,
    answer: oneshot::Sender<Result<Answer, Refused>>,
}

enum Answer {
    /// Флоу начат этим запуском; `None` — раньше.
    Run(Option<i64>),
    Output(String),
}

impl Call {
    fn accept(self, run: i64) {
        let _ = self.answer.send(Ok(Answer::Run(Some(run))));
    }

    /// Этот вызов Flowman уже получил.
    fn repeated(self) {
        let _ = self.answer.send(Ok(Answer::Run(None)));
    }

    fn refuse(self, refused: Refused) {
        let _ = self.answer.send(Err(refused));
    }

    /// Выход флоу до сохранения.
    fn output(self, text: impl Into<String>) {
        let _ = self.answer.send(Ok(Answer::Output(text.into())));
    }

    fn decide(self, changes: Value) {
        self.output(json!({ "changes": changes }).to_string());
    }

    /// Записи вызова по порядку.
    fn records(&self) -> Vec<String> {
        self.body["records"].as_array().unwrap().iter().map(|record| record["record_id"].as_str().unwrap().to_string()).collect()
    }

    /// О чём вызов с одной записью: запись и событие.
    fn about(&self) -> (String, String) {
        let records = self.body["records"].as_array().unwrap();
        assert_eq!(records.len(), 1, "one record: {}", self.text);
        (records[0]["record_id"].as_str().unwrap().to_string(), self.body["event"].as_str().unwrap().to_string())
    }
}

/// Заглушка вместо встроенного Flowman.
struct Stub(mpsc::UnboundedSender<Call>);

impl Stub {
    async fn ask(&self, flow: i64, body: Vec<u8>, cause: Cause) -> Result<Answer, Refused> {
        let text = String::from_utf8(body).unwrap();
        let (answer, answered) = oneshot::channel();
        let _ = self.0.send(Call { flow, cause, body: serde_json::from_str(&text).unwrap(), text, answer });
        match answered.await {
            Ok(answer) => answer,
            Err(_) => std::future::pending().await,
        }
    }
}

impl Engine for Stub {
    fn list(&self) -> BoxFuture<'_, Result<Value, Refused>> {
        async { Err(Refused::Busy) }.boxed()
    }

    fn begin<'a>(&'a self, flow: i64, call: &'a str, body: Vec<u8>, cause: Cause) -> BoxFuture<'a, Result<Option<i64>, Refused>> {
        async move {
            let told: Value = serde_json::from_slice(&body).unwrap();
            assert_eq!((&told["id"], &told["moment"]), (&json!(call), &json!("after")));
            match self.ask(flow, body, cause).await? {
                Answer::Run(run) => Ok(run),
                Answer::Output(_) => panic!("nobody waits for the output of this flow"),
            }
        }
        .boxed()
    }

    fn decide(&self, flow: i64, body: Vec<u8>, cause: Cause, _records: Arc<dyn Records>) -> BoxFuture<'_, Result<String, Refused>> {
        async move {
            match self.ask(flow, body, cause).await? {
                Answer::Output(output) => Ok(output),
                Answer::Run(_) => panic!("this flow is asked for a decision"),
            }
        }
        .boxed()
    }
}

struct Flowman {
    calls: mpsc::UnboundedReceiver<Call>,
    /// Держит её тест, как у сервера — программа.
    _stub: Arc<Stub>,
}

impl Flowman {
    /// С этой минуты флоу сервера ведёт заглушка.
    fn of(crm: &Crm) -> Self {
        let (sender, calls) = mpsc::unbounded_channel();
        let stub = Arc::new(Stub(sender));
        crm.flows.started(Some(stub.clone()));
        Self { calls, _stub: stub }
    }

    async fn next(&mut self) -> Call {
        soon("a call", self.calls.recv()).await.unwrap()
    }

    fn is_quiet(&mut self) -> bool {
        self.calls.try_recv().is_err()
    }

    /// Кнопка для этих ролей, с этими отличиями.
    fn button(roles: &[&str], changes: Value) -> Value {
        let mut button = Self::flow(json!({ "kind": "button", "label": "Send to billing", "events": [], "roles": roles }));
        button.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
        button
    }

    /// Подписка на всё, с этими отличиями.
    fn flow(changes: Value) -> Value {
        let mut flow = json!({
            "label": "To Flowman", "is_active": true, "events": ["created", "changed", "deleted", "restored"], "watched_fields": [],
            "sent_fields": ["name", "phone"], "ignored_user_id": null, "flow_id": 7, "flow_name": "Won deals",
        });
        flow.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
        flow
    }
}

/// Работник, как у сервера; с концом теста уходит.
struct Worker(tokio::task::JoinHandle<()>);

impl Worker {
    fn new(crm: &Crm, db: &PgPool) -> Self {
        Self::with(crm, db, LEASE)
    }

    fn with(crm: &Crm, db: &PgPool, lease: Duration) -> Self {
        Self(tokio::spawn(keep_going(db.clone(), crm.flows.clone(), lease, std::future::pending())))
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_change_reaches_the_flow_exact(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let _worker = Worker::new(&crm, &db);
    let digits = json!({ "name": "size", "type": "decimal", "label": "Size", "precision": 38, "scale": 10 });
    crm.ok("root", "POST", "objects/account/fields", Some(digits)).await;
    let flow = crm.flow("account", Flowman::flow(json!({ "sent_fields": ["name", "phone", "size", "created_by_id"] }))).await;

    let acme = crm.account("Acme").await;
    let call = flowman.next().await;
    assert_eq!((call.flow, call.cause.author.as_ref(), call.cause.chain.len()), (7, Some(&crm.ids["dana"]), 0));
    let (id, at) = (call.body["id"].clone(), call.body["at"].as_str().unwrap().to_string());
    assert_eq!(
        call.body,
        json!({ "id": id, "object": "account", "event": "created", "moment": "after", "user_id": crm.ids["dana"], "at": at, "records": [
            { "index": 0, "record_id": acme, "changed": [], "old": null, "record": { "name": "Acme", "phone": null, "size": null, "created_by_id": crm.ids["dana"] } }] })
    );
    assert!(at.len() == 27 && at.ends_with('Z') && at.as_bytes()[10] == b'T', "{at}");
    let row = &crm.rows(&flow).await[0];
    assert_eq!((&row["call_id"], &row["status"], &row["attempts"]), (&id, &json!("sending"), &json!(1)));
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
    let changed = &call.body["records"][0];
    assert_eq!((&changed["changed"], &changed["old"]["size"], &call.body["user_id"]), (&json!(["size"]), &Value::Null, &json!(crm.ids["root"])));
    // Уже начат прежней попыткой: номера запуска Flowman не назвал.
    call.repeated();
    crm.status(&acme, "done").await;

    let path = format!("records/account/{acme}");
    crm.ok("dana", "DELETE", &path, None).await;
    let call = flowman.next().await;
    let deleted = &call.body["records"][0];
    assert_eq!((call.about().1.as_str(), &deleted["changed"], &deleted["old"]), ("deleted", &json!([]), &Value::Null));
    call.accept(42);
    crm.ok("dana", "POST", &format!("{path}/undelete"), None).await;
    let call = flowman.next().await;
    assert_eq!(call.about().1, "restored");
    call.accept(43);
    crm.until("SELECT count(*) = 4 FROM crm.flow_delivery WHERE status = 'done'").await;
    let shown = &crm.ok("root", "GET", "objects/account/flows", None).await["flows"][0];
    assert_eq!(shown["counts"], json!({ "pending": 0, "failed": 0 }));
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
    let kinds = ["all", "created", "changed", "deleted", "restored"];
    for kind in kinds {
        let mut flow = Flowman::flow(json!({ "label": kind }));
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
    let _worker = Worker::new(&crm, &db);
    crm.until(skipped).await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_flow_listens_to_what_it_asked_for(db: PgPool) {
    let crm = Crm::new(&db).await;
    let acme = crm.account("Acme").await;
    let watched = crm.flow("account", Flowman::flow(json!({ "events": ["changed"], "watched_fields": ["phone", "phone"] }))).await;
    let careful = crm.flow("account", Flowman::flow(json!({ "ignored_user_id": crm.ids["dana"] }))).await;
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
    crm.ok("root", "PUT", &watched, Some(Flowman::flow(json!({ "is_active": false, "events": ["changed"] })))).await;
    crm.ok("root", "PATCH", &path, Some(json!({ "phone": "4" }))).await;
    assert_eq!((changed(&watched).await.len(), changed(&careful).await.len()), (2, 2));
}

/// Медленный первый ответ задерживает следующие события своей записи и ничего больше. Соединения с базой отправка не держит.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn events_of_one_record_go_in_turn(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let flow = crm.flow("account", Flowman::flow(json!({}))).await;
    let one = PgPoolOptions::new().max_connections(1).connect_with((*db.connect_options()).clone()).await.unwrap();
    let _worker = Worker::new(&crm, &one);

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
    crm.flow("account", Flowman::flow(json!({ "events": ["created"], "flow_id": 8 }))).await;
    let third = crm.account("Third").await;
    let free = flowman.next().await;
    assert_eq!((free.flow, flowman.is_quiet()), (8, true));
    free.accept(9);
    let waiting = &crm.rows(&flow).await[0];
    assert_eq!((&waiting["record_id"], &waiting["status"]), (&json!(third), &json!("pending")));
    other.accept(1);
    let other = flowman.next().await;
    assert_eq!(other.about(), (third.clone(), "created".into()), "the changes of the first record still wait");
    assert!(flowman.is_quiet());
    // Прежнее ждёт повтора — следующие за ним тоже, хотя их срок уже подошёл.
    slow.refuse(Refused::Internal);
    let again = flowman.next().await;
    assert_eq!(again.about(), (first.clone(), "created".into()), "the later events wait for the repeat");
    again.accept(2);
    let next = flowman.next().await;
    assert_eq!((next.about(), &next.body["records"][0]["record"]["phone"]), ((first.clone(), "changed".into()), &json!("1")));
    next.accept(3);
    let next = flowman.next().await;
    assert_eq!(next.body["records"][0]["record"]["phone"], "2");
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
    let mut flowman = Flowman::of(&crm);
    // Четырёх молчащих хватает на все восемь мест.
    for _ in 0..4 {
        crm.flow("account", Flowman::flow(json!({}))).await;
    }
    for n in 0..5 {
        crm.account(&format!("Old {n}")).await;
    }
    let _worker = Worker::new(&crm, &db);
    let mut held = Vec::new();
    for _ in 0..8 {
        held.push(flowman.next().await);
    }
    crm.flow("account", Flowman::flow(json!({ "flow_id": 8 }))).await;
    let new = crm.account("New").await;
    // Освободилось одно место — его получает тот, у кого не занято ни одного, хотя прочие ждут дольше.
    held.pop().unwrap().accept(1);
    let call = flowman.next().await;
    assert_eq!((call.flow, call.about().0), (8, new));
    call.accept(2);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_delivery_is_repeated_until_it_is_taken(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let flow = crm.flow("account", Flowman::flow(json!({}))).await;
    let _worker = Worker::new(&crm, &db);
    let acme = crm.account("Acme").await;
    // Сколько ждать следующей попытки, целых секунд с округлением вверх.
    let wait = async || -> i32 {
        crm.status(&acme, "pending").await;
        sqlx::query_scalar("SELECT ceil(extract(epoch FROM next_try_at - now()))::int4 FROM crm.flow_delivery").fetch_one(&db).await.unwrap()
    };

    let call = flowman.next().await;
    let id = call.body["id"].clone();
    call.refuse(Refused::Internal);
    assert!((1..=5).contains(&wait().await));
    let row = &crm.rows(&flow).await[0];
    assert!(row["error"].as_str().unwrap().contains("the server of flows failed") && row["next_try_at"] != Value::Null, "{row}");
    // Первый повтор — без подсказки: срок подходит сам.
    for seconds in [6..=10, 11..=20, 30..=40, 60..=80] {
        let call = flowman.next().await;
        assert_eq!(call.body["id"], id, "every attempt has the same key");
        call.refuse(Refused::Internal);
        let waits = wait().await;
        assert!(seconds.contains(&waits), "{seconds:?}: {waits}");
        crm.hurry("next_try_at = now()").await;
    }
    let call = flowman.next().await;
    assert_eq!(call.body["id"], id);
    call.repeated();
    crm.status(&acme, "done").await;
    assert_eq!(crm.rows(&flow).await[0]["attempts"], 6);

    // Флоу на этом сервере не работают — тоже повтор; пауза не длиннее часа.
    crm.flows.started(None);
    crm.sql("DELETE FROM crm.flow_delivery").await;
    crm.phone(&acme, "1").await;
    crm.until("SELECT bool_and(status = 'pending' AND attempts = 1) FROM crm.flow_delivery").await;
    crm.hurry("next_try_at = now(), pause = interval '50 minutes'").await;
    crm.until("SELECT bool_and(status = 'pending' AND attempts = 2 AND pause = interval '1 hour') FROM crm.flow_delivery").await;
    assert_eq!(crm.rows(&flow).await[0]["error"], "flows do not work on this server");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_refused_delivery_waits_for_retry(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let flow = crm.flow("account", Flowman::flow(json!({}))).await;
    let _worker = Worker::new(&crm, &db);
    let acme = crm.account("Acme").await;
    crm.phone(&acme, "1").await;

    flowman.next().await.refuse(Refused::Unknown);
    // Неудача следующего события не задерживает.
    let next = flowman.next().await;
    assert_eq!(next.about().1, "changed");
    next.accept(7);
    crm.until("SELECT count(*) = 1 FROM crm.flow_delivery WHERE status = 'done'").await;
    let failed = crm.ok("root", "GET", &format!("{flow}/deliveries?status=failed"), None).await["rows"][0].clone();
    assert_eq!((&failed["error"], &failed["event"]), (&json!("the flow does not exist, is off or has no schedule.mycrm"), &json!("created")));

    let done = crm.rows(&flow).await[0]["id"].as_str().unwrap().to_string();
    let retry = |id: &str| format!("{flow}/deliveries/{id}/retry");
    let (id, call_id) = (failed["id"].as_str().unwrap(), &failed["call_id"]);
    assert_eq!(crm.refused("POST", &retry(&done), None).await.1, "not_failed");
    for missing in ["nope", "00000000-0000-0000-0000-000000000000"] {
        assert_eq!(crm.refused("POST", &retry(missing), None).await.0, 404);
    }
    // Возраст — от самой первой попытки; остальные отказы самого Flowman тоже не повторяются.
    crm.sql("UPDATE crm.flow_delivery SET first_try_at = now() - interval '6 days 1 minute' WHERE status = 'failed'").await;
    let (status, code, _) = crm.refused("POST", &retry(id), None).await;
    assert_eq!((status, code.as_str()), (409, "too_old"));
    assert_eq!(crm.ok("root", "POST", &format!("{flow}/retry-failed"), None).await, json!({ "retried": 0 }));
    crm.sql("UPDATE crm.flow_delivery SET first_try_at = now() - interval '5 days 23 hours' WHERE status = 'failed'").await;
    crm.ok("root", "POST", &retry(id), None).await;
    let call = flowman.next().await;
    assert_eq!(&call.body["id"], call_id);
    call.refuse(Refused::Denied);
    crm.until("SELECT count(*) = 1 FROM crm.flow_delivery WHERE status = 'failed' AND error LIKE '%nobody to run as%'").await;
    assert_eq!(crm.ok("root", "POST", &format!("{flow}/retry-failed"), None).await, json!({ "retried": 1 }));
    flowman.next().await.refuse(Refused::Unfit("the input is too long"));
    crm.until("SELECT count(*) = 1 FROM crm.flow_delivery WHERE status = 'failed' AND error = 'the input is too long'").await;
    assert_eq!(crm.ok("root", "POST", &format!("{flow}/retry-failed"), None).await, json!({ "retried": 1 }));
    flowman.next().await.accept(8);
    crm.until("SELECT bool_and(status = 'done') FROM crm.flow_delivery").await;
}

/// Попытки идут трое суток серии, но не дольше 6,5 суток от самой первой: дальше Flowman мог забыть ключ.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn attempts_end_before_the_key_is_forgotten(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let flow = crm.flow("account", Flowman::flow(json!({}))).await;
    let _worker = Worker::new(&crm, &db);
    let acme = crm.account("Acme").await;
    flowman.next().await.refuse(Refused::Internal);
    crm.status(&acme, "pending").await;
    // Начало серии и самая первая попытка — столько часов назад; что стало после ещё одного отказа (пауза 10 с).
    for (series, first, status) in [(71, 71, "pending"), (72, 72, "failed"), (1, 155, "pending"), (1, 156, "failed")] {
        crm.sql(&format!(
            "UPDATE crm.flow_delivery SET status = 'pending', finished_date = NULL, next_try_at = now(), pause = interval '10 seconds',
                    series_from = now() - interval '{series} hours' + interval '5 seconds', first_try_at = now() - interval '{first} hours' + interval '5 seconds';
             SELECT pg_notify('crm_flows', '')"
        ))
        .await;
        flowman.next().await.refuse(Refused::Internal);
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
    call.refuse(Refused::Internal);
    crm.status(&acme, "pending").await;

    // Законченные живут тридцать дней.
    drop(_worker);
    crm.sql("UPDATE crm.flow_delivery SET status = 'failed', finished_date = now() - interval '31 days'").await;
    let _worker = Worker::new(&crm, &db);
    crm.until("SELECT count(*) = 0 FROM crm.flow_delivery").await;
}

/// Аренда кончилась — доставка уходит снова, а опоздавший ответ прежней попытки её исхода не меняет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_late_answer_does_not_change_the_result(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.flow("account", Flowman::flow(json!({}))).await;
    // Сколько раз исход пытались записать: оператор, не нашедший строки, виден только так.
    crm.sql(
        "CREATE TABLE finished (query text);
         CREATE FUNCTION note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
             IF current_query() LIKE '%run_id = $5%' THEN INSERT INTO finished VALUES (current_query()); END IF; RETURN NULL; END $$;
         CREATE TRIGGER note AFTER UPDATE ON crm.flow_delivery FOR EACH STATEMENT EXECUTE FUNCTION note()",
    )
    .await;
    // Аренда кончается только по воле теста: сам работник продлил бы её не скоро.
    let _worker = Worker::with(&crm, &db, Duration::from_secs(3600));
    let acme = crm.account("Acme").await;
    for late_first in [true, false] {
        let first = flowman.next().await;
        crm.hurry("leased_until = now() - interval '1 second'").await;
        let second = flowman.next().await;
        assert_eq!(first.body, second.body);
        let written: i64 = sqlx::query_scalar("SELECT count(*) FROM finished").fetch_one(&db).await.unwrap();
        let finished = async |n: i64| crm.until(&format!("SELECT count(*) = {} FROM finished", written + n)).await;
        if late_first {
            first.refuse(Refused::Unknown);
            finished(1).await;
            crm.status(&acme, "sending").await;
            second.accept(2);
            finished(2).await;
            crm.status(&acme, "done").await;
            crm.phone(&acme, "1").await;
        } else {
            second.accept(3);
            finished(1).await;
            first.refuse(Refused::Unknown);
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
    let mut flowman = Flowman::of(&crm);
    crm.flow("account", Flowman::flow(json!({}))).await;
    let accounts = 20;
    for n in 0..accounts {
        crm.transaction("dana", &format!("INSERT INTO crm.account (name, owner_id) VALUES ('A{n}', crm.system_user_id())")).await;
        crm.transaction("dana", &format!("UPDATE crm.account SET phone = '1' WHERE name = 'A{n}'")).await;
    }
    // Доставку берут не мгновенно: остальные работники смотрят в очередь, пока первый ещё не зафиксировал свою аренду.
    crm.sql("CREATE FUNCTION public.slow() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(0.05); RETURN NEW; END'").await;
    crm.sql(
        "CREATE TRIGGER slow BEFORE UPDATE ON crm.flow_delivery FOR EACH ROW
         WHEN (NEW.status = 'sending' AND OLD.status = 'pending') EXECUTE FUNCTION public.slow()",
    )
    .await;
    let _workers = [Worker::new(&crm, &db), Worker::new(&crm, &db), Worker::new(&crm, &db)];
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
    let good = || Flowman::flow(json!({}));
    let made = crm.ok("root", "POST", "objects/account/flows", Some(Flowman::flow(json!({
        "label": "  Accounts ", "events": ["deleted", "created", "created"], "watched_fields": ["name", "phone"], "ignored_user_id": crm.ids["dana"], "flow_name": " Won deals " })))).await;
    let id = made["id"].as_str().unwrap();
    let expected = json!({
        "id": id, "kind": "events", "roles": [], "label": "Accounts", "is_active": true, "events": ["created", "deleted"], "watched_fields": ["name", "phone"],
        "flow_id": 7, "flow_name": "Won deals", "on_failure": null, "condition": null, "sent_fields": ["name", "phone"], "ignored_user": { "id": crm.ids["dana"], "name": "dana" },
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
        ("GET", "flowman/flows".to_string(), None),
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
        (json!({ "flow_id": 0 }), "flow_id"),
        (json!({ "flow_name": " " }), "flow_name"),
        (json!({ "flow_name": "x".repeat(501) }), "flow_name"),
    ] {
        let refused = crm.refused("POST", "objects/account/flows", Some(Flowman::flow(change.clone()))).await;
        assert_eq!(refused, (400, "validation_failed".into(), field(wrong)), "{change}");
    }
    // Пропущенный ключ — не «по умолчанию»: правка иначе сама включила бы подписку или забыла, кого не слушать.
    for key in ["label", "is_active", "events", "watched_fields", "sent_fields", "ignored_user_id", "flow_id", "flow_name"] {
        let mut body = good();
        body.as_object_mut().unwrap().remove(key);
        assert_eq!(crm.refused("PUT", &path, Some(body)).await.1, "invalid_body", "{key}");
    }
    for wrong in [json!({ "flow_id": null }), json!({ "flow_name": 5 }), json!({ "url": "https://flows.example/webhook/a" }), json!({ "watched_fields": null })] {
        assert_eq!(crm.refused("POST", "objects/account/flows", Some(Flowman::flow(wrong))).await.0, 422);
    }
    let saved = crm.ok("root", "PUT", &path, Some(Flowman::flow(json!({ "flow_id": 8, "flow_name": "Lost deals" })))).await;
    assert_eq!((&saved["flow_id"], &saved["flow_name"], &saved["ignored_user"]), (&json!(8), &json!("Lost deals"), &Value::Null));

    for (query, code) in [("status=skipped", "invalid_parameter"), ("limit=201", "invalid_parameter"), ("limit=0", "invalid_parameter")] {
        assert_eq!(crm.refused("GET", &format!("{path}/deliveries?{query}"), None).await.1, code, "{query}");
    }
    for _ in 1..20 {
        crm.flow("account", good()).await;
    }
    assert_eq!(crm.refused("POST", "objects/account/flows", Some(good())).await.1, "too_many_flows");
    crm.ok("root", "PUT", &path, Some(good())).await;
    crm.flow("contact", Flowman::flow(json!({ "sent_fields": ["name"] }))).await;
    for object in ["app_user", "role", "user_group"] {
        let refused = crm.refused("POST", &format!("objects/{object}/flows"), Some(Flowman::flow(json!({ "sent_fields": ["name"] })))).await;
        assert_eq!((refused.0, refused.1.as_str()), (400, "validation_failed"), "{object}");
    }

    // Выбирать не из чего: флоу не работают или заняты.
    let unavailable = (503, "flowman_unavailable".to_string(), Value::Null);
    assert_eq!(crm.refused("GET", "flowman/flows", None).await, unavailable);
    let _flowman = Flowman::of(&crm);
    assert_eq!(crm.refused("GET", "flowman/flows", None).await, unavailable);
}

/// Возврат сделки каскадом возвращает продукты, и сумма пересчитывается внутри той же команды: событие — о возврате, с
/// суммой на конец транзакции, а у ушедшей в корзину — с прежней.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_deal_comes_back_with_its_products(db: PgPool) {
    let crm = Crm::new(&db).await;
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
        crm.flow(object, Flowman::flow(json!({ "label": label, "events": events, "sent_fields": [sent] }))).await;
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
    let mut flowman = Flowman::of(&crm);
    crm.flow("account", Flowman::flow(json!({}))).await;
    let lease = Duration::from_secs(3);
    let dead = Worker::with(&crm, &db, lease);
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
    let _worker = Worker::with(&crm, &db, lease);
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
    let mut flowman = Flowman::of(&crm);
    crm.flow("account", Flowman::flow(json!({}))).await;
    let _worker = Worker::with(&crm, &db, Duration::from_secs(3));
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

/// Сервер своим процессом и его адрес.
async fn program(db: &PgPool, rehearsal: &str) -> (tokio::process::Child, String) {
    let url = std::env::var("DATABASE_URL").unwrap();
    let database: String = sqlx::query_scalar("SELECT current_database()").fetch_one(db).await.unwrap();
    let mut server = tokio::process::Command::new(env!("CARGO_BIN_EXE_mycrm-server"))
        .env_remove("CRM_MIGRATE")
        .env("DATABASE_URL", format!("{}/{database}", url.rsplit_once('/').unwrap().0))
        .env("CRM_BIND", "127.0.0.1:0")
        .env("CRM_REHEARSAL", rehearsal)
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
    (server, address)
}

/// Проба выкатки: в копии базы та же очередь и те же сроки счетов, и второй раз наружу ничего не уходит.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_rehearsal_sends_nothing_and_works_on_nothing(db: PgPool) {
    let crm = Crm::new(&db).await;
    crm.flow("account", Flowman::flow(json!({}))).await;
    let acme = crm.account("Acme").await;
    let (_rehearsal, address) = program(&db, "true").await;
    // Работающий сервер доставляет сразу и сразу же проходит по планам и счетам.
    tokio::time::sleep(Duration::from_secs(2)).await;
    let mut stream = tokio::net::TcpStream::connect(&address).await.unwrap();
    tokio::io::AsyncWriteExt::write_all(&mut stream, b"GET /api/health HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n").await.unwrap();
    let mut health = String::new();
    tokio::io::AsyncReadExt::read_to_string(&mut stream, &mut health).await.unwrap();
    assert!(health.contains(r#""database":true"#) && health.contains(r#""worker":false"#), "{health}");
    let left: Vec<(String, String, i32)> = sqlx::query_as("SELECT record_id::text, status, attempts FROM crm.flow_delivery").fetch_all(&db).await.unwrap();
    assert_eq!(left, [(acme, "pending".into(), 0)]);
}

/// Остановка: начатое, что успело, — записано, остальное — сразу в очереди. То же с настоящей программой — в `embedded_flows`.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_stopped_worker_leaves_nothing_leased(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.flow("account", Flowman::flow(json!({}))).await;
    let (stop, stopped) = oneshot::channel::<()>();
    let worker = tokio::spawn(keep_going(db.clone(), crm.flows.clone(), LEASE, async { stopped.await.unwrap() }));
    let quick = crm.account("Quick").await;
    let first = flowman.next().await;
    let slow = crm.account("Slow").await;
    let second = flowman.next().await;
    let waiting = crm.account("Waiting").await;
    stop.send(()).unwrap();
    // Место, которое сейчас освободится, занимать уже нельзя.
    first.accept(1);
    crm.status(&quick, "done").await;
    soon("the end of the worker", worker).await.unwrap();
    let left: Vec<(String, String, i32)> = sqlx::query_as("SELECT record_id::text, status, attempts FROM crm.flow_delivery ORDER BY number").fetch_all(&db).await.unwrap();
    assert_eq!(left, [(quick, "done".into(), 1), (slow, "pending".into(), 1), (waiting, "pending".into(), 0)]);
    drop(second);
    assert!(flowman.is_quiet(), "a stopping server starts nothing new");
}

/// Flowman занят весь: ждёт вся подписка, а срок доставок от этого не идёт.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_busy_flowman_pauses_the_whole_flow(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let flow = crm.flow("account", Flowman::flow(json!({}))).await;
    let _worker = Worker::new(&crm, &db);
    let acme = crm.account("Acme").await;
    let call = flowman.next().await;
    let id = call.body["id"].clone();
    call.refuse(Refused::Busy);
    let refused = Instant::now();
    crm.status(&acme, "pending").await;
    let kept: (bool, bool, bool) = sqlx::query_as(
        "SELECT d.pause = interval '5 seconds', d.series_from IS NULL, s.paused_until BETWEEN now() AND now() + interval '5 seconds'
           FROM crm.flow_delivery d JOIN crm.flow_subscription s ON s.id = d.subscription_id",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(kept, (true, true, true));
    let row = &crm.rows(&flow).await[0];
    let paused: bool = sqlx::query_scalar("SELECT $1::timestamptz = paused_until FROM crm.flow_subscription").bind(row["next_try_at"].as_str()).fetch_one(&db).await.unwrap();
    assert!(paused && row["error"].as_str().unwrap().contains("busy"), "{row}");
    // Ждёт и новое, а срок подходит сам.
    let other = crm.account("Other").await;
    let first = flowman.next().await;
    assert!(refused.elapsed() >= Duration::from_millis(4500), "{:?}", refused.elapsed());
    let mut calls = [first, flowman.next().await];
    calls.sort_by_key(|call| call.about().0 != acme);
    let [again, next] = calls;
    assert_eq!((&again.body["id"], next.about().0), (&id, other));
    again.refuse(Refused::Busy);
    next.refuse(Refused::Busy);
    crm.until("SELECT count(*) = 2 FROM crm.flow_delivery WHERE status = 'pending'").await;

    // Сохранение подписки паузу снимает, а отказ прежнего флоу нового не останавливает.
    crm.sql("UPDATE crm.flow_subscription SET paused_until = now() + interval '1 hour'").await;
    crm.ok("root", "PUT", &flow, Some(Flowman::flow(json!({})))).await;
    let late = [flowman.next().await, flowman.next().await];
    crm.ok("root", "PUT", &flow, Some(Flowman::flow(json!({ "flow_id": 8 })))).await;
    late.into_iter().for_each(|call| call.refuse(Refused::Busy));
    for run in 1..=2 {
        let call = flowman.next().await;
        assert_eq!(call.flow, 8);
        call.accept(run);
    }
    crm.until("SELECT bool_and(status = 'done') FROM crm.flow_delivery").await;
    let is_paused: bool = sqlx::query_scalar("SELECT paused_until IS NOT NULL FROM crm.flow_subscription").fetch_one(&db).await.unwrap();
    assert!(!is_paused, "the refusal was of the flow before");
}

/// Подписка, оставшаяся без флоу после миграции 0112: событие ждёт, пока флоу не выберут и не повторят отправку.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_delivery_without_a_flow_goes_once_one_is_chosen(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let flow = crm.flow("account", Flowman::flow(json!({}))).await;
    let acme = crm.account("Acme").await;
    crm.sql("UPDATE crm.flow_subscription SET is_active = false, flow_id = NULL").await;
    let _worker = Worker::new(&crm, &db);
    let told = "SELECT bool_and(status = 'failed' AND attempts = 1 AND error = 'no flow is chosen: choose one and retry') FROM crm.flow_delivery";
    crm.until(told).await;
    let retry = format!("{flow}/retry-failed");
    assert_eq!(crm.ok("root", "POST", &retry, None).await, json!({ "retried": 1 }));
    crm.until(&told.replace("attempts = 1", "attempts = 2")).await;
    assert!(flowman.is_quiet());

    crm.ok("root", "PUT", &flow, Some(Flowman::flow(json!({ "flow_id": 8 })))).await;
    assert_eq!(crm.ok("root", "POST", &retry, None).await, json!({ "retried": 1 }));
    let call = flowman.next().await;
    assert_eq!((call.flow, call.about().0), (8, acme.clone()));
    call.accept(1);
    crm.status(&acme, "done").await;
}

/// Записи больше нет: неудачная доставка её данных не хранит, и повторить её нельзя.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_failed_delivery_forgets_a_purged_record(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let flow = crm.flow("account", Flowman::flow(json!({}))).await;
    let _worker = Worker::new(&crm, &db);
    let acme = crm.account("Acme").await;
    let created = flowman.next().await;
    crm.ok("dana", "DELETE", &format!("records/account/{acme}"), None).await;
    crm.transaction("root", &format!("SELECT crm.purge_record('{acme}')")).await;
    created.refuse(Refused::Unknown);
    let deleted = flowman.next().await;
    assert_eq!((deleted.about().1.as_str(), &deleted.body["records"][0]["record"]["name"]), ("deleted", &json!("Acme")));
    let failed = crm.ok("root", "GET", &format!("{flow}/deliveries?status=failed"), None).await["rows"][0]["id"].as_str().unwrap().to_string();
    let kept: Value = sqlx::query_scalar("SELECT payload FROM crm.flow_delivery WHERE status = 'failed'").fetch_one(&db).await.unwrap();
    assert_eq!(kept, json!({}));
    let (status, code, _) = crm.refused("POST", &format!("{flow}/deliveries/{failed}/retry"), None).await;
    assert_eq!((status, code.as_str()), (409, "record_gone"));
    assert_eq!(crm.ok("root", "POST", &format!("{flow}/retry-failed"), None).await, json!({ "retried": 0 }));
    // Может пройти само — ждёт с данными, пока не кончатся попытки.
    deleted.refuse(Refused::Internal);
    crm.until("SELECT count(*) = 1 FROM crm.flow_delivery WHERE status = 'pending' AND payload ->> 'name' = 'Acme'").await;
}

/// Долгая транзакция держит таблицу: подписку не сохранить, но сохранения записей не встают за ней надолго.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_long_transaction_does_not_stop_the_object(db: PgPool) {
    let crm = Crm::new(&db).await;
    let long = async || {
        let mut tx = db.begin().await.unwrap();
        sqlx::raw_sql("LOCK TABLE crm.account IN ROW EXCLUSIVE MODE").execute(&mut *tx).await.unwrap();
        tx
    };
    let held = long().await;
    let refused = crm.refused("POST", "objects/account/flows", Some(Flowman::flow(json!({}))));
    let (status, code, _) = soon("the refusal", refused).await;
    assert_eq!((status, code.as_str()), (409, "object_busy"));
    crm.account("Meanwhile").await;
    assert_eq!(crm.ok("root", "GET", "objects/account/flows", None).await, json!({ "flows": [] }));
    held.rollback().await.unwrap();

    let flow = crm.flow("account", Flowman::flow(json!({}))).await;
    let held = long().await;
    assert_eq!(soon("the refusal", crm.refused("DELETE", &flow, None)).await.1, "object_busy");
    crm.account("Collected").await;
    assert_eq!(crm.rows(&flow).await.len(), 1, "the flow is still there and still works");
    held.rollback().await.unwrap();

    // Триггер нужен другой подписке, и ждать приходится саму строку: событие ещё не записано до конца.
    let other = crm.flow("account", Flowman::flow(json!({ "label": "Other" }))).await;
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
    let mut flowman = Flowman::of(&crm);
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
    let sleeping = crm.flow("gizmo", Flowman::flow(json!({ "is_active": false, "sent_fields": ["place"], "label": "Sleeping" }))).await;
    assert!(!stands("gizmo").await);
    let flow = crm.flow("gizmo", Flowman::flow(json!({ "watched_fields": ["code"], "sent_fields": ["name"], "label": "Lively" }))).await;
    let both = crm.flow("gizmo", Flowman::flow(json!({ "sent_fields": [], "events": ["created"] }))).await;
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
    let worker = Worker::new(&crm, &db);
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
    let worker = Worker::new(&crm, &db);
    let call = flowman.next().await;
    assert_eq!((call.about(), &call.body["records"][0]["record"]), ((one.clone(), "deleted".into()), &json!({ "name": "One" })));
    call.accept(2);
    crm.status(&one, "done").await;
    drop(worker);

    // Триггер уходит с последней включённой подпиской: удалённой или выключенной.
    crm.ok("root", "DELETE", &both, None).await;
    assert!(stands("gizmo").await);
    gizmo("Two").await;
    let off = Flowman::flow(json!({ "is_active": false, "sent_fields": [] }));
    crm.ok("root", "PUT", &flow, Some(off)).await;
    assert!(!stands("gizmo").await);
    crm.ok("root", "PUT", &flow, Some(Flowman::flow(json!({ "sent_fields": [] })))).await;
    assert!(stands("gizmo").await);
    crm.ok("root", "DELETE", &flow, None).await;
    assert!(!stands("gizmo").await);
    assert_eq!(crm.refused("DELETE", &flow, None).await.0, 404);
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.flow_delivery").fetch_one(&db).await.unwrap();
    assert_eq!(left, 0, "the deliveries go with the flow");

    crm.ok("root", "PUT", &sleeping, Some(Flowman::flow(json!({ "sent_fields": [] })))).await;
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
    crm.account("Old").await;
    // Создания третья подписка не слушает: сохранение держит таблицу, но самой подписки ещё не коснулось.
    let all = json!(["created", "changed"]);
    for (is_last, events) in [(true, &all), (false, &all), (true, &json!(["changed"]))] {
        let flow = crm.flow("account", Flowman::flow(json!({ "events": events }))).await;
        let other = match is_last {
            true => None,
            false => Some(crm.flow("account", Flowman::flow(json!({}))).await),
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
    let flow = crm.flow("account", Flowman::flow(json!({}))).await;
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

/// Нажатие уходит во флоу тем же путём, что и событие, а сама кнопка событий не слушает и триггера не ставит.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_button_sends_the_record_as_it_is_now(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let _worker = Worker::new(&crm, &db);
    let digits = json!({ "name": "size", "type": "decimal", "label": "Size", "precision": 38, "scale": 10 });
    crm.ok("root", "POST", "objects/account/fields", Some(digits)).await;
    let standard = crm.role("Standard User").await;
    let (button, flow) = crm.button(&[&standard], json!({ "sent_fields": ["name", "phone", "size"] })).await;
    let shown = &crm.ok("root", "GET", "objects/account/flows", None).await["flows"][0];
    assert_eq!((&shown["kind"], &shown["roles"], &shown["events"]), (&json!("button"), &json!([{ "id": standard, "name": "Standard User" }]), &json!([])));
    let stands: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = '_a_flow_event')").fetch_one(&db).await.unwrap();
    assert!(!stands, "a button needs no trigger");

    // Триггер ставит соседняя подписка, и кнопки он не видит: ни правок, ни корзины.
    let events = crm.flow("account", Flowman::flow(json!({ "events": ["restored"], "label": "Restored" }))).await;
    let acme = crm.account("Acme").await;
    crm.transaction("root", &format!("UPDATE crm.account SET size = 123456789012345.1234567891, phone = '1' WHERE id = '{acme}'")).await;
    crm.transaction("root", &format!("UPDATE crm.account SET is_deleted = true WHERE id = '{acme}'")).await;
    // Уход в корзину триггер отмечает строкой и у подписки, которая его не слушает.
    let seen: Vec<bool> = sqlx::query_scalar("SELECT subscription_id::text = $1 FROM crm.flow_delivery").bind(&button).fetch_all(&db).await.unwrap();
    assert_eq!(seen, [false], "a button listens to no events");
    crm.sql("DELETE FROM crm.flow_delivery").await;
    crm.ok("root", "PUT", &events, Some(Flowman::flow(json!({ "is_active": false })))).await;
    crm.transaction("root", &format!("UPDATE crm.account SET is_deleted = false WHERE id = '{acme}'")).await;

    // Нажавший не видит поля, а флоу его получает, как и при событии.
    let record = crm.ok("dana", "GET", &format!("records/account/{acme}"), None).await;
    assert!(record.get("size").is_none() && record["phone"] == "1", "{record}");
    let (status, id) = crm.press("dana", &acme, &button).await;
    assert!(status == 202 && id.is_i64(), "{status} {id}");
    let call = flowman.next().await;
    assert_eq!((call.flow, call.cause.author.as_ref()), (7, Some(&crm.ids["dana"])));
    assert!(call.text.contains("\"size\": 123456789012345.1234567891"), "{}", call.text);
    let (delivery, at) = (call.body["id"].clone(), call.body["at"].clone());
    let mut told = call.body.clone();
    told["records"][0]["record"].as_object_mut().unwrap().remove("size");
    assert_eq!(
        told,
        json!({ "id": delivery, "object": "account", "event": "requested", "moment": "after", "user_id": crm.ids["dana"], "at": at,
            "records": [{ "index": 0, "record_id": acme, "changed": [], "old": null, "record": { "name": "Acme", "phone": "1" } }] })
    );
    call.accept(41);
    crm.status(&acme, "done").await;
    let row = &crm.rows(&flow).await[0];
    assert_eq!((&row["call_id"], &row["event"], &row["run_id"], &row["run_status"], &row["run_ended_at"]), (&delivery, &json!("requested"), &json!(41), &json!("started"), &Value::Null));
    let card = crm.card("dana", &acme).await;
    assert_eq!(card["buttons"], json!([{ "id": button, "label": "Send to billing", "busy": false }]));
    let run = &card["runs"][0];
    assert_eq!(
        run,
        &json!({ "id": id, "flow": { "id": button, "label": "Send to billing" }, "event": "requested", "user": { "id": crm.ids["dana"], "name": "dana" },
            "created_date": run["created_date"], "is_recent": true, "status": "done", "run_status": "started", "run_ended_at": null })
    );
    assert_ne!(run["created_date"], Value::Null);
    for (age, is_recent) in [("59 minutes", true), ("61 minutes", false)] {
        crm.sql(&format!("UPDATE crm.flow_delivery SET created_date = now() - interval '{age}'")).await;
        assert_eq!(crm.card("dana", &acme).await["runs"][0]["is_recent"], is_recent, "{age}");
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_button_waits_until_it_is_delivered(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let standard = crm.role("Standard User").await;
    let (button, flow) = crm.button(&[&standard], json!({})).await;
    let (other, _) = crm.button(&[&standard], json!({ "label": "Another" })).await;
    let (acme, beta) = (crm.account("Acme").await, crm.account("Beta").await);
    let busy = async |record: &str| {
        let card = crm.card("dana", record).await;
        card["buttons"].as_array().unwrap().iter().map(|b| (b["label"].as_str().unwrap().to_string(), b["busy"] == true)).collect::<Vec<_>>()
    };
    let both = |another: bool, billing: bool| vec![("Another".to_string(), another), ("Send to billing".to_string(), billing)];

    // Второе из двух нажатий разом: оба дошли до кнопки раньше, чем хоть одно записалось.
    let mut held = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crm.flow_subscription FOR UPDATE").execute(&mut *held).await.unwrap();
    let pressed = async {
        let press = || crm.press("dana", &acme, &button);
        let mut answers: [(u16, Value); 2] = tokio::join!(press(), press()).into();
        answers.sort_by_key(|(status, _)| *status);
        answers
    };
    let release = async {
        crm.until("SELECT count(*) = 2 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'").await;
        held.commit().await.unwrap();
    };
    let (answers, ()) = soon("both presses", async { tokio::join!(pressed, release) }).await;
    assert!(answers[0].0 == 202 && answers[1] == (409, json!("already_requested")), "{answers:?}");
    let made: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.flow_delivery").fetch_one(&db).await.unwrap();
    assert_eq!(made, 1);

    // Занята только эта кнопка на этой записи — и для всех, кому она видна.
    assert_eq!((busy(&acme).await, busy(&beta).await), (both(false, true), both(false, false)));
    assert_eq!(crm.press("root", &acme, &button).await.0, 409);
    assert_eq!((crm.press("dana", &beta, &button).await.0, crm.press("dana", &acme, &other).await.0), (202, 202));

    let _worker = Worker::new(&crm, &db);
    let mut calls = Vec::new();
    for _ in 0..3 {
        calls.push(flowman.next().await);
    }
    let billing = json!("Send to billing");
    assert_eq!(crm.press("dana", &acme, &button).await.0, 409, "it is being sent");
    for call in calls {
        call.refuse(Refused::Unknown);
    }
    crm.until("SELECT count(*) = 3 FROM crm.flow_delivery WHERE status = 'failed'").await;
    // Не дошло — нажимают снова. Причину видит администратор.
    assert_eq!(busy(&acme).await, both(false, false));
    let run = |card: Value| card["runs"].as_array().unwrap().iter().find(|run| run["flow"]["label"] == billing).unwrap().clone();
    let (seen, whole) = (run(crm.card("dana", &acme).await), run(crm.card("root", &acme).await));
    assert_eq!((&seen["status"], &seen["run_status"], seen.get("error")), (&json!("failed"), &Value::Null, None));
    assert_eq!(whole["error"], "the flow does not exist, is off or has no schedule.mycrm");
    let (status, second) = crm.press("dana", &acme, &button).await;
    assert_eq!(status, 202);
    flowman.next().await.accept(7);
    crm.until("SELECT count(*) = 1 FROM crm.flow_delivery WHERE status = 'done'").await;
    let card = crm.card("dana", &acme).await;
    assert_eq!((&card["runs"][0]["id"], &card["runs"][0]["run_status"], card["runs"].as_array().unwrap().len()), (&second, &json!("started"), 3), "new ones first");
    assert_eq!(crm.rows(&flow).await.len(), 3);

    // Показаны последние десять.
    for n in 0..9 {
        assert_eq!(crm.press("dana", &acme, &button).await.0, 202);
        flowman.next().await.accept(8 + n);
        crm.until("SELECT count(*) = 0 FROM crm.flow_delivery WHERE status IN ('pending', 'sending')").await;
    }
    let runs = crm.card("root", &acme).await["runs"].clone();
    assert_eq!(runs.as_array().unwrap().iter().map(|run| run["run_id"].as_i64().unwrap()).collect::<Vec<_>>(), (7..=16).rev().collect::<Vec<_>>());
}

/// Кому кнопка видна, решает роль; почему её нет, ответ не говорит.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_button_is_for_its_roles(db: PgPool) {
    let crm = Crm::new(&db).await;
    let (standard, sales) = (crm.role("Standard User").await, crm.new_role("Sales").await);
    let (ours, ours_path) = crm.button(&[&standard, &sales], json!({ "label": "Ours" })).await;
    let (theirs, theirs_path) = crm.button(&[&sales], json!({ "label": "Theirs" })).await;
    let (off, _) = crm.button(&[&standard], json!({ "label": "Off", "is_active": false })).await;
    let events = crm.flow("account", Flowman::flow(json!({ "events": ["changed"], "label": "Events" }))).await;
    let contact = crm.flow("contact", Flowman::button(&[&standard], json!({ "sent_fields": ["name"] }))).await;
    let (events, contact) = (events.rsplit('/').next().unwrap(), contact.rsplit('/').next().unwrap());
    let acme = crm.account("Acme").await;
    let labels = async |who: &str, record: &str| {
        crm.card(who, record).await["buttons"].as_array().unwrap().iter().map(|b| b["label"].as_str().unwrap().to_string()).collect::<Vec<_>>()
    };
    assert_eq!((labels("dana", &acme).await, labels("root", &acme).await), (vec!["Ours".to_string()], vec!["Ours".to_string(), "Theirs".to_string()]));

    let answer = async |who: &str, record: &str, button: &str| crm.call(who, "POST", &format!("records/account/{record}/flows/{button}"), None).await;
    let nobody = "00000000-0000-0000-0000-000000000000";
    let refusal = answer("dana", &acme, nobody).await;
    assert_eq!((refusal.0, &refusal.1["error"]["code"]), (StatusCode::NOT_FOUND, &json!("not_found")));
    for (who, button) in [("dana", theirs.as_str()), ("dana", &off), ("root", &off), ("root", events), ("root", contact), ("root", "not-an-id")] {
        assert_eq!(answer(who, &acme, button).await, refusal, "{who} {button}");
    }

    // Чужой запуск: администратор нажал кнопку, которой dana не видит, и ещё есть событие. Общую видят оба.
    assert_eq!((crm.press("root", &acme, &theirs).await.0, crm.press("root", &acme, &ours).await.0), (202, 202));
    crm.phone(&acme, "1").await;
    let seen = async |who: &str| crm.card(who, &acme).await["runs"].as_array().unwrap().iter().map(|run| run["flow"]["label"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!(seen("root").await, ["Events", "Ours", "Theirs"]);
    assert_eq!(seen("dana").await, ["Ours"]);
    let run = &crm.card("dana", &acme).await["runs"][0];
    for hidden in ["error", "run_error", "run_id"] {
        assert!(run.get(hidden).is_none(), "{hidden}: {run}");
    }

    // Запись в корзине, чужая закрытая и несуществующая.
    let hidden = crm.ok("root", "POST", "records/account", Some(json!({ "name": "Hidden" }))).await["id"].as_str().unwrap().to_string();
    assert_eq!(labels("dana", &hidden).await, ["Ours"]);
    crm.ok("root", "PUT", "objects/account/sharing", Some(json!({ "sharing": "private" }))).await;
    crm.ok("root", "POST", &format!("records/account/{hidden}/flows/{ours}"), None).await;
    let binned = crm.account("Binned").await;
    crm.ok("dana", "DELETE", &format!("records/account/{binned}"), None).await;
    for (who, record) in [("dana", hidden.as_str()), ("dana", &binned), ("root", &binned), ("root", "001000000000zzzAAA")] {
        assert_eq!(answer(who, record, &ours).await, refusal, "{who} {record}");
        assert_eq!(crm.call(who, "GET", &format!("records/account/{record}/flows"), None).await.0, StatusCode::NOT_FOUND, "{who} {record}");
    }
    assert_eq!(crm.press("dana", &acme, &ours).await.0, 409, "her own record is still open to her");
    // Объект, который роль не читает.
    let rights = async |rights: Value| crm.ok("root", "PUT", &format!("roles/{standard}/permissions"), Some(json!({ "permissions": { "account": rights } }))).await;
    rights(json!({ "read": false, "create": false, "edit": false, "delete": false, "view_all": false, "modify_all": false })).await;
    assert_eq!(answer("dana", &acme, &ours).await, refusal);
    rights(json!({ "read": true })).await;
    assert_eq!(labels("dana", &acme).await, ["Ours"]);

    // Дополнительная роль открывает кнопку, корзина роли и её конец — закрывают. Последней роли нет — кнопка только у администратора.
    crm.ok("root", "PUT", &format!("users/{}/roles/{sales}", crm.ids["dana"]), None).await;
    assert_eq!(labels("dana", &acme).await, ["Ours", "Theirs"]);
    crm.ok("root", "DELETE", &format!("users/{}/roles/{sales}", crm.ids["dana"]), None).await;
    crm.ok("root", "DELETE", &format!("records/role/{sales}"), None).await;
    let flow = |id: &str| format!("objects/account/flows/{id}");
    let roles = async |id: &str| {
        let flows = crm.ok("root", "GET", "objects/account/flows", None).await;
        flows["flows"].as_array().unwrap().iter().find(|f| f["id"] == id).unwrap()["roles"].as_array().unwrap().len()
    };
    assert_eq!((roles(&ours).await, roles(&theirs).await), (1, 0));
    crm.transaction("root", &format!("SELECT crm.purge_record('{sales}')")).await;
    assert_eq!((roles(&ours).await, roles(&theirs).await), (1, 0));
    assert_eq!((labels("dana", &acme).await, labels("root", &acme).await), (vec!["Ours".to_string()], vec!["Ours".to_string(), "Theirs".to_string()]));
    assert_eq!((ours_path, theirs_path), (flow(&ours), flow(&theirs)));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_button_is_set_up_with_roles_and_no_events(db: PgPool) {
    let crm = Crm::new(&db).await;
    let (standard, gone) = (crm.role("Standard User").await, crm.new_role("Gone").await);
    crm.ok("root", "DELETE", &format!("records/role/{gone}"), None).await;
    for (change, wrong) in [
        (json!({ "roles": [] }), "roles"),
        (json!({ "roles": ["nobody"] }), "roles"),
        (json!({ "roles": [standard, gone] }), "roles"),
        (json!({ "events": ["changed"] }), "events"),
        (json!({ "watched_fields": ["phone"] }), "watched_fields"),
        (json!({ "ignored_user_id": crm.ids["dana"] }), "ignored_user_id"),
        (json!({ "sent_fields": ["nope"] }), "sent_fields"),
        (json!({ "flow_id": 0 }), "flow_id"),
    ] {
        let refused = crm.refused("POST", "objects/account/flows", Some(Flowman::button(&[&standard], change.clone()))).await;
        assert_eq!(refused, (400, "validation_failed".into(), json!(wrong)), "{change}");
    }
    assert_eq!(crm.refused("POST", "objects/account/flows", Some(Flowman::flow(json!({ "roles": [standard] })))).await.2, "roles");
    assert_eq!(crm.refused("POST", "objects/account/flows", Some(Flowman::flow(json!({ "kind": "timer" })))).await.1, "invalid_body");

    // Одну подписку переделывают в другую: от прежнего вида ничего не остаётся.
    let (_, path) = crm.button(&[&standard, &standard], json!({})).await;
    let stands = "SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = '_a_flow_event')";
    for (body, kind, roles, has_trigger) in [(Flowman::flow(json!({})), "events", 0, true), (Flowman::button(&[&standard], json!({})), "button", 1, false)] {
        let saved = crm.ok("root", "PUT", &path, Some(body)).await;
        assert_eq!((&saved["kind"], saved["roles"].as_array().unwrap().len()), (&json!(kind), roles));
        assert_eq!(sqlx::query_scalar::<_, bool>(stands).fetch_one(&db).await.unwrap(), has_trigger, "{kind}");
    }
}

/// Сообщение о конце приходит дважды, не по порядку и раньше ответа на доставку: верно самое позднее о самом новом запуске.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn flowman_tells_how_a_run_ended(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let _worker = Worker::new(&crm, &db);
    let standard = crm.role("Standard User").await;
    let (button, flow) = crm.button(&[&standard], json!({})).await;
    let acme = crm.account("Acme").await;
    let shown = async |who: &str| {
        let run = crm.card(who, &acme).await["runs"][0].clone();
        (run["status"].as_str().unwrap().to_string(), run["run_status"].as_str().unwrap_or("-").to_string(), run["run_ended_at"].as_str().map(|at| at[14..16].to_string()))
    };
    let is = |status: &str, run: &str, minute: Option<&str>| (status.to_string(), run.to_string(), minute.map(str::to_string));

    crm.press("dana", &acme, &button).await;
    let call = flowman.next().await;
    let delivery = call.body["id"].as_str().unwrap().to_string();
    assert_eq!(shown("dana").await, is("sending", "-", None));
    // Раньше ответа на доставку. Состояние самой доставки от этого не меняется.
    crm.ended(&delivery, end(41, "completed", 10)).await;
    assert_eq!(shown("dana").await, is("sending", "completed", Some("10")));
    call.accept(41);
    crm.status(&acme, "done").await;
    assert_eq!(shown("dana").await, is("done", "completed", Some("10")));

    // Возобновлённый запуск кончился снова; опоздавшее и повторное ничего не меняют.
    let because = |detail: String| {
        let [kind, title] = ["https://flows.example/errors/communication", "Communication\u{0} error"].map(|text| Some(text.to_string()));
        Ended { error: Some(EndError { kind, title, detail: Some(detail) }), ..end(41, "failed", 20) }
    };
    crm.ended(&delivery, because("line one\nline two \u{1b}[31m".into())).await;
    for late in [end(41, "completed", 10), end(41, "cancelled", 15), end(41, "completed", 20)] {
        crm.ended(&delivery, late).await;
    }
    assert_eq!(shown("dana").await, is("done", "failed", Some("20")));
    let (hers, whole) = (crm.card("dana", &acme).await["runs"][0].clone(), crm.card("root", &acme).await["runs"][0].clone());
    assert!(hers.get("run_error").is_none() && !hers.to_string().contains("Communication"), "{hers}");
    assert_eq!((&whole["run_error"], &whole["error"], &whole["run_id"]), (&json!("Communication error: line one line two [31m"), &Value::Null, &json!(41)));
    let row = &crm.rows(&flow).await[0];
    assert_eq!((&row["run_status"], &row["run_error"], &row["run_ended_at"]), (&json!("failed"), &whole["run_error"], &whole["run_ended_at"]));
    let mut long = because("я".repeat(5000));
    long.ended_at += Duration::from_secs(60);
    crm.ended(&delivery, long).await;
    let text = crm.rows(&flow).await[0]["run_error"].as_str().unwrap().to_string();
    assert!(text.chars().count() == 1000 && text.starts_with("Communication error: яяя") && text.ends_with("я…"), "{text}");
    let untitled = EndError { kind: Some("https://flows.example/errors/timeout".into()), ..EndError::default() };
    let noon = end(41, "failed", 21);
    crm.ended(&delivery, Ended { error: Some(untitled), ended_at: noon.ended_at + Duration::from_secs(30), ..noon }).await;
    assert_eq!(crm.rows(&flow).await[0]["run_error"], "https://flows.example/errors/timeout");
    // О вызове, которого CRM не знает, Flowman спрашивать снова незачем.
    for unknown in ["00000000-0000-0000-0000-000000000000", "not-an-id", ""] {
        crm.ended(unknown, end(41, "failed", 59)).await;
    }
    // Отменён — и прежней причины больше нет.
    crm.ended(&delivery, end(41, "cancelled", 22)).await;
    assert_eq!((shown("root").await, &crm.rows(&flow).await[0]["run_error"]), (is("done", "cancelled", Some("22")), &Value::Null));

    // Доставку повторили, и Flowman начал другой запуск: конец прежнего — не его конец.
    crm.press("dana", &acme, &button).await;
    let call = flowman.next().await;
    let delivery = call.body["id"].as_str().unwrap().to_string();
    crm.ended(&delivery, end(50, "failed", 30)).await;
    call.refuse(Refused::Unknown);
    crm.until("SELECT count(*) = 1 FROM crm.flow_delivery WHERE status = 'failed'").await;
    assert_eq!(shown("dana").await, is("failed", "failed", Some("30")));
    crm.ok("root", "POST", &format!("{flow}/deliveries/{}/retry", crm.rows(&flow).await[0]["id"].as_str().unwrap()), None).await;
    let again = flowman.next().await;
    assert_eq!(again.body["id"], json!(delivery));
    again.accept(51);
    crm.until("SELECT count(*) = 2 FROM crm.flow_delivery WHERE status = 'done'").await;
    assert_eq!(shown("dana").await, is("done", "started", None));
    // О прежнем сказали ещё раз — новый по-прежнему идёт.
    crm.ended(&delivery, end(50, "failed", 35)).await;
    assert_eq!((shown("dana").await, &crm.card("root", &acme).await["runs"][0]["run_id"]), (is("done", "started", None), &json!(51)));
    // А ответ «такой уже был» номера не называет, и известный конец остаётся.
    crm.ended(&delivery, end(51, "completed", 31)).await;
    crm.sql("UPDATE crm.flow_delivery SET status = 'pending', finished_date = NULL, next_try_at = now() WHERE run_id = 51; SELECT pg_notify('crm_flows', '')").await;
    flowman.next().await.repeated();
    crm.until("SELECT count(*) = 2 FROM crm.flow_delivery WHERE status = 'done'").await;
    assert_eq!((shown("dana").await, &crm.card("root", &acme).await["runs"][0]["run_id"]), (is("done", "completed", Some("31")), &json!(51)));
    // О новом запуске узнали раньше, чем о нём ответили: он верен, даже если часы отстали.
    crm.ended(&delivery, end(52, "cancelled", 5)).await;
    crm.ended(&delivery, end(51, "completed", 59)).await;
    assert_eq!((shown("dana").await, &crm.card("root", &acme).await["runs"][0]["run_id"]), (is("done", "cancelled", Some("05")), &json!(52)));

    // У доставки события — то же самое.
    let events = crm.flow("account", Flowman::flow(json!({ "events": ["changed"], "label": "Events" }))).await;
    crm.phone(&acme, "1").await;
    let call = flowman.next().await;
    let delivery = call.body["id"].as_str().unwrap().to_string();
    call.accept(60);
    crm.until("SELECT count(*) = 3 FROM crm.flow_delivery WHERE status = 'done'").await;
    assert_eq!(crm.rows(&events).await[0]["run_status"], "started");
    crm.ended(&delivery, end(60, "completed", 40)).await;
    assert_eq!(crm.rows(&events).await[0]["run_status"], "completed");
    assert_eq!(shown("root").await, is("done", "completed", Some("40")));
}

/// Запись удалили насовсем, а запуск ещё шёл: чем он кончился, видно, а слов Flowman — в них могут быть её данные — нет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_deleted_record_leaves_no_words_of_flowman(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let _worker = Worker::new(&crm, &db);
    let (button, flow) = crm.button(&[&crm.role("Standard User").await], json!({})).await;
    let acme = crm.account("Acme").await;
    crm.press("dana", &acme, &button).await;
    let call = flowman.next().await;
    let delivery = call.body["id"].as_str().unwrap().to_string();
    let failed = |minute: u64| {
        Ended { error: Some(EndError { title: Some("Acme is refused".into()), ..Default::default() }), ..end(41, "failed", minute) }
    };
    let shown = async || {
        let row = crm.rows(&flow).await.remove(0);
        (row["run_status"].clone(), row["run_ended_at"].as_str().map(|at| at[14..16].to_string()), row["run_error"].clone())
    };
    crm.ended(&delivery, failed(10)).await;
    assert_eq!(shown().await, (json!("failed"), Some("10".into()), json!("Acme is refused")));
    crm.ok("dana", "DELETE", &format!("records/account/{acme}"), None).await;
    crm.transaction("root", &format!("SELECT crm.purge_record('{acme}')")).await;
    call.accept(41);
    crm.until("SELECT count(*) = 1 FROM crm.flow_delivery WHERE status = 'done'").await;
    assert_eq!(shown().await, (json!("failed"), Some("10".into()), Value::Null));
    crm.ended(&delivery, failed(20)).await;
    assert_eq!(shown().await, (json!("failed"), Some("20".into()), Value::Null));
}

/// Пачка из двухсот записей — один вызов: по порядку, с прежними значениями, а исход и конец запуска достаются всем.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn one_save_of_many_records_is_one_call(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let _worker = Worker::new(&crm, &db);
    let flow = crm.flow("account", Flowman::flow(json!({ "sent_fields": ["name", "phone"] }))).await;

    let new: Vec<Value> = (0..200).map(|n| json!({ "name": format!("A{n}"), "phone": "0" })).collect();
    let ids = crm.batch(new).await;
    let call = flowman.next().await;
    assert_eq!((&call.body["event"], &call.body["moment"], call.records()), (&json!("created"), &json!("after"), ids.clone()));
    let last = &call.body["records"][199];
    assert_eq!(last, &json!({ "index": 199, "record_id": ids[199], "changed": [], "record": { "name": "A199", "phone": "0" }, "old": null }));
    call.accept(1);
    crm.until("SELECT count(*) = 200 FROM crm.flow_delivery WHERE status = 'done' AND run_id = 1").await;

    let changes = ids.iter().enumerate().map(|(n, id)| json!({ "id": id, "phone": n.to_string() })).collect();
    crm.batch(changes).await;
    let call = flowman.next().await;
    // Запись 0 не изменилась: телефон у неё тот же.
    assert_eq!((&call.body["event"], call.records()), (&json!("changed"), ids[1..].to_vec()));
    let seen = &call.body["records"][6];
    assert_eq!((&seen["index"], &seen["changed"], &seen["record"]["phone"], &seen["old"]), (&json!(6), &json!(["phone"]), &json!("7"), &json!({ "name": "A7", "phone": "0" })));
    let id = call.body["id"].as_str().unwrap().to_string();
    // Конец запуска обогнал ответ на вызов.
    crm.ended(&id, end(2, "failed", 10)).await;
    call.accept(2);
    crm.until("SELECT count(*) = 399 FROM crm.flow_delivery WHERE status = 'done'").await;
    let kept: (i64, i64, i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE run_id = 2 AND run_status = 'failed' AND call_id = $1::uuid), count(DISTINCT call_id),
                count(*) FILTER (WHERE payload <> '{}' OR payload_before IS NOT NULL) FROM crm.flow_delivery",
    )
    .bind(&id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(kept, (199, 2, 0));
    let row = &crm.rows(&flow).await[0];
    assert_eq!((&row["call_id"], &row["run_status"], &row["attempts"]), (&json!(id), &json!("failed"), &json!(1)));
    assert!(flowman.is_quiet());

    // Больше двухсот — несколько вызовов; создания и правки одной транзакции — разные, и пользователь у вызова один.
    crm.sql("DELETE FROM crm.flow_delivery").await;
    let made = "INSERT INTO crm.account (name, owner_id) SELECT 'B' || n, crm.system_user_id() FROM generate_series(1, 401) n;
                UPDATE crm.account SET phone = 'x' WHERE name = 'A1' OR name = 'A2'";
    crm.transaction("root", made).await;
    let mut sizes = Vec::new();
    let mut seen = Vec::new();
    for run in 3..7 {
        let call = flowman.next().await;
        sizes.push((call.body["event"].as_str().unwrap().to_string(), call.records().len()));
        seen.extend(call.records());
        call.accept(run);
    }
    sizes.sort();
    assert_eq!(sizes, [("changed".to_string(), 2), ("created".into(), 1), ("created".into(), 200), ("created".into(), 200)]);
    seen.sort();
    seen.dedup();
    assert_eq!(seen.len(), 403);
    crm.until("SELECT bool_and(status = 'done' AND attempts = 1) FROM crm.flow_delivery").await;
    assert!(flowman.is_quiet());
}

/// Прежние значения — какими они были до первой правки, которую подписка заметила.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn old_values_are_from_before_the_transaction(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let acme = crm.account("Acme").await;
    crm.phone(&acme, "1").await;
    crm.flow("account", Flowman::flow(json!({ "sent_fields": ["phone", "website"], "watched_fields": ["phone"] }))).await;
    let _worker = Worker::new(&crm, &db);
    let change = |set: &str| format!("UPDATE crm.account SET {set} WHERE id = '{acme}'");
    crm.transaction("dana", &[change("website = 'a.example'"), change("phone = '2'"), change("phone = '3', website = 'b.example'")].join(";")).await;
    let call = flowman.next().await;
    let record = &call.body["records"][0];
    assert_eq!((&record["old"], &record["record"]), (&json!({ "phone": "1", "website": "a.example" }), &json!({ "phone": "3", "website": "b.example" })));
    call.accept(1);
    crm.status(&acme, "done").await;
    // Побывала в корзине и вернулась — прежние те же.
    crm.transaction("dana", &[change("is_deleted = true"), change("is_deleted = false"), change("phone = '4'")].join(";")).await;
    let call = flowman.next().await;
    assert_eq!((call.about().1.as_str(), &call.body["records"][0]["old"]["phone"]), ("changed", &json!("3")));
    call.accept(2);
}

/// Запись, у которой впереди недоставленное событие, в вызов не входит: остальных она не держит и уходит потом своим.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_record_with_an_earlier_event_misses_the_call(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.flow("account", Flowman::flow(json!({}))).await;
    let ids = crm.batch((0..3).map(|n| json!({ "name": format!("A{n}") })).collect()).await;
    crm.sql("DELETE FROM crm.flow_delivery").await;
    let _worker = Worker::new(&crm, &db);
    crm.phone(&ids[1], "early").await;
    let early = flowman.next().await;
    crm.batch(ids.iter().map(|id| json!({ "id": id, "phone": "late" })).collect()).await;
    let call = flowman.next().await;
    assert_eq!(call.records(), [ids[0].clone(), ids[2].clone()]);
    let indexes: Vec<&Value> = call.body["records"].as_array().unwrap().iter().map(|record| &record["index"]).collect();
    assert_eq!(indexes, [&json!(0), &json!(1)], "the place in this call");
    // Ранняя ждёт повтора — поздняя всё ещё за ней.
    early.refuse(Refused::Internal);
    call.accept(1);
    let early = flowman.next().await;
    assert_eq!(early.body["records"][0]["record"]["phone"], "early");
    assert!(flowman.is_quiet());
    early.accept(2);
    let late = flowman.next().await;
    assert_eq!((late.about(), &late.body["records"][0]["record"]["phone"]), ((ids[1].clone(), "changed".into()), &json!("late")));
    late.accept(3);
    crm.until("SELECT count(*) = 4 AND bool_and(status = 'done') FROM crm.flow_delivery").await;
}

/// Повтор — тот же номер и те же записи. Retry одной строки возвращает весь вызов, но без окончательно удалённой записи.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_call_is_repeated_whole(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let flow = crm.flow("account", Flowman::flow(json!({}))).await;
    let _worker = Worker::new(&crm, &db);
    let ids = crm.batch((0..3).map(|n| json!({ "name": format!("A{n}") })).collect()).await;
    let first = flowman.next().await;
    let (id, body) = (first.body["id"].clone(), first.body.clone());
    crm.phone(&ids[0], "1").await;
    first.refuse(Refused::Internal);
    crm.until("SELECT count(*) = 4 FROM crm.flow_delivery WHERE status = 'pending'").await;

    // Одну строку держит чужая транзакция: без неё вызов не уйдёт, а прочие её не ждут.
    let mut held = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crm.flow_delivery WHERE record_id = $1 AND event = 'created' FOR UPDATE").bind(&ids[2]).execute(&mut *held).await.unwrap();
    crm.sql(&format!("UPDATE crm.flow_delivery SET next_try_at = now() WHERE record_id <> '{}'", ids[2])).await;
    crm.sql("SELECT pg_notify('crm_flows', '')").await;
    let other = crm.account("Other").await;
    let call = flowman.next().await;
    assert_eq!(call.about().0, other);
    call.accept(1);
    crm.status(&other, "done").await;
    assert!(flowman.is_quiet(), "a part of a call is not sent");
    held.rollback().await.unwrap();
    crm.hurry("next_try_at = now()").await;
    let again = flowman.next().await;
    assert_eq!(again.body, body, "the same records under the same number");
    again.refuse(Refused::Unknown);
    // Следующее событие записи неудача не держит.
    let next = flowman.next().await;
    assert_eq!(next.about(), (ids[0].clone(), "changed".into()));
    next.accept(2);
    crm.until("SELECT count(*) = 3 FROM crm.flow_delivery WHERE status = 'failed' AND error LIKE '%does not exist%' AND attempts = 2").await;

    crm.ok("dana", "DELETE", &format!("records/account/{}", ids[1]), None).await;
    let binned = flowman.next().await;
    assert_eq!(binned.about().1, "deleted");
    binned.accept(3);
    crm.until("SELECT count(*) = 3 FROM crm.flow_delivery WHERE status = 'done'").await;
    crm.transaction("root", &format!("SELECT crm.purge_record('{}')", ids[1])).await;
    let failed = crm.ok("root", "GET", &format!("{flow}/deliveries?status=failed"), None).await["rows"].clone();
    assert_eq!((failed.as_array().unwrap().len(), &failed[0]["call_id"], &failed[1]["call_id"]), (2, &id, &id));
    crm.ok("root", "POST", &format!("{flow}/deliveries/{}/retry", failed[0]["id"].as_str().unwrap()), None).await;
    let call = flowman.next().await;
    assert_eq!((&call.body["id"], call.records()), (&id, vec![ids[0].clone(), ids[2].clone()]));
    call.accept(4);
    crm.until("SELECT bool_and(status = 'done') FROM crm.flow_delivery").await;
    assert!(flowman.is_quiet());
}

/// Одна занятая строка не отбирает аренду у вызова: он ещё идёт, и второй раз его не шлют.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_call_keeps_its_lease_while_a_row_is_busy(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.flow("account", Flowman::flow(json!({}))).await;
    let _worker = Worker::with(&crm, &db, Duration::from_secs(3));
    let ids = crm.batch((0..2).map(|n| json!({ "name": format!("A{n}") })).collect()).await;
    let call = flowman.next().await;
    let mut held = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crm.flow_delivery WHERE record_id = $1 FOR UPDATE").bind(&ids[1]).execute(&mut *held).await.unwrap();
    crm.until(&format!("SELECT leased_until < now() FROM crm.flow_delivery WHERE record_id = '{}'", ids[1])).await;
    held.rollback().await.unwrap();
    crm.sql("SELECT pg_notify('crm_flows', '')").await;
    // Работник посмотрел в очередь: новую запись он отправил.
    let next = crm.account("Next").await;
    let other = flowman.next().await;
    assert_eq!(other.about().0, next, "the call is not sent twice");
    other.accept(1);
    call.accept(2);
    crm.until("SELECT count(*) = 3 AND bool_and(status = 'done' AND attempts = 1) FROM crm.flow_delivery").await;
}

/// Вызов — до четырёх мегабайт; запись больше этого идёт одна.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_large_transaction_is_several_calls(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "story", "type": "textarea", "label": "Story" }))).await;
    crm.flow("account", Flowman::flow(json!({ "sent_fields": ["name", "story"] }))).await;
    let made = "INSERT INTO crm.account (name, story, owner_id)
                SELECT 'A' || n, repeat('x', size), crm.system_user_id() FROM unnest(ARRAY[1500000, 1500000, 1500000, 5000000, 10, 10]) WITH ORDINALITY s (size, n) ORDER BY n";
    crm.transaction("root", made).await;
    let _worker = Worker::new(&crm, &db);
    let mut calls = Vec::new();
    for run in 0..4 {
        let call = flowman.next().await;
        let names: Vec<String> = call.body["records"].as_array().unwrap().iter().map(|r| r["record"]["name"].as_str().unwrap().to_string()).collect();
        assert!(names.len() == 1 || call.text.len() <= (4 << 20) + 1000, "{names:?}: {}", call.text.len());
        calls.push(names.join(" "));
        call.accept(run);
    }
    calls.sort();
    assert_eq!(calls, ["A1 A2", "A3", "A4", "A5 A6"]);
}

/// Флоу до сохранения: сохранение ждёт, пока тест ответит за Flowman.
impl Crm {
    /// Флоу до создания и правки клиента, с этими отличиями.
    async fn before(&self, changes: Value) -> String {
        let mut flow = Flowman::flow(json!({ "kind": "before", "events": ["created", "changed"], "label": "Check" }));
        flow.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
        self.flow("account", flow).await
    }

    /// Начинает запрос от имени dana.
    fn start(&self, method: &str, path: &str, body: Option<Value>) -> tokio::task::JoinHandle<(StatusCode, Value)> {
        tokio::spawn(self.request(("cookie", &self.cookies["dana"]), method, path, body))
    }

    fn start_batch(&self, records: Vec<Value>, all_or_none: bool) -> tokio::task::JoinHandle<(StatusCode, Value)> {
        self.start("POST", "records/account/batch", Some(json!({ "all_or_none": all_or_none, "records": records })))
    }

    async fn count(&self, condition: &str) -> i64 {
        sqlx::query_scalar(AssertSqlSafe(format!("SELECT count(*) FROM crm.account WHERE {condition}"))).fetch_one(&self.db).await.unwrap()
    }
}

/// Код, поле и текст отказа.
fn problem(answer: &Value) -> (&str, Option<&str>, &str) {
    let error = &answer["error"];
    (error["code"].as_str().unwrap_or_else(|| panic!("not a refusal: {answer}")), error["field"].as_str(), error["message"].as_str().unwrap())
}

/// Пачка из двухсот — один вызов до сохранения и один после; отказ одной записи остальным не мешает.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_flow_decides_on_the_whole_batch_before_it_is_saved(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.before(json!({})).await;
    crm.flow("account", Flowman::flow(json!({ "flow_id": 8 }))).await;
    let _worker = Worker::new(&crm, &db);

    let saving = crm.start_batch((0..200).map(|n| json!({ "name": format!("A{n}") })).collect(), false);
    let call = flowman.next().await;
    assert_eq!((call.flow, call.cause.author.as_ref()), (7, Some(&crm.ids["dana"])));
    let mut told = call.body.clone();
    let records = told.as_object_mut().unwrap().remove("records").unwrap();
    let at = told["at"].as_str().unwrap().to_string();
    assert!(at.ends_with('Z') && at.len() == 27, "{at}");
    assert_eq!(told, json!({ "object": "account", "event": "created", "moment": "before", "user_id": crm.ids["dana"], "at": at }));
    assert_eq!(records.as_array().unwrap().len(), 200);
    assert_eq!(records[150], json!({ "index": 150, "record_id": null, "changed": [], "record": { "name": "A150", "phone": null }, "old": null }));
    assert_eq!(crm.count("true").await, 0, "nothing is saved yet");
    call.decide(json!([
        { "index": 5, "set": { "phone": "+5", "name": "Five" } },
        { "index": 7, "reject": "Discount is over the limit" },
        { "index": 9, "set": { "phone": "+9" }, "reject": [{ "message": "Too short", "field": "name" }, { "message": "And no phone", "field": null }] },
        { "index": 11, "reject": { "message": "Bad", "field": "no_such_field" } }]));
    let (status, answer) = saving.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{answer}");
    let results = answer["results"].as_array().unwrap();
    let refused: Vec<usize> = (0..200).filter(|&i| results[i]["error"].is_object()).collect();
    assert_eq!(refused, [7, 9, 11]);
    assert_eq!(problem(&results[7]), ("trigger_rejected", None, "Discount is over the limit"));
    assert_eq!(problem(&results[9]), ("trigger_rejected", Some("name"), "Too short; And no phone"));
    assert_eq!(results[9]["error"]["errors"], json!([{ "message": "Too short", "field": "name" }, { "message": "And no phone", "field": null }]));
    assert_eq!(problem(&results[11]), ("trigger_rejected", None, "Bad"));
    assert_eq!((crm.count("true").await, crm.count("name = 'Five' AND phone = '+5'").await, crm.count("phone IS NOT NULL").await), (197, 1, 1));
    let after = flowman.next().await;
    assert_eq!((after.flow, after.records().len()), (8, 197));
    assert_eq!(after.body["records"][5]["record"], json!({ "name": "Five", "phone": "+5" }));
    after.accept(1);

    let ids: Vec<&str> = results.iter().filter_map(|result| result["id"].as_str()).collect();
    let saving = crm.start_batch(ids.iter().map(|id| json!({ "id": id, "phone": "1" })).collect(), true);
    let call = flowman.next().await;
    let record = &call.body["records"][5];
    assert_eq!((&call.body["event"], call.records().len()), (&json!("changed"), 197));
    let expected = json!({ "index": 5, "record_id": ids[5], "changed": ["phone"], "record": { "name": "Five", "phone": "1" }, "old": { "name": "Five", "phone": "+5" } });
    assert_eq!(record, &expected);
    call.output("{}");
    let (status, answer) = saving.await.unwrap();
    assert!(status.is_success() && answer["results"].as_array().unwrap().iter().all(|r| r["error"].is_null()), "{answer}");
    let after = flowman.next().await;
    assert_eq!((after.flow, after.records().len()), (8, 197));
    after.accept(2);

    // «Всё или ничего»: отказ одной — отказ всем.
    let saving = crm.start_batch(vec![json!({ "name": "B0" }), json!({ "name": "B1" })], true);
    flowman.next().await.decide(json!([{ "index": 1, "reject": "No" }]));
    let (_, answer) = saving.await.unwrap();
    assert_eq!((problem(&answer["results"][0]).0, problem(&answer["results"][1]).2), ("rolled_back", "No"));
    assert_eq!(crm.count("name LIKE 'B%'").await, 0);
    assert!(flowman.is_quiet());
}

/// Запись, которую правило проверки и так отклонит, флоу не запускает; то, что поставил флоу, правила проверяют после записи.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn rules_go_before_the_flow_and_after_it(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.before(json!({})).await;
    let rule = json!({ "label": "No spam", "description": "Why", "message": "Not this phone", "error_field": "phone",
                       "condition": { "conditions": [{ "field": "phone", "op": "eq", "value": "666" }] } });
    crm.ok("root", "POST", "objects/account/rules", Some(rule)).await;

    let (_, answer) = crm.start("POST", "records/account", Some(json!({ "name": "A", "phone": "666" }))).await.unwrap();
    assert_eq!(problem(&answer), ("validation_failed", Some("phone"), "Not this phone"));
    assert!(flowman.is_quiet());

    let records = vec![json!({ "name": "B", "phone": "666" }), json!({ "name": "C" }), json!({ "name": "D" })];
    let saving = crm.start_batch(records, false);
    let call = flowman.next().await;
    let names: Vec<&Value> = call.body["records"].as_array().unwrap().iter().map(|record| &record["record"]["name"]).collect();
    assert_eq!(names, ["C", "D"]);
    call.decide(json!([{ "index": 0, "set": { "phone": "666" } }, { "index": 1, "set": { "phone": "1" } }]));
    let (_, answer) = saving.await.unwrap();
    assert_eq!((problem(&answer["results"][0]).0, problem(&answer["results"][1]).2), ("validation_failed", "Not this phone"));
    assert_eq!((crm.count("true").await, crm.count("name = 'D' AND phone = '1'").await), (1, 1));
    assert!(flowman.is_quiet());
}

/// Флоу идут по названию, раньше триггеров, и каждый видит поля от прежнего.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn flows_go_before_triggers_and_see_each_other(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.before(json!({ "label": "b", "flow_id": 2, "sent_fields": ["phone", "website"] })).await;
    crm.before(json!({ "label": "A", "flow_id": 1 })).await;
    crm.before(json!({ "label": "c", "flow_id": 3, "is_active": false })).await;
    crm.before(json!({ "label": "d", "flow_id": 4, "ignored_user_id": crm.ids["dana"] })).await;
    let script = json!({ "label": "Join", "timing": "before", "events": ["insert", "update"], "source": "record.website = record.phone + '/' + record.website;" });
    crm.ok("root", "POST", "objects/account/triggers", Some(script)).await;

    let saving = crm.start("POST", "records/account", Some(json!({ "name": "Acme" })));
    let call = flowman.next().await;
    assert_eq!(call.flow, 1);
    call.decide(json!([{ "index": 0, "set": { "phone": 12 } }]));
    let call = flowman.next().await;
    assert_eq!((call.flow, &call.body["records"][0]["record"]), (2, &json!({ "phone": "12", "website": null })));
    call.decide(json!([{ "index": 0, "set": { "website": "w" } }]));
    let (status, saved) = saving.await.unwrap();
    assert_eq!((status, &saved["phone"], &saved["website"]), (StatusCode::CREATED, &json!("12"), &json!("12/w")));
    let acme = saved["id"].as_str().unwrap().to_string();

    // Отклонил первый — остальных не зовут.
    let saving = crm.start("PATCH", &format!("records/account/{acme}"), Some(json!({ "phone": "13" })));
    let call = flowman.next().await;
    assert_eq!(call.records(), [acme.as_str()]);
    call.decide(json!([{ "index": 0, "reject": { "message": "Closed", "field": "phone" } }]));
    let (status, answer) = saving.await.unwrap();
    assert_eq!((status, problem(&answer)), (StatusCode::BAD_REQUEST, ("trigger_rejected", Some("phone"), "Closed")));
    assert!(flowman.is_quiet());

    // Проверка черновика триггера флоу не вызывает, а запись из самого триггера — вызывает.
    let draft = json!({ "timing": "before", "event": "update", "source": "record.website = 'draft';", "record_id": acme, "values": { "phone": "5" } });
    let tested = crm.ok("root", "POST", "objects/account/triggers/test", Some(draft)).await;
    assert_eq!((&tested["error"], flowman.is_quiet()), (&Value::Null, true), "{tested}");
    let nested = json!({ "label": "Nested", "timing": "after", "events": ["insert"], "source": "db.insert('account', { name: 'From ' + record.name });" });
    crm.ok("root", "POST", "objects/contact/triggers", Some(nested)).await;
    let saving = crm.start("POST", "records/contact", Some(json!({ "last_name": "Ann", "account_id": acme })));
    let call = flowman.next().await;
    assert_eq!(call.body["records"][0]["record"]["name"], "From Ann");
    call.decide(json!([{ "index": 0, "reject": "Not from here" }]));
    let (_, answer) = saving.await.unwrap();
    assert!(problem(&answer).2.contains("Not from here"), "{answer}");
}

/// Следят за сохраняемыми значениями: не изменилось ничего из названного — вызова нет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_before_flow_is_called_for_what_it_watches(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let ids = crm.batch((0..3).map(|n| json!({ "name": format!("A{n}"), "phone": "1" })).collect()).await;
    let flow = crm.before(json!({ "events": ["changed"], "watched_fields": ["phone"] })).await;
    let change = |values: [Value; 3]| crm.start_batch(ids.iter().zip(values).map(|(id, mut value)| { value["id"] = json!(id); value }).collect(), true);
    let saving = change([json!({ "phone": "1", "website": "x" }), json!({ "phone": "2", "website": "x" }), json!({ "website": "x" })]);
    let call = flowman.next().await;
    assert_eq!((call.records(), &call.body["records"][0]["index"], &call.body["records"][0]["changed"]), (vec![ids[1].clone()], &json!(0), &json!(["phone"])));
    call.decide(json!([{ "index": 0, "set": { "phone": "3" } }]));
    assert!(saving.await.unwrap().0.is_success());
    assert_eq!(crm.count("phone = '3' AND name = 'A1'").await, 1, "the place in the call, not in the batch");
    assert_eq!(crm.count("website = 'x'").await, 3);
    for body in [json!({ "website": "y" }), json!({ "phone": "1" })] {
        crm.ok("dana", "PATCH", &format!("records/account/{}", ids[0]), Some(body)).await;
    }
    crm.account("New").await;
    crm.ok("dana", "DELETE", &format!("records/account/{}", ids[0]), None).await;
    crm.ok("root", "POST", &format!("records/account/{}/undelete", ids[0]), None).await;

    // Поля не названы — любое изменение; ничего не изменилось — вызова нет.
    crm.ok("root", "PUT", &flow, Some(Flowman::flow(json!({ "kind": "before", "events": ["changed"] })))).await;
    crm.ok("dana", "PATCH", &format!("records/account/{}", ids[0]), Some(json!({ "phone": "1", "website": "y" }))).await;
    assert!(flowman.is_quiet());
    let saving = crm.start("PATCH", &format!("records/account/{}", ids[0]), Some(json!({ "phone": "1", "website": "z" })));
    let call = flowman.next().await;
    assert_eq!(call.body["records"][0]["changed"], json!(["website"]));
    call.output("null");
    assert!(saving.await.unwrap().0.is_success());
}

/// Удаление: флоу его только отклоняет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_flow_can_forbid_a_deletion(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let ids = crm.batch((0..3).map(|n| json!({ "name": format!("A{n}") })).collect()).await;
    let flow = crm.before(json!({ "events": ["deleted"] })).await;
    let remove = || crm.start("POST", "records/account/batch-delete", Some(json!({ "all_or_none": false, "ids": ids })));
    let deleting = remove();
    let call = flowman.next().await;
    let record = &call.body["records"][2];
    assert_eq!((&call.body["event"], call.records()), (&json!("deleted"), ids.clone()));
    assert_eq!((&record["changed"], &record["old"], &record["record"]["name"]), (&json!([]), &Value::Null, &json!("A2")));
    call.decide(json!([{ "index": 0, "reject": "Keep it" }, { "index": 1, "set": { "phone": "1" } }]));
    let (_, answer) = deleting.await.unwrap();
    assert_eq!(problem(&answer["results"][0]).2, "Keep it");
    assert_eq!(problem(&answer["results"][1]), ("trigger_failed", None, "flow \"Check\" tried to change a record that is being deleted"));
    assert_eq!(crm.count("is_deleted").await, 1);
    // Необязательный флоу ошибся — удаляют без него, а отказ его в силе.
    crm.ok("root", "PUT", &flow, Some(Flowman::flow(json!({ "kind": "before", "events": ["deleted"], "on_failure": "skip" })))).await;
    let deleting = crm.start("POST", "records/account/batch-delete", Some(json!({ "all_or_none": false, "ids": ids[..2] })));
    flowman.next().await.decide(json!([{ "index": 0, "reject": "Keep it" }, { "index": 1, "set": { "phone": "1" } }]));
    let (_, answer) = deleting.await.unwrap();
    assert_eq!(problem(&answer["results"][0]).2, "Keep it");
    assert_eq!(crm.count("is_deleted").await, 2, "{answer}");
}

/// Флоу упал, отказал или ответил не то: `refuse` не сохраняет и говорит почему, `skip` сохраняет без флоу.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_failed_flow_refuses_or_is_skipped(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let flow = crm.before(json!({ "label": "Check it" })).await;
    let change = |change: Value| json!({ "changes": [change] }).to_string();
    let set = |set: Value| change(json!({ "index": 0, "set": set }));
    let nobody = "001000000000999AAA";
    let unclear = "gave an unclear answer: it must return a list of changes or nothing";
    let wrong_field = "set a field that does not exist or cannot be changed";
    let failures: Vec<(Result<String, Refused>, &str)> = vec![
        (Err(Refused::Failed(1)), "failed"),
        (Err(Refused::Internal), "failed"),
        (Err(Refused::Busy), "did not finish: Flowman is busy or not available"),
        (Err(Refused::Denied), "did not run: Flowman refused the call"),
        (Err(Refused::Unknown), "did not run: Flowman refused the call"),
        (Err(Refused::Unfit("too long")), "did not run: Flowman refused the call"),
        (Err(Refused::Suspended(1)), "stopped to wait: a flow before a save must finish at once"),
        (Ok("<html>".into()), unclear),
        (Ok("true".into()), unclear),
        (Ok(r#"{"result":"ok"}"#.into()), unclear),
        (Ok(change(json!({ "index": 0 }))), unclear),
        (Ok(change(json!({ "index": 1, "set": {} }))), "gave an answer for a record it did not get, or two answers for one record"),
        (Ok(set(json!({ "no_such": 1 }))), wrong_field),
        (Ok(set(json!({ "created_date": "2026-01-01" }))), wrong_field),
    ];
    for on_failure in ["refuse", "skip"] {
        let body = json!({ "kind": "before", "label": "Check it", "events": ["created"], "on_failure": on_failure });
        assert_eq!(crm.ok("root", "PUT", &flow, Some(Flowman::flow(body))).await["on_failure"], on_failure);
        for (n, (reply, text)) in failures.iter().enumerate() {
            let name = format!("{on_failure} {n}");
            let saving = crm.start("POST", "records/account", Some(json!({ "name": name })));
            let call = flowman.next().await;
            match reply {
                Ok(output) => call.output(output.clone()),
                Err(refused) => call.refuse(*refused),
            }
            let (status, answer) = saving.await.unwrap();
            if on_failure == "skip" {
                assert_eq!(status, StatusCode::CREATED, "{reply:?}: {answer}");
            } else {
                let expected = format!("flow \"Check it\" {text}");
                // Что пройдёт само, отличают по коду.
                let code = if text.ends_with("not available") { "flow_unavailable" } else { "trigger_failed" };
                assert_eq!((status, problem(&answer)), (StatusCode::BAD_REQUEST, (code, None, expected.as_str())), "{reply:?}");
            }
            assert_eq!(crm.count(&format!("name = '{name}'")).await, i64::from(on_failure == "skip"), "{reply:?}");
        }
        // Значения, которые поле не примет, и ссылка в никуда: как у триггера.
        for (set, field) in [(json!({ "phone": ["1"] }), "phone"), (json!({ "parent_id": nobody }), "parent_id")] {
            let saving = crm.start("POST", "records/account", Some(json!({ "name": "Bad value", "website": "own" })));
            flowman.next().await.decide(json!([{ "index": 0, "set": set }]));
            let (status, answer) = saving.await.unwrap();
            if on_failure == "skip" {
                assert_eq!((status, &answer["phone"], &answer["website"]), (StatusCode::CREATED, &Value::Null, &json!("own")), "{answer}");
            } else {
                let (_, named, text) = problem(&answer);
                assert!(named == Some(field) && text.starts_with("flow \"Check it\": "), "{answer}");
            }
        }
        // Отказ самого флоу действует всегда.
        let saving = crm.start("POST", "records/account", Some(json!({ "name": "No" })));
        flowman.next().await.decide(json!([{ "index": 0, "reject": "No" }]));
        assert_eq!(problem(&saving.await.unwrap().1), ("trigger_rejected", None, "No"));
    }
    // Флоу на этом сервере не работают.
    crm.flows.started(None);
    crm.account("Without Flowman").await;
    crm.ok("root", "PUT", &flow, Some(Flowman::flow(json!({ "kind": "before", "events": ["created"], "label": "Check it" })))).await;
    let (_, answer) = crm.call("dana", "POST", "records/account", Some(json!({ "name": "x" }))).await;
    assert_eq!(problem(&answer).2, "flow \"Check it\" did not finish: Flowman is busy or not available");
}

/// Флоу молчит: `refuse` отказывает, `skip` сохраняет, пока срок пачки не вышел; Flowman узнаёт, что его не ждут.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_silent_flow_is_not_awaited_for_long(db: PgPool) {
    let crm = Crm::hurried(&db, Duration::from_secs(4)).await;
    let mut flowman = Flowman::of(&crm);
    let flow = crm.before(json!({})).await;
    let started = Instant::now();
    let saving = crm.start("POST", "records/account", Some(json!({ "name": "Acme" })));
    let mut late = flowman.next().await;
    let (status, answer) = saving.await.unwrap();
    assert_eq!((status, problem(&answer).2), (StatusCode::BAD_REQUEST, "flow \"Check\" did not answer in time"));
    assert!(started.elapsed() >= Duration::from_secs(2), "half of the time of the batch");
    soon("the flow sees that nobody waits", late.answer.closed()).await;
    late.decide(json!([]));

    let optional = json!({ "kind": "before", "events": ["created"], "on_failure": "skip" });
    crm.ok("root", "PUT", &flow, Some(Flowman::flow(optional.clone()))).await;
    let saving = crm.start("POST", "records/account", Some(json!({ "name": "Late" })));
    let late = flowman.next().await;
    let (status, saved) = saving.await.unwrap();
    assert_eq!((status, &saved["phone"]), (StatusCode::CREATED, &Value::Null), "{saved}");
    late.decide(json!([{ "index": 0, "set": { "phone": "late" } }]));
    assert_eq!(crm.count("name = 'Late' AND phone IS NULL").await, 1);

    // Второй молчащий съедает остаток срока: времени на саму запись не осталось.
    crm.before(json!({ "label": "Second", "on_failure": "skip" })).await;
    let saving = crm.start_batch(vec![json!({ "name": "B0" }), json!({ "name": "B1" })], false);
    let _held = (flowman.next().await, flowman.next().await);
    let (_, answer) = saving.await.unwrap();
    for n in 0..2 {
        let (code, _, text) = problem(&answer["results"][n]);
        assert!(code == "flow_unavailable" && text.ends_with("did not answer in time"), "{answer}");
    }
    assert_eq!(crm.count("name LIKE 'B%'").await, 0);
}

/// Флоу ждут самое большее четыре пачки: пятая не занимает соединение с базой, а получает отказ.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_fifth_batch_does_not_wait_for_flows(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.before(json!({ "on_failure": "skip" })).await;
    let mut saving = Vec::new();
    let mut calls = Vec::new();
    for n in 0..4 {
        saving.push(crm.start("POST", "records/account", Some(json!({ "name": format!("A{n}") }))));
        calls.push(flowman.next().await);
    }
    let (status, answer) = crm.call("dana", "POST", "records/account", Some(json!({ "name": "Fifth" }))).await;
    assert_eq!((status, problem(&answer).0), (StatusCode::SERVICE_UNAVAILABLE, "flows_busy"));
    // И когда клиента сохраняет скрипт: тот же отказ всему запросу, даже если скрипт его перехватил.
    let path = "objects/contact/triggers";
    let insert = "db.insert('account', { name: 'From ' + record.last_name });";
    let nested = |source: String| json!({ "label": "Nested", "timing": "after", "events": ["insert"], "source": source });
    let script = crm.ok("root", "POST", path, Some(nested(insert.to_string()))).await["id"].as_str().unwrap().to_string();
    for source in [insert.to_string(), format!("try {{ {insert} }} catch (e) {{}}")] {
        crm.ok("root", "PUT", &format!("{path}/{script}"), Some(nested(source))).await;
        let (status, answer) = crm.call("dana", "POST", "records/contact", Some(json!({ "last_name": "Ann" }))).await;
        assert_eq!((status, problem(&answer).0), (StatusCode::SERVICE_UNAVAILABLE, "flows_busy"), "{answer}");
    }
    let contacts: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.contact").fetch_one(&db).await.unwrap();
    assert_eq!(contacts, 0);
    assert!(flowman.is_quiet());
    // Место освободилось, пока ждали, — сохранение идёт дальше.
    let fifth = crm.start("POST", "records/account", Some(json!({ "name": "Fifth" })));
    calls.remove(0).decide(json!([]));
    calls.push(flowman.next().await);
    for call in calls {
        call.decide(json!([]));
    }
    saving.push(fifth);
    for saving in saving {
        assert_eq!(saving.await.unwrap().0, StatusCode::CREATED);
    }
    assert_eq!(crm.count("true").await, 5);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_flow_before_a_save_is_set_up(db: PgPool) {
    let crm = Crm::new(&db).await;
    let standard = crm.role("Standard User").await;
    let before = |changes: Value| {
        let mut flow = Flowman::flow(json!({ "kind": "before", "events": ["created"] }));
        flow.as_object_mut().unwrap().extend(changes.as_object().unwrap().clone());
        flow
    };
    for (body, field) in [
        (before(json!({ "events": ["created", "restored"] })), "events"),
        (before(json!({ "events": [] })), "events"),
        (before(json!({ "roles": [standard] })), "roles"),
        (Flowman::flow(json!({ "on_failure": "skip" })), "on_failure"),
        (Flowman::button(&[&standard], json!({ "on_failure": "refuse" })), "on_failure"),
    ] {
        assert_eq!(crm.refused("POST", "objects/account/flows", Some(body.clone())).await, (400, "validation_failed".into(), json!(field)), "{body}");
    }
    assert_eq!(crm.refused("POST", "objects/account/flows", Some(before(json!({ "on_failure": "ignore" })))).await.0, 422);
    let made = crm.ok("root", "POST", "objects/account/flows", Some(before(json!({})))).await;
    assert_eq!((&made["kind"], &made["on_failure"]), (&json!("before"), &json!("refuse")));
    // Доставок у него нет, и триггер базы ему не нужен.
    let triggers: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_trigger WHERE tgname = '_a_flow_event'").fetch_one(&db).await.unwrap();
    assert_eq!(triggers, 0);
    let path = format!("objects/account/flows/{}", made["id"].as_str().unwrap());
    let events = crm.ok("root", "PUT", &path, Some(Flowman::flow(json!({})))).await;
    assert_eq!((&events["kind"], &events["on_failure"]), (&json!("events"), &Value::Null));
}

/// Условие «поле равно значению».
fn only(field: &str, op: &str, value: Value) -> Value {
    json!({ "conditions": [{ "field": field, "op": op, "value": value }] })
}

/// Условие у событий — по значениям конца транзакции, даже если самих полей флоу не получает; неподходящие не остаются нигде.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_condition_picks_the_records_of_an_event(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let flow = |condition: Value| Flowman::flow(json!({ "sent_fields": ["name"], "condition": condition }));
    let path = crm.flow("account", flow(only("phone", "eq", json!("1")))).await;
    assert_eq!(crm.ok("root", "GET", "objects/account/flows", None).await["flows"][0]["condition"], only("phone", "eq", json!("1")));
    let _worker = Worker::new(&crm, &db);

    // Подходит каждая трёхсотая: одна транзакция — один вызов, а не пять.
    let made = "INSERT INTO crm.account (name, phone, website, owner_id)
                SELECT 'A' || n, CASE WHEN n % 300 = 7 THEN '1' ELSE '2' END, 'secret site', crm.system_user_id() FROM generate_series(1, 1000) n";
    crm.transaction("dana", made).await;
    let call = flowman.next().await;
    let names: Vec<&Value> = call.body["records"].as_array().unwrap().iter().map(|record| &record["record"]["name"]).collect();
    assert_eq!(names, ["A7", "A307", "A607", "A907"]);
    assert!(!call.text.contains("secret site") && !call.text.contains("phone"), "{}", call.text);
    let acme = call.records()[0].clone();
    call.accept(1);
    crm.until("SELECT count(*) = 4 AND bool_and(status = 'done' AND unchecked IS NULL) FROM crm.flow_delivery").await;

    let change = |phone: &str| format!("UPDATE crm.account SET phone = '{phone}' WHERE id = '{acme}'");
    crm.transaction("dana", &[change("1"), change("3")].join(";")).await;
    crm.until("SELECT count(*) = 4 FROM crm.flow_delivery").await;
    crm.transaction("dana", &[change("4"), change("1")].join(";")).await;
    let call = flowman.next().await;
    assert_eq!((call.about(), &call.body["records"][0]["old"]), ((acme.clone(), "changed".into()), &json!({ "name": "A7" })));
    call.accept(2);

    // О прошлом: `changed` — с начала транзакции; у новой записи прошлого нет.
    let set = async |condition: Value| crm.ok("root", "PUT", &path, Some(flow(condition))).await;
    set(only("phone", "changed", Value::Null)).await;
    crm.account("Fresh").await;
    crm.ok("dana", "PATCH", &format!("records/account/{acme}"), Some(json!({ "website": "x" }))).await;
    crm.transaction("dana", &[change("5"), format!("UPDATE crm.account SET website = 'y' WHERE id = '{acme}'")].join(";")).await;
    let call = flowman.next().await;
    assert_eq!((call.about().0, &call.body["records"][0]["changed"]), (acme.clone(), &json!(["phone", "website"])));
    call.accept(3);
    set(only("$record", "new", Value::Null)).await;
    crm.phone(&acme, "6").await;
    let fresh = crm.account("Fresh").await;
    let call = flowman.next().await;
    assert_eq!(call.about(), (fresh, "created".into()));
    call.accept(4);

    // Обычное условие действует и при удалении; поле родителя — того же объекта и той же пачки — берётся из базы.
    set(only("parent_id.name", "eq", json!("A7"))).await;
    let child = crm.ok("dana", "POST", "records/account", Some(json!({ "name": "Child", "parent_id": acme }))).await["id"].as_str().unwrap().to_string();
    flowman.next().await.accept(5);
    crm.batch(vec![json!({ "id": child, "phone": "7" }), json!({ "id": acme, "phone": "7" })]).await;
    let call = flowman.next().await;
    assert_eq!(call.about(), (child.clone(), "changed".into()));
    call.accept(6);
    crm.ok("dana", "DELETE", &format!("records/account/{child}"), None).await;
    let call = flowman.next().await;
    assert_eq!(call.about(), (child, "deleted".into()));
    call.accept(7);

    // «Я» — тот, кто менял запись.
    set(only("owner_id", "me", Value::Null)).await;
    crm.ok("root", "PATCH", &format!("records/account/{acme}"), Some(json!({ "owner_id": crm.ids["dana"] }))).await;
    crm.phone(&acme, "8").await;
    let call = flowman.next().await;
    assert_eq!((&call.body["user_id"], call.about().0), (&json!(crm.ids["dana"]), acme));
    call.accept(8);
    crm.until("SELECT bool_and(status = 'done') FROM crm.flow_delivery").await;
    assert!(flowman.is_quiet());
}

/// Условие изменили или убрали, пока событие ждало; не проверить его — неудача, и Retry проверяет снова.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_condition_is_checked_when_the_event_is_sent(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let flow = |condition: Value| Flowman::flow(json!({ "condition": condition }));
    let path = crm.flow("account", flow(only("phone", "eq", json!("1")))).await;
    let acme = crm.account("Acme").await;
    crm.ok("root", "PUT", &path, Some(flow(Value::Null))).await;
    let worker = Worker::new(&crm, &db);
    let call = flowman.next().await;
    assert_eq!(call.about().0, acme, "there is no condition any more");
    call.accept(1);
    crm.status(&acme, "done").await;
    drop(worker);

    crm.ok("root", "PUT", &path, Some(flow(only("phone", "eq", json!("1"))))).await;
    let ids = crm.batch(vec![json!({ "name": "B", "phone": "1" }), json!({ "name": "C", "phone": "2" })]).await;
    crm.sql(r#"UPDATE crm.flow_subscription SET condition = '{"conditions": [{"field": "no_such", "op": "eq", "value": "x"}]}'"#).await;
    let _worker = Worker::new(&crm, &db);
    crm.until("SELECT count(*) = 2 FROM crm.flow_delivery WHERE status = 'failed'").await;
    let failed = crm.rows(&path).await[0].clone();
    assert_eq!((&failed["error"], &failed["attempts"], &failed["call_id"]), (&json!("the condition of the flow cannot be checked: correct it and retry"), &json!(0), &Value::Null));
    crm.ok("root", "PUT", &path, Some(flow(only("phone", "eq", json!("1"))))).await;
    crm.ok("root", "POST", &format!("{path}/deliveries/{}/retry", failed["id"].as_str().unwrap()), None).await;
    assert_eq!(crm.ok("root", "POST", &format!("{path}/retry-failed"), None).await["retried"], 1);
    let call = flowman.next().await;
    assert_eq!(call.records(), [ids[0].clone()]);
    call.accept(2);
    crm.until("SELECT count(*) = 2 AND bool_and(status = 'done') FROM crm.flow_delivery").await;

    // Записи больше нет: от неё не остаётся ничего.
    drop(_worker);
    crm.phone(&ids[0], "1").await;
    crm.sql(r#"UPDATE crm.flow_subscription SET condition = '{"conditions": [{"field": "no_such", "op": "eq", "value": "x"}]}'"#).await;
    crm.ok("dana", "DELETE", &format!("records/account/{}", ids[0]), None).await;
    crm.transaction("root", &format!("SELECT crm.purge_record('{}')", ids[0])).await;
    crm.until("SELECT bool_or(record_gone AND unchecked IS NOT NULL) FROM crm.flow_delivery").await;
    let _worker = Worker::new(&crm, &db);
    crm.until("SELECT count(*) > 0 AND bool_and(payload = '{}' AND payload_before IS NULL AND unchecked IS NULL)
                 FROM crm.flow_delivery WHERE record_gone AND status = 'failed'").await;
}

/// До сохранения условие — по значениям, которые вот-вот запишутся, вместе с тем, что поставил прежний флоу.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_condition_picks_the_records_before_a_save(db: PgPool) {
    let mut crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "due", "type": "date", "label": "Due" }))).await;
    crm.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "both", "type": "formula", "label": "Both", "formula": { "expression": "name & phone", "result": "text" } }))).await;
    crm.before(json!({ "label": "a", "flow_id": 1, "condition": only("phone", "empty", Value::Null) })).await;
    let second = crm.before(json!({ "label": "b", "flow_id": 2, "condition": only("both", "eq", json!("A1one")) })).await;
    let saving = crm.start_batch((0..3).map(|n| json!({ "name": format!("A{n}"), "phone": if n == 0 { Some("0") } else { None } })).collect(), true);
    let call = flowman.next().await;
    let names = |call: &Call| call.body["records"].as_array().unwrap().iter().map(|r| r["record"]["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
    assert_eq!((call.flow, names(&call)), (1, vec!["A1".into(), "A2".into()]));
    call.decide(json!([{ "index": 0, "set": { "phone": "one" } }]));
    let call = flowman.next().await;
    assert_eq!((call.flow, names(&call)), (2, vec!["A1".into()]));
    call.decide(json!([{ "index": 0, "set": { "phone": "two" } }]));
    let (status, answer) = saving.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!((crm.count("name = 'A1' AND phone = 'two'").await, crm.count("name = 'A2' AND phone IS NULL").await), (1, 1));
    let a1 = answer["results"][1]["id"].as_str().unwrap().to_string();

    // «Изменилось» и «сегодня» — как у правил проверки: день — в поясе того, кто сохраняет.
    let set = async |crm: &Crm, condition: Value, on_failure: &str| {
        let body = json!({ "kind": "before", "label": "b", "events": ["created", "changed", "deleted"], "flow_id": 2, "condition": condition, "on_failure": on_failure });
        crm.ok("root", "PUT", &second, Some(Flowman::flow(body))).await
    };
    set(&crm, json!({ "conditions": [{ "field": "website", "op": "changed" }, { "field": "due", "op": "eq", "value": "today" }] }), "refuse").await;
    let today: String = sqlx::query_scalar("SELECT (now() AT TIME ZONE 'Pacific/Kiritimati')::date::text").fetch_one(&db).await.unwrap();
    crm.transaction("dana", &format!("UPDATE crm.account SET due = '{today}' WHERE id = '{a1}'")).await;
    let patch = |crm: &Crm, body: Value| crm.start("PATCH", &format!("records/account/{a1}"), Some(body));
    crm.zone = "Pacific/Pago_Pago";
    assert!(patch(&crm, json!({ "website": "x" })).await.unwrap().0.is_success());
    crm.zone = "Pacific/Kiritimati";
    assert!(patch(&crm, json!({ "website": "x", "phone": "3" })).await.unwrap().0.is_success(), "the website is the same");
    let saving = patch(&crm, json!({ "website": "y" }));
    flowman.next().await.decide(json!([{ "index": 0, "reject": "Not today" }]));
    assert_eq!(problem(&saving.await.unwrap().1).2, "Not today");
    // Пояс, которого база не знает, — UTC: и в заголовке, и в теле импорта.
    crm.transaction("dana", &format!("UPDATE crm.account SET due = (now() AT TIME ZONE 'UTC')::date WHERE id = '{a1}'")).await;
    crm.zone = "Nowhere/City";
    let saving = patch(&crm, json!({ "website": "y" }));
    flowman.next().await.decide(json!([{ "index": 0, "reject": "Not in UTC" }]));
    assert_eq!(problem(&saving.await.unwrap().1).2, "Not in UTC");
    let rows = json!({ "mode": "upsert", "time_zone": "Nowhere/City", "rows": [{ "id": a1, "website": "w" }] });
    let saving = crm.start("POST", "records/account/import", Some(rows));
    flowman.next().await.decide(json!([{ "index": 0, "reject": "Not in UTC" }]));
    let (_, answer) = saving.await.unwrap();
    assert_eq!(problem(&answer["results"][0]).2, "Not in UTC", "{answer}");

    // Условие, которого не проверить, — сбой, как и у самого флоу.
    let broken = r#"UPDATE crm.flow_subscription SET condition = '{"conditions": [{"field": "no_such", "op": "eq", "value": "x"}]}' WHERE label = 'b'"#;
    crm.sql(broken).await;
    let (_, answer) = patch(&crm, json!({ "website": "z" })).await.unwrap();
    assert_eq!(problem(&answer), ("trigger_failed", None, "the condition of flow \"b\" cannot be checked"));
    crm.sql("UPDATE crm.flow_subscription SET on_failure = 'skip' WHERE label = 'b'").await;
    assert!(patch(&crm, json!({ "website": "z" })).await.unwrap().0.is_success());

    // Удаление — тоже по условию.
    set(&crm, only("website", "eq", json!("other")), "refuse").await;
    crm.ok("dana", "DELETE", &format!("records/account/{a1}"), None).await;
    assert!(flowman.is_quiet());
}

/// Условие проверяют при сохранении подписки, а то, что оно называет, не удалить.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_condition_is_set_up_like_a_rule(db: PgPool) {
    let crm = Crm::new(&db).await;
    for name in ["mood", "depth"] {
        crm.ok("root", "POST", "objects/account/fields", Some(json!({ "name": name, "type": "integer", "label": name }))).await;
    }
    let refused = async |body: Value| {
        let (_, answer) = crm.call("root", "POST", "objects/account/flows", Some(body)).await;
        let (code, field, _) = problem(&answer);
        (code.to_string(), field.map(str::to_string))
    };
    for (condition, code, field) in [
        (json!({}), "invalid_filter", "condition"),
        (json!([]), "invalid_filter", "condition"),
        (json!({ "conditions": [] }), "validation_failed", "condition"),
        (json!({ "conditions": [], "logic": null }), "invalid_filter", "condition"),
        (only("no_such", "eq", json!("1")), "unknown_field", "no_such"),
        (only("parent_id.no_such", "eq", json!("1")), "unknown_field", "parent_id.no_such"),
        (only("mood", "eq", json!("many")), "invalid_filter", "mood"),
        (only("mood", "contains", json!("1")), "invalid_filter", "mood"),
        (only("$record", "needs_approval", Value::Null), "invalid_filter", "condition"),
        (only("$record", "invoiced", Value::Null), "invalid_filter", "condition"),
    ] {
        assert_eq!(refused(Flowman::flow(json!({ "condition": condition }))).await, (code.into(), Some(field.into())), "{condition}");
    }
    let standard = crm.role("Standard User").await;
    let button = Flowman::button(&[&standard], json!({ "condition": only("mood", "eq", json!(1)) }));
    assert_eq!(refused(button).await, ("validation_failed".into(), Some("condition".into())));

    let condition = json!({ "conditions": [{ "field": "mood", "op": "gt", "value": 1 }, { "field": "parent_id.depth", "op": "empty" }], "expression": "1 OR 2" });
    let flow = crm.flow("account", Flowman::flow(json!({ "label": "Moody", "condition": condition }))).await;
    for name in ["mood", "depth"] {
        let usage = crm.ok("root", "GET", &format!("objects/account/fields/{name}/usage"), None).await;
        assert!(usage.to_string().contains(r#"flow \"Moody\" uses it"#), "{usage}");
        assert!(!crm.call("root", "DELETE", &format!("objects/account/fields/{name}"), None).await.0.is_success());
    }
    crm.ok("root", "PUT", &flow, Some(Flowman::flow(json!({ "condition": null })))).await;
    for name in ["mood", "depth"] {
        crm.ok("root", "DELETE", &format!("objects/account/fields/{name}"), None).await;
    }

    // Атрибут продукта — тоже.
    crm.sql("ALTER TABLE crm.flow_subscription DISABLE TRIGGER names_attributes").await;
    let named = r#"UPDATE crm.flow_subscription SET label = 'Red', condition = '{"conditions": [{"field": "quote_line_id.attr.color", "op": "eq", "value": "red"}]}'"#;
    crm.sql(named).await;
    let users: Vec<String> = sqlx::query_scalar("SELECT crm.attribute_users('color')").fetch_one(&db).await.unwrap();
    assert_eq!(users, ["flow \"Red\""]);
}

/// Всё, что пришло флоу одним вызовом, он может записать обратно одной пачкой.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_flow_writes_back_all_it_got(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "story", "type": "textarea", "label": "Story" }))).await;
    crm.flow("account", Flowman::flow(json!({ "events": ["created"], "sent_fields": ["story"] }))).await;
    let _worker = Worker::new(&crm, &db);
    let made = "INSERT INTO crm.account (name, story, owner_id) SELECT 'A' || n, repeat('x', 20000), crm.system_user_id() FROM generate_series(1, 200) n";
    crm.transaction("dana", made).await;
    let call = flowman.next().await;
    let records: Vec<Value> = call.body["records"].as_array().unwrap().iter()
        .map(|record| json!({ "id": record["record_id"], "story": record["record"]["story"] })).collect();
    assert_eq!(records.len(), 200);
    assert!(call.text.len() > 3_900_000, "{}", call.text.len());
    call.accept(1);
    let saved = crm.ok("root", "POST", "records/account/batch", Some(json!({ "all_or_none": true, "records": records }))).await;
    assert_eq!(saved["results"].as_array().unwrap().iter().filter(|result| result["action"] == "updated").count(), 200);
    let (status, _) = crm.call("root", "POST", "records/account/batch", Some(json!({ "records": [{ "name": "x".repeat(5 << 20) }] }))).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
}

/// Прежнее значение формулы — посчитанное: событие хранит запись таблицы, а формулы в ней нет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_condition_sees_a_formula_change(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    // Пустой телефон — пустая и формула.
    let next = json!({ "name": "next", "type": "formula", "label": "Next", "formula": { "expression": "phone", "result": "text" } });
    crm.ok("root", "POST", "objects/account/fields", Some(next)).await;
    let refused = crm.refused("POST", "objects/account/flows", Some(Flowman::flow(json!({ "sent_fields": ["next"] })))).await;
    assert_eq!(refused, (400, "validation_failed".into(), json!("sent_fields")), "a flow never gets a formula, so there is no old one to send");
    crm.flow("account", Flowman::flow(json!({ "events": ["changed"], "sent_fields": ["phone"], "condition": only("next", "changed", Value::Null) }))).await;
    let acme = crm.ok("dana", "POST", "records/account", Some(json!({ "name": "Acme", "phone": "5" }))).await["id"].as_str().unwrap().to_string();
    let path = format!("records/account/{acme}");
    let _worker = Worker::new(&crm, &db);

    crm.ok("dana", "PATCH", &path, Some(json!({ "website": "x" }))).await;
    crm.until("SELECT count(*) = 0 FROM crm.flow_delivery").await;
    for (n, phone) in [json!("6"), Value::Null, json!("7")].into_iter().enumerate() {
        crm.ok("dana", "PATCH", &path, Some(json!({ "phone": phone }))).await;
        let call = flowman.next().await;
        assert_eq!(call.body["records"][0]["record"], json!({ "phone": phone }));
        call.accept(n as i64);
    }
    crm.until("SELECT count(*) = 3 AND bool_and(status = 'done') FROM crm.flow_delivery").await;

    // До сохранения — так же.
    crm.before(json!({ "events": ["changed"], "condition": only("next", "changed", Value::Null) })).await;
    crm.ok("dana", "PATCH", &path, Some(json!({ "website": "y" }))).await;
    let saving = crm.start("PATCH", &path, Some(json!({ "phone": null })));
    flowman.next().await.decide(json!([{ "index": 0, "reject": "No" }]));
    assert_eq!(problem(&saving.await.unwrap().1).2, "No");
    assert!(flowman.is_quiet());
}

/// Значение одной записи условие не проверить — пропадает она одна.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_bad_value_of_one_record_does_not_fail_the_others(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "mood", "type": "integer", "label": "Mood" }))).await;
    crm.flow("account", Flowman::flow(json!({ "condition": only("mood", "gt", json!(1)) }))).await;
    crm.transaction("dana", "INSERT INTO crm.account (name, mood, owner_id) SELECT 'A' || n, n, crm.system_user_id() FROM generate_series(0, 4) n").await;
    let ids: Vec<String> = sqlx::query_scalar("SELECT id::text FROM crm.account ORDER BY name").fetch_all(&db).await.unwrap();
    // Тип поля сменили, пока событие ждало.
    let spoiled = format!(r#"UPDATE crm.flow_delivery SET unchecked = jsonb_set(unchecked, '{{record,mood}}', '"many"') WHERE record_id = '{}'"#, ids[3]);
    crm.sql(&spoiled).await;
    let _worker = Worker::new(&crm, &db);
    let call = flowman.next().await;
    assert_eq!(call.records(), [ids[2].clone(), ids[4].clone()]);
    call.accept(1);
    crm.status(&ids[2], "done").await;
    crm.status(&ids[3], "failed").await;
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.flow_delivery").fetch_one(&db).await.unwrap();
    assert_eq!(left, 3, "the condition does not suit two of them");
}

/// И когда негодных много, прочие доставлены.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn many_bad_values_do_not_fail_the_others(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "mood", "type": "integer", "label": "Mood" }))).await;
    crm.flow("account", Flowman::flow(json!({ "condition": only("mood", "gt", json!(0)) }))).await;
    crm.transaction("dana", "INSERT INTO crm.account (name, mood, owner_id) SELECT 'A' || n, n, crm.system_user_id() FROM generate_series(1, 120) n").await;
    let ids = async |rest: i32| -> Vec<String> {
        sqlx::query_scalar("SELECT id::text FROM crm.account WHERE mood % 3 = $1 ORDER BY mood").bind(rest).fetch_all(&db).await.unwrap()
    };
    let spoiled = "UPDATE crm.flow_delivery SET unchecked = jsonb_set(unchecked, '{record,mood}', '\"many\"') WHERE record_id IN (SELECT id FROM crm.account WHERE mood % 3 <> 0)";
    crm.sql(spoiled).await;
    let _worker = Worker::new(&crm, &db);
    let call = flowman.next().await;
    assert_eq!(call.records(), ids(0).await);
    call.accept(1);
    crm.until("SELECT count(*) FILTER (WHERE status = 'failed') = 80 AND count(*) FILTER (WHERE status = 'done') = 40 FROM crm.flow_delivery").await;
}

/// Очередь почти пуста, и статистика это знает, — большая заливка всё равно не перечитывает её с каждой строкой: ни триггер, ни
/// работник, чьё соединение запомнило план для маленькой очереди.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_large_transaction_does_not_reread_the_queue(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.flow("account", Flowman::flow(json!({}))).await;
    let own = PgPoolOptions::new().max_connections(2).connect_with((*db.connect_options()).clone().application_name("worker")).await.unwrap();
    let worker = Worker::new(&crm, &own);
    // Общий план PostgreSQL запоминает после пяти запросов.
    for n in 0..16 {
        crm.account(&format!("S{n}")).await;
        flowman.next().await.accept(n);
        if n == 7 {
            crm.sql("ANALYZE crm.flow_delivery").await;
        }
    }
    crm.until("SELECT bool_and(status = 'done') FROM crm.flow_delivery").await;

    let count = 2000;
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT set_config('crm.user_id', $1, true)").bind(&crm.ids["dana"]).execute(&mut *tx).await.unwrap();
    let made = format!("INSERT INTO crm.account (name, owner_id) SELECT 'A' || n, crm.system_user_id() FROM generate_series(1, {count}) n");
    sqlx::raw_sql(AssertSqlSafe(made)).execute(&mut *tx).await.unwrap();
    let read = "SELECT seq_tup_read FROM pg_stat_xact_user_tables WHERE relid = 'crm.flow_delivery'::regclass";
    let by_trigger: i64 = sqlx::query_scalar(read).fetch_one(&mut *tx).await.unwrap();
    assert!(by_trigger < count, "the trigger has read {by_trigger} rows one after another");
    tx.commit().await.unwrap();

    assert_eq!(flowman.next().await.records().len(), 200);
    // Соединения работника закроются — и база учтёт всё, что он прочёл.
    drop(worker);
    own.close().await;
    crm.until("SELECT count(*) = 0 FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'worker'").await;
    let read = "SELECT seq_tup_read FROM pg_stat_user_tables WHERE relid = 'crm.flow_delivery'::regclass";
    let by_worker: i64 = sqlx::query_scalar(read).fetch_one(&db).await.unwrap();
    assert!(by_worker < 20 * count, "the worker has read {by_worker} rows one after another");
}

/// Работник ждал своей очереди: аренда — с того мига, когда он взял вызов.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_lease_starts_when_the_call_is_taken(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.flow("account", Flowman::flow(json!({}))).await;
    crm.account("Acme").await;
    let mut other = db.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('crm.flow_delivery', 0))").execute(&mut *other).await.unwrap();
    let _worker = Worker::new(&crm, &db);
    crm.until(WAITS).await;
    crm.sql("CREATE TABLE since AS SELECT clock_timestamp() AS at").await;
    other.commit().await.unwrap();
    let _call = flowman.next().await;
    let full: bool = sqlx::query_scalar("SELECT leased_until >= (SELECT at FROM since) + make_interval(secs => $1) FROM crm.flow_delivery")
        .bind(LEASE.as_secs_f64())
        .fetch_one(&db)
        .await
        .unwrap();
    assert!(full, "the lease is shorter than it should be");
}

/// Соединения с базой: сохранения стоят в очереди к записи, которую держит флоу.
impl Crm {
    /// Сохранения одной записи: больше, чем у сервера соединений.
    fn crowd(&self, entry: (&str, &str), path: &str, body: impl Fn(usize) -> Value) -> Vec<tokio::task::JoinHandle<(StatusCode, Value)>> {
        (0..CONNECTIONS as usize + 5).map(|n| tokio::spawn(self.request(entry, "PATCH", path, Some(body(n))))).collect()
    }

    async fn queue(&self) -> i64 {
        let waiting = "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
        sqlx::query_scalar(waiting).fetch_one(&self.db).await.unwrap()
    }

    /// К замку встали столько — и больше не встаёт никто.
    async fn queued(&self, count: usize) {
        soon("the queue", async {
            while self.queue().await < count as i64 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        for _ in 0..10 {
            assert_eq!(self.queue().await, count as i64, "saves that wait for a lock");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Флоу читает и пишет CRM своим шагом, а люди открывают страницы. Не успеет он — откажут сохранению, которое его ждёт.
    async fn works(&self, token: &str, contact: &str) {
        let contact = format!("records/contact/{contact}");
        let (status, answer) = self.send(("authorization", token), "GET", "records/account?limit=5", None).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        let (status, answer) = self.send(("authorization", token), "PATCH", &contact, Some(json!({ "phone": "1" }))).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        self.ok("dana", "GET", "records/account?limit=5", None).await;
        self.ok("dana", "POST", "names", Some(json!({ "ids": [] }))).await;
    }

    async fn contact(&self) -> String {
        self.ok("dana", "POST", "records/contact", Some(json!({ "last_name": "Ann" }))).await["id"].as_str().unwrap().to_string()
    }

    /// Держит запись, как долгое сохранение.
    async fn held(&self, account: &str) -> sqlx::Transaction<'static, sqlx::Postgres> {
        let mut tx = self.db.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM crm.account WHERE id = $1 FOR UPDATE").bind(account).execute(&mut *tx).await.unwrap();
        tx
    }
}

/// Все сохранены.
async fn all_saved(saving: Vec<tokio::task::JoinHandle<(StatusCode, Value)>>) {
    for saving in saving {
        let (status, answer) = soon("a save", saving).await.unwrap();
        assert_eq!(status, StatusCode::OK, "{answer}");
    }
}

/// Одну запись сохраняют толпой, а флоу до сохранения ходит в CRM: ни он, ни читатели не стоят, и сохраняются все по очереди.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn saves_of_one_record_leave_connections_to_others(db: PgPool) {
    let crm = Crm::served(&db, Seats::default()).await;
    let mut flowman = Flowman::of(&crm);
    let (token, contact, acme) = (crm.token("dana").await, crm.contact().await, crm.account("Acme").await);
    crm.before(json!({ "events": ["changed"] })).await;
    let saving = crm.crowd(("cookie", &crm.cookies["dana"]), &format!("records/account/{acme}"), |n| json!({ "phone": format!("+{n}") }));
    let first = flowman.next().await;
    crm.queued(PEOPLE - 1).await;
    crm.works(&token, &contact).await;
    first.decide(json!([]));
    for _ in 1..saving.len() {
        flowman.next().await.decide(json!([]));
    }
    all_saved(saving).await;
    assert!(flowman.is_quiet());
}

/// Сделку держит её флоу, а у квот своего флоу нет: в очереди к сделке стоят их сохранения.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn saves_of_a_locked_deal_leave_connections_to_others(db: PgPool) {
    let crm = Crm::served(&db, Seats::default()).await;
    let mut flowman = Flowman::of(&crm);
    let (token, contact, acme) = (crm.token("dana").await, crm.contact().await, crm.account("Acme").await);
    let made = async |object: &str, body: Value| crm.ok("root", "POST", &format!("records/{object}"), Some(body)).await["id"].as_str().unwrap().to_string();
    let deal = made("opportunity", json!({ "name": "Deal", "account_id": acme, "stage": "Prospecting", "close_date": "2027-02-01" })).await;
    let prices = made("pricebook", json!({ "name": "Main", "currency": "USD", "is_active": true })).await;
    let quote = made("quote", json!({ "opportunity_id": deal, "pricebook_id": prices })).await;
    crm.flow("opportunity", Flowman::flow(json!({ "kind": "before", "events": ["changed"], "sent_fields": ["name"] }))).await;
    let root = ("cookie", crm.cookies["root"].as_str());
    let held = tokio::spawn(crm.request(root, "PATCH", &format!("records/opportunity/{deal}"), Some(json!({ "name": "Won" }))));
    let call = flowman.next().await;
    let mut saving = crm.crowd(root, &format!("records/quote/{quote}"), |n| json!({ "description": format!("Quote {n}") }));
    crm.queued(PEOPLE - 1).await;
    crm.works(&token, &contact).await;
    call.decide(json!([]));
    saving.push(held);
    all_saved(saving).await;
    assert!(flowman.is_quiet());
}

/// Запись толпой сохраняет программа: её флоу пишет в CRM своим токеном, а люди сохраняют другие записи с тем же флоу.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn saves_of_one_program_leave_places_to_the_flow_and_to_people(db: PgPool) {
    let crm = Crm::served(&db, Seats::default()).await;
    let mut flowman = Flowman::of(&crm);
    // Токены одного пользователя: предел — на токен.
    let (program, token) = (crm.token("dana").await, crm.token("dana").await);
    let (contact, acme, other) = (crm.contact().await, crm.account("Acme").await, crm.account("Other").await);
    crm.before(json!({ "events": ["changed"] })).await;
    let saving = crm.crowd(("authorization", &program), &format!("records/account/{acme}"), |n| json!({ "phone": format!("+{n}") }));
    let first = flowman.next().await;
    crm.queued(ONE_PROGRAM - 1).await;
    crm.works(&token, &contact).await;
    let person = crm.start("PATCH", &format!("records/account/{other}"), Some(json!({ "phone": "+7" })));
    flowman.next().await.decide(json!([]));
    all_saved(vec![person]).await;
    first.decide(json!([]));
    for _ in 1..saving.len() {
        flowman.next().await.decide(json!([]));
    }
    all_saved(saving).await;
    assert!(flowman.is_quiet());
}

/// Места не дождались — `conflict`: ничего не сохранено, и можно повторить. Кто успел занять место, сохраняется.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_save_does_not_wait_for_a_place_without_end(db: PgPool) {
    let crm = Crm::served(&db, Seats::waited_for(Duration::from_millis(1500))).await;
    let acme = crm.account("Acme").await;
    let (one, two) = (crm.token("dana").await, crm.token("dana").await);
    let path = format!("records/account/{acme}");
    let log = Log::default();
    let _log = log.listen();
    let held = crm.held(&acme).await;
    let entries = [(("cookie", crm.cookies["dana"].as_str()), PEOPLE), (("authorization", &one), ONE_PROGRAM), (("authorization", &two), PROGRAMS - ONE_PROGRAM)];
    let mut saving = Vec::new();
    let mut late = Vec::new();
    for (entry, places) in entries {
        saving.extend((0..places).map(|_| tokio::spawn(crm.request(entry, "PATCH", &path, Some(json!({ "phone": "+1" }))))));
    }
    crm.queued(PEOPLE + PROGRAMS).await;
    // Предпросмотр шаблона записей не запирает.
    let (status, answer) = crm.call("root", "POST", "quote-templates/preview", Some(json!({ "body": "= Hi" }))).await;
    assert_ne!(status, StatusCode::CONFLICT, "{answer}");
    for (entry, _) in entries {
        late.push(tokio::spawn(crm.request(entry, "PATCH", &path, Some(json!({ "phone": "+79991234567" })))));
    }
    for late in late {
        let (status, answer) = soon("a refusal", late).await.unwrap();
        let expected = "too many saves are waiting for each other: try again in a few seconds";
        assert_eq!((status, problem(&answer)), (StatusCode::CONFLICT, ("conflict", None, expected)));
    }
    held.commit().await.unwrap();
    all_saved(saving).await;
    assert_eq!(crm.count("phone = '+1'").await, 1);
    let log = log.text();
    assert_eq!((log.matches("a save of a person is refused").count(), log.matches("a save of a program is refused").count()), (1, 2), "{log}");
    assert!(!log.contains("+79991234567") && !log.contains(&acme), "{log}");
}

/// Клиент оборвал сохранение, которое ждёт замка: соединение ещё занято, и место тоже.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn an_abandoned_save_keeps_its_place_while_it_holds_a_connection(db: PgPool) {
    let crm = Crm::served(&db, Seats::default()).await;
    let acme = crm.account("Acme").await;
    let path = format!("records/account/{acme}");
    let held = crm.held(&acme).await;
    let dana = ("cookie", crm.cookies["dana"].as_str());
    for _ in 0..3 {
        let saving = crm.crowd(dana, &path, |n| json!({ "phone": format!("+{n}") }));
        crm.queued(PEOPLE).await;
        saving.iter().for_each(|saving| saving.abort());
    }
    crm.queued(PEOPLE).await;
    crm.ok("dana", "GET", "records/account?limit=5", None).await;
    held.commit().await.unwrap();
    // Соединения вернулись, а с ними и места: ничего из оборванного не сохранено.
    all_saved((0..PEOPLE * 2).map(|_| tokio::spawn(crm.request(dana, "PATCH", &path, Some(json!({ "website": "x" }))))).collect()).await;
    assert_eq!(crm.count("phone IS NULL AND website = 'x'").await, 1);
}

/// Флоу до сохранения сам создаёт записи с таким же флоу: цепочка кончается отказом, а не ждёт саму себя.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_chain_of_flows_before_saves_ends(db: PgPool) {
    let crm = Crm::served(&db, Seats::default()).await;
    let mut flowman = Flowman::of(&crm);
    let token = crm.token("dana").await;
    crm.before(json!({})).await;
    let program = |n: usize| tokio::spawn(crm.request(("authorization", &token), "POST", "records/account", Some(json!({ "name": format!("A{n}") }))));
    let mut chain = vec![crm.start("POST", "records/account", Some(json!({ "name": "A0" })))];
    let mut calls = Vec::new();
    for n in 1..=4 {
        calls.push(flowman.next().await);
        chain.push(program(n));
    }
    let (status, answer) = chain.pop().unwrap().await.unwrap();
    assert_eq!((status, problem(&answer).0), (StatusCode::SERVICE_UNAVAILABLE, "flows_busy"));
    // Каждый флоу дождался отказа следующего и ответил своему сохранению.
    while let (Some(call), Some(saving)) = (calls.pop(), chain.pop()) {
        call.decide(json!([]));
        assert_eq!(saving.await.unwrap().0, StatusCode::CREATED);
    }
    assert!(flowman.is_quiet());

    // Начала программа с токеном самого флоу: пятому сохранению нет места, и флоу не дожидаются его — до своего срока.
    let mut chain = vec![program(5)];
    for n in 6..=9 {
        calls.push(flowman.next().await);
        chain.push(program(n));
    }
    let last = chain.pop().unwrap();
    for saving in chain {
        assert_eq!(problem(&soon("the end of the chain", saving).await.unwrap().1).0, "flow_unavailable");
    }
    // Места освободились — дошло и до последнего.
    flowman.next().await.decide(json!([]));
    assert_eq!(soon("the last save", last).await.unwrap().0, StatusCode::CREATED);
}

/// Флоу не ответил сохранению из скрипта: причина названа та же, без имени скрипта, а скрипту виден её код.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_script_sees_that_a_flow_did_not_answer(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    crm.before(json!({})).await;
    let path = "objects/contact/triggers";
    let nested = |source: &str| json!({ "label": "Nested", "timing": "after", "events": ["insert"], "source": source });
    let script = crm.ok("root", "POST", path, Some(nested("db.insert('account', { name: 'A' });"))).await["id"].as_str().unwrap().to_string();
    let save = || crm.start("POST", "records/contact", Some(json!({ "last_name": "Ann" })));
    let saving = save();
    flowman.next().await.refuse(Refused::Busy);
    let (status, answer) = saving.await.unwrap();
    let expected = "flow \"Check\" did not finish: Flowman is busy or not available";
    assert_eq!((status, problem(&answer)), (StatusCode::BAD_REQUEST, ("trigger_failed", None, expected)));

    crm.ok("root", "PUT", &format!("{path}/{script}"), Some(nested("try { db.insert('account', { name: 'A' }); } catch (e) { fail(e.code); }"))).await;
    let saving = save();
    flowman.next().await.refuse(Refused::Busy);
    assert_eq!(problem(&saving.await.unwrap().1), ("trigger_rejected", None, "flow_unavailable"));
}

/// Задачу плана не дал создать молчащий флоу: это не отказ, и план создаст её сам, когда флоу ответит.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_plan_waits_for_a_flow_that_does_not_answer(db: PgPool) {
    let crm = Crm::new(&db).await;
    let mut flowman = Flowman::of(&crm);
    let acme = crm.account("Acme").await;
    let task = |id: &str, after: Value| json!({ "id": id, "subject": id, "assignee": { "kind": "record_owner" }, "after": after });
    let template = json!({ "label": "Plan", "active": true, "tasks": [task("one", json!([])), task("two", json!(["one"]))] });
    let template = crm.ok("root", "POST", "objects/account/action-plan-templates", Some(template)).await["id"].clone();
    let plans = format!("records/account/{acme}/action-plans");
    let started = crm.ok("dana", "POST", &plans, Some(json!({ "template_id": template }))).await;
    let first = started["steps"][0]["record_id"].as_str().unwrap().to_string();
    let states = async || {
        let steps = crm.ok("dana", "GET", &plans, None).await["plans"][0]["steps"].clone();
        steps.as_array().unwrap().iter().map(|step| step["state"].as_str().unwrap().to_string()).collect::<Vec<_>>()
    };
    crm.flow("task", Flowman::flow(json!({ "kind": "before", "events": ["created"], "sent_fields": ["name"] }))).await;

    // Предыдущая задача сохранена и без следующей.
    let closing = crm.start("PATCH", &format!("records/task/{first}"), Some(json!({ "status": "Completed" })));
    flowman.next().await.refuse(Refused::Busy);
    let (status, answer) = closing.await.unwrap();
    assert_eq!((status, &answer["status"]), (StatusCode::OK, &json!("Completed")), "{answer}");
    assert!(!states().await.contains(&"failed".to_string()));
    // Фоновый проход: снова молчит, потом отвечает. Повтор — через час.
    let tick = || {
        let (db, flows) = (db.clone(), crm.flows.clone());
        tokio::spawn(flows.during(async move { mycrm_server::action_plans::tick(&db).await.unwrap() }))
    };
    let ticking = tick();
    flowman.next().await.refuse(Refused::Busy);
    assert_eq!(ticking.await.unwrap(), 0);
    assert!(!states().await.contains(&"failed".to_string()));
    crm.sql("UPDATE crm.action_plan SET retry_after = now()").await;
    let ticking = tick();
    flowman.next().await.decide(json!([]));
    assert_eq!(ticking.await.unwrap(), 1);
    assert_eq!(states().await, ["done", "open"]);

    // Начинает человек — отказ с причиной.
    let starting = crm.start("POST", &plans, Some(json!({ "template_id": template })));
    flowman.next().await.refuse(Refused::Busy);
    let (_, answer) = starting.await.unwrap();
    let (code, _, text) = problem(&answer);
    assert!(code == "flow_unavailable" && text.ends_with("did not finish: Flowman is busy or not available"), "{answer}");
}
