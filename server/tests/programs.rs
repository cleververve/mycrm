//! Вход для программ (MC-69, `docs/program-access.md`): токен пользователя, где он действует и чем кончается. Запись по ключу —
//! в `api.rs`, рядом с импортом по ключу.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::get;
use http_body_util::BodyExt;
use mycrm_server::triggers::TIME_LIMIT;
use mycrm_server::{AppState, app, auth};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{AssertSqlSafe, PgPool};
use tower::ServiceExt;

/// `root` — администратор, `dana` — с ролью «Standard User».
struct Crm {
    app: Router,
    db: PgPool,
    cookies: HashMap<&'static str, String>,
    ids: HashMap<&'static str, String>,
}

type Headers<'a> = &'a [(&'a str, &'a str)];

fn state(db: &PgPool) -> AppState {
    AppState { db: db.clone(), secure_cookies: true, trigger_time: TIME_LIMIT, printer: env!("CARGO_BIN_EXE_mycrm-server").into(), backups: None, mail: Default::default(), flowman: Default::default(), seats: Default::default(), limits: Default::default(), health: Default::default() }
}

/// Только читает: тело ответа — текстом, чтобы искать в нём и то, чего там быть не должно.
async fn send(app: &Router, method: &str, path: &str, headers: Headers<'_>, body: Option<Value>) -> (StatusCode, String) {
    let mut request = Request::builder().method(method).uri(path).header("content-type", "application/json");
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let request = request.body(Body::from(body.map(|b| b.to_string()).unwrap_or_default())).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

fn parsed(text: &str) -> Value {
    if text.is_empty() { Value::Null } else { serde_json::from_str(text).unwrap_or_else(|_| panic!("not JSON: {text}")) }
}

fn bearer(token: &str) -> String {
    format!("Bearer {token}")
}

impl Crm {
    async fn new(db: &PgPool) -> Self {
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
            let session = auth::create_session(db, &id).await.unwrap();
            cookies.insert(name, format!("{}={session}", auth::SESSION_COOKIE));
            ids.insert(name, id);
        }
        Crm { app: app(state(db)), db: db.clone(), cookies, ids }
    }

    /// Запрос человека: в своей сессии.
    async fn call(&self, who: &str, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let (status, text) = send(&self.app, method, &format!("/api/{path}"), &[("cookie", &self.cookies[who])], body).await;
        (status, parsed(&text))
    }

    async fn ok(&self, who: &str, method: &str, path: &str, body: Option<Value>) -> Value {
        let (status, answer) = self.call(who, method, path, body).await;
        assert!(status.is_success(), "{who} {method} {path}: {status} {answer}");
        answer
    }

    async fn refused(&self, who: &str, method: &str, path: &str, body: Option<Value>) -> (u16, String, Value) {
        let (status, answer) = self.call(who, method, path, body).await;
        assert!(!status.is_success(), "{who} {method} {path}: {answer}");
        (status.as_u16(), answer["error"]["code"].as_str().unwrap().to_string(), answer["error"]["field"].clone())
    }

    /// Запрос программы: ни cookie, ни `Origin`. Токена нет ни в одном ответе.
    async fn program(&self, token: &str, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let (status, text) = send(&self.app, method, &format!("/api/{path}"), &[("authorization", &bearer(token))], body).await;
        assert!(!text.contains(token) && !text.contains("mcrm_"), "{method} {path}: {text}");
        (status, parsed(&text))
    }

    fn tokens(&self, who: &str) -> String {
        format!("users/{}/tokens", self.ids[who])
    }

    /// Новый токен: он сам и его Id.
    async fn token(&self, who: &str) -> (String, String) {
        let made = self.ok("root", "POST", &self.tokens(who), Some(json!({ "name": "Flowman", "expires_in_days": 365 }))).await;
        (made["token"].as_str().unwrap().to_string(), made["id"].as_str().unwrap().to_string())
    }

    async fn sql(&self, sql: &str) {
        sqlx::raw_sql(AssertSqlSafe(sql.to_string())).execute(&self.db).await.unwrap_or_else(|e| panic!("{sql}: {e}"));
    }
}

const REFUSED: &str = "unauthorized";

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_token_is_shown_once_and_kept_as_a_hash(db: PgPool) {
    let crm = Crm::new(&db).await;
    let path = crm.tokens("dana");
    let made = crm.ok("root", "POST", &path, Some(json!({ "name": "  Flowman ", "expires_in_days": 30 }))).await;
    let token = made["token"].as_str().unwrap();
    let secret = token.strip_prefix("mcrm_").unwrap();
    assert!(secret.len() == 64 && secret.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')), "{token}");
    assert_eq!((&made["name"], &made["hint"], &made["last_used_at"]), (&json!("Flowman"), &json!(&token[65..]), &Value::Null));
    assert_eq!(made["created_by"], json!({ "id": crm.ids["root"], "name": "root" }));

    // В базе — только SHA-256; срок — от этой минуты.
    let (hash, whole_row, lasts): (Vec<u8>, String, bool) = sqlx::query_as(
        "SELECT token_hash, to_jsonb(t)::text, expires_at = created_at + interval '30 days' FROM crm.api_token t",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(hash, Sha256::digest(token.as_bytes()).to_vec());
    assert!(!whole_row.contains(&secret[..60]) && lasts, "{whole_row}");

    // Перечень его уже не показывает; новые сверху.
    let endless = crm.ok("root", "POST", &path, Some(json!({ "name": "Endless", "expires_in_days": null }))).await;
    assert_eq!(endless["expires_at"], Value::Null);
    assert_ne!(endless["token"], made["token"]);
    let list = crm.ok("root", "GET", &path, None).await;
    let without_token = |mut made: Value| {
        made.as_object_mut().unwrap().remove("token").unwrap();
        made
    };
    assert_eq!(list, json!({ "tokens": [without_token(endless), without_token(made.clone())] }));
    assert_eq!(crm.ok("root", "GET", &crm.tokens("root"), None).await, json!({ "tokens": [] }));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn tokens_are_managed_by_administrators(db: PgPool) {
    let crm = Crm::new(&db).await;
    let path = crm.tokens("dana");
    let body = |name: &str, days: Value| Some(json!({ "name": name, "expires_in_days": days }));
    let (_, id) = crm.token("dana").await;

    // Не администратору — ни своих, ни чужих.
    for who in ["dana", "root"] {
        let path = crm.tokens(who);
        for (method, path, body) in [("GET", path.clone(), None), ("POST", path.clone(), body("x", json!(1))), ("DELETE", format!("{path}/{id}"), None)] {
            assert_eq!(crm.refused("dana", method, &path, body).await.0, 403, "{method} {path}");
        }
    }

    for (name, days, field) in [("", json!(1), "name"), ("  ", json!(1), "name"), (&"я".repeat(81), json!(1), "name"), ("x", json!(0), "expires_in_days"),
        ("x", json!(-1), "expires_in_days"), ("x", json!(3651), "expires_in_days")]
    {
        assert_eq!(crm.refused("root", "POST", &path, body(name, days.clone())).await, (400, "validation_failed".into(), json!(field)), "{name} {days}");
    }
    // Срок, о котором забыли, — не бессрочный токен.
    for body in [json!({ "name": "x" }), json!({ "name": "x", "expires_in_days": 1.5 }), json!({ "name": "x", "expires_in_days": 1, "user_id": "y" })] {
        assert_eq!(crm.refused("root", "POST", &path, Some(body.clone())).await.1, "invalid_body", "{body}");
    }
    for (name, days) in [("я".repeat(80), 1), ("x".into(), 3650)] {
        crm.ok("root", "POST", &path, body(&name, json!(days))).await;
    }

    // Кому токена не дают.
    let system: String = sqlx::query_scalar("SELECT crm.system_user_id()::text").fetch_one(&db).await.unwrap();
    assert_eq!(crm.refused("root", "POST", &format!("users/{system}/tokens"), body("x", json!(1))).await.1, "invalid_value");
    let dana = format!("records/app_user/{}", crm.ids["dana"]);
    crm.ok("root", "PATCH", &dana, Some(json!({ "is_active": false }))).await;
    assert_eq!(crm.refused("root", "POST", &path, body("x", json!(1))).await.1, "user_inactive");
    crm.ok("root", "PATCH", &dana, Some(json!({ "is_active": true }))).await;
    crm.ok("root", "DELETE", &dana, None).await;
    assert_eq!(crm.refused("root", "POST", &path, body("x", json!(1))).await.0, 404);
    crm.ok("root", "POST", &format!("{dana}/undelete"), None).await;
    for path in ["users/nobody/tokens", "users/005000000000zzzAAA/tokens"] {
        assert_eq!(crm.refused("root", "POST", path, body("x", json!(1))).await.0, 404);
        assert_eq!(crm.refused("root", "GET", path, None).await.0, 404);
    }

    // Отозвать можно только токен этого пользователя, и один раз.
    assert_eq!(crm.refused("root", "DELETE", &format!("{}/{id}", crm.tokens("root")), None).await.0, 404);
    assert_eq!(crm.refused("root", "DELETE", &format!("{path}/not-an-id"), None).await.0, 404);
    crm.ok("root", "DELETE", &format!("{path}/{id}"), None).await;
    assert_eq!(crm.refused("root", "DELETE", &format!("{path}/{id}"), None).await.0, 404);
    assert_eq!(crm.ok("root", "GET", &path, None).await["tokens"].as_array().unwrap().len(), 2);
}

/// Двадцать — и когда просят разом: второй ждёт первого и считает с ним.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_user_has_at_most_twenty_tokens(db: PgPool) {
    let crm = Crm::new(&db).await;
    for _ in 0..19 {
        crm.token("dana").await;
    }
    // Чужой запрос создал двадцатый, но ещё не закончил.
    let mut other = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crm.app_user WHERE id = $1 FOR NO KEY UPDATE").bind(&crm.ids["dana"]).execute(&mut *other).await.unwrap();
    sqlx::query("INSERT INTO crm.api_token (user_id, name, token_hash, hint) VALUES ($1, 'Twentieth', sha256('made up'), 'made')")
        .bind(&crm.ids["dana"])
        .execute(&mut *other)
        .await
        .unwrap();
    let (app, cookie, path) = (crm.app.clone(), crm.cookies["root"].clone(), format!("/api/{}", crm.tokens("dana")));
    let asked = tokio::spawn(async move { send(&app, "POST", &path, &[("cookie", &cookie)], Some(json!({ "name": "x", "expires_in_days": 1 }))).await });
    let waits = "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock')";
    for _ in 0..2_000 {
        if asked.is_finished() || sqlx::query_scalar(waits).fetch_one(&db).await.unwrap() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    other.commit().await.unwrap();
    let (status, text) = asked.await.unwrap();
    assert_eq!((status, &parsed(&text)["error"]["code"]), (StatusCode::BAD_REQUEST, &json!("too_many_tokens")), "{text}");
    // У другого пользователя счёт свой.
    crm.token("root").await;
}

/// Маршруты сервера: (метод, путь) из текста `app()`.
fn routes() -> Vec<(&'static str, String)> {
    let source = include_str!("../src/lib.rs");
    let source = &source[source.find("Router::new()").unwrap()..source.find(".with_state(state)").unwrap()];
    let mut found = Vec::new();
    for route in source.split(".route(").skip(1) {
        let path = route.split('"').nth(1).unwrap();
        for (call, method) in [("get(", "GET"), ("post(", "POST"), ("put(", "PUT"), ("patch(", "PATCH"), ("delete(", "DELETE")] {
            if route.match_indices(call).any(|(at, _)| !route[..at].ends_with(|c: char| c.is_alphanumeric() || c == '_' || c == ':')) {
                found.push((method, path.to_string()));
            }
        }
    }
    found
}

/// Договор (`docs/program-access.md`), а не список сервера: разойдутся — тест упадёт.
fn is_for_programs(method: &str, path: &str) -> bool {
    path.starts_with("/api/records/") && path != "/api/records/{object}/{id}/translations" && !path.starts_with("/api/records/{object}/{id}/flows")
        || (method, path) == ("POST", "/api/flow-runs/{call}")
        || matches!((method, path), ("GET", "/api/objects" | "/api/objects/{object}" | "/api/me" | "/api/search" | "/api/phone-matches") | ("POST", "/api/names"))
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_token_opens_only_the_records(db: PgPool) {
    let crm = Crm::new(&db).await;
    let (token, _) = crm.token("root").await;
    let routes = routes();
    assert!(routes.len() > 150, "{}", routes.len());
    let paths: std::collections::BTreeSet<&String> = routes.iter().map(|(_, path)| path).collect();
    for path in paths {
        let uri = path.split('/').map(|part| if part.starts_with('{') { "none" } else { part }).collect::<Vec<_>>().join("/");
        for method in ["GET", "POST", "PUT", "PATCH", "DELETE"] {
            let is_route = routes.contains(&(method, path.clone()));
            // Список прочитан верно: без входа сервер знает ровно эти методы.
            let (status, _) = send(&crm.app, method, &uri, &[], None).await;
            assert_eq!(status != StatusCode::METHOD_NOT_ALLOWED, is_route, "{method} {path}: {status}");

            let (status, text) = send(&crm.app, method, &uri, &[("authorization", &bearer(&token))], Some(json!({}))).await;
            let refused = status == StatusCode::FORBIDDEN && parsed(&text)["error"]["code"] == "not_for_programs";
            if is_route {
                assert_eq!(refused, !is_for_programs(method, path), "{method} {path}: {status} {text}");
                assert_ne!(status, StatusCode::UNAUTHORIZED, "{method} {path}");
            }
        }
    }
    // Выход не закрыл сессию, хотя cookie пришёл вместе с токеном.
    let both = [("authorization", bearer(&token)), ("cookie", crm.cookies["root"].clone())].map(|(name, value)| (name, value));
    let both: Vec<(&str, &str)> = both.iter().map(|(name, value)| (*name, value.as_str())).collect();
    assert_eq!(send(&crm.app, "POST", "/api/auth/logout", &both, None).await.0, StatusCode::FORBIDDEN);
    crm.ok("root", "GET", "me", None).await;
    // `HEAD` — тот же `GET`.
    assert_eq!(crm.program(&token, "HEAD", "me", None).await.0, StatusCode::OK);
}

/// Отказ токену — на языке запроса, как прочие отказы; язык самого пользователя для программы ничего не значит.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_token_is_refused_in_the_language_of_the_request(db: PgPool) {
    let crm = Crm::new(&db).await;
    let (token, _) = crm.token("dana").await;
    crm.ok("dana", "PUT", "me/language", Some(json!({ "language": "uk" }))).await;
    let cases = [
        (bearer("mcrm_made_up"), 401, "this API token is not accepted: ask an administrator for a new one", "цей токен API не приймається: попросіть в адміністратора новий"),
        (
            bearer(&token),
            403,
            "an API token works only with records and descriptions of objects: sign in to the CRM to do this",
            "токен API діє лише для записів і описів об’єктів: щоб зробити це, увійдіть у CRM",
        ),
    ];
    for (token, status, english, ukrainian) in &cases {
        for (headers, expected) in [(vec![("authorization", token.as_str())], english), (vec![("authorization", token.as_str()), ("x-language", "uk")], ukrainian)] {
            let (got, text) = send(&crm.app, "GET", "/api/languages", &headers, None).await;
            assert_eq!((got.as_u16(), &parsed(&text)["error"]["message"]), (*status, &json!(expected)), "{headers:?}");
        }
    }
}

/// Программа, которая о языке молчит, получает одно и то же, какой бы язык ни был у её пользователя и у компании: названия — исходные.
/// С `X-Language` переводятся подписи и сообщения, а имена полей, значения и коды — нет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn the_language_of_the_user_does_not_change_the_answers(db: PgPool) {
    let crm = Crm::new(&db).await;
    let (token, _) = crm.token("root").await;
    let product = crm.ok("root", "POST", "records/product", Some(json!({ "name": "Dock" }))).await["id"].as_str().unwrap().to_string();
    crm.ok("root", "PUT", &format!("records/product/{product}/translations"), Some(json!({ "language": "uk", "texts": { "name": "Док" } }))).await;
    crm.ok("root", "POST", "records/lead", Some(json!({ "last_name": "Roe", "company": "Acme", "status": "New" }))).await;

    let answers = async |language: Option<&str>| {
        let mut said = Vec::new();
        for (method, path, body) in [
            ("GET", "objects".to_string(), None),
            ("GET", "objects/lead".to_string(), None),
            ("GET", "records/lead".to_string(), None),
            ("GET", "records/product".to_string(), None),
            ("GET", format!("records/product/{product}"), None),
            ("GET", "search?q=Dock".to_string(), None),
            ("POST", "names".to_string(), Some(json!({ "ids": [product] }))),
            ("POST", "records/lead".to_string(), Some(json!({}))),
        ] {
            let bearer = bearer(&token);
            let mut headers = vec![("authorization", bearer.as_str())];
            headers.extend(language.map(|code| ("x-language", code)));
            let (status, text) = send(&crm.app, method, &format!("/api/{path}"), &headers, body).await;
            let is_refusal = (method, path.as_str()) == ("POST", "records/lead");
            assert_eq!(status, if is_refusal { StatusCode::BAD_REQUEST } else { StatusCode::OK }, "{method} {path}: {text}");
            said.push((path, status, parsed(&text)));
        }
        said
    };
    let before = answers(None).await;
    crm.ok("root", "PUT", "me/language", Some(json!({ "language": "uk" }))).await;
    crm.ok("root", "PUT", "languages/company", Some(json!({ "language": "uk" }))).await;
    let after = answers(None).await;
    assert_eq!(before, after);

    let spoken = answers(Some("uk")).await;
    let of = |answers: &[(String, StatusCode, Value)], path: &str| answers.iter().find(|(asked, ..)| asked == path).unwrap().2.clone();
    let field = |answers: &[(String, StatusCode, Value)]| {
        of(answers, "objects/lead")["fields"].as_array().unwrap().iter().find(|f| f["name"] == "status").unwrap().clone()
    };
    let (source, shown) = (field(&before), field(&spoken));
    assert_ne!(source["label"], shown["label"]);
    let values = |field: &Value| field["picklist_values"].as_array().unwrap().iter().map(|v| v["value"].clone()).collect::<Vec<_>>();
    assert_eq!(values(&source), values(&shown));
    assert_eq!(of(&before, "records/lead")["records"][0]["status"], of(&spoken, "records/lead")["records"][0]["status"]);
    assert_eq!(of(&spoken, &format!("records/product/{product}"))["name"], "Dock");
    // Имена связанных записей — на языке запроса, хотя в самой записи имя осталось исходным.
    assert_eq!([&of(&before, "names")["names"][&product]["name"], &of(&spoken, "names")["names"][&product]["name"]], ["Dock", "Док"]);
    let refused = |answers: &[(String, StatusCode, Value)]| answers.last().unwrap().2["error"].clone();
    let (source, shown) = (refused(&before), refused(&spoken));
    assert_eq!((&source["code"], &source["field"]), (&shown["code"], &shown["field"]));
    assert_ne!(source["message"], shown["message"]);
}

/// Забытая проверка не пускает: без неё пользователя у запроса с токеном нет, и cookie его не заменяет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_token_nobody_checked_is_refused(db: PgPool) {
    let crm = Crm::new(&db).await;
    let (token, _) = crm.token("root").await;
    let forgetful = Router::new().route("/api/me", get(auth::me)).with_state(state(&db));
    let cookie = ("cookie", crm.cookies["root"].as_str());
    assert_eq!(send(&forgetful, "GET", "/api/me", &[cookie], None).await.0, StatusCode::OK);
    assert_eq!(send(&forgetful, "GET", "/api/me", &[cookie, ("authorization", &bearer(&token))], None).await.0, StatusCode::UNAUTHORIZED);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_bearer_header_decides_alone(db: PgPool) {
    let crm = Crm::new(&db).await;
    let (token, _) = crm.token("dana").await;
    let good = bearer(&token);
    let cookie = ("cookie", crm.cookies["root"].as_str());
    let who = async |headers: Headers<'_>| {
        let (status, text) = send(&crm.app, "GET", "/api/me", headers, None).await;
        (status.as_u16(), parsed(&text))
    };
    // Чей токен, того и права, чья бы сессия ни пришла рядом.
    assert_eq!(who(&[cookie, ("authorization", &good)]).await.1["name"], "dana");
    for spelled in [format!("bearer {token}"), format!("BEARER   {token}")] {
        assert_eq!(who(&[("authorization", &spelled)]).await.1["name"], "dana", "{spelled}");
    }

    let expected = who(&[("authorization", &bearer(&format!("mcrm_{}", "ab".repeat(32))))]).await;
    assert_eq!((expected.0, &expected.1["error"]["code"]), (401, &json!(REFUSED)));
    let session = crm.cookies["root"].split_once('=').unwrap().1;
    let bad = ["Bearer".to_string(), "Bearer ".to_string(), bearer("mcrm_"), bearer(&token[..68]), bearer(&format!("{token}0")), bearer(&token[5..]),
        bearer(&token.to_uppercase()), bearer(&format!("{token} {token}")), bearer(session), bearer(&format!("mcrm_{session}")), bearer("' OR 1=1 --")];
    for header in &bad {
        assert_eq!(who(&[cookie, ("authorization", header)]).await, expected, "{header}");
    }
    // Два заголовка — неясно, какой верен.
    assert_eq!(who(&[cookie, ("authorization", &good), ("authorization", &good)]).await, expected);
    assert_eq!(who(&[cookie, ("authorization", "Basic eDp5"), ("authorization", &bad[0])]).await, expected);
    // Прочие виды `Authorization` — не для сервера: их ставят посредники.
    assert_eq!(who(&[cookie, ("authorization", "Basic eDp5")]).await.1["name"], "root");
    assert_eq!(who(&[cookie, ("authorization", "Bearerless x")]).await.1["name"], "root");
    assert_eq!(who(&[("authorization", "Basic eDp5")]).await.0, 401);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_token_stops_at_once(db: PgPool) {
    let crm = Crm::new(&db).await;
    let (token, id) = crm.token("dana").await;
    let dana = format!("records/app_user/{}", crm.ids["dana"]);
    let unknown = crm.program(&format!("mcrm_{}", "ab".repeat(32)), "GET", "me", None).await;
    let works = async |yes: bool, why: &str| {
        let answer = crm.program(&token, "GET", "me", None).await;
        if yes {
            assert_eq!(answer.0, StatusCode::OK, "{why}: {}", answer.1);
        } else {
            // Почему токен не подошёл, ответ не говорит.
            assert_eq!(answer, unknown, "{why}");
        }
    };
    works(true, "new").await;
    crm.ok("root", "PATCH", &dana, Some(json!({ "is_active": false }))).await;
    works(false, "the user is switched off").await;
    crm.ok("root", "PATCH", &dana, Some(json!({ "is_active": true }))).await;
    works(true, "the user is back").await;
    crm.ok("root", "DELETE", &dana, None).await;
    works(false, "the user is in the recycle bin").await;
    crm.ok("root", "POST", &format!("{dana}/undelete"), None).await;
    works(true, "the user is restored").await;
    crm.sql("UPDATE crm.api_token SET expires_at = now()").await;
    works(false, "expired").await;
    crm.sql("UPDATE crm.api_token SET expires_at = now() + interval '1 minute'").await;
    works(true, "not yet expired").await;
    crm.sql("UPDATE crm.api_token SET expires_at = NULL").await;
    works(true, "without an end").await;
    crm.ok("root", "DELETE", &format!("{}/{id}", crm.tokens("dana")), None).await;
    works(false, "revoked").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn the_last_use_is_noted_now_and_then(db: PgPool) {
    let crm = Crm::new(&db).await;
    let (token, _) = crm.token("dana").await;
    let ago = async || {
        let list = crm.ok("root", "GET", &crm.tokens("dana"), None).await;
        let seconds: Option<f64> = sqlx::query_scalar("SELECT extract(epoch FROM now() - last_used_at)::float8 FROM crm.api_token").fetch_one(&db).await.unwrap();
        assert_eq!(list["tokens"][0]["last_used_at"].is_null(), seconds.is_none());
        seconds
    };
    assert_eq!(ago().await, None);
    crm.program(&token, "GET", "me", None).await;
    assert!(ago().await.unwrap() < 200.0);
    // Запись — не на каждый запрос.
    crm.sql("UPDATE crm.api_token SET last_used_at = now() - interval '4 minutes'").await;
    crm.program(&token, "GET", "me", None).await;
    assert!(ago().await.unwrap() >= 240.0);
    crm.sql("UPDATE crm.api_token SET last_used_at = now() - interval '6 minutes'").await;
    crm.program(&token, "GET", "me", None).await;
    assert!(ago().await.unwrap() < 200.0);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_program_has_the_rights_of_its_user(db: PgPool) {
    let crm = Crm::new(&db).await;
    let (token, _) = crm.token("dana").await;
    crm.ok("root", "PUT", "objects/account/sharing", Some(json!({ "sharing": "private" }))).await;
    let role = crm.ok("root", "GET", &format!("records/app_user/{}", crm.ids["dana"]), None).await["role_id"].as_str().unwrap().to_string();
    let levels = json!({ "fields": { "account": { "industry": "none", "phone": "read" } } });
    crm.ok("root", "PUT", &format!("roles/{role}/permissions"), Some(levels)).await;
    let foreign = crm.ok("root", "POST", "records/account", Some(json!({ "name": "Foreign", "industry": "Mining" }))).await;
    let foreign = format!("records/account/{}", foreign["id"].as_str().unwrap());

    // Ни `Origin`, ни `Sec-Fetch-Site` программа не шлёт. Запись — на имя пользователя.
    let (status, own) = crm.program(&token, "POST", "records/account", Some(json!({ "name": "Own" }))).await;
    assert_eq!((status, &own["owner_id"], &own["created_by_id"]), (StatusCode::CREATED, &json!(crm.ids["dana"]), &json!(crm.ids["dana"])), "{own}");
    assert!(own.get("industry").is_none() && own.get("phone").is_some(), "{own}");
    let own = format!("records/account/{}", own["id"].as_str().unwrap());

    let refused = [
        ("GET", foreign.as_str(), None, 404, "not_found"),
        ("PATCH", &foreign, Some(json!({ "name": "Mine" })), 404, "not_found"),
        ("PATCH", &own, Some(json!({ "industry": "Mining" })), 400, "unknown_field"),
        ("PATCH", &own, Some(json!({ "phone": "1" })), 400, "read_only_field"),
        ("POST", "records/role", Some(json!({ "name": "Mine" })), 403, "forbidden"),
    ];
    for (method, path, body, status, code) in refused {
        let (got, answer) = crm.program(&token, method, path, body).await;
        assert_eq!((got.as_u16(), &answer["error"]["code"]), (status, &json!(code)), "{method} {path}: {answer}");
    }
    let list = crm.program(&token, "GET", "records/account", None).await.1;
    assert_eq!((&list["total"], &list["records"][0]["name"]), (&json!(1), &json!("Own")));
    let described = crm.program(&token, "GET", "objects/account", None).await.1;
    assert!(described["fields"].as_array().unwrap().iter().all(|f| f["name"] != "industry"));
}

/// Токен не открывает чужому сайту дороги, которой раньше не было.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn requests_from_other_sites_are_still_refused(db: PgPool) {
    let crm = Crm::new(&db).await;
    let (token, _) = crm.token("dana").await;
    let good = bearer(&token);
    let cookie = ("cookie", crm.cookies["dana"].as_str());
    let foreign = ("sec-fetch-site", "cross-site");
    for headers in [&[cookie, foreign][..], &[cookie, foreign, ("authorization", "Basic eDp5")], &[foreign, ("authorization", &good)]] {
        let (status, text) = send(&crm.app, "POST", "/api/records/account", headers, Some(json!({ "name": "Forged" }))).await;
        assert_eq!((status, &parsed(&text)["error"]["code"]), (StatusCode::FORBIDDEN, &json!("cross_site_request")));
    }
    assert_eq!(crm.ok("root", "GET", "records/account", None).await["total"], 0);
}

/// Правка программы — событие, как и любая другая; `ignored_user` гасит его, и флоу себя не запускает (`docs/flows.md`).
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_change_by_a_program_starts_flows_that_do_not_ignore_it(db: PgPool) {
    let crm = Crm::new(&db).await;
    let (token, _) = crm.token("dana").await;
    crm.ok("root", "PATCH", "objects/account/fields/account_number", Some(json!({ "external_id": true }))).await;
    for (label, ignored) in [("Hears all", Value::Null), ("Ignores dana", json!(crm.ids["dana"]))] {
        let flow = json!({ "label": label, "is_active": true, "events": ["created", "changed"], "watched_fields": [], "sent_fields": ["phone"],
            "ignored_user_id": ignored, "url": "https://flows.example/webhook/made-up", "secret": "made-up secret for the tests" });
        crm.ok("root", "POST", "objects/account/flows", Some(flow)).await;
    }
    let path = "records/account/by/account_number/A-1";
    assert_eq!(crm.program(&token, "PUT", path, Some(json!({ "name": "Acme" }))).await.0, StatusCode::CREATED);
    assert_eq!(crm.program(&token, "PUT", path, Some(json!({ "phone": "1" }))).await.0, StatusCode::OK);
    crm.ok("root", "PUT", path, Some(json!({ "phone": "2" }))).await;
    let events: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT s.label, d.event, d.user_id::text FROM crm.flow_delivery d JOIN crm.flow_subscription s ON s.id = d.subscription_id ORDER BY s.label, d.number",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    let event = |label: &str, event: &str, who: &str| (label.to_string(), event.to_string(), crm.ids[who].clone());
    assert_eq!(events, [event("Hears all", "created", "dana"), event("Hears all", "changed", "dana"), event("Hears all", "changed", "root"),
        event("Ignores dana", "changed", "root")]);
}

#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Ни самый подробный журнал, ни отказ базы токена не называют.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn the_log_never_has_a_token(db: PgPool) {
    let log = Log::default();
    let writer = log.clone();
    tracing_subscriber::fmt().with_max_level(tracing::Level::TRACE).with_ansi(false).with_writer(move || writer.clone()).init();
    let crm = Crm::new(&db).await;
    let (token, _) = crm.token("dana").await;
    crm.program(&token, "GET", "me", None).await;
    crm.program(&token, "GET", "backups", None).await;
    crm.sql("ALTER TABLE crm.api_token RENAME COLUMN expires_at TO moved").await;
    assert_eq!(crm.program(&token, "GET", "me", None).await.0, StatusCode::INTERNAL_SERVER_ERROR);
    let text = String::from_utf8_lossy(&log.0.lock().unwrap()).into_owned();
    assert!(text.contains("database error"), "the log is empty");
    assert!(!text.contains(&token[5..]) && !text.contains(&token[..40]));
}
