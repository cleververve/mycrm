//! Встроенный Flowman (MC-84, `docs/embedded-flows.md`): кого пускает, где живёт и что без него. Движок проверен у себя.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use mycrm_server::embedded_flows::{Flows, Start, with_flows};
use mycrm_server::flowman::Flowman;
use mycrm_server::health::Health;
use mycrm_server::triggers::TIME_LIMIT;
use mycrm_server::{AppState, app, auth};
use serde_json::{Value, json};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use tokio::io::{AsyncBufReadExt, BufReader};
use tower::ServiceExt;

#[path = "embedded_flows/of_records.rs"]
mod of_records;

#[global_allocator]
static ALLOCATOR: flowman_server::Counting = flowman_server::Counting;

const KEY: &str = "0101010101010101010101010101010101010101010101010101010101010101";
const OTHER_KEY: &str = "0202020202020202020202020202020202020202020202020202020202020202";
const USUAL: Start = Start { may_migrate: true, is_rehearsal: false };
const EDITOR: &str = "editor()";

/// `root` — администратор, `dana` — нет.
struct Crm {
    app: Router,
    flows: Flows,
    flowman: Flowman,
    db: PgPool,
}

struct Answer {
    status: u16,
    headers: axum::http::HeaderMap,
    text: String,
}

impl Answer {
    fn json(&self) -> Value {
        serde_json::from_str(&self.text).unwrap_or_else(|_| panic!("{} {}", self.status, self.text))
    }
}

/// Собранный редактор.
fn editor() -> PathBuf {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("flows-editor-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    std::fs::write(dir.join("index.html"), "the editor of flows").unwrap();
    std::fs::write(dir.join("assets/app.js"), EDITOR.repeat(500)).unwrap();
    dir
}

async fn address(db: &PgPool) -> String {
    let url = std::env::var("DATABASE_URL").unwrap();
    let database: String = sqlx::query_scalar("SELECT current_database()").fetch_one(db).await.unwrap();
    format!("{}/{database}", url.rsplit_once('/').unwrap().0)
}

async fn start(db: &PgPool, key: Option<&str>, start: Start) -> Crm {
    start_over(db, key, start, |crm| crm).await
}

/// `within` — что вместо самой CRM встретят шаги флоу.
async fn start_over(db: &PgPool, key: Option<&str>, start: Start, within: impl FnOnce(Router) -> Router) -> Crm {
    let (url, ui) = (address(db).await, editor().display().to_string());
    let var = |name: &str| match name {
        "DATABASE_URL" => Some(url.clone()),
        "CRM_FLOWS_KEY" => key.map(str::to_owned),
        "CRM_FLOWS_UI" => Some(ui.clone()),
        "CRM_FLOWS_DATABASE_MAX_OPEN_CONNS" => Some("5".to_owned()),
        _ => None,
    };
    // На занятой машине обычного срока пачки не хватает и тысяче коротких обращений, а сроки эти тесты не проверяют.
    let mut state = AppState { db: db.clone(), secure_cookies: true, trigger_time: 6 * TIME_LIMIT, printer: env!("CARGO_BIN_EXE_mycrm-server").into(), backups: None, mail: Default::default(), flowman: Default::default(), seats: Default::default(), limits: Default::default(), health: Health::default() };
    let flows = Flows::start(db, &state.flowman.clone(), within(app(state.clone())), start, var).await;
    state.health = Health::with_flows(flows.work());
    let flowman = state.flowman.clone();
    Crm { app: with_flows(app(state), flows.clone()), flows, flowman, db: db.clone() }
}

impl Crm {
    /// Cookie нового пользователя.
    async fn person(&self, name: &str) -> String {
        let mut tx = self.db.begin().await.unwrap();
        sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await.unwrap();
        let id: String = sqlx::query_scalar("INSERT INTO crm.app_user (name, username, is_admin) VALUES ($1, $1, $1 = 'root') RETURNING id::text")
            .bind(name)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        format!("{}={}", auth::SESSION_COOKIE, auth::create_session(&self.db, &id).await.unwrap())
    }

    async fn send(&self, method: &str, path: &str, headers: &[(&str, &str)], body: Option<Value>) -> Answer {
        let mut request = Request::builder().method(method).uri(path).header("host", "localhost").header("content-type", "application/json");
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        let mut request = request.body(Body::from(body.map(|b| b.to_string()).unwrap_or_default())).unwrap();
        request.extensions_mut().insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 4000))));
        let response = self.app.clone().oneshot(request).await.unwrap();
        let (status, headers) = (response.status().as_u16(), response.headers().clone());
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        Answer { status, headers, text: String::from_utf8_lossy(&bytes).into_owned() }
    }

    async fn get(&self, path: &str, cookie: &str) -> Answer {
        self.send("GET", path, &[("cookie", cookie)], None).await
    }

    async fn number(&self, sql: &'static str) -> i64 {
        sqlx::query_scalar(sql).fetch_one(&self.db).await.unwrap()
    }

    /// Ждёт, пока запрос не даст больше `than`.
    async fn more(&self, sql: &'static str, than: i64) {
        let wait = async {
            while self.number(sql).await <= than {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(60), wait).await.unwrap_or_else(|_| panic!("nothing new: {sql}"));
    }
}

fn flow(name: &str) -> Value {
    json!({"display_name": name, "api_name": name, "flow_type": "webhook", "status": "Active",
           "definition": {"document": {"dsl": "1.0.0", "namespace": "default", "name": "test", "version": "1.0.0"}, "do": [{"a": {"set": {"x": 1}}}]}})
}

const DONE: &str = "SELECT count(*) FROM flowman.executions WHERE status = 'completed'";

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn only_administrators_work_with_flows(db: PgPool) {
    let crm = start(&db, Some(KEY), USUAL).await;
    let (root, dana) = (crm.person("root").await, crm.person("dana").await);
    assert_eq!(crm.get("/flowman/", &root).await.text, "the editor of flows");
    assert_eq!(crm.get("/flowman/", &dana).await.status, 403);
    let guest = crm.send("GET", "/flowman/", &[], None).await;
    assert_eq!((guest.status, &guest.headers["location"]), (303, &"/".parse().unwrap()));
    assert_eq!(crm.send("GET", "/flowman/api/flows", &[], None).await.status, 401);

    let made = crm.send("POST", "/flowman/api/flows", &[("cookie", &root), ("sec-fetch-site", "same-origin")], Some(flow("first"))).await;
    assert!(made.status < 300, "{} {}", made.status, made.text);
    let refused = crm.send("POST", "/flowman/api/flows", &[("cookie", &dana)], Some(flow("second"))).await;
    assert_eq!(refused.status, 403);
    // Страница чужого сайта с cookie администратора.
    for site in ["cross-site", "same-site"] {
        let foreign = crm.send("POST", "/flowman/api/flows", &[("cookie", &root), ("sec-fetch-site", site)], Some(flow("second"))).await;
        assert_eq!(foreign.status, 403, "{site}");
    }
    let owner: (String, String) = sqlx::query_as("SELECT u.host_id, c.username FROM flowman.flows f JOIN flowman.users u ON u.id = f.owner_id JOIN crm.app_user c ON c.id = u.host_id").fetch_one(&db).await.unwrap();
    assert_eq!(owner.1, "root", "{owner:?}");

    // Webhook — без входа: адрес и есть право.
    let webhook = format!("/flowman/webhook/{}", made.json()["webhook_id"].as_str().unwrap());
    let called = crm.send("POST", &webhook, &[], Some(json!({}))).await;
    assert!(called.status < 300 && called.headers.contains_key("x-request-id"), "{} {}", called.status, called.text);
    crm.more(DONE, 0).await;

    // Право отняли — флоу закрыты сразу, а сам флоу работает.
    sqlx::raw_sql(
        "SELECT set_config('crm.user_id', crm.system_user_id(), true);
         UPDATE crm.app_user SET is_admin = true WHERE username = 'dana'; UPDATE crm.app_user SET is_admin = false WHERE username = 'root'",
    )
    .execute(&db)
    .await
    .unwrap();
    assert_eq!((crm.get("/flowman/api/flows", &root).await.status, crm.get("/flowman/api/flows", &dana).await.status), (403, 200));
    let done = crm.number(DONE).await;
    crm.send("POST", &webhook, &[], Some(json!({}))).await;
    crm.more(DONE, done).await;
    crm.flows.stop().await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn programs_use_the_token_of_an_administrator(db: PgPool) {
    let crm = start(&db, Some(KEY), USUAL).await;
    let mut tokens: Vec<(String, String)> = Vec::new();
    for name in ["root", "dana"] {
        let cookie = crm.person(name).await;
        let id = crm.get("/api/me", &cookie).await.json()["id"].as_str().unwrap().to_owned();
        let made = crm.send("POST", &format!("/api/users/{id}/tokens"), &[("cookie", tokens.first().map_or(&cookie, |(root, _)| root))], Some(json!({"name": "agent", "expires_in_days": 1}))).await;
        assert!(made.status < 300, "{} {}", made.status, made.text);
        tokens.push((cookie, format!("Bearer {}", made.json()["token"].as_str().unwrap())));
    }
    let hello = json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"});
    let ask = async |headers: &[(&str, &str)]| {
        let mut all = vec![("accept", "application/json, text/event-stream")];
        all.extend(headers);
        crm.send("POST", "/flowman/mcp", &all, Some(hello.clone())).await.status
    };
    let (root, dana) = (&tokens[0], &tokens[1]);
    assert_eq!(ask(&[("authorization", &root.1)]).await, 200);
    assert_eq!(ask(&[("authorization", &dana.1)]).await, 403);
    assert_eq!(ask(&[("authorization", "Bearer mcrm_unknown")]).await, 401);
    assert_eq!(ask(&[("cookie", &root.0)]).await, 401);
    // И наоборот: токен редактора не открывает, даже рядом с сессией.
    assert_eq!(crm.send("GET", "/flowman/api/flows", &[("authorization", &root.1)], None).await.status, 401);
    assert_eq!(crm.send("GET", "/flowman/api/flows", &[("cookie", &root.0), ("authorization", &root.1)], None).await.status, 401);
    crm.flows.stop().await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn flows_have_their_own_place(db: PgPool) {
    let crm_tables = "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('flowman', 'pg_catalog', 'information_schema')";
    let before: i64 = sqlx::query_scalar(crm_tables).fetch_one(&db).await.unwrap();
    let crm = start(&db, Some(KEY), USUAL).await;
    let root = crm.person("root").await;
    assert_eq!(crm.number(crm_tables).await, before);
    assert!(crm.number("SELECT count(*) FROM information_schema.tables WHERE table_schema = 'flowman'").await > 10);

    // Адреса CRM остались ей, и слои у каждой программы свои.
    let me = crm.get("/api/me", &root).await;
    assert_eq!((me.json()["flows"].clone(), &me.headers["content-security-policy"]), (json!(true), &"default-src 'none'; frame-ancestors 'none'".parse().unwrap()));
    let page = crm.get("/flowman/flows/1", &root).await;
    assert_eq!(page.text, "the editor of flows");
    assert!(page.headers["content-security-policy"].to_str().unwrap().contains("script-src 'self'"));
    assert_eq!(crm.get("/flowman", &root).await.headers["location"], "/flowman/");
    assert_eq!(crm.get("/flowman-other", &root).await.status, 404);

    let plain = crm.get("/flowman/assets/app.js", &root).await;
    let packed = crm.send("GET", "/flowman/assets/app.js", &[("cookie", &root), ("accept-encoding", "gzip")], None).await;
    assert_eq!((plain.text.len(), &packed.headers["content-encoding"]), (EDITOR.len() * 500, &"gzip".parse().unwrap()));
    assert!(packed.text.len() < 1000 && packed.headers["cache-control"].to_str().unwrap().contains("immutable"));
    crm.flows.stop().await;
}

/// Шаг `mycrm` без учётных данных: свои записи, полные права, а правит тот, кто запустил флоу сам, иначе — служебный пользователь.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_step_works_with_the_records_of_this_crm(db: PgPool) {
    let crm = start(&db, Some(KEY), USUAL).await;
    let root = crm.person("root").await;
    let made = async |name: &str, steps: Value| {
        let mut body = flow(name);
        body["definition"]["do"] = steps;
        let made = crm.send("POST", "/flowman/api/flows", &[("cookie", &root)], Some(body)).await;
        assert!(made.status < 300, "{} {}", made.status, made.text);
        let made = made.json();
        (format!("/flowman/api/flows/{}/run", made["id"]), format!("/flowman/webhook/{}", made["webhook_id"].as_str().unwrap()))
    };
    let run = async |path: &str, input: Value| {
        let started = crm.send("POST", path, &[("cookie", &root)], Some(input)).await;
        assert!(started.status < 300, "{} {}", started.status, started.text);
    };
    let ended = "SELECT count(*) FROM flowman.executions WHERE completed_at IS NOT NULL";
    let last = async |field: &str| -> String {
        sqlx::query_scalar(sqlx::AssertSqlSafe(format!("SELECT coalesce({field}::text, '') FROM flowman.executions ORDER BY id DESC LIMIT 1"))).fetch_one(&db).await.unwrap()
    };
    let who = async |name: &str| -> (String, String, String) {
        sqlx::query_as(
            "SELECT c.name, m.name, o.name FROM crm.account a JOIN crm.app_user c ON c.id = a.created_by_id
               JOIN crm.app_user m ON m.id = a.last_modified_by_id JOIN crm.app_user o ON o.id = a.owner_id WHERE a.name = $1",
        )
        .bind(name)
        .fetch_one(&db)
        .await
        .unwrap()
    };
    let system: String = sqlx::query_scalar("SELECT name FROM crm.app_user WHERE id = crm.system_user_id()").fetch_one(&db).await.unwrap();
    let all = |name: &str| (name.to_owned(), name.to_owned(), name.to_owned());

    let create = json!([
        {"make": {"mycrm": {"operation": "create", "object": "account", "record": {"name": "${ .payload.name // .name }"}}}},
        {"change": {"mycrm": {"operation": "update", "object": "account", "id": "${ .id }", "record": {"phone": "555"}}}},
        {"find": {"mycrm": {"operation": "find", "object": "account", "conditions": [{"field": "phone", "op": "eq", "value": "555"}]}}}
    ]);
    let (by_hand, webhook) = made("makes", create).await;
    run(&by_hand, json!({"name": "By hand"})).await;
    crm.more(ended, 0).await;
    assert!(last("output").await.contains(r#""total":1"#), "{} {}", last("output").await, last("error").await);
    assert_eq!(who("By hand").await, all("root"));
    run(&webhook, json!({"name": "By webhook"})).await;
    crm.more(ended, 1).await;
    assert!(last("output").await.contains(r#""total":2"#), "{}", last("error").await);
    assert_eq!(who("By webhook").await, all(&system));

    // Правила CRM действуют и здесь, а ошибка — её словами.
    let (nameless, _) = made("nameless", json!([{"make": {"mycrm": {"operation": "create", "object": "account", "record": {"phone": "1"}}}}])).await;
    run(&nameless, json!({})).await;
    crm.more(ended, 2).await;
    let error = last("error").await;
    assert!(error.contains("mycrm create: HTTP 400 required_field"), "{error}");

    // Форма шага: объекты и поля — свои же.
    let ask = async |path: &str, body: Value| crm.send("POST", path, &[("cookie", &root)], Some(body)).await.json();
    let objects = ask("/flowman/api/mycrm/objects", json!({})).await;
    assert!(objects["objects"].as_array().unwrap().iter().any(|object| object["name"] == "account"), "{objects}");
    let fields = ask("/flowman/api/mycrm/describe", json!({"object": "account"})).await;
    assert!(fields["fields"].as_array().unwrap().iter().any(|field| field["name"] == "phone"), "{fields}");

    // Отмена, пока правка ждёт замка: сохранения не будет.
    let held = async || {
        let mut held = db.begin().await.unwrap();
        sqlx::query("SELECT 1 FROM crm.account WHERE name = 'By hand' FOR UPDATE").execute(&mut *held).await.unwrap();
        held
    };
    let waiting = "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
    let steps = json!([
        {"change": {"mycrm": {"operation": "update", "object": "account", "id": "${ .id }", "record": {"phone": "777"}}}},
        {"make": {"mycrm": {"operation": "create", "object": "account", "record": {"name": "Late"}}}}
    ]);
    let id: String = sqlx::query_scalar("SELECT id::text FROM crm.account WHERE name = 'By hand'").fetch_one(&db).await.unwrap();
    let phone = "SELECT phone FROM crm.account WHERE name = 'By hand' FOR UPDATE";
    let (late, _) = made("late", steps).await;
    let lock = held().await;
    run(&late, json!({"id": id})).await;
    crm.more(waiting, 0).await;
    let last_run = crm.number("SELECT max(id) FROM flowman.executions").await;
    crm.send("POST", &format!("/flowman/api/executions/{last_run}/cancel"), &[("cookie", &root)], Some(json!({}))).await;
    crm.more("SELECT count(*) FROM flowman.executions WHERE status = 'cancelled'", 0).await;
    lock.rollback().await.unwrap();
    // Брошенный запрос стоял за замком раньше этого: ответ придёт, когда он уже откатится.
    let left: String = sqlx::query_scalar(phone).fetch_one(&db).await.unwrap();
    assert_eq!(left, "555");

    // Запустившего отключили посреди запуска: флоу доходит до конца, а дальше правит служебный пользователь.
    let lock = held().await;
    run(&late, json!({"id": id})).await;
    crm.more(waiting, 0).await;
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await.unwrap();
    sqlx::query("UPDATE crm.app_user SET is_active = false WHERE username = 'root'").execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    lock.rollback().await.unwrap();
    crm.more(ended, 4).await;
    assert_eq!((last("status").await.as_str(), last("error").await.as_str()), ("completed", ""));
    assert_eq!(who("Late").await, all(&system));
    let (_, by, _) = who("By hand").await;
    assert_eq!(by, "root");
    crm.flows.stop().await;
}

/// Паника обработчика CRM — ошибка шага, которую флоу ловит, а не конец всего запуска.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_panic_of_the_crm_is_an_error_of_the_step(db: PgPool) {
    let crm = start_over(&db, Some(KEY), USUAL, |_| Router::new().fallback(async || -> StatusCode { panic!("a mistake in the CRM") })).await;
    let root = crm.person("root").await;
    let mut body = flow("careful");
    body["definition"]["do"] = json!([{"a": {
        "try": [{"b": {"mycrm": {"operation": "create", "object": "account", "record": {"name": "a"}}}}],
        "catch": {"as": "error", "do": [{"c": {"set": {"caught": "${ $error.detail }"}}}]}
    }}]);
    let made = crm.send("POST", "/flowman/api/flows", &[("cookie", &root)], Some(body)).await.json();
    crm.send("POST", &format!("/flowman/api/flows/{}/run", made["id"]), &[("cookie", &root)], Some(json!({}))).await;
    crm.more("SELECT count(*) FROM flowman.executions WHERE completed_at IS NOT NULL", 0).await;
    let (output, error): (Option<String>, Option<String>) =
        sqlx::query_as("SELECT output::text, error::text FROM flowman.executions").fetch_one(&db).await.unwrap();
    let caught = output.unwrap_or_else(|| panic!("{error:?}"));
    assert!(caught.contains("the record may have changed: mycrm create: HTTP 500 internal_error"), "{caught}");
    crm.flows.stop().await;
}

/// Флоу пишут на местах программ и берут их не все: людям они не помеха, а другой программе — место.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn flows_do_not_take_all_the_seats(db: PgPool) {
    // Соединений — с запасом: четыре займут ждущие записи.
    let db = PgPoolOptions::new().max_connections(12).connect_with((*db.connect_options()).clone()).await.unwrap();
    let crm = start(&db, Some(KEY), USUAL).await;
    let root = crm.person("root").await;
    let made = crm.send("POST", "/api/records/account", &[("cookie", &root)], Some(json!({"name": "Held"}))).await.json();
    let (id, root_id) = (made["id"].as_str().unwrap(), made["owner_id"].as_str().unwrap());
    // Запись заперта: сохранения флоу стоят за ней.
    let mut held = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crm.account WHERE id = $1 FOR UPDATE").bind(id).execute(&mut *held).await.unwrap();
    let branches: Vec<Value> = (0..8)
        .map(|n| json!({format!("b{n}"): {"mycrm": {"operation": "update", "object": "account", "id": id, "record": {"phone": n.to_string()}}}}))
        .collect();
    let mut body = flow("many");
    body["definition"]["do"] = json!([{"all": {"fork": {"branches": branches}}}]);
    let flow = crm.send("POST", "/flowman/api/flows", &[("cookie", &root)], Some(body)).await.json();
    crm.send("POST", &format!("/flowman/api/flows/{}/run", flow["id"]), &[("cookie", &root)], Some(json!({}))).await;
    let waiting = "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'";
    crm.more(waiting, 3).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(crm.number(waiting).await, 4);
    let other = crm.send("POST", "/api/records/account", &[("cookie", &root)], Some(json!({"name": "Free"}))).await;
    assert_eq!(other.status, 201);
    let token = crm.send("POST", &format!("/api/users/{root_id}/tokens"), &[("cookie", &root)], Some(json!({"name": "agent", "expires_in_days": 1}))).await.json();
    let bearer = format!("Bearer {}", token["token"].as_str().unwrap());
    let program = crm.send("POST", "/api/records/account", &[("authorization", &bearer)], Some(json!({"name": "Free too"}))).await;
    assert_eq!(program.status, 201, "{}", program.text);
    held.rollback().await.unwrap();
    crm.more(DONE, 0).await;
    crm.flows.stop().await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn the_crm_works_without_flows(db: PgPool) {
    let expect = async |crm: Crm, cookie: &str, flows: Value, why: &str| {
        let me = crm.get("/api/me", cookie).await;
        assert_eq!((me.status, me.json()["flows"].clone()), (200, flows.clone()));
        let health = crm.get("/api/health", "").await.json();
        assert_eq!((&health["database"], &health["flows"]), (&json!(true), &flows));
        let page = crm.get("/flowman/", cookie).await;
        assert!(page.status == 503 && page.text.contains(why), "{} {}", page.status, page.text);
        crm.flows.stop().await;
    };
    let crm = start(&db, None, USUAL).await;
    let root = crm.person("root").await;
    expect(crm, &root, Value::Null, "CRM_FLOWS_KEY").await;
    // Новые таблицы заводит только выкатка.
    let crm = start(&db, Some(KEY), Start { may_migrate: false, is_rehearsal: false }).await;
    assert_eq!(crm.number("SELECT count(*) FROM information_schema.tables WHERE table_schema = 'flowman'").await, 0);
    expect(crm, &root, json!(false), "log").await;
    expect(start(&db, Some("not a key"), USUAL).await, &root, json!(false), "log").await;

    let crm = start(&db, Some(KEY), USUAL).await;
    let kept = json!({"name": "secret", "type": "apiKey", "content": {"api_key": "made up"}});
    let made = crm.send("POST", "/flowman/api/credentials", &[("cookie", &root)], Some(kept)).await;
    assert!(made.status < 300, "{} {}", made.status, made.text);
    assert!(crm.send("POST", "/flowman/api/flows", &[("cookie", &root)], Some(flow("kept"))).await.status < 300);
    crm.flows.stop().await;
    // Флоу есть, а ключа нет — беда; пустой ключ — выключили нарочно.
    expect(start(&db, None, USUAL).await, &root, json!(false), "log").await;
    expect(start(&db, Some(""), USUAL).await, &root, Value::Null, "CRM_FLOWS_KEY").await;
    // Ключ подменили: учётные данные флоу им не открыть.
    expect(start(&db, Some(OTHER_KEY), USUAL).await, &root, json!(false), "log").await;
}

/// Настоящая программа: флоу в ней работают и её записи их зовут, остановка не оставляет доставок в аренде, а проба на копии ни
/// одного не начинает.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn the_program_runs_flows_and_a_rehearsal_does_not(db: PgPool) {
    let crm = start(&db, Some(KEY), USUAL).await;
    let root = crm.person("root").await;
    crm.flows.stop().await;
    let url = address(&db).await;
    let ui = editor();
    let run = async |rehearsal: &str| {
        let mut server = tokio::process::Command::new(env!("CARGO_BIN_EXE_mycrm-server"))
            .env_remove("CRM_MIGRATE")
            .env_remove("RUST_MIN_STACK")
            .envs([("DATABASE_URL", url.as_str()), ("CRM_BIND", "127.0.0.1:0"), ("RUST_LOG", "info"), ("NO_COLOR", "1")])
            .envs([("CRM_FLOWS_KEY", KEY), ("CRM_FLOWS_UI", ui.to_str().unwrap()), ("CRM_REHEARSAL", rehearsal)])
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut log = BufReader::new(server.stdout.take().unwrap()).lines();
        let address = loop {
            let line = log.next_line().await.unwrap().expect("the server did not start");
            if let Some((_, address)) = line.split_once("listening on http://") {
                break address.trim().to_string();
            }
        };
        tokio::spawn(async move { while let Ok(Some(_)) = log.next_line().await {} });
        (server, address)
    };
    let ask = async |address: &str, method: &str, path: &str, body: &str| {
        let request = format!("{method} {path} HTTP/1.1\r\nhost: localhost\r\ncookie: {root}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
        let mut stream = tokio::net::TcpStream::connect(address).await.unwrap();
        tokio::io::AsyncWriteExt::write_all(&mut stream, request.as_bytes()).await.unwrap();
        let mut answer = String::new();
        tokio::io::AsyncReadExt::read_to_string(&mut stream, &mut answer).await.unwrap();
        answer
    };
    let stop = async |mut server: tokio::process::Child| {
        assert!(Command::new("kill").arg("-TERM").arg(server.id().unwrap().to_string()).status().unwrap().success());
        tokio::time::timeout(Duration::from_secs(30), server.wait()).await.expect("the server does not stop").unwrap()
    };

    let (server, address) = run("false").await;
    let mut often = flow("often");
    often["flow_type"] = json!("scheduled");
    often["definition"]["schedule"] = json!({"every": {"seconds": 1}});
    let made = ask(&address, "POST", "/flowman/api/flows", &often.to_string()).await;
    assert!(made.starts_with("HTTP/1.1 20"), "{made}");
    crm.more(DONE, 0).await;
    let mut called = flow("called");
    called["definition"]["schedule"] = json!({"mycrm": {}});
    let called = ask(&address, "POST", "/flowman/api/flows", &called.to_string()).await;
    let called: Value = serde_json::from_str(called.split_once("\r\n\r\n").unwrap().1).unwrap();
    let subscription = json!({"label": "x", "is_active": true, "events": ["created"], "watched_fields": [], "sent_fields": [], "ignored_user_id": null,
                              "flow_id": called["id"], "flow_name": "called"});
    let made = ask(&address, "POST", "/api/objects/account/flows", &subscription.to_string()).await;
    assert!(made.starts_with("HTTP/1.1 201"), "{made}");
    let save = async |name: &str| assert!(ask(&address, "POST", "/api/records/account", &json!({ "name": name }).to_string()).await.starts_with("HTTP/1.1 201"));
    save("Quick").await;
    crm.more("SELECT count(*) FROM crm.flow_delivery WHERE run_status = 'completed'", 0).await;
    // Начать запуск нельзя, пока таблица занята: остановка застанет вызов в пути.
    let mut held = db.begin().await.unwrap();
    sqlx::raw_sql("LOCK TABLE flowman.executions IN EXCLUSIVE MODE").execute(&mut *held).await.unwrap();
    save("Slow").await;
    crm.more("SELECT count(*) FROM crm.flow_delivery WHERE status = 'sending'", 0).await;
    assert!(stop(server).await.success());
    let left: Vec<(String, i32)> = sqlx::query_as("SELECT status, attempts FROM crm.flow_delivery ORDER BY number").fetch_all(&db).await.unwrap();
    assert_eq!(left, [("done".to_string(), 1), ("pending".to_string(), 1)]);
    held.rollback().await.unwrap();

    let all = "SELECT count(*) FROM flowman.executions";
    let before = crm.number(all).await;
    let (server, address) = run("true").await;
    assert!(ask(&address, "GET", "/flowman/api/flows", "").await.starts_with("HTTP/1.1 200"));
    // Расписание успело бы сработать дважды.
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(crm.number(all).await, before);
    assert!(stop(server).await.success());
}
