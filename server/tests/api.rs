//! Интеграционные тесты API на настоящем PostgreSQL.
//!
//! Запуск: `DATABASE_URL=postgres://... cargo test`. Каждый тест получает свою
//! чистую базу с применёнными миграциями (её создаёт и удаляет `sqlx::test`).

use axum::Router;
use axum::body::Body;
use axum::extract::Request as AxumRequest;
use axum::http::header::{COOKIE, SET_COOKIE};
use axum::http::{HeaderMap, HeaderValue, Request, StatusCode};
use axum::middleware::{self, Next};
use http_body_util::BodyExt;
use mycrm_server::{AppState, app, auth};
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;

async fn system_user(db: &PgPool) -> String {
    sqlx::query_scalar("SELECT crm.system_user_id()::text").fetch_one(db).await.unwrap()
}

/// Приложение без сессии: так его видит тот, кто ещё не вошёл.
fn anonymous_app(db: &PgPool) -> Router {
    app(AppState { db: db.clone(), secure_cookies: true })
}

/// Выполняет команду с параметром-id пользователя от имени системного пользователя.
async fn as_system(db: &PgPool, sql: &'static str, id: &str) {
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(sql).bind(id).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
}

/// Приложение, где все запросы идут в сессии системного пользователя с правами
/// администратора: её cookie добавляется к каждому запросу, у которого своей нет.
async fn test_app(db: &PgPool) -> Router {
    let system = system_user(db).await;
    as_system(db, "UPDATE crm.app_user SET is_admin = true WHERE id = $1", &system).await;
    let token = auth::create_session(db, &system).await.unwrap();
    let cookie = HeaderValue::from_str(&format!("{}={token}", auth::SESSION_COOKIE)).unwrap();
    anonymous_app(db).layer(middleware::from_fn(move |mut request: AxumRequest, next: Next| {
        let cookie = cookie.clone();
        async move {
            request.headers_mut().entry(COOKIE).or_insert(cookie);
            next.run(request).await
        }
    }))
}

async fn call(app: &Router, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
    let (status, _, json) = call_with(app, method, uri, body, &[]).await;
    (status, json)
}

/// Запрос с дополнительными заголовками; возвращает и заголовки ответа.
async fn call_with(
    app: &Router,
    method: &str,
    uri: &str,
    body: Option<Value>,
    headers: &[(&str, &str)],
) -> (StatusCode, HeaderMap, Value) {
    let mut request = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let request = match body {
        Some(body) => request
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap(),
        None => request.body(Body::empty()).unwrap(),
    };
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let json = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (status, headers, json)
}

/// Создаёт пользователя с паролем и ролью «Standard User»; возвращает его id.
async fn user_with_password(db: &PgPool, username: &str, password: &str) -> String {
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let id: String =
        sqlx::query_scalar(
            "INSERT INTO crm.app_user (name, username, role_id)
             SELECT $1, $1, id FROM crm.role WHERE name = 'Standard User' RETURNING id::text",
        )
        .bind(username)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    auth::set_password(db, &id, password, None).await.unwrap();
    id
}

/// Входит и возвращает заголовок `Cookie` новой сессии.
async fn sign_in(app: &Router, username: &str, password: &str) -> String {
    let body = json!({ "username": username, "password": password });
    let (status, headers, body) = call_with(app, "POST", "/api/auth/login", Some(body), &[]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let cookie = headers[SET_COOKIE].to_str().unwrap();
    cookie.split(';').next().unwrap().to_string()
}

async fn me_status(app: &Router, cookie: &str) -> StatusCode {
    call_with(app, "GET", "/api/me", None, &[("cookie", cookie)]).await.0
}

/// Значение для строки запроса: всё, кроме букв и цифр, — в виде `%XX`.
fn percent_encode(text: &str) -> String {
    text.bytes()
        .map(|b| if b.is_ascii_alphanumeric() { char::from(b).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// Параметр `filter` из списка условий, соединённых «и».
fn filter_param(conditions: Value) -> String {
    format!("filter={}", percent_encode(&json!({ "conditions": conditions }).to_string()))
}

fn field<'a>(described: &'a Value, name: &str) -> &'a Value {
    described["fields"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["name"] == name)
        .unwrap_or_else(|| panic!("field {name} not described"))
}

fn error_code(body: &Value) -> &str {
    body["error"]["code"].as_str().unwrap_or_else(|| panic!("not an error body: {body}"))
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn requests_need_a_session(db: PgPool) {
    let app = anonymous_app(&db);
    let user = system_user(&db).await;
    let record = format!("/api/records/app_user/{user}");
    let undelete = format!("{record}/undelete");
    let routes = [
        ("GET", "/api/objects"),
        ("POST", "/api/objects"),
        ("GET", "/api/objects/account"),
        ("POST", "/api/objects/account/fields"),
        ("PUT", "/api/objects/account/fields/type/picklist-values"),
        ("GET", "/api/records/account"),
        ("POST", "/api/records/account"),
        ("GET", record.as_str()),
        ("PATCH", record.as_str()),
        ("DELETE", record.as_str()),
        ("POST", undelete.as_str()),
        ("GET", "/api/recycle-bin"),
        ("GET", "/api/recycle-bin/deleted-by"),
        ("POST", "/api/names"),
        ("GET", "/api/me"),
        ("POST", "/api/auth/password"),
        ("PUT", "/api/users/005000000000001AAA/password"),
    ];
    for (method, uri) in routes {
        let (status, body) = call(&app, method, uri, Some(json!({}))).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri}");
        assert_eq!(error_code(&body), "unauthorized", "{method} {uri}");
    }

    // Cookie, которую сервер не выдавал, сессией не считается.
    let made_up = format!("{}={}", auth::SESSION_COOKIE, "ab".repeat(32));
    for cookie in [made_up.as_str(), "mycrm_session=", "mycrm_session=' OR 1=1 --", "other=1"] {
        assert_eq!(me_status(&app, cookie).await, StatusCode::UNAUTHORIZED, "{cookie}");
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn sign_in_and_out(db: PgPool) {
    let app = anonymous_app(&db);
    let id = user_with_password(&db, "Dana", "correct horse").await;

    for (username, password) in [("dana", "wrong horse"), ("nobody", "correct horse"), ("dana", "")] {
        let body = json!({ "username": username, "password": password });
        let (status, headers, body) = call_with(&app, "POST", "/api/auth/login", Some(body), &[]).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{username}");
        assert_eq!(error_code(&body), "invalid_credentials", "same answer for any wrong pair");
        assert!(!headers.contains_key(SET_COOKIE));
    }

    // Имя пользователя — без учёта регистра и пробелов по краям.
    let body = json!({ "username": " DANA ", "password": "correct horse" });
    let (status, headers, body) = call_with(&app, "POST", "/api/auth/login", Some(body), &[]).await;
    assert_eq!(status, StatusCode::OK);
    // `system_user_id` — служебный пользователь (MC-18: клиент не предлагает его в получатели).
    let system = system_user(&db).await;
    assert_eq!(
        body,
        json!({ "id": id, "name": "Dana", "username": "Dana", "is_admin": false, "system_user_id": system,
            "manages_pricing": false })
    );
    let set_cookie = headers[SET_COOKIE].to_str().unwrap();
    for attribute in ["Path=/", "HttpOnly", "SameSite=Strict", "Secure", "Max-Age=2592000"] {
        assert!(set_cookie.split("; ").any(|a| a == attribute), "{attribute} in {set_cookie}");
    }
    let cookie = set_cookie.split(';').next().unwrap();
    let token = cookie.strip_prefix("mycrm_session=").unwrap();
    assert_eq!(token.len(), 64);

    let (status, _, me) = call_with(&app, "GET", "/api/me", None, &[("cookie", cookie)]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me["username"], "Dana");
    assert_eq!(me, body, "/api/me answers as the sign-in did");

    // Записи создаются от имени вошедшего.
    let (status, _, account) = call_with(
        &app,
        "POST",
        "/api/records/account",
        Some(json!({ "name": "Acme" })),
        &[("cookie", cookie)],
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{account}");
    assert_eq!(account["created_by_id"], id.as_str());
    assert_eq!(account["owner_id"], id.as_str());

    // В базе нет ни пароля, ни токена в открытом виде.
    let (hash, sessions_with_raw_token): (String, i64) = sqlx::query_as(
        "SELECT (SELECT password_hash FROM crm.user_password WHERE user_id = $1),
                (SELECT count(*) FROM crm.session
                  WHERE encode(token_hash, 'hex') = $2 OR token_hash = convert_to($2, 'UTF8'))",
    )
    .bind(&id)
    .bind(token)
    .fetch_one(&db)
    .await
    .unwrap();
    assert!(hash.starts_with("$argon2id$"), "{hash}");
    assert!(!hash.contains("correct horse"));
    assert_eq!(sessions_with_raw_token, 0);

    // Вторая сессия того же пользователя живёт сама по себе.
    let other = sign_in(&app, "dana", "correct horse").await;
    assert_ne!(other, cookie);

    let (status, headers, _) =
        call_with(&app, "POST", "/api/auth/logout", None, &[("cookie", cookie)]).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let cleared = headers[SET_COOKIE].to_str().unwrap();
    assert!(cleared.starts_with("mycrm_session=;") && cleared.contains("Max-Age=0"), "{cleared}");
    assert_eq!(me_status(&app, cookie).await, StatusCode::UNAUTHORIZED, "the cookie no longer works");
    assert_eq!(me_status(&app, &other).await, StatusCode::OK);

    // Выход без сессии — не ошибка.
    let (status, _, _) = call_with(&app, "POST", "/api/auth/logout", None, &[]).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn plain_http_cookie_is_opt_in(db: PgPool) {
    user_with_password(&db, "dana", "correct horse").await;
    let app = app(AppState { db, secure_cookies: false });
    let body = json!({ "username": "dana", "password": "correct horse" });
    let (_, headers, _) = call_with(&app, "POST", "/api/auth/login", Some(body), &[]).await;
    let set_cookie = headers[SET_COOKIE].to_str().unwrap();
    assert!(set_cookie.contains("HttpOnly") && !set_cookie.contains("Secure"), "{set_cookie}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn failed_sign_ins_lock_the_account(db: PgPool) {
    let app = anonymous_app(&db);
    let id = user_with_password(&db, "dana", "correct horse").await;
    let attempt = |password: &'static str| {
        let app = app.clone();
        async move {
            let body = json!({ "username": "dana", "password": password });
            let (status, _, body) = call_with(&app, "POST", "/api/auth/login", Some(body), &[]).await;
            (status, body)
        }
    };

    // Четыре промаха, затем верный пароль: счётчик сбрасывается.
    for _ in 0..4 {
        assert_eq!(attempt("wrong").await.0, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(attempt("correct horse").await.0, StatusCode::OK);

    for _ in 0..5 {
        assert_eq!(attempt("wrong").await.0, StatusCode::UNAUTHORIZED);
    }
    let (status, body) = attempt("correct horse").await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "even the right password waits");
    assert_eq!(error_code(&body), "too_many_attempts");

    // Чужое имя блокировку не задевает, а несуществующее не блокируется вовсе.
    user_with_password(&db, "eve", "another pass").await;
    assert_eq!(sign_in(&app, "eve", "another pass").await.len(), "mycrm_session=".len() + 64);
    for _ in 0..6 {
        let body = json!({ "username": "ghost", "password": "wrong" });
        let (status, _, _) = call_with(&app, "POST", "/api/auth/login", Some(body), &[]).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    // Пауза прошла — верный пароль снова подходит.
    sqlx::query("UPDATE crm.user_password SET locked_until = now() - interval '1 second' WHERE user_id = $1")
        .bind(&id)
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(attempt("correct horse").await.0, StatusCode::OK);
    let (failed, locked): (i32, bool) = sqlx::query_as(
        "SELECT failed_attempts, locked_until IS NOT NULL FROM crm.user_password WHERE user_id = $1",
    )
    .bind(&id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!((failed, locked), (0, false));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn sessions_end(db: PgPool) {
    let app = anonymous_app(&db);
    let id = user_with_password(&db, "dana", "correct horse").await;
    // Выполняет команду с параметром-id пользователя от имени системного пользователя.
    let set = |sql: &'static str| {
        let db = db.clone();
        let id = id.clone();
        async move {
            let mut tx = db.begin().await.unwrap();
            sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)")
                .execute(&mut *tx)
                .await
                .unwrap();
            sqlx::query(sql).bind(&id).execute(&mut *tx).await.unwrap();
            tx.commit().await.unwrap();
        }
    };

    // Срок жизни.
    let cookie = sign_in(&app, "dana", "correct horse").await;
    set("UPDATE crm.session SET expires_at = now() + interval '1 minute' WHERE user_id = $1").await;
    assert_eq!(me_status(&app, &cookie).await, StatusCode::OK);
    set("UPDATE crm.session SET expires_at = now() - interval '1 second' WHERE user_id = $1").await;
    assert_eq!(me_status(&app, &cookie).await, StatusCode::UNAUTHORIZED);

    // Простой: запрос продлевает сессию, неделя без запросов её закрывает.
    let cookie = sign_in(&app, "dana", "correct horse").await;
    set("UPDATE crm.session SET last_seen_at = now() - interval '6 days' WHERE user_id = $1").await;
    assert_eq!(me_status(&app, &cookie).await, StatusCode::OK);
    let fresh: bool = sqlx::query_scalar(
        "SELECT bool_and(last_seen_at > now() - interval '1 minute') FROM crm.session
          WHERE user_id = $1 AND expires_at > now()",
    )
    .bind(&id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert!(fresh, "the request moved last_seen_at");
    set("UPDATE crm.session SET last_seen_at = now() - interval '8 days' WHERE user_id = $1").await;
    assert_eq!(me_status(&app, &cookie).await, StatusCode::UNAUTHORIZED);

    // Следующий вход убирает отжившие сессии.
    let cookie = sign_in(&app, "dana", "correct horse").await;
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.session").fetch_one(&db).await.unwrap();
    assert_eq!(left, 1);

    // Отключённый пользователь: сессия не работает, войти нельзя.
    set("UPDATE crm.app_user SET is_active = false WHERE id = $1").await;
    assert_eq!(me_status(&app, &cookie).await, StatusCode::UNAUTHORIZED);
    let body = json!({ "username": "dana", "password": "correct horse" });
    let (status, _, body) = call_with(&app, "POST", "/api/auth/login", Some(body), &[]).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(error_code(&body), "invalid_credentials");

    // Включили обратно, отправили в корзину: то же самое.
    set("UPDATE crm.app_user SET is_active = true WHERE id = $1").await;
    assert_eq!(me_status(&app, &cookie).await, StatusCode::OK);
    set("SELECT crm.delete_record($1)").await;
    assert_eq!(me_status(&app, &cookie).await, StatusCode::UNAUTHORIZED);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn password_change(db: PgPool) {
    let app = anonymous_app(&db);
    user_with_password(&db, "dana", "correct horse").await;
    let here = sign_in(&app, "dana", "correct horse").await;
    let elsewhere = sign_in(&app, "dana", "correct horse").await;
    let change = |current: &'static str, new: &'static str| {
        let app = app.clone();
        let here = here.clone();
        async move {
            let body = json!({ "current_password": current, "new_password": new });
            let (status, _, body) =
                call_with(&app, "POST", "/api/auth/password", Some(body), &[("cookie", &here)]).await;
            (status, body)
        }
    };

    let (status, body) = change("wrong horse", "battery staple").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error_code(&body), "wrong_password");
    assert_eq!(body["error"]["field"], "current_password");

    let (status, body) = change("correct horse", "short").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error_code(&body), "weak_password");
    assert_eq!(body["error"]["field"], "new_password");

    assert_eq!(me_status(&app, &elsewhere).await, StatusCode::OK, "nothing changed yet");

    let (status, body) = change("correct horse", "battery staple").await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    assert_eq!(me_status(&app, &here).await, StatusCode::OK, "this session stays");
    assert_eq!(me_status(&app, &elsewhere).await, StatusCode::UNAUTHORIZED, "the others are closed");

    let body = json!({ "username": "dana", "password": "correct horse" });
    let (status, _, _) = call_with(&app, "POST", "/api/auth/login", Some(body), &[]).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "the old password is gone");
    sign_in(&app, "dana", "battery staple").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn only_administrators_manage_schema_and_users(db: PgPool) {
    let app = anonymous_app(&db);
    let admin_id = user_with_password(&db, "root", "admin password").await;
    as_system(&db, "UPDATE crm.app_user SET is_admin = true WHERE id = $1", &admin_id).await;
    let dana_id = user_with_password(&db, "dana", "correct horse").await;
    let admin = sign_in(&app, "root", "admin password").await;
    let dana = sign_in(&app, "dana", "correct horse").await;
    let call_as = |cookie: &str, method: &'static str, uri: String, body: Option<Value>| {
        let app = app.clone();
        let cookie = cookie.to_string();
        async move {
            let (status, _, body) = call_with(&app, method, &uri, body, &[("cookie", &cookie)]).await;
            (status, body)
        }
    };
    let dana_record = format!("/api/records/app_user/{dana_id}");
    let admin_record = format!("/api/records/app_user/{admin_id}");

    // Обычный пользователь: схема и пользователи закрыты для записи.
    let denied = [
        ("POST", "/api/objects".to_string(), json!({ "name": "project", "label": "Project" })),
        ("POST", "/api/objects/account/fields".to_string(), json!({ "name": "tier", "type": "text", "label": "Tier" })),
        ("PUT", "/api/objects/account/fields/type/picklist-values".to_string(), json!([{ "value": "x" }])),
        ("POST", "/api/records/app_user".to_string(), json!({ "name": "Eve", "username": "eve" })),
        ("PATCH", dana_record.clone(), json!({ "is_admin": true })),
        ("PATCH", dana_record.clone(), json!({ "name": "Dana R." })),
        ("PATCH", admin_record.clone(), json!({ "is_active": false })),
        ("DELETE", admin_record.clone(), Value::Null),
        ("POST", format!("{admin_record}/undelete"), Value::Null),
        ("PUT", format!("/api/users/{admin_id}/password"), json!({ "password": "taken over 1" })),
        ("PUT", format!("/api/users/{dana_id}/password"), json!({ "password": "my new pass" })),
    ];
    for (method, uri, body) in denied {
        let body = if body.is_null() { None } else { Some(body) };
        let (status, answer) = call_as(&dana, method, uri.clone(), body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {uri}: {answer}");
        assert_eq!(error_code(&answer), "forbidden", "{method} {uri}");
    }
    let (_, me) = call_as(&dana, "GET", "/api/me".into(), None).await;
    assert_eq!(me["is_admin"], false, "nothing was granted");
    assert_eq!(me["name"], "dana");
    sign_in(&app, "root", "admin password").await;

    // Читать схему и пользователей, работать с остальными записями может каждый.
    for uri in ["/api/objects", "/api/objects/app_user", "/api/records/app_user", dana_record.as_str()] {
        let (status, _) = call_as(&dana, "GET", uri.to_string(), None).await;
        assert_eq!(status, StatusCode::OK, "{uri}");
    }
    let (status, account) =
        call_as(&dana, "POST", "/api/records/account".into(), Some(json!({ "name": "Acme" }))).await;
    assert_eq!(status, StatusCode::CREATED, "{account}");

    // Администратор: схема.
    let (status, body) = call_as(
        &admin,
        "POST",
        "/api/objects/account/fields".into(),
        Some(json!({ "name": "tier", "type": "text", "label": "Tier" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    // Администратор заводит пользователя и задаёт ему пароль.
    let (status, eve) = call_as(
        &admin,
        "POST",
        "/api/records/app_user".into(),
        Some(json!({ "name": "Eve", "username": "eve" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{eve}");
    assert_eq!(eve["is_admin"], false);
    let eve_id = eve["id"].as_str().unwrap();
    let eve_password = format!("/api/users/{eve_id}/password");

    let (status, body) = call_as(&admin, "PUT", eve_password.clone(), Some(json!({ "password": "short" }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error_code(&body), "weak_password");
    assert_eq!(body["error"]["field"], "password");
    let (status, _) = call_as(
        &admin,
        "PUT",
        "/api/users/005000000000999AAA/password".into(),
        Some(json!({ "password": "long enough" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, body) =
        call_as(&admin, "PUT", eve_password.clone(), Some(json!({ "password": "first password" }))).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    let eve_cookie = sign_in(&app, "eve", "first password").await;

    // Новый пароль закрывает сессии этого пользователя и снимает блокировку.
    for _ in 0..5 {
        let body = json!({ "username": "eve", "password": "wrong" });
        call_with(&app, "POST", "/api/auth/login", Some(body), &[]).await;
    }
    let (status, _) =
        call_as(&admin, "PUT", eve_password.clone(), Some(json!({ "password": "second password" }))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(me_status(&app, &eve_cookie).await, StatusCode::UNAUTHORIZED);
    assert_eq!(me_status(&app, &admin).await, StatusCode::OK, "the administrator stays signed in");
    let eve_cookie = sign_in(&app, "eve", "second password").await;

    // Права выдаются и отзываются сразу, без повторного входа.
    let eve_record = format!("/api/records/app_user/{eve_id}");
    let new_object = json!({ "name": "project", "label": "Project" });
    let (status, _) = call_as(&eve_cookie, "POST", "/api/objects".into(), Some(new_object.clone())).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, body) = call_as(&admin, "PATCH", eve_record.clone(), Some(json!({ "is_admin": true }))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (status, body) = call_as(&eve_cookie, "POST", "/api/objects".into(), Some(new_object)).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let (status, _) = call_as(&admin, "PATCH", eve_record.clone(), Some(json!({ "is_admin": false }))).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = call_as(
        &eve_cookie,
        "POST",
        "/api/objects".into(),
        Some(json!({ "name": "task", "label": "Task" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Себя администратор не может ни отключить, ни лишить прав, ни удалить.
    for body in [json!({ "is_admin": false }), json!({ "is_active": false }), json!({ "is_admin": true })] {
        let (status, answer) = call_as(&admin, "PATCH", admin_record.clone(), Some(body.clone())).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{body}: {answer}");
    }
    let (status, _) = call_as(&admin, "DELETE", admin_record.clone(), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, body) = call_as(&admin, "PATCH", admin_record.clone(), Some(json!({ "name": "Root" }))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["is_admin"], true);

    // Свой пароль этим же путём: текущая сессия остаётся.
    let (status, _) = call_as(
        &admin,
        "PUT",
        format!("/api/users/{admin_id}/password"),
        Some(json!({ "password": "new admin password" })),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(me_status(&app, &admin).await, StatusCode::OK);

    // Другого пользователя — можно и отключить, и удалить.
    let (status, _) = call_as(&admin, "PATCH", dana_record.clone(), Some(json!({ "is_active": false }))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(me_status(&app, &dana).await, StatusCode::UNAUTHORIZED);
    let (status, _) = call_as(&admin, "DELETE", eve_record, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn master_detail(db: PgPool) {
    let app = test_app(&db).await;
    for (name, label) in [("invoice", "Invoice"), ("invoice_line", "Invoice Line"), ("line_note", "Line Note")] {
        let (status, body) =
            call(&app, "POST", "/api/objects", Some(json!({ "name": name, "label": label }))).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
    }
    let master_field = |parent: &str| {
        json!({ "name": format!("{parent}_id"), "type": "masterdetail", "label": "Master", "references": parent })
    };
    let (status, line) =
        call(&app, "POST", "/api/objects/invoice_line/fields", Some(master_field("invoice"))).await;
    assert_eq!(status, StatusCode::CREATED, "{line}");
    let described = field(&line, "invoice_id");
    assert_eq!(described["type"], "masterdetail");
    assert_eq!(described["references"], "invoice");
    assert_eq!(described["required"], true, "required even though the request did not say so");
    let (status, body) =
        call(&app, "POST", "/api/objects/line_note/fields", Some(master_field("invoice_line"))).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    // Главный объект знает своих дочерних.
    let (_, invoice) = call(&app, "GET", "/api/objects/invoice", None).await;
    assert_eq!(
        invoice["child_relationships"],
        json!([{ "object": "invoice_line", "field": "invoice_id", "type": "masterdetail" }])
    );
    let (_, account) = call(&app, "GET", "/api/objects/account", None).await;
    let children = account["child_relationships"].as_array().unwrap();
    assert!(children.contains(&json!({ "object": "contact", "field": "account_id", "type": "lookup" })));

    // Связь без объекта, с собой и по кругу.
    let (status, body) = call(
        &app,
        "POST",
        "/api/objects/invoice/fields",
        Some(json!({ "name": "x_id", "type": "masterdetail", "label": "X" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    for parent in ["invoice", "line_note"] {
        let (status, body) = call(&app, "POST", "/api/objects/invoice/fields", Some(master_field(parent))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{parent}: {body}");
        assert_eq!(error_code(&body), "rejected");
    }

    let create = |object: &'static str, body: Value| {
        let app = app.clone();
        async move { call(&app, "POST", &format!("/api/records/{object}"), Some(body)).await }
    };
    let (_, first) = create("invoice", json!({ "name": "INV-1" })).await;
    let (_, second) = create("invoice", json!({ "name": "INV-2" })).await;
    let (first, second) = (first["id"].as_str().unwrap(), second["id"].as_str().unwrap());

    // Дочерняя запись: главная обязательна, должна существовать и не меняется.
    let (status, body) = create("invoice_line", json!({ "name": "orphan" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error_code(&body), "required_field");
    assert_eq!(body["error"]["field"], "invoice_id");
    let (status, body) = create("invoice_line", json!({ "name": "x", "invoice_id": "a00000000000999AAA" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    let (status, line) = create("invoice_line", json!({ "name": "Line 1", "invoice_id": first })).await;
    assert_eq!(status, StatusCode::CREATED, "{line}");
    let line_id = line["id"].as_str().unwrap();
    let (_, other_line) = create("invoice_line", json!({ "name": "Line 2", "invoice_id": second })).await;
    let other_line_id = other_line["id"].as_str().unwrap();
    let (status, note) = create("line_note", json!({ "name": "Note", "invoice_line_id": line_id })).await;
    assert_eq!(status, StatusCode::CREATED, "{note}");
    let note_id = note["id"].as_str().unwrap();

    let line_uri = format!("/api/records/invoice_line/{line_id}");
    let note_uri = format!("/api/records/line_note/{note_id}");
    let invoice_uri = format!("/api/records/invoice/{first}");
    let (status, body) = call(&app, "PATCH", &line_uri, Some(json!({ "invoice_id": second }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(error_code(&body), "rejected");
    let (status, body) =
        call(&app, "PATCH", &line_uri, Some(json!({ "name": "Line 1a", "invoice_id": first }))).await;
    assert_eq!(status, StatusCode::OK, "the same master is not a change: {body}");

    // Главная в корзину — дочерние всех уровней следом; чужие остаются.
    let (status, _) = call(&app, "DELETE", &invoice_uri, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(call(&app, "GET", &line_uri, None).await.0, StatusCode::NOT_FOUND);
    assert_eq!(call(&app, "GET", &note_uri, None).await.0, StatusCode::NOT_FOUND);
    let (_, lines) = call(&app, "GET", "/api/records/invoice_line", None).await;
    assert_eq!(lines["total"], 1);
    assert_eq!(lines["records"][0]["id"], other_line_id);

    // Пока главная в корзине: дочернюю не восстановить и новую не создать.
    let (status, body) = call(&app, "POST", &format!("{line_uri}/undelete"), None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!(error_code(&body), "master_in_recycle_bin");
    let (status, _) = create("invoice_line", json!({ "name": "late", "invoice_id": first })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Восстановление главной возвращает всех.
    let (status, _) = call(&app, "POST", &format!("{invoice_uri}/undelete"), None).await;
    assert_eq!(status, StatusCode::OK);
    let (status, line) = call(&app, "GET", &line_uri, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(line["name"], "Line 1a");
    assert_eq!(call(&app, "GET", &note_uri, None).await.0, StatusCode::OK);

    // Окончательное удаление главной уносит дочерних насовсем.
    call(&app, "DELETE", &invoice_uri, None).await;
    let (status, body) = call(&app, "DELETE", &format!("{invoice_uri}?permanent=true"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    let left: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM crm.invoice_line), (SELECT count(*) FROM crm.line_note)",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(left, (1, 0), "only the other invoice's line is left");

    // К объекту с записями связь master-detail уже не добавить.
    let (status, body) = call(
        &app,
        "POST",
        "/api/objects/invoice_line/fields",
        Some(json!({ "name": "account_id", "type": "masterdetail", "label": "Account", "references": "account" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert!(body["error"]["message"].as_str().unwrap().contains("has records"), "{body}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn cross_site_writes_are_rejected(db: PgPool) {
    let app = test_app(&db).await;
    let account = json!({ "name": "Acme" });

    for site in ["cross-site", "same-site"] {
        let headers = [("sec-fetch-site", site)];
        let (status, _, body) =
            call_with(&app, "POST", "/api/records/account", Some(account.clone()), &headers).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{site}");
        assert_eq!(error_code(&body), "cross_site_request");
        let (status, _, _) = call_with(&app, "POST", "/api/auth/logout", None, &headers).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{site}");
    }
    let (_, list) = call(&app, "GET", "/api/records/account", None).await;
    assert_eq!(list["total"], 0, "nothing was created");
    assert_eq!(call(&app, "GET", "/api/me", None).await.0, StatusCode::OK, "nobody was signed out");

    // Свой сайт, адресная строка и клиенты вне браузера проходят; чтение — всегда.
    for site in ["same-origin", "none"] {
        let (status, _, _) = call_with(
            &app,
            "POST",
            "/api/records/account",
            Some(account.clone()),
            &[("sec-fetch-site", site)],
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{site}");
    }
    let (status, _, _) =
        call_with(&app, "GET", "/api/records/account", None, &[("sec-fetch-site", "cross-site")]).await;
    assert_eq!(status, StatusCode::OK);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn standard_objects_are_described(db: PgPool) {
    let app = test_app(&db).await;

    let (status, body) = call(&app, "GET", "/api/objects", None).await;
    assert_eq!(status, StatusCode::OK);
    let names: Vec<&str> =
        body["objects"].as_array().unwrap().iter().map(|o| o["name"].as_str().unwrap()).collect();
    assert_eq!(
        names,
        [
            "account",
            "contact",
            "contracted_price",
            "user_group",
            "lead",
            "opportunity",
            "opportunity_product",
            "pricebook",
            "pricebook_entry",
            "product",
            "quote",
            "quote_line",
            "role",
            "subscription",
            "app_user"
        ],
        "sorted by label"
    );

    let (status, account) = call(&app, "GET", "/api/objects/account", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(account["label"], "Account");
    assert_eq!(account["key_prefix"], "001");
    // Поля идут в порядке колонок, поля просмотров — в конце.
    let order: Vec<&str> =
        account["fields"].as_array().unwrap().iter().map(|f| f["name"].as_str().unwrap()).collect();
    assert_eq!(&order[..3], ["id", "name", "is_deleted"]);
    assert_eq!(&order[order.len() - 2..], ["last_referenced_date", "last_viewed_date"]);

    let revenue = field(&account, "annual_revenue");
    assert_eq!(revenue["type"], "decimal");
    assert_eq!(revenue["precision"], 18);
    assert_eq!(revenue["scale"], 2);
    assert_eq!(field(&account, "parent_id")["references"], "account");
    assert_eq!(field(&account, "owner_id")["references"], "app_user");
    assert_eq!(field(&account, "id")["read_only"], true);
    assert_eq!(field(&account, "type")["picklist_values"][0]["value"], "Prospect");
    assert_eq!(field(&account, "annual_revenue")["rollup"], Value::Null);
    assert_eq!(field(&account, "phone")["picklist_values"], Value::Null);

    let (_, contact) = call(&app, "GET", "/api/objects/contact", None).await;
    assert_eq!(field(&contact, "last_name")["required"], true);
    assert_eq!(field(&contact, "last_name")["length"], 80);
    assert_eq!(field(&contact, "name")["read_only"], true);

    let (status, body) = call(&app, "GET", "/api/objects/nope", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error_code(&body), "not_found");
    // Служебные таблицы схемы объектами не являются.
    let (status, _) = call(&app, "GET", "/api/objects/field", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call(&app, "GET", "/api/records/object_type", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_name_tab_is_reserved(db: PgPool) {
    let app = test_app(&db).await;
    let (status, _) = call(&app, "POST", "/api/objects", Some(json!({ "name": "gadget", "label": "Gadget" }))).await;
    assert_eq!(status, StatusCode::CREATED);
    for kind in ["text", "integer"] {
        let field = json!({ "name": "tab", "type": kind, "label": "Tab" });
        let (status, body) = call(&app, "POST", "/api/objects/gadget/fields", Some(field)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(error_code(&body), "validation_failed");
        assert_eq!(body["error"]["message"], "\"tab\" is reserved", "{body}");
    }
    // Похожее имя допустимо.
    let field = json!({ "name": "tab_field", "type": "text", "label": "Tab" });
    let (status, body) = call(&app, "POST", "/api/objects/gadget/fields", Some(field)).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn rollup_fields(db: PgPool) {
    let app = test_app(&db).await;
    for (name, label) in [("invoice", "Invoice"), ("invoice_line", "Invoice Line")] {
        let (status, body) =
            call(&app, "POST", "/api/objects", Some(json!({ "name": name, "label": label }))).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
    }
    for body in [
        json!({ "name": "invoice_id", "type": "masterdetail", "label": "Invoice", "references": "invoice" }),
        json!({ "name": "amount", "type": "decimal", "label": "Amount", "precision": 10, "scale": 2 }),
        json!({ "name": "note", "type": "text", "label": "Note" }),
    ] {
        let (status, body) = call(&app, "POST", "/api/objects/invoice_line/fields", Some(body)).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
    }
    let add = |body: Value| call(&app, "POST", "/api/objects/invoice/fields", Some(body));

    // Сводное поле описывается типом результата и тем, что оно считает.
    let (status, invoice) = add(json!({
        "name": "total", "type": "rollup", "label": "Total",
        "rollup": { "object": "invoice_line", "function": "sum", "field": "amount" }
    }))
    .await;
    assert_eq!(status, StatusCode::CREATED, "{invoice}");
    let total = field(&invoice, "total");
    assert_eq!(total["type"], "decimal");
    assert_eq!(total["scale"], 2);
    assert_eq!(total["read_only"], true);
    assert_eq!(total["required"], false);
    assert_eq!(
        total["rollup"],
        json!({ "object": "invoice_line", "relationship": "invoice_id", "function": "sum", "field": "amount" })
    );
    assert_eq!(field(&invoice, "name")["rollup"], Value::Null);
    let (status, invoice) = add(json!({
        "name": "line_count", "type": "rollup", "label": "Lines",
        "rollup": { "object": "invoice_line", "function": "count", "relationship": "invoice_id" }
    }))
    .await;
    assert_eq!(status, StatusCode::CREATED, "{invoice}");
    assert_eq!(field(&invoice, "line_count")["type"], "integer");
    assert_eq!(field(&invoice, "line_count")["rollup"]["field"], Value::Null);

    // Неверные описания отклоняются и ничего не создают.
    let rejected = [
        (json!({ "name": "x", "type": "rollup", "label": "X" }), StatusCode::BAD_REQUEST, "validation_failed"),
        (
            json!({ "name": "x", "type": "decimal", "label": "X",
                    "rollup": { "object": "invoice_line", "function": "count" } }),
            StatusCode::BAD_REQUEST,
            "validation_failed",
        ),
        (
            json!({ "name": "x", "type": "rollup", "label": "X",
                    "rollup": { "object": "nope", "function": "count" } }),
            StatusCode::NOT_FOUND,
            "not_found",
        ),
        (
            json!({ "name": "x", "type": "rollup", "label": "X",
                    "rollup": { "object": "account", "function": "count" } }),
            StatusCode::BAD_REQUEST,
            "rejected",
        ),
        (
            json!({ "name": "x", "type": "rollup", "label": "X",
                    "rollup": { "object": "invoice_line", "function": "sum", "field": "note" } }),
            StatusCode::BAD_REQUEST,
            "rejected",
        ),
        (
            json!({ "name": "x", "type": "rollup", "label": "X",
                    "rollup": { "object": "invoice_line", "function": "avg", "field": "amount" } }),
            StatusCode::BAD_REQUEST,
            "rejected",
        ),
        (
            json!({ "name": "total", "type": "rollup", "label": "Again",
                    "rollup": { "object": "invoice_line", "function": "count" } }),
            StatusCode::BAD_REQUEST,
            "rejected",
        ),
    ];
    for (body, expected_status, expected_code) in rejected {
        let (status, response) = add(body.clone()).await;
        assert_eq!(status, expected_status, "{body} -> {response}");
        assert_eq!(error_code(&response), expected_code, "{body} -> {response}");
    }
    let (_, invoice) = call(&app, "GET", "/api/objects/invoice", None).await;
    assert!(invoice["fields"].as_array().unwrap().iter().all(|f| f["name"] != "x"));

    // Значение считает база; записать его нельзя.
    let (status, inv) = call(&app, "POST", "/api/records/invoice", Some(json!({ "name": "INV-1" }))).await;
    assert_eq!(status, StatusCode::CREATED, "{inv}");
    let inv_id = inv["id"].as_str().unwrap().to_string();
    assert_eq!(inv["total"], json!(0.0));
    assert_eq!(inv["line_count"], 0);
    let inv_path = format!("/api/records/invoice/{inv_id}");
    let (status, body) = call(&app, "PATCH", &inv_path, Some(json!({ "total": 5 }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error_code(&body), "read_only_field");
    let (status, body) =
        call(&app, "POST", "/api/records/invoice", Some(json!({ "name": "INV-2", "line_count": 3 }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    let mut lines = Vec::new();
    for amount in [10.5, 4.25] {
        let (status, line) = call(
            &app,
            "POST",
            "/api/records/invoice_line",
            Some(json!({ "name": "L", "invoice_id": inv_id, "amount": amount })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{line}");
        lines.push(line["id"].as_str().unwrap().to_string());
    }
    let totals = || async {
        let (_, inv) = call(&app, "GET", &inv_path, None).await;
        (inv["total"].as_f64().unwrap(), inv["line_count"].as_i64().unwrap())
    };
    assert_eq!(totals().await, (14.75, 2));
    let line_path = format!("/api/records/invoice_line/{}", lines[0]);
    let (status, _) = call(&app, "PATCH", &line_path, Some(json!({ "amount": 20 }))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(totals().await, (24.25, 2));
    let (status, _) = call(&app, "DELETE", &line_path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(totals().await, (4.25, 1));
    let (status, _) = call(&app, "POST", &format!("{line_path}/undelete"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(totals().await, (24.25, 2));

    // По сводному полю можно сортировать список, как по обычному числу.
    let (status, list) = call(&app, "GET", "/api/records/invoice?sort=-total", None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!(list["records"][0]["total"], json!(24.25));

    // Две связи с одним объектом: без названия поля-связи сводное поле не создать.
    let (status, body) = call(
        &app,
        "POST",
        "/api/objects/invoice_line/fields",
        Some(json!({ "name": "corrects_id", "type": "lookup", "label": "Corrects", "references": "invoice" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let (status, body) = add(json!({
        "name": "corrections", "type": "rollup", "label": "Corrections",
        "rollup": { "object": "invoice_line", "function": "count" }
    }))
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(error_code(&body), "rejected");
    let (status, invoice) = add(json!({
        "name": "corrections", "type": "rollup", "label": "Corrections",
        "rollup": { "object": "invoice_line", "function": "count", "relationship": "corrects_id" }
    }))
    .await;
    assert_eq!(status, StatusCode::CREATED, "{invoice}");
    assert_eq!(field(&invoice, "corrections")["rollup"]["relationship"], "corrects_id");
    let (status, _) = call(&app, "PATCH", &line_path, Some(json!({ "corrects_id": inv_id }))).await;
    assert_eq!(status, StatusCode::OK);
    let (_, inv) = call(&app, "GET", &inv_path, None).await;
    assert_eq!((inv["corrections"].as_i64(), inv["line_count"].as_i64()), (Some(1), Some(2)));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn related_records(db: PgPool) {
    let app = test_app(&db).await;
    let create = |object: &'static str, body: Value| {
        let app = &app;
        async move {
            let (status, record) = call(app, "POST", &format!("/api/records/{object}"), Some(body)).await;
            assert_eq!(status, StatusCode::CREATED, "{object}: {record}");
            record["id"].as_str().unwrap().to_string()
        }
    };
    let acme = create("account", json!({ "name": "Acme" })).await;
    let globex = create("account", json!({ "name": "Globex" })).await;
    let ann = create("contact", json!({ "last_name": "Ann", "account_id": acme })).await;
    let bob = create("contact", json!({ "last_name": "Bob", "account_id": acme, "reports_to_id": ann })).await;
    create("contact", json!({ "last_name": "Cid", "account_id": globex })).await;
    create("contact", json!({ "last_name": "Dee" })).await;
    let binned = create("contact", json!({ "last_name": "Eve", "account_id": acme })).await;
    let (status, _) = call(&app, "DELETE", &format!("/api/records/contact/{binned}"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let names = |list: &Value| -> Vec<String> {
        list["records"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap().to_string()).collect()
    };
    let by = |field: &str, id: &str| filter_param(json!([{ "field": field, "op": "eq", "value": id }]));
    let by_acme = by("account_id", &acme);
    let (status, list) = call(&app, "GET", &format!("/api/records/contact?{by_acme}"), None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!(names(&list), ["Ann", "Bob"]);
    assert_eq!(list["total"], 2);
    // Вместе с поиском, сортировкой и страницами.
    let (_, list) =
        call(&app, "GET", &format!("/api/records/contact?{by_acme}&sort=-name&limit=1"), None).await;
    assert_eq!(names(&list), ["Bob"]);
    assert_eq!(list["total"], 2);
    let (_, list) = call(&app, "GET", &format!("/api/records/contact?{by_acme}&q=an"), None).await;
    assert_eq!(names(&list), ["Ann"]);
    // Другое поле-связь того же объекта.
    let (_, list) =
        call(&app, "GET", &format!("/api/records/contact?{}", by("reports_to_id", &ann)), None).await;
    assert_eq!(names(&list), ["Bob"]);
    let (_, list) =
        call(&app, "GET", &format!("/api/records/contact?{}", by("reports_to_id", &bob)), None).await;
    assert_eq!(list["total"], 0);
    // Без фильтра — все записи.
    let (_, list) = call(&app, "GET", "/api/records/contact", None).await;
    assert_eq!(list["total"], 4);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn sales_objects(db: PgPool) {
    let app = test_app(&db).await;
    let create = |object: &'static str, body: Value| {
        let app = &app;
        async move {
            let (status, record) = call(app, "POST", &format!("/api/records/{object}"), Some(body)).await;
            assert_eq!(status, StatusCode::CREATED, "{object}: {record}");
            record
        }
    };

    // Описание: сумма сделки — сводное поле, вычисляемые поля строки — только для чтения.
    let (_, opportunity) = call(&app, "GET", "/api/objects/opportunity", None).await;
    assert_eq!(opportunity["key_prefix"], "006");
    assert_eq!(
        field(&opportunity, "amount")["rollup"],
        json!({ "object": "opportunity_product", "relationship": "opportunity_id",
                "function": "sum", "field": "total_price" })
    );
    assert_eq!(field(&opportunity, "amount")["read_only"], true);
    assert_eq!(field(&opportunity, "stage")["required"], true);
    let stages = field(&opportunity, "stage")["picklist_values"].as_array().unwrap();
    assert_eq!(stages.len(), 10);
    assert_eq!(stages[0]["value"], "Prospecting");
    assert_eq!(stages[0]["default"], true);
    assert!(opportunity["child_relationships"].as_array().unwrap().contains(
        &json!({ "object": "opportunity_product", "field": "opportunity_id", "type": "masterdetail" })
    ));
    let (_, line_meta) = call(&app, "GET", "/api/objects/opportunity_product", None).await;
    assert_eq!(field(&line_meta, "opportunity_id")["type"], "masterdetail");
    assert_eq!(field(&line_meta, "pricebook_entry_id")["required"], true);
    assert_eq!(field(&line_meta, "total_price")["read_only"], true);
    assert_eq!(field(&line_meta, "product_id")["read_only"], true);
    assert_eq!(field(&line_meta, "unit_price")["required"], false, "defaults to the list price");
    let (_, entry_meta) = call(&app, "GET", "/api/objects/pricebook_entry", None).await;
    assert_eq!(field(&entry_meta, "pricebook_id")["type"], "masterdetail");
    assert_eq!(field(&entry_meta, "product_id")["type"], "masterdetail");
    assert_eq!(field(&entry_meta, "name")["read_only"], true);
    let (_, lead_meta) = call(&app, "GET", "/api/objects/lead", None).await;
    assert_eq!(field(&lead_meta, "name")["read_only"], true);
    assert_eq!(field(&lead_meta, "company")["required"], true);

    // Lead.
    let lead = create("lead", json!({ "first_name": "Ann", "last_name": "Lee", "company": "Globex" })).await;
    assert_eq!(lead["name"], "Ann Lee");
    assert_eq!(lead["status"], "Open - Not Contacted");
    let (_, me) = call(&app, "GET", "/api/me", None).await;
    assert_eq!(lead["owner_id"], me["id"], "the owner defaults to the current user");
    let (status, body) = call(&app, "POST", "/api/records/lead", Some(json!({ "last_name": "Lee" }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"]["field"], "company", "{body}");

    // Продукт, цена в стандартном прайс-листе, сделка.
    let (_, books) = call(&app, "GET", "/api/records/pricebook", None).await;
    assert_eq!(books["records"].as_array().unwrap().len(), 1);
    assert_eq!(books["records"][0]["name"], "Standard Price Book");
    let book_id = books["records"][0]["id"].as_str().unwrap().to_string();
    let (_, product_meta) = call(&app, "GET", "/api/objects/product", None).await;
    assert_eq!(field(&product_meta, "is_active")["default_checked"], true);
    assert_eq!(field(&product_meta, "is_deleted")["default_checked"], false);
    assert_eq!(field(&product_meta, "name")["default_checked"], Value::Null);
    let product = create("product", json!({ "name": "Laptop", "product_code": "LT-1" })).await;
    assert_eq!(product["is_active"], true);
    let product_id = product["id"].as_str().unwrap().to_string();
    let entry = create(
        "pricebook_entry",
        json!({ "pricebook_id": book_id, "product_id": product_id, "unit_price": 1000 }),
    )
    .await;
    assert_eq!(entry["name"], "Laptop (Standard Price Book)");
    let entry_id = entry["id"].as_str().unwrap().to_string();
    let (status, body) = call(
        &app,
        "POST",
        "/api/records/pricebook_entry",
        Some(json!({ "pricebook_id": book_id, "product_id": product_id, "unit_price": 5 })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "one price per product and price book: {body}");
    // Строку прайс-листа находит поиск по названию продукта.
    let (_, found) = call(&app, "GET", "/api/records/pricebook_entry?q=lapt", None).await;
    assert_eq!(found["records"][0]["id"], entry_id.as_str(), "{found}");

    let account = create("account", json!({ "name": "Acme" })).await;
    let opp = create(
        "opportunity",
        json!({ "name": "Big deal", "account_id": account["id"], "close_date": "2027-03-31",
                "stage": "Prospecting", "pricebook_id": book_id }),
    )
    .await;
    assert_eq!(opp["amount"], json!(0.0));
    let opp_id = opp["id"].as_str().unwrap().to_string();
    let opp_path = format!("/api/records/opportunity/{opp_id}");
    let amount = || async {
        let (_, opp) = call(&app, "GET", &opp_path, None).await;
        opp["amount"].as_f64().unwrap()
    };

    // Строки сделки: цена и продукт приходят из прайс-листа, сумма сделки — из строк.
    let line = create(
        "opportunity_product",
        json!({ "opportunity_id": opp_id, "pricebook_entry_id": entry_id, "quantity": 2 }),
    )
    .await;
    assert_eq!(line["product_id"], product_id.as_str());
    assert_eq!(line["unit_price"], json!(1000.0));
    assert_eq!(line["total_price"], json!(2000.0));
    assert_eq!(amount().await, 2000.0);
    let line_path = format!("/api/records/opportunity_product/{}", line["id"].as_str().unwrap());
    let (status, line) =
        call(&app, "PATCH", &line_path, Some(json!({ "unit_price": 900, "discount": 10, "quantity": 3 }))).await;
    assert_eq!(status, StatusCode::OK, "{line}");
    assert_eq!(line["total_price"], json!(2430.0));
    assert_eq!(amount().await, 2430.0);
    let (status, body) = call(&app, "PATCH", &line_path, Some(json!({ "total_price": 1 }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error_code(&body), "read_only_field");
    let (status, body) = call(&app, "PATCH", &opp_path, Some(json!({ "amount": 1 }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error_code(&body), "read_only_field");
    let (status, body) = call(&app, "PATCH", &line_path, Some(json!({ "quantity": 0 }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    create(
        "opportunity_product",
        json!({ "opportunity_id": opp_id, "pricebook_entry_id": entry_id, "quantity": 1, "unit_price": 70 }),
    )
    .await;
    assert_eq!(amount().await, 2500.0);
    let (status, _) = call(&app, "DELETE", &line_path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(amount().await, 70.0);
    let (status, _) = call(&app, "POST", &format!("{line_path}/undelete"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(amount().await, 2500.0);

    // Сделка в корзину — строки следом; обратно — с той же суммой.
    let (status, _) = call(&app, "DELETE", &opp_path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, "GET", &line_path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, opp) = call(&app, "POST", &format!("{opp_path}/undelete"), None).await;
    assert_eq!(status, StatusCode::OK, "{opp}");
    assert_eq!(amount().await, 2500.0);
    let (status, _) = call(&app, "GET", &line_path, None).await;
    assert_eq!(status, StatusCode::OK);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn lead_conversion(db: PgPool) {
    let app = test_app(&db).await;
    let create = |object: &'static str, body: Value| {
        let app = &app;
        async move {
            let (status, record) = call(app, "POST", &format!("/api/records/{object}"), Some(body)).await;
            assert_eq!(status, StatusCode::CREATED, "{object}: {record}");
            record["id"].as_str().unwrap().to_string()
        }
    };
    let get = |object: &'static str, id: String| {
        let app = &app;
        async move {
            let (status, record) = call(app, "GET", &format!("/api/records/{object}/{id}"), None).await;
            assert_eq!(status, StatusCode::OK, "{object}: {record}");
            record
        }
    };
    let count = |object: &'static str| {
        let app = &app;
        async move {
            let (_, list) = call(app, "GET", &format!("/api/records/{object}"), None).await;
            list["total"].as_i64().unwrap()
        }
    };

    // Поля конвертации описаны и доступны только для чтения.
    let (_, meta) = call(&app, "GET", "/api/objects/lead", None).await;
    for name in ["is_converted", "converted_date", "converted_account_id", "converted_contact_id", "converted_opportunity_id"] {
        assert_eq!(field(&meta, name)["read_only"], true, "{name}");
    }
    assert_eq!(field(&meta, "converted_account_id")["references"], "account");

    let lead = create(
        "lead",
        json!({ "first_name": "Ann", "last_name": "Lee", "company": "Globex", "email": "ann@globex.test",
                "phone": "555", "city": "Springfield", "lead_source": "Web" }),
    )
    .await;
    let lead_path = format!("/api/records/lead/{lead}");
    let convert_path = format!("/api/leads/{lead}/convert");
    let (status, body) = call(&app, "PATCH", &lead_path, Some(json!({ "is_converted": true }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error_code(&body), "read_only_field");

    // Неверные запросы ничего не создают.
    let acme = create("account", json!({ "name": "Acme" })).await;
    let smith = create("contact", json!({ "last_name": "Smith", "account_id": acme })).await;
    let other = create("account", json!({ "name": "Other" })).await;
    let before = (count("account").await, count("contact").await, count("opportunity").await);
    let rejected = [
        (json!({ "account_id": other, "contact_id": smith }), StatusCode::BAD_REQUEST, "rejected"),
        (json!({ "account_id": "001000000000000AAA" }), StatusCode::BAD_REQUEST, "invalid_reference"),
        (json!({ "contact_id": "003000000000000AAA" }), StatusCode::BAD_REQUEST, "invalid_reference"),
        (json!({ "account_id": "nope" }), StatusCode::BAD_REQUEST, "invalid_reference"),
        (json!({ "surprise": 1 }), StatusCode::UNPROCESSABLE_ENTITY, "invalid_body"),
    ];
    for (body, expected_status, expected_code) in rejected {
        let (status, response) = call(&app, "POST", &convert_path, Some(body.clone())).await;
        assert_eq!(status, expected_status, "{body} -> {response}");
        assert_eq!(error_code(&response), expected_code, "{body} -> {response}");
    }
    let (status, _) = call(&app, "POST", "/api/leads/00Q000000000000AAA/convert", Some(json!({}))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(before, (count("account").await, count("contact").await, count("opportunity").await));
    assert_eq!(get("lead", lead.clone()).await["is_converted"], false);

    // Конвертация «всё создать»: пустые строки формы — то же, что отсутствие значений.
    let (status, result) = call(
        &app,
        "POST",
        &convert_path,
        Some(json!({ "account_id": "", "contact_id": " ", "opportunity_name": "", "status": "" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{result}");
    let id = |key: &str| result[key].as_str().unwrap().to_string();
    let account = get("account", id("account_id")).await;
    assert_eq!(account["name"], "Globex");
    assert_eq!(account["phone"], "555");
    assert_eq!(account["billing_city"], "Springfield");
    let contact = get("contact", id("contact_id")).await;
    assert_eq!(contact["name"], "Ann Lee");
    assert_eq!(contact["email"], "ann@globex.test");
    assert_eq!(contact["account_id"], account["id"]);
    let opportunity = get("opportunity", id("opportunity_id")).await;
    assert_eq!(opportunity["name"], "Globex-");
    assert_eq!(opportunity["account_id"], account["id"]);
    assert_eq!(opportunity["stage"], "Prospecting");
    assert_eq!(opportunity["lead_source"], "Web");
    let converted = get("lead", lead.clone()).await;
    assert_eq!(converted["is_converted"], true);
    assert_eq!(converted["status"], "Closed - Converted");
    assert_eq!(converted["converted_account_id"], account["id"]);
    assert_eq!(converted["converted_contact_id"], contact["id"]);
    assert_eq!(converted["converted_opportunity_id"], opportunity["id"]);

    // Конвертированный лид: повторить нельзя, править нельзя, в корзину — можно.
    let (status, body) = call(&app, "POST", &convert_path, Some(json!({}))).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(error_code(&body), "already_converted");
    let (status, body) = call(&app, "PATCH", &lead_path, Some(json!({ "title": "CEO" }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(error_code(&body), "rejected");
    assert_eq!(before.0 + 1, count("account").await);
    let (status, _) = call(&app, "DELETE", &lead_path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, "POST", &convert_path, Some(json!({}))).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "a lead in the recycle bin");

    // В существующие записи, без сделки, со своим статусом и названием сделки не нужно.
    let second = create("lead", json!({ "last_name": "Smith", "company": "ACME Inc" })).await;
    let before = (count("account").await, count("contact").await, count("opportunity").await);
    let (status, result) = call(
        &app,
        "POST",
        &format!("/api/leads/{second}/convert"),
        Some(json!({ "account_id": acme, "contact_id": smith, "create_opportunity": false, "status": "Qualified" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result, json!({ "account_id": acme, "contact_id": smith, "opportunity_id": null }));
    assert_eq!(before, (count("account").await, count("contact").await, count("opportunity").await));
    assert_eq!(get("lead", second).await["status"], "Qualified");

    // Существующий Account, новый Contact, своё название сделки.
    let third = create("lead", json!({ "last_name": "Brown", "company": "ACME Inc" })).await;
    let (status, result) = call(
        &app,
        "POST",
        &format!("/api/leads/{third}/convert"),
        Some(json!({ "account_id": acme, "opportunity_name": "Acme renewal" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{result}");
    assert_eq!(result["account_id"], acme.as_str());
    let id = |key: &str| result[key].as_str().unwrap().to_string();
    assert_eq!(get("contact", id("contact_id")).await["account_id"], acme.as_str());
    assert_eq!(get("opportunity", id("opportunity_id")).await["name"], "Acme renewal");

    // Без сессии конвертации нет.
    let (status, _) = call(&anonymous_app(&db), "POST", &convert_path, Some(json!({}))).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn record_lifecycle(db: PgPool) {
    let app = test_app(&db).await;
    let user = system_user(&db).await;

    // Создание.
    let (status, acme) = call(
        &app,
        "POST",
        "/api/records/account",
        Some(json!({ "name": "Acme", "phone": "+1 555 0100", "annual_revenue": 1234567.891,
                     "number_of_employees": 42, "type": "Anything goes" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{acme}");
    let acme_id = acme["id"].as_str().unwrap().to_string();
    assert!(acme_id.starts_with("001") && acme_id.len() == 18);
    assert_eq!(acme["owner_id"], user.as_str(), "owner defaults to the current user");
    assert_eq!(acme["created_by_id"], user.as_str());
    assert_eq!(acme["annual_revenue"], 1234567.89, "rounded to the field scale");
    assert_eq!(acme["type"], "Anything goes", "picklist values are not restricted");
    assert_eq!(acme["is_deleted"], false);
    assert_eq!(acme["last_viewed_date"], Value::Null);

    // Контакт со ссылкой на Account; Name собирается из имени и фамилии.
    let (status, john) = call(
        &app,
        "POST",
        "/api/records/contact",
        Some(json!({ "first_name": "John", "last_name": "Smith", "account_id": acme_id,
                     "birthdate": "1990-05-17" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{john}");
    let john_id = john["id"].as_str().unwrap().to_string();
    assert!(john_id.starts_with("003"));
    assert_eq!(john["name"], "John Smith");
    assert_eq!(john["birthdate"], "1990-05-17");

    // Чтение.
    let uri = format!("/api/records/account/{acme_id}");
    let (status, got) = call(&app, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(got["name"], "Acme");

    // Изменение: одно поле и несколько, в том числе очистка значения.
    let (status, updated) = call(&app, "PATCH", &uri, Some(json!({ "phone": "+1 555 0199" }))).await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["phone"], "+1 555 0199");
    assert_eq!(updated["name"], "Acme", "untouched fields stay");
    let (status, updated) =
        call(&app, "PATCH", &uri, Some(json!({ "name": "Acme Corp", "phone": null, "website": "acme.test" })))
            .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["name"], "Acme Corp");
    assert_eq!(updated["phone"], Value::Null);
    assert_eq!(updated["website"], "acme.test");
    assert_eq!(updated["number_of_employees"], 42);

    // Корзина.
    let (status, _) = call(&app, "DELETE", &format!("{uri}?permanent=true"), None).await;
    assert_eq!(status, StatusCode::CONFLICT, "a live record cannot be purged");
    let (status, _) = call(&app, "DELETE", &uri, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, "GET", &uri, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call(&app, "PATCH", &uri, Some(json!({ "phone": "1" }))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call(&app, "DELETE", &uri, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "already in the bin");
    let (_, listed) = call(&app, "GET", "/api/records/account", None).await;
    assert_eq!(listed["total"], 0);

    let (status, restored) = call(&app, "POST", &format!("{uri}/undelete"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(restored["name"], "Acme Corp");
    let (status, _) = call(&app, "POST", &format!("{uri}/undelete"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "not in the bin any more");

    // Окончательное удаление очищает lookup у контакта.
    let (status, _) = call(&app, "DELETE", &uri, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, "DELETE", &format!("{uri}?permanent=true"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, "POST", &format!("{uri}/undelete"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, john) = call(&app, "GET", &format!("/api/records/contact/{john_id}"), None).await;
    assert_eq!(john["account_id"], Value::Null);
    assert_eq!(john["name"], "John Smith");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn list_sorts_and_pages(db: PgPool) {
    let app = test_app(&db).await;
    for (name, employees) in [("Charlie", 30), ("alpha", 10), ("Bravo", 20)] {
        let (status, _) = call(
            &app,
            "POST",
            "/api/records/account",
            Some(json!({ "name": name, "number_of_employees": employees })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
    }
    let names = |body: &Value| -> Vec<String> {
        body["records"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap().to_string()).collect()
    };

    let (status, body) = call(&app, "GET", "/api/records/account", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(names(&body), ["alpha", "Bravo", "Charlie"], "by name, ignoring case, by default");
    let (_, body) = call(&app, "GET", "/api/records/account?sort=-name", None).await;
    assert_eq!(names(&body), ["Charlie", "Bravo", "alpha"]);
    assert_eq!(body["total"], 3);
    assert_eq!(body["limit"], 50);

    let (_, body) = call(&app, "GET", "/api/records/account?sort=-number_of_employees&limit=2", None).await;
    assert_eq!(names(&body), ["Charlie", "Bravo"]);
    assert_eq!(body["total"], 3, "total ignores paging");

    let (_, body) =
        call(&app, "GET", "/api/records/account?sort=-number_of_employees&limit=2&offset=2", None).await;
    assert_eq!(names(&body), ["alpha"]);

    for uri in [
        "/api/records/account?sort=nope",
        "/api/records/account?sort=name%22%3B%20DROP",
        "/api/records/account?limit=0",
        "/api/records/account?limit=501",
        "/api/records/account?offset=-1",
    ] {
        let (status, body) = call(&app, "GET", uri, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
    }
    let (status, _) = call(&app, "GET", "/api/records/nope", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn list_filters(db: PgPool) {
    let app = test_app(&db).await;
    let (status, body) =
        call(&app, "POST", "/api/objects", Some(json!({ "name": "gadget", "label": "Gadget" }))).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    for (name, kind) in [
        ("note", "text"),
        ("story", "textarea"),
        ("amount", "decimal"),
        ("qty", "integer"),
        ("active", "checkbox"),
        ("due", "date"),
        ("seen", "datetime"),
        ("color", "picklist"),
        ("tags", "multipicklist"),
    ] {
        let field = json!({ "name": name, "type": kind, "label": name });
        let (status, body) = call(&app, "POST", "/api/objects/gadget/fields", Some(field)).await;
        assert_eq!(status, StatusCode::CREATED, "{name}: {body}");
    }
    let field = json!({ "name": "maker_id", "type": "lookup", "label": "Maker", "references": "account" });
    let (status, body) = call(&app, "POST", "/api/objects/gadget/fields", Some(field)).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    let create = |object: &'static str, body: Value| {
        let app = &app;
        async move {
            let (status, record) = call(app, "POST", &format!("/api/records/{object}"), Some(body)).await;
            assert_eq!(status, StatusCode::CREATED, "{object}: {record}");
            record["id"].as_str().unwrap().to_string()
        }
    };
    let acme = create("account", json!({ "name": "Acme" })).await;
    let globex = create("account", json!({ "name": "Globex" })).await;
    let a = create(
        "gadget",
        json!({
            "name": "A", "note": "Red Door", "story": "100% wool", "amount": "10.50", "qty": 1, "active": true,
            "due": "2026-03-01", "seen": "2026-03-01T22:30:00Z", "color": "red", "tags": ["x", "y"],
            "maker_id": acme
        }),
    )
    .await;
    create(
        "gadget",
        json!({
            "name": "B", "note": "red", "story": "a_b", "amount": "10.51", "qty": 2,
            "due": "2026-03-02", "seen": "2026-03-02T12:00:00Z", "color": "Red", "tags": ["y"],
            "maker_id": globex
        }),
    )
    .await;
    // C — все поля пустые; пустой список и пустая строка тоже считаются пустыми.
    create("gadget", json!({ "name": "C", "note": "", "tags": [] })).await;
    let binned = create("gadget", json!({ "name": "D", "note": "red", "qty": 1 })).await;
    let (status, _) = call(&app, "DELETE", &format!("/api/records/gadget/{binned}"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let list = |query: String| {
        let app = &app;
        async move {
            let (status, body) = call(app, "GET", &format!("/api/records/gadget?{query}"), None).await;
            assert_eq!(status, StatusCode::OK, "{query}: {body}");
            let names: Vec<&str> =
                body["records"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap()).collect();
            assert_eq!(body["total"], names.len(), "{query}");
            names.concat()
        }
    };

    for (field, op, value, expected) in [
        ("note", "contains", json!("RED"), "AB"),
        ("note", "contains", json!("d d"), "A"),
        ("note", "not_contains", json!("door"), "BC"),
        ("note", "eq", json!("RED"), "B"),
        ("note", "ne", json!("Red"), "AC"),
        ("note", "starts_with", json!("red "), "A"),
        ("note", "ends_with", json!("DOOR"), "A"),
        ("note", "ends_with", json!("red"), "B"),
        ("note", "empty", Value::Null, "C"),
        ("note", "not_empty", Value::Null, "AB"),
        ("name", "eq", json!("b"), "B"),
        // Знаки шаблонов LIKE и кавычка — обычные символы.
        ("story", "contains", json!("%"), "A"),
        ("story", "contains", json!("_"), "B"),
        ("story", "contains", json!("' OR true --"), ""),
        ("amount", "eq", json!("10.5"), "A"),
        ("amount", "eq", json!(10.51), "B"),
        ("amount", "ne", json!("10.5"), "BC"),
        ("amount", "gt", json!("10.5"), "B"),
        ("amount", "gte", json!("10.5"), "AB"),
        ("amount", "lt", json!("10.51"), "A"),
        ("amount", "lte", json!("10.51"), "AB"),
        ("amount", "empty", Value::Null, "C"),
        // Целое поле можно сравнить и с дробным числом.
        ("qty", "gt", json!("1.5"), "B"),
        ("qty", "eq", json!(2), "B"),
        ("active", "eq", json!(true), "A"),
        ("active", "eq", json!(false), "BC"),
        ("due", "eq", json!("2026-03-01"), "A"),
        ("due", "ne", json!("2026-03-01"), "BC"),
        ("due", "gt", json!("2026-03-01"), "B"),
        ("due", "gte", json!("2026-03-01"), "AB"),
        ("due", "lt", json!("2026-03-02"), "A"),
        ("due", "lte", json!("2026-03-02"), "AB"),
        ("due", "not_empty", Value::Null, "AB"),
        ("seen", "eq", json!("2026-03-01"), "A"),
        ("seen", "gt", json!("2026-03-01"), "B"),
        ("seen", "empty", Value::Null, "C"),
        ("color", "eq", json!("red"), "A"),
        ("color", "ne", json!("red"), "BC"),
        ("color", "in", json!(["red", "Red"]), "AB"),
        ("color", "in", json!(["Red", "blue"]), "B"),
        ("color", "not_in", json!(["red"]), "BC"),
        ("color", "not_empty", Value::Null, "AB"),
        ("tags", "in", json!(["x", "z"]), "A"),
        ("tags", "in", json!(["y"]), "AB"),
        ("tags", "not_in", json!(["x"]), "BC"),
        ("tags", "empty", Value::Null, "C"),
        ("tags", "not_empty", Value::Null, "AB"),
        ("maker_id", "eq", json!(acme), "A"),
        ("maker_id", "ne", json!(acme), "BC"),
        ("maker_id", "empty", Value::Null, "C"),
        ("id", "eq", json!(a), "A"),
    ] {
        let condition = if value.is_null() {
            json!([{ "field": field, "op": op }])
        } else {
            json!([{ "field": field, "op": op, "value": value }])
        };
        assert_eq!(list(filter_param(condition.clone())).await, expected, "{condition}");
    }

    // Дата со временем делится на дни по поясу клиента: 22:30 UTC в Киеве — уже следующий день.
    let first_of_march = filter_param(json!([{ "field": "seen", "op": "eq", "value": "2026-03-01" }]));
    assert_eq!(list(format!("{first_of_march}&tz=Europe%2FKyiv")).await, "");
    let second_of_march = filter_param(json!([{ "field": "seen", "op": "eq", "value": "2026-03-02" }]));
    assert_eq!(list(format!("{second_of_march}&tz=Europe%2FKyiv")).await, "AB");

    // Несколько условий; поиск по названию сужает результат при любой связке.
    let conditions = json!([
        { "field": "color", "op": "eq", "value": "red" },
        { "field": "qty", "op": "eq", "value": 2 }
    ]);
    let logic = |logic: &str| {
        format!("filter={}", percent_encode(&json!({ "logic": logic, "conditions": conditions }).to_string()))
    };
    assert_eq!(list(filter_param(conditions.clone())).await, "");
    assert_eq!(list(logic("and")).await, "");
    assert_eq!(list(logic("or")).await, "AB");
    assert_eq!(list(format!("{}&q=a", logic("or"))).await, "A");
    assert_eq!(list(filter_param(json!([]))).await, "ABC");
    assert_eq!(list("filter=".to_string()).await, "ABC");
    // `total` считает все подходящие записи, а не только страницу.
    let uri = format!("/api/records/gadget?{}&limit=1&offset=1", logic("or"));
    let (_, body) = call(&app, "GET", &uri, None).await;
    assert_eq!((body["records"][0]["name"].as_str(), body["total"].as_i64()), (Some("B"), Some(2)));

    for (condition, code) in [
        (json!({ "field": "nope", "op": "eq", "value": "x" }), "unknown_field"),
        (json!({ "field": "note\" IS NULL OR \"note", "op": "eq", "value": "x" }), "unknown_field"),
        (json!({ "field": "note", "op": "gt", "value": "x" }), "invalid_filter"),
        (json!({ "field": "note", "op": "in", "value": ["x"] }), "invalid_filter"),
        (json!({ "field": "amount", "op": "contains", "value": "1" }), "invalid_filter"),
        (json!({ "field": "active", "op": "empty" }), "invalid_filter"),
        (json!({ "field": "active", "op": "eq", "value": "yes" }), "invalid_filter"),
        (json!({ "field": "maker_id", "op": "contains", "value": "A" }), "invalid_filter"),
        (json!({ "field": "tags", "op": "eq", "value": "x" }), "invalid_filter"),
        (json!({ "field": "note", "op": "eq" }), "invalid_filter"),
        (json!({ "field": "note", "op": "eq", "value": "" }), "invalid_filter"),
        (json!({ "field": "note", "op": "eq", "value": ["x"] }), "invalid_filter"),
        (json!({ "field": "note", "op": "empty", "value": "x" }), "invalid_filter"),
        (json!({ "field": "color", "op": "in", "value": [] }), "invalid_filter"),
        (json!({ "field": "color", "op": "in", "value": "red" }), "invalid_filter"),
        (json!({ "field": "note", "op": "eq", "value": "x", "extra": 1 }), "invalid_filter"),
        (json!({ "field": "amount", "op": "gt", "value": "abc" }), "invalid_value"),
        (json!({ "field": "due", "op": "gt", "value": "2026-02-30" }), "invalid_value"),
    ] {
        let uri = format!("/api/records/gadget?{}", filter_param(json!([condition])));
        let (status, body) = call(&app, "GET", &uri, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{condition}: {body}");
        assert_eq!(error_code(&body), code, "{condition}: {body}");
    }
    for query in ["filter=%7B".to_string(), "filter=%5B%5D".to_string(), format!("{first_of_march}&tz=Nowhere")] {
        let (status, body) = call(&app, "GET", &format!("/api/records/gadget?{query}"), None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{query}: {body}");
    }
}

/// Границы периодов на датах, где легко ошибиться: концы месяца, квартала и года, воскресенье.
#[sqlx::test(migrations = false)]
async fn period_bounds(db: PgPool) {
    for (today, period, first, last) in [
        ("2026-03-31", "today", "2026-03-31", "2026-03-31"),
        ("2026-03-01", "yesterday", "2026-02-28", "2026-02-28"),
        ("2026-12-31", "tomorrow", "2027-01-01", "2027-01-01"),
        // 2026-03-01 — воскресенье, последний день недели.
        ("2026-03-01", "this_week", "2026-02-23", "2026-03-01"),
        ("2026-03-02", "this_week", "2026-03-02", "2026-03-08"),
        ("2026-03-01", "last_week", "2026-02-16", "2026-02-22"),
        ("2026-03-01", "next_week", "2026-03-02", "2026-03-08"),
        ("2026-03-31", "this_month", "2026-03-01", "2026-03-31"),
        ("2026-03-31", "last_month", "2026-02-01", "2026-02-28"),
        ("2028-01-31", "next_month", "2028-02-01", "2028-02-29"),
        ("2026-05-31", "this_quarter", "2026-04-01", "2026-06-30"),
        ("2026-01-01", "last_quarter", "2025-10-01", "2025-12-31"),
        ("2026-12-31", "next_quarter", "2027-01-01", "2027-03-31"),
        ("2026-12-31", "this_year", "2026-01-01", "2026-12-31"),
        ("2026-01-01", "last_year", "2025-01-01", "2025-12-31"),
        ("2026-01-01", "next_year", "2027-01-01", "2027-12-31"),
        // Сегодняшний день — один из названного числа дней.
        ("2026-03-07", "last_n_days:7", "2026-03-01", "2026-03-07"),
        ("2026-03-07", "last_n_days:1", "2026-03-07", "2026-03-07"),
        ("2026-12-31", "next_n_days:2", "2026-12-31", "2027-01-01"),
        ("2026-12-31", "next_n_days:9999", "2026-12-31", "2054-05-16"),
    ] {
        let (start, end) = mycrm_server::filter::period_bounds(period, &format!("DATE '{today}'")).unwrap();
        let found: (String, String) =
            sqlx::query_as(sqlx::AssertSqlSafe(format!("SELECT ({start})::text, ({end} - 1)::text")))
                .fetch_one(&db)
                .await
                .unwrap();
        assert_eq!((found.0.as_str(), found.1.as_str()), (first, last), "{period} on {today}");
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn relative_dates_in_filters(db: PgPool) {
    let app = test_app(&db).await;
    let (status, body) =
        call(&app, "POST", "/api/objects", Some(json!({ "name": "gadget", "label": "Gadget" }))).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    for (name, kind) in [("due", "date"), ("seen", "datetime"), ("note", "text")] {
        let field = json!({ "name": name, "type": kind, "label": name });
        let (status, body) = call(&app, "POST", "/api/objects/gadget/fields", Some(field)).await;
        assert_eq!(status, StatusCode::CREATED, "{name}: {body}");
    }
    // Дни отсчитываются от сегодняшнего в Киеве; seen — полчаса после киевской полуночи,
    // то есть по UTC ещё предыдущий день.
    for (name, shift) in [("A", -2), ("B", -1), ("C", 0), ("D", 1), ("E", 2)] {
        let (due, seen): (String, String) = sqlx::query_as(
            "SELECT d::text, to_char((d + time '00:30') AT TIME ZONE 'Europe/Kyiv' AT TIME ZONE 'UTC',
                                     'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')
               FROM (SELECT (now() AT TIME ZONE 'Europe/Kyiv')::date + $1 AS d) s",
        )
        .bind(shift)
        .fetch_one(&db)
        .await
        .unwrap();
        let body = json!({ "name": name, "due": due, "seen": seen, "note": "today" });
        let (status, body) = call(&app, "POST", "/api/records/gadget", Some(body)).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
    }
    let (status, body) = call(&app, "POST", "/api/records/gadget", Some(json!({ "name": "Z" }))).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    let list = |condition: Value, time_zone: &'static str| {
        let app = &app;
        async move {
            let uri = format!("/api/records/gadget?{}&tz={time_zone}", filter_param(json!([condition])));
            let (status, body) = call(app, "GET", &uri, None).await;
            assert_eq!(status, StatusCode::OK, "{condition}: {body}");
            let names: Vec<&str> =
                body["records"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap()).collect();
            names.concat()
        }
    };
    for field in ["due", "seen"] {
        for (op, value, expected) in [
            ("eq", "today", "C"),
            ("eq", "yesterday", "B"),
            ("eq", "tomorrow", "D"),
            ("eq", "last_n_days:2", "BC"),
            ("eq", "next_n_days:2", "CD"),
            ("ne", "last_n_days:2", "ADEZ"),
            ("lt", "last_n_days:2", "A"),
            ("lte", "last_n_days:2", "ABC"),
            ("gt", "last_n_days:2", "DE"),
            ("gte", "last_n_days:2", "BCDE"),
            ("lt", "today", "AB"),
            ("gte", "next_n_days:2", "CDE"),
            ("gt", "next_n_days:2", "E"),
        ] {
            let condition = json!({ "field": field, "op": op, "value": value });
            assert_eq!(list(condition.clone(), "Europe%2FKyiv").await, expected, "{condition}");
        }
        // Все пять дней не дальше двух от сегодняшнего, а значит, в этом году или в соседних.
        let years = json!([
            { "field": field, "op": "gte", "value": "last_year" }, { "field": field, "op": "lte", "value": "next_year" }
        ]);
        let uri = format!("/api/records/gadget?{}&tz=Europe%2FKyiv", filter_param(years));
        assert_eq!(call(&app, "GET", &uri, None).await.1["total"], 5);
    }

    // Сегодняшний день — по поясу клиента: между этими поясами всегда не меньше суток.
    let east: String = sqlx::query_scalar("SELECT (now() AT TIME ZONE 'Pacific/Kiritimati')::date::text")
        .fetch_one(&db)
        .await
        .unwrap();
    let body = json!({ "name": "Y", "due": east });
    assert_eq!(call(&app, "POST", "/api/records/gadget", Some(body)).await.0, StatusCode::CREATED);
    let today = json!({ "field": "due", "op": "eq", "value": "today" });
    assert!(list(today.clone(), "Pacific%2FKiritimati").await.contains('Y'));
    assert!(!list(today.clone(), "Pacific%2FPago_Pago").await.contains('Y'));

    // В других полях это обычный текст.
    assert_eq!(list(json!({ "field": "note", "op": "eq", "value": "today" }), "UTC").await, "ABCDE");

    for value in [
        "this_decade", "some_week", "week", "this_", "Today", "now", "infinity", "last_n_days", "last_n_days:",
        "last_n_days:0", "last_n_days:-1", "last_n_days:10000", "last_n_days:1.5", "last_n_weeks:2", "this_week:2",
        "today'",
    ] {
        let condition = json!({ "field": "due", "op": "eq", "value": value });
        let uri = format!("/api/records/gadget?{}", filter_param(json!([condition])));
        let (status, body) = call(&app, "GET", &uri, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}: {body}");
        assert_eq!((error_code(&body), &body["error"]["field"]), ("invalid_filter", &json!("due")), "{value}: {body}");
        // Представление с негодным периодом не сохраняется.
        let view = json!({ "label": "x", "filter": { "conditions": [condition] } });
        let (status, body) = call(&app, "POST", "/api/objects/gadget/views", Some(view)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{value}: {body}");
    }

    // Представление хранит сам период, а не даты, в которые он превратился.
    let conditions = json!({ "conditions": [{ "field": "due", "op": "lt", "value": "this_quarter" }] });
    let view = json!({ "label": "Overdue", "filter": conditions });
    let (status, body) = call(&app, "POST", "/api/objects/gadget/views", Some(view)).await;
    assert_eq!((status, &body["filter"]), (StatusCode::CREATED, &conditions), "{body}");
}

/// Названия записей, отобранных условиями, в порядке Name.
async fn filtered(u: &Users, who: &str, object: &str, conditions: Value) -> String {
    let uri = format!("records/{object}?{}&tz=UTC", filter_param(conditions.clone()));
    let body = u.ok(who, "GET", &uri, None).await;
    let names: Vec<&str> =
        body["records"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap()).collect();
    assert_eq!(body["total"], names.len(), "{conditions}");
    names.join(",")
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn filters_by_related_records(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let holding = u.create("root", "account", json!({ "name": "Holding", "industry": "Energy" })).await;
    let acme = u
        .create(
            "root",
            "account",
            json!({ "name": "Acme", "industry": "Banking", "annual_revenue": 2000000, "parent_id": holding }),
        )
        .await;
    let plain = u.create("dana", "account", json!({ "name": "Plain" })).await;
    let binned = u.create("root", "account", json!({ "name": "Binned", "industry": "Banking" })).await;
    for (name, account) in
        [("A", Some(&acme)), ("B", Some(&acme)), ("C", Some(&plain)), ("D", Some(&binned)), ("E", None)]
    {
        u.create("root", "contact", json!({ "last_name": name, "account_id": account })).await;
    }
    u.ok("root", "DELETE", &format!("records/account/{binned}"), None).await;

    for (field, op, value, expected) in [
        ("account_id.industry", "eq", json!("Banking"), "A,B"),
        // Отрицание подходит и тем, у кого связанной записи нет или она в корзине.
        ("account_id.industry", "ne", json!("Banking"), "C,D,E"),
        ("account_id.industry", "in", json!(["Banking", "Energy"]), "A,B"),
        ("account_id.industry", "not_in", json!(["Banking"]), "C,D,E"),
        ("account_id.industry", "empty", Value::Null, "C,D,E"),
        ("account_id.industry", "not_empty", Value::Null, "A,B"),
        ("account_id.name", "contains", json!("LAI"), "C"),
        ("account_id.name", "not_contains", json!("acme"), "C,D,E"),
        ("account_id.name", "empty", Value::Null, "D,E"),
        ("account_id.annual_revenue", "gt", json!(1000000), "A,B"),
        ("account_id.created_date", "eq", json!("last_n_days:2"), "A,B,C"),
        ("account_id.parent_id", "eq", json!(holding), "A,B"),
        ("account_id.owner_id", "eq", json!(u.ids["dana"]), "C"),
        ("account_id.owner_id", "me", Value::Null, "A,B"),
        ("owner_id.username", "eq", json!("root"), "A,B,C,D,E"),
        ("owner_id.is_admin", "eq", json!(false), ""),
    ] {
        let condition = if value.is_null() {
            json!([{ "field": field, "op": op }])
        } else {
            json!([{ "field": field, "op": op, "value": value }])
        };
        assert_eq!(filtered(&u, "root", "contact", condition.clone()).await, expected, "{condition}");
    }
    // Ссылка объекта на самого себя.
    let parent = json!([{ "field": "parent_id.industry", "op": "eq", "value": "Energy" }]);
    assert_eq!(filtered(&u, "root", "account", parent).await, "Acme");
    // Разные связи и собственное поле вместе; поиск и страницы работают как обычно.
    let several = json!([
        { "field": "account_id.industry", "op": "eq", "value": "Banking" },
        { "field": "owner_id.username", "op": "eq", "value": "root" },
        { "field": "account_id.name", "op": "eq", "value": "acme" },
        { "field": "last_name", "op": "ne", "value": "B" }
    ]);
    assert_eq!(filtered(&u, "root", "contact", several.clone()).await, "A");
    let either = json!({ "logic": "or", "conditions": [
        { "field": "account_id.industry", "op": "eq", "value": "Banking" },
        { "field": "last_name", "op": "eq", "value": "E" }
    ]});
    let uri = format!("records/contact?filter={}&sort=-name&limit=1&offset=1", percent_encode(&either.to_string()));
    let body = u.ok("root", "GET", &uri, None).await;
    assert_eq!((&body["records"][0]["name"], &body["total"]), (&json!("B"), &json!(3)));
    let body = u.ok("root", "GET", &format!("{uri}&q=a"), None).await;
    assert_eq!(body["total"], 1);

    for field in [
        "account_id.nope", "nope.name", "last_name.name", "account_id.", ".name", "account_id.owner_id.name",
        "account_id.name\" IS NULL OR \"name",
    ] {
        let uri = format!("records/contact?{}", filter_param(json!([{ "field": field, "op": "eq", "value": "x" }])));
        assert_eq!(u.refused("root", "GET", &uri, None, "unknown_field").await, field);
    }
    let bad = filter_param(json!([{ "field": "account_id.industry", "op": "gt", "value": "x" }]));
    let field = u.refused("root", "GET", &format!("records/contact?{bad}"), None, "invalid_filter").await;
    assert_eq!(field, "account_id.industry");

    // Представление хранит такое условие и проверяет его.
    let view = |field: &str| json!({ "label": field, "filter": { "conditions": [{ "field": field, "op": "not_empty" }] } });
    let saved = u.ok("dana", "POST", "objects/contact/views", Some(view("account_id.industry"))).await;
    assert_eq!(saved["filter"]["conditions"][0]["field"], "account_id.industry");
    let path = format!("objects/contact/views/{}", saved["id"].as_str().unwrap());
    u.ok("dana", "PUT", &path, Some(view("owner_id.name"))).await;
    u.refused("dana", "PUT", &path, Some(view("account_id.nope")), "unknown_field").await;
    u.refused("dana", "POST", "objects/contact/views", Some(view("account_id.nope")), "unknown_field").await;

    // И запросы из триггеров.
    let source = "const a = db.query('contact', { where: { 'account_id.industry': 'Banking' }, \
                  filter: [{ field: 'account_id.name', op: 'eq', value: 'acme' }] }); \
                  console.log(a.map(c => c.name)); console.log(db.count('contact', { where: { 'account_id.name': null } }));";
    let body = json!({ "timing": "before", "event": "insert", "source": source, "values": { "name": "X" } });
    let answer = u.ok("root", "POST", "objects/account/triggers/test", Some(body)).await;
    let log = [&answer["log"][0]["text"], &answer["log"][1]["text"]];
    assert_eq!(log, [&json!(r#"["A","B"]"#), &json!("2")], "{answer}");
}

/// Фильтр не выдаёт того, чего пользователь не видит в самих связанных записях.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn related_filters_follow_access(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let secret = u.create("root", "account", json!({ "name": "Secret", "industry": "Banking" })).await;
    let own = u.create("dana", "account", json!({ "name": "Own", "industry": "Banking" })).await;
    u.create("root", "contact", json!({ "last_name": "A", "account_id": secret })).await;
    u.create("root", "contact", json!({ "last_name": "B", "account_id": own })).await;
    let banks = json!([{ "field": "account_id.industry", "op": "eq", "value": "Banking" }]);
    let others = json!([{ "field": "account_id.industry", "op": "ne", "value": "Banking" }]);
    assert_eq!(filtered(&u, "dana", "contact", banks.clone()).await, "A,B");

    u.share("account", "private").await;
    assert_eq!(filtered(&u, "dana", "contact", banks.clone()).await, "B");
    // Невидимая компания неотличима от отсутствующей, что бы в ней ни было.
    assert_eq!(filtered(&u, "dana", "contact", others.clone()).await, "A");
    assert_eq!(filtered(&u, "dana", "contact", json!([{ "field": "account_id.name", "op": "empty" }])).await, "A");
    assert_eq!(filtered(&u, "root", "contact", banks.clone()).await, "A,B");

    // Связанная запись может сама быть дочерней: тогда её видимость решает главная.
    let product = u.create("root", "product", json!({ "name": "Gadget" })).await;
    let book = u.create("root", "pricebook", json!({ "name": "Retail" })).await;
    let entry = json!({ "pricebook_id": book, "product_id": product, "unit_price": 10 });
    let entry = u.create("root", "pricebook_entry", entry).await;
    let deal = json!({ "name": "Deal", "stage": "Prospecting", "close_date": "2027-01-01" });
    let deal = u.create("dana", "opportunity", deal).await;
    let line = json!({ "opportunity_id": deal, "pricebook_entry_id": entry, "quantity": 1 });
    u.create("root", "opportunity_product", line).await;
    let priced = json!([{ "field": "pricebook_entry_id.unit_price", "op": "eq", "value": 10 }]);
    assert!(!filtered(&u, "dana", "opportunity_product", priced.clone()).await.is_empty());
    u.ok("root", "POST", "objects/product/owner", None).await;
    u.share("product", "private").await;
    assert_eq!(filtered(&u, "dana", "opportunity_product", priced.clone()).await, "");
    assert!(!filtered(&u, "root", "opportunity_product", priced).await.is_empty());

    // Без права читать объект отбор по его полям — отказ, а не неполный список.
    u.give_role("eve", "Contacts only", json!({ "contact": { "read": true } })).await;
    let uri = format!("records/contact?{}", filter_param(banks.clone()));
    assert_eq!(u.refused("eve", "GET", &uri, None, "forbidden").await, "account_id.industry");
    let view = json!({ "label": "Banks", "filter": { "conditions": banks } });
    u.refused("eve", "POST", "objects/contact/views", Some(view), "forbidden").await;
    // Пользователей видят все.
    let by_owner = json!([{ "field": "owner_id.username", "op": "eq", "value": "root" }]);
    assert_eq!(filtered(&u, "eve", "contact", by_owner).await, "A,B");
}

/// Подсказка администратору у общего представления (MC-17, docs/field-permissions.md): роли,
/// которые читают объект списка, но не читают объект за ссылкой в условии, колонке или
/// сортировке представления; пользователю такой роли список с `view` объясняет отказ.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn shared_views_warn_of_roles_that_do_not_read_linked_objects(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "ann", "bob", "cid"]).await;
    let sales = u.give_role("ann", "Sales", json!({ "contact": { "read": true } })).await;
    let both = u.give_role("bob", "Both", json!({ "contact": { "read": true }, "account": { "read": true } })).await;
    u.give_role("cid", "Leads only", json!({ "lead": { "read": true } })).await;
    // Как Sales, но в корзине.
    let binned = u.create("root", "role", json!({ "name": "Binned" })).await;
    let rights = json!({ "permissions": { "contact": { "read": true } } });
    u.ok("root", "PUT", &format!("roles/{binned}/permissions"), Some(rights)).await;
    u.ok("root", "DELETE", &format!("records/role/{binned}"), None).await;

    // Пути из условий — `conditions`; из сортировки и колонок, кроме названных в условиях, — `display`.
    let account = |filtered: &[&str], display: &[&str], roles: Value| {
        json!([{ "object": "account", "label": "Account", "conditions": filtered, "display": display, "roles": roles, "users": 1 }])
    };
    let only_sales = json!([{ "id": sales, "name": "Sales" }]);
    let conditions =
        |fields: &[&str]| json!({ "conditions": fields.iter().map(|f| json!({ "field": f, "op": "not_empty" })).collect::<Vec<_>>() });
    let shared = |label: &str, filter: Value, sort: &str, columns: Value| {
        json!({ "label": label, "shared": true, "filter": filter, "sort": sort, "columns": columns })
    };
    let views_of = |who: &'static str| {
        let u = &u;
        async move { u.ok(who, "GET", "objects/contact/views", None).await["views"].as_array().unwrap().clone() }
    };
    let find = |views: &[Value], label: &str| views.iter().find(|v| v["label"] == label).unwrap().clone();

    // Условие через ссылку: в ответе на сохранение и в перечне — ровно Sales.
    let industry = shared("Industry", conditions(&["account_id.industry"]), "name", Value::Null);
    let saved = u.ok("root", "POST", "objects/contact/views", Some(industry)).await;
    assert_eq!(saved["warnings"], account(&["account_id.industry"], &[], only_sales.clone()), "{saved}");
    let id = saved["id"].as_str().unwrap().to_string();
    assert_eq!(find(&views_of("root").await, "Industry")["warnings"], saved["warnings"]);
    // Не администратору ключа нет, у личного представления — тоже.
    let seen = find(&views_of("dana").await, "Industry");
    assert!(seen.get("warnings").is_none(), "{seen}");
    let mine = json!({ "label": "Mine", "filter": conditions(&["account_id.industry"]) });
    let mine = u.ok("root", "POST", "objects/contact/views", Some(mine)).await;
    assert!(mine.get("warnings").is_none(), "{mine}");
    assert!(find(&views_of("root").await, "Mine").get("warnings").is_none());

    // Какие пути требуют читать объект за ссылкой — как их подключает список.
    let name_column = || json!(["name"]);
    let none: Vec<&str> = Vec::new();
    for (label, filter, sort, columns, (filtered, display)) in [
        ("Column", conditions(&[]), "name", json!(["name", "account_id.industry"]), (vec![], vec!["account_id.industry"])),
        ("By link", conditions(&[]), "account_id", Value::Null, (vec![], vec!["account_id"])),
        ("By link name", conditions(&[]), "-account_id.name", name_column(), (vec![], vec!["account_id.name"])),
        ("Link itself", conditions(&["account_id"]), "name", json!(["name", "account_id"]), (vec![], vec![])),
        (
            "Both places",
            conditions(&["account_id.industry"]),
            "-account_id.industry",
            json!(["name", "account_id.industry"]),
            (vec!["account_id.industry"], vec![]),
        ),
        (
            "Order",
            conditions(&["account_id.name", "account_id.name"]),
            "account_id.industry",
            json!(["name", "account_id.phone", "account_id.name", "account_id.industry"]),
            (vec!["account_id.name"], vec!["account_id.industry", "account_id.phone"]),
        ),
    ] {
        let saved = u.ok("root", "POST", "objects/contact/views", Some(shared(label, filter, sort, columns))).await;
        let expected = if filtered == none && display == none {
            json!([])
        } else {
            account(&filtered, &display, only_sales.clone())
        };
        assert_eq!(saved["warnings"], expected, "{label}: {saved}");
        assert_eq!(find(&views_of("root").await, label)["warnings"], expected, "{label}");
    }
    // Пользователей читают все.
    let owner = shared("Owner", conditions(&["owner_id.username"]), "owner_id", json!(["name", "owner_id.name"]));
    assert_eq!(u.ok("root", "POST", "objects/contact/views", Some(owner)).await["warnings"], json!([]));

    // Несколько объектов — по подписи; роли — по имени без учёта регистра.
    let deal = json!({ "name": "deal_id", "type": "lookup", "label": "Deal", "references": "opportunity" });
    u.ok("root", "POST", "objects/contact/fields", Some(deal)).await;
    let alpha = u.create("root", "role", json!({ "name": "alpha" })).await;
    let rights = json!({ "permissions": { "contact": { "read": true } } });
    u.ok("root", "PUT", &format!("roles/{alpha}/permissions"), Some(rights)).await;
    let two = shared("Two", conditions(&["deal_id.name", "account_id.industry"]), "name", Value::Null);
    let saved = u.ok("root", "POST", "objects/contact/views", Some(two)).await;
    let role = |id: &str, name: &str| json!({ "id": id, "name": name });
    let (alpha_role, both_role, sales_role) = (role(&alpha, "alpha"), role(&both, "Both"), role(&sales, "Sales"));
    assert_eq!(
        saved["warnings"],
        json!([
            { "object": "account", "label": "Account", "conditions": ["account_id.industry"], "display": [],
              "roles": [alpha_role, sales_role], "users": 1 },
            { "object": "opportunity", "label": "Opportunity", "conditions": ["deal_id.name"], "display": [],
              "roles": [alpha_role, both_role, sales_role], "users": 2 },
        ]),
        "{saved}"
    );

    // PUT отвечает пересчитанными предупреждениями.
    let path = format!("objects/contact/views/{id}");
    let link_only = shared("Industry", conditions(&["account_id"]), "name", Value::Null);
    assert_eq!(u.ok("root", "PUT", &path, Some(link_only)).await["warnings"], json!([]));
    let industry = shared("Industry", conditions(&["account_id.industry"]), "name", Value::Null);
    let replaced = u.ok("root", "PUT", &path, Some(industry)).await;
    assert_eq!(replaced["warnings"], account(&["account_id.industry"], &[], json!([alpha_role, sales_role])), "{replaced}");

    // Пользователь Sales: список с представлением — тот же отказ, но с объяснением.
    let explained = "this list uses fields of Account records, which your roles do not allow you to read: \
                     choose another list view, or take these fields out of the filter, the sort order and the columns; \
                     your administrator can let your roles read Account records";
    let plain = "your roles do not allow you to view Account records";
    let filter = filter_param(json!([{ "field": "account_id.industry", "op": "not_empty" }]));
    for (query, field) in [
        (filter.clone(), "account_id.industry"),
        ("sort=account_id".to_string(), "account_id"),
        ("sort=-account_id.name".to_string(), "account_id.name"),
        ("include=account_id.industry".to_string(), "account_id.industry"),
    ] {
        for (view, message) in [(format!("&view={id}"), explained), (String::new(), plain)] {
            let uri = format!("records/contact?{query}{view}");
            let (status, answer) = u.call("ann", "GET", &uri, None).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{uri}: {answer}");
            let error = &answer["error"];
            assert_eq!((error["code"].as_str(), error["field"].as_str()), (Some("forbidden"), Some(field)), "{uri}");
            assert_eq!(error["message"], message, "{uri}");
        }
    }
    // Без права на сам объект — прежний отказ, без поля.
    let (status, answer) = u.call("cid", "GET", &format!("records/contact?{filter}&view={id}"), None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{answer}");
    assert_eq!(answer["error"]["message"], "your roles do not allow you to view Contact records", "{answer}");
    assert_eq!(answer["error"]["field"], Value::Null);

    // Счёт — по людям со всеми их ролями (MC-20): вторая роль читает Account — человек не затронут,
    // роль остаётся названной. Неактивный, удалённый и администратор не в счёт.
    let affected = || async { find(&views_of("root").await, "Industry")["warnings"][0]["users"].clone() };
    add_role(&u, "ann", &both).await;
    let warned = find(&views_of("root").await, "Industry")["warnings"].clone();
    assert_eq!((&warned[0]["users"], &warned[0]["roles"]), (&json!(0), &json!([alpha_role, sales_role])), "{warned}");
    u.ok("ann", "GET", &format!("records/contact?{filter}&view={id}"), None).await;
    remove_role(&u, "ann", &both).await;
    add_role(&u, "dana", &alpha).await;
    add_role(&u, "cid", &alpha).await;
    // У dana есть «Standard User», который Account читает; cid — «Leads only» и alpha.
    assert_eq!(affected().await, 2);
    let cid = format!("records/app_user/{}", u.ids["cid"]);
    u.ok("root", "PATCH", &cid, Some(json!({ "is_active": false }))).await;
    assert_eq!(affected().await, 1);
    u.ok("root", "PATCH", &cid, Some(json!({ "is_active": true, "is_admin": true }))).await;
    assert_eq!(affected().await, 1);
    u.ok("root", "PATCH", &cid, Some(json!({ "is_admin": false }))).await;
    assert_eq!(affected().await, 2);
    u.ok("root", "DELETE", &cid, None).await;
    assert_eq!(affected().await, 1);

    // Роли дали читать Account — предупреждение исчезло, список открывается.
    let rights = json!({ "permissions": { "contact": { "read": true }, "account": { "read": true } } });
    u.ok("root", "PUT", &format!("roles/{sales}/permissions"), Some(rights)).await;
    let rights = json!({ "permissions": { "contact": { "read": true }, "account": { "read": true } } });
    u.ok("root", "PUT", &format!("roles/{alpha}/permissions"), Some(rights)).await;
    assert_eq!(find(&views_of("root").await, "Industry")["warnings"], json!([]));
    u.open_fields(&sales).await;
    u.ok("ann", "GET", &format!("records/contact?{filter}&view={id}"), None).await;
}

/// Подсказка у списков пользователей и ролей, сортировка по ссылке через ссылку и порядок элементов
/// (MC-17): пользователи и роли читаются всеми, поэтому «читает объект списка» к ним не применяется.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn view_warnings_cover_admin_objects_link_sorting_and_label_order(db: PgPool) {
    let u = Users::new(&db, &["root", "ann", "bob", "cid"]).await;
    let sales = u.give_role("ann", "Sales", json!({ "contact": { "read": true } })).await;
    let both = u.give_role("bob", "Both", json!({ "contact": { "read": true }, "account": { "read": true } })).await;
    let nothing = u.give_role("cid", "Nothing", json!({})).await;
    let binned = u.create("root", "role", json!({ "name": "Binned" })).await;
    u.ok("root", "DELETE", &format!("records/role/{binned}"), None).await;
    let role = |id: &str, name: &str| json!({ "id": id, "name": name });
    let shared = |label: &str, field: &str, sort: &str| {
        json!({ "label": label, "shared": true, "sort": sort,
                "filter": { "conditions": [{ "field": field, "op": "not_empty" }] } })
    };

    // Пользователи: своя ссылка на Account; роль, которая не читает ничего, названа тоже, роль из корзины — нет.
    let link = json!({ "name": "account_id", "type": "lookup", "label": "Account", "references": "account" });
    u.ok("root", "POST", "objects/app_user/fields", Some(link)).await;
    let by_account = shared("By account", "account_id.industry", "name");
    let saved = u.ok("root", "POST", "objects/app_user/views", Some(by_account)).await;
    let expected = json!([{ "object": "account", "label": "Account", "conditions": ["account_id.industry"],
                            "display": [], "roles": [role(&nothing, "Nothing"), role(&sales, "Sales")],
                            "users": 2 }]);
    assert_eq!(saved["warnings"], expected, "{saved}");
    let views = u.ok("root", "GET", "objects/app_user/views", None).await;
    let listed_view = views["views"].as_array().unwrap().iter().find(|v| v["label"] == "By account").unwrap();
    assert_eq!(listed_view["warnings"], expected);
    // Пользователь такой роли получает отказ с объяснением.
    let filter = filter_param(json!([{ "field": "account_id.industry", "op": "not_empty" }]));
    let uri = format!("records/app_user?{filter}&view={}", saved["id"].as_str().unwrap());
    let (status, answer) = u.call("ann", "GET", &uri, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{answer}");
    assert_eq!(answer["error"]["field"], "account_id.industry", "{answer}");
    assert!(answer["error"]["message"].as_str().unwrap().starts_with("this list uses fields of Account records"), "{answer}");
    assert!(answer["error"]["message"].as_str().unwrap().ends_with("let your roles read Account records"), "{answer}");

    // Сортировка `ссылка.ссылка` называет и второй объект; объекты — по подписи, а не по имени.
    let thing = json!({ "name": "aa_thing", "label": "Zed" });
    u.ok("root", "POST", "objects", Some(thing)).await;
    let tie = json!({ "name": "thing_id", "type": "lookup", "label": "Thing", "references": "aa_thing" });
    u.ok("root", "POST", "objects/account/fields", Some(tie)).await;
    let by_thing = shared("By thing", "name", "account_id.thing_id");
    let saved = u.ok("root", "POST", "objects/contact/views", Some(by_thing)).await;
    let display = json!(["account_id.thing_id"]);
    // Роль «Standard User» есть в базе с миграций: читает Contact и Account, но не новый объект.
    let standard = saved["warnings"][1]["roles"][2].clone();
    assert_eq!(standard["name"], "Standard User", "{saved}");
    assert_eq!(
        saved["warnings"],
        json!([
            { "object": "account", "label": "Account", "conditions": [], "display": display,
              "roles": [role(&sales, "Sales")], "users": 1 },
            { "object": "aa_thing", "label": "Zed", "conditions": [], "display": display,
              "roles": [role(&both, "Both"), role(&sales, "Sales"), standard], "users": 2 },
        ]),
        "{saved}"
    );
}

/// Названия записей списка по порядку.
async fn listed(u: &Users, who: &str, object: &str, query: &str) -> String {
    let body = u.ok(who, "GET", &format!("records/{object}?{query}"), None).await;
    let names: Vec<&str> =
        body["records"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap()).collect();
    names.join(",")
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn related_columns_and_order(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let holding = u.create("root", "account", json!({ "name": "Holding", "industry": "Energy" })).await;
    let acme = u
        .create(
            "root",
            "account",
            json!({ "name": "acme", "industry": "Banking", "annual_revenue": 100.5, "parent_id": holding }),
        )
        .await;
    let plain = u.create("dana", "account", json!({ "name": "Plain", "annual_revenue": 20 })).await;
    let binned = u.create("root", "account", json!({ "name": "Binned", "industry": "Apparel" })).await;
    for (name, account) in
        [("A", Some(&plain)), ("B", Some(&acme)), ("C", Some(&holding)), ("D", Some(&binned)), ("E", None)]
    {
        u.create("root", "contact", json!({ "last_name": name, "account_id": account })).await;
    }
    u.ok("root", "DELETE", &format!("records/account/{binned}"), None).await;

    // Поля связанных записей приходят рядом с собственными, типы — как у самой записи.
    let fields = "account_id.industry,account_id.annual_revenue,account_id.parent_id,owner_id.is_admin";
    let body = u.ok("root", "GET", &format!("records/contact?include={fields}"), None).await;
    let values = |index: usize| {
        let record = &body["records"][index];
        fields.split(',').map(|f| record.get(f).unwrap().clone()).collect::<Vec<_>>()
    };
    assert_eq!(values(0), [Value::Null, json!(20.0), Value::Null, json!(true)]);
    assert_eq!(values(1), [json!("Banking"), json!(100.50), json!(holding), json!(true)]);
    // Запись в корзине — как будто её нет.
    assert_eq!(values(3), [Value::Null, Value::Null, Value::Null, json!(true)]);
    assert_eq!(values(4), [Value::Null, Value::Null, Value::Null, json!(true)]);
    assert_eq!((&body["records"][1]["last_name"], &body["total"]), (&json!("B"), &json!(5)));
    let body = u.ok("root", "GET", "records/contact", None).await;
    assert!(body["records"][0].get("account_id.industry").is_none());

    // Полей больше, чем помещается в один вызов функции базы.
    let account = u.ok("root", "GET", "objects/account", None).await;
    let every: Vec<String> = account["fields"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| format!("account_id.{}", f["name"].as_str().unwrap()))
        .collect();
    let many = every.join(",");
    assert!(every.len() * 5 > 100);
    let body = u.ok("root", "GET", &format!("records/contact?include={many},{many},{many},{many},{many}"), None).await;
    for name in &every {
        assert!(body["records"][1].get(name).is_some(), "{name}");
    }

    for (sort, expected) in [
        ("account_id.industry", "B,C,A,D,E"),
        ("-account_id.industry", "C,B,A,D,E"),
        ("account_id.annual_revenue", "A,B,C,D,E"),
        ("-account_id.annual_revenue", "B,A,C,D,E"),
        // Ссылка — по названию записи за ней, без учёта регистра.
        ("account_id", "B,C,A,D,E"),
        ("-account_id", "A,C,B,D,E"),
        ("account_id.name", "B,C,A,D,E"),
        ("account_id.parent_id", "B,A,C,D,E"),
        ("account_id.owner_id", "A,B,C,D,E"),
        ("-account_id.owner_id", "B,C,A,D,E"),
    ] {
        assert_eq!(listed(&u, "root", "contact", &format!("sort={sort}")).await, expected, "{sort}");
    }
    // Вместе с отбором, поиском и страницами; одна связь нужна сразу для всего.
    let banks = json!([{ "field": "account_id.industry", "op": "not_empty" }]);
    let uri = format!(
        "records/contact?{}&sort=-account_id.industry&include=account_id.industry&limit=1&offset=1",
        filter_param(banks)
    );
    let body = u.ok("root", "GET", &uri, None).await;
    assert_eq!((&body["records"][0]["account_id.industry"], &body["total"]), (&json!("Banking"), &json!(2)));

    for field in ["account_id.nope", "nope.name", "last_name.name", "nope", "account_id.owner_id.name", "account_id.", "x'"] {
        for parameter in ["include", "sort"] {
            let uri = format!("records/contact?{parameter}={}", percent_encode(field));
            assert_eq!(u.refused("root", "GET", &uri, None, "unknown_field").await, field, "{parameter}");
        }
    }

    // Представление хранит и такие колонки, и такой порядок.
    let view = |sort: &str, column: &str| json!({ "label": "Mine", "sort": sort, "columns": ["name", column] });
    let saved =
        u.ok("dana", "POST", "objects/contact/views", Some(view("-account_id.industry", "account_id.industry"))).await;
    assert_eq!(saved["sort"], "-account_id.industry");
    assert_eq!(saved["columns"], json!(["name", "account_id.industry"]));
    let path = format!("objects/contact/views/{}", saved["id"].as_str().unwrap());
    for (sort, column) in [("account_id.nope", "phone"), ("name", "account_id.nope"), ("name", "phone.name")] {
        u.refused("dana", "PUT", &path, Some(view(sort, column)), "unknown_field").await;
    }
    let twice = json!({ "label": "Mine", "columns": ["account_id.industry", "account_id.industry"] });
    u.refused("dana", "PUT", &path, Some(twice), "validation_failed").await;

    // Запросы из триггеров сортируются так же.
    let source = "console.log(db.query('contact', { sort: '-account_id.industry' }).map(c => c.name));";
    let body = json!({ "timing": "before", "event": "insert", "source": source, "values": { "name": "X" } });
    let answer = u.ok("root", "POST", "objects/account/triggers/test", Some(body)).await;
    assert_eq!(answer["log"][0]["text"], r#"["C","B","A","D","E"]"#, "{answer}");
}

/// Ни колонка, ни порядок не выдают того, чего пользователь не видит.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn related_columns_follow_access(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let zeta = u.create("dana", "account", json!({ "name": "Zeta", "industry": "Banking" })).await;
    let secret = u.create("root", "account", json!({ "name": "Alpha", "industry": "Apparel" })).await;
    u.create("root", "contact", json!({ "last_name": "A", "account_id": secret })).await;
    u.create("root", "contact", json!({ "last_name": "B", "account_id": zeta })).await;
    let list = "records/contact?include=account_id.industry,account_id.name&sort=name";
    assert_eq!(listed(&u, "dana", "contact", "sort=account_id").await, "A,B");

    u.share("account", "private").await;
    let body = u.ok("dana", "GET", list, None).await;
    assert_eq!(body["total"], 2);
    let first = &body["records"][0];
    assert_eq!((&first["account_id.industry"], &first["account_id.name"]), (&Value::Null, &Value::Null));
    assert_eq!(body["records"][1]["account_id.industry"], "Banking");
    // Невидимая компания идёт в конце при любом порядке, как пустая.
    for sort in ["account_id", "-account_id", "account_id.industry", "-account_id.industry"] {
        assert_eq!(listed(&u, "dana", "contact", &format!("sort={sort}")).await, "B,A", "{sort}");
    }
    assert_eq!(listed(&u, "root", "contact", "sort=account_id").await, "A,B");

    u.give_role("eve", "Contacts only", json!({ "contact": { "read": true } })).await;
    for (query, field) in [
        ("include=account_id.industry", "account_id.industry"),
        ("sort=-account_id.industry", "account_id.industry"),
        ("sort=account_id", "account_id"),
    ] {
        let uri = format!("records/contact?{query}");
        assert_eq!(u.refused("eve", "GET", &uri, None, "forbidden").await, field);
    }
    let view = json!({ "label": "Banks", "columns": ["name", "account_id.industry"] });
    u.refused("eve", "POST", "objects/contact/views", Some(view), "forbidden").await;
    assert_eq!(listed(&u, "eve", "contact", "include=owner_id.username&sort=owner_id").await, "A,B");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn list_views(db: PgPool) {
    let app = anonymous_app(&db);
    let admin_id = user_with_password(&db, "root", "admin password").await;
    as_system(&db, "UPDATE crm.app_user SET is_admin = true WHERE id = $1", &admin_id).await;
    user_with_password(&db, "dana", "correct horse").await;
    user_with_password(&db, "eve", "correct horse").await;
    let admin = sign_in(&app, "root", "admin password").await;
    let dana = sign_in(&app, "dana", "correct horse").await;
    let eve = sign_in(&app, "eve", "correct horse").await;
    let call_as = |cookie: &str, method: &'static str, path: &str, body: Option<Value>| {
        let app = app.clone();
        let cookie = cookie.to_string();
        let uri = format!("/api/objects/{path}");
        async move {
            let (status, _, body) = call_with(&app, method, &uri, body, &[("cookie", &cookie)]).await;
            (status, body)
        }
    };
    let labels = |cookie: &str, object: &str| {
        let request = call_as(cookie, "GET", &format!("{object}/views"), None);
        async move {
            let (status, body) = request.await;
            assert_eq!(status, StatusCode::OK, "{body}");
            let mark = |v: &Value, key: &str, mark: &'static str| if v[key] == true { mark } else { "" };
            let views: Vec<String> = body["views"]
                .as_array()
                .unwrap()
                .iter()
                .map(|v| {
                    let label = v["label"].as_str().unwrap();
                    format!(
                        "{label}{}{}{}",
                        mark(v, "shared", " shared"),
                        mark(v, "default", " default"),
                        mark(v, "editable", " editable")
                    )
                })
                .collect();
            views.join(", ")
        }
    };

    // Лиды открываются без конвертированных; менять общее может только администратор.
    assert_eq!(labels(&dana, "lead").await, "Open Leads shared default");
    assert_eq!(labels(&admin, "lead").await, "Open Leads shared default editable");
    assert_eq!(labels(&dana, "account").await, "");

    // Личное представление видит только владелец.
    let filter = json!({ "logic": "or", "conditions": [
        { "field": "industry", "op": "in", "value": ["Banking"] },
        { "field": "owner_id", "op": "me" }
    ] });
    let body = json!({
        "label": "  My banks ", "filter": filter, "sort": "-annual_revenue", "columns": ["name", "industry"]
    });
    let (status, banks) = call_as(&dana, "POST", "account/views", Some(body.clone())).await;
    assert_eq!(status, StatusCode::CREATED, "{banks}");
    assert_eq!(banks["label"], "My banks");
    assert_eq!((&banks["filter"], &banks["sort"]), (&filter, &json!("-annual_revenue")));
    assert_eq!(banks["columns"], json!(["name", "industry"]));
    assert_eq!(banks["filter_mode"], "row", "the filter row is the default way to filter");
    let (status, paneled) = call_as(
        &dana,
        "POST",
        "account/views",
        Some(json!({ "label": "Paneled", "filter": filter, "filter_mode": "panel" })),
    )
    .await;
    assert_eq!((status, &paneled["filter_mode"]), (StatusCode::CREATED, &json!("panel")), "{paneled}");
    let (status, _) =
        call_as(&dana, "DELETE", &format!("account/views/{}", paneled["id"].as_str().unwrap()), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!((&banks["shared"], &banks["default"], &banks["editable"]), (&json!(false), &json!(false), &json!(true)));
    let banks = format!("account/views/{}", banks["id"].as_str().unwrap());
    assert_eq!(labels(&dana, "account").await, "My banks editable");
    for other in [&eve, &admin] {
        assert_eq!(labels(other, "account").await, "");
        for (method, body) in [("PUT", Some(json!({ "label": "Taken over" }))), ("DELETE", None)] {
            let (status, answer) = call_as(other, method, &banks, body).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{method}: {answer}");
        }
    }

    // Общие — только от администратора; личное общим тоже делает только он.
    let shared = json!({ "label": "All of us", "shared": true });
    let (status, _) = call_as(&dana, "POST", "account/views", Some(shared.clone())).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = call_as(&dana, "PUT", &banks, Some(shared.clone())).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, us) = call_as(&admin, "POST", "account/views", Some(shared)).await;
    assert_eq!(status, StatusCode::CREATED, "{us}");
    assert_eq!(
        (&us["filter"], &us["sort"], &us["columns"]),
        (&json!({ "conditions": [] }), &json!("name"), &Value::Null)
    );
    let us = format!("account/views/{}", us["id"].as_str().unwrap());
    assert_eq!(labels(&dana, "account").await, "All of us shared, My banks editable");
    for (method, body) in [("PUT", Some(json!({ "label": "Mine now" }))), ("DELETE", None)] {
        let (status, answer) = call_as(&dana, method, &us, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method}: {answer}");
    }

    // По умолчанию — одно на объект: новое сменяет прежнее.
    let (status, _) =
        call_as(&admin, "PUT", &us, Some(json!({ "label": "All of us", "shared": true, "default": true }))).await;
    assert_eq!(status, StatusCode::OK);
    let second = json!({ "label": "Big ones", "shared": true, "default": true });
    let (status, big) = call_as(&admin, "POST", "account/views", Some(second)).await;
    assert_eq!(status, StatusCode::CREATED, "{big}");
    assert_eq!(labels(&eve, "account").await, "All of us shared, Big ones shared default");
    let (status, _) =
        call_as(&admin, "PUT", &us, Some(json!({ "label": "All of us", "shared": true, "default": true }))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(labels(&eve, "account").await, "All of us shared default, Big ones shared");
    assert_eq!(labels(&eve, "lead").await, "Open Leads shared default", "other objects keep theirs");

    // Переставшее быть общим становится личным того, кто это сделал.
    let big = format!("account/views/{}", big["id"].as_str().unwrap());
    let (status, body) = call_as(&admin, "PUT", &big, Some(json!({ "label": "Big ones" }))).await;
    assert_eq!((status, &body["shared"]), (StatusCode::OK, &json!(false)), "{body}");
    assert_eq!(labels(&eve, "account").await, "All of us shared default");
    assert_eq!(labels(&admin, "account").await, "All of us shared default editable, Big ones editable");

    // Способ фильтрации хранится в представлении.
    let (status, body) =
        call_as(&dana, "PUT", &banks, Some(json!({ "label": "My banks", "filter_mode": "panel" }))).await;
    assert_eq!((status, &body["filter_mode"]), (StatusCode::OK, &json!("panel")), "{body}");

    // Замена целиком: чего нет в запросе, возвращается к умолчанию.
    let (status, body) = call_as(&dana, "PUT", &banks, Some(json!({ "label": "Mine" }))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!((&body["label"], &body["sort"], &body["columns"]), (&json!("Mine"), &json!("name"), &Value::Null));
    assert_eq!(body["filter_mode"], "row");

    // Имя не повторяется среди своих, но может совпасть с общим.
    let (status, body) = call_as(&dana, "POST", "account/views", Some(json!({ "label": "MINE" }))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");
    assert_eq!((error_code(&body), &body["error"]["field"]), ("duplicate_value", &json!("label")));
    let (status, body) = call_as(&dana, "POST", "account/views", Some(json!({ "label": "All of us" }))).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let (status, body) = call_as(&dana, "PUT", &banks, Some(json!({ "label": "all of us" }))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{body}");

    let condition = |field: &str, op: &str| json!({ "conditions": [{ "field": field, "op": op }] });
    for (body, code, field) in [
        (json!({ "label": "  " }), "validation_failed", json!("label")),
        (json!({ "label": "x".repeat(81) }), "validation_failed", json!("label")),
        (json!({ "label": "x", "default": true }), "validation_failed", json!("default")),
        (json!({ "label": "x", "filter": { "conditions": 1 } }), "invalid_filter", Value::Null),
        (json!({ "label": "x", "filter_mode": "columns" }), "invalid_filter_mode", json!("filter_mode")),
        (json!({ "label": "x", "filter": condition("nope", "empty") }), "unknown_field", json!("nope")),
        (json!({ "label": "x", "filter": condition("name", "me") }), "invalid_filter", json!("name")),
        (json!({ "label": "x", "filter": condition("parent_id", "me") }), "invalid_filter", json!("parent_id")),
        (json!({ "label": "x", "sort": "-nope" }), "unknown_field", json!("nope")),
        (json!({ "label": "x", "columns": [] }), "validation_failed", json!("columns")),
        (json!({ "label": "x", "columns": ["name", "nope"] }), "unknown_field", json!("nope")),
        (json!({ "label": "x", "columns": ["name", "name"] }), "validation_failed", json!("name")),
        (json!({ "label": "x", "owner_id": "x" }), "invalid_body", Value::Null),
    ] {
        let (_, answer) = call_as(&admin, "POST", "account/views", Some(body.clone())).await;
        assert_eq!((error_code(&answer), &answer["error"]["field"]), (code, &field), "{body}: {answer}");
    }

    // Представление принадлежит своему объекту.
    let elsewhere = banks.replace("account/", "contact/");
    let (status, _) = call_as(&dana, "DELETE", &elsewhere, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call_as(&dana, "DELETE", "account/views/nope", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call_as(&dana, "DELETE", &banks, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(labels(&dana, "account").await, "All of us shared default, All of us editable");

    // «is me» — каждый видит свои записи по одному и тому же фильтру.
    for (cookie, name) in [(&dana, "Of Dana"), (&eve, "Of Eve")] {
        let record = Some(json!({ "name": name }));
        let (status, _, body) =
            call_with(&app, "POST", "/api/records/account", record, &[("cookie", cookie)]).await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        let uri = format!("/api/records/account?{}", filter_param(json!([{ "field": "owner_id", "op": "me" }])));
        let (_, _, body) = call_with(&app, "GET", &uri, None, &[("cookie", cookie)]).await;
        assert_eq!((&body["total"], &body["records"][0]["name"]), (&json!(1), &json!(name)), "{body}");
    }
    let uri = format!(
        "/api/records/account?{}",
        filter_param(json!([{ "field": "owner_id", "op": "me", "value": "x" }]))
    );
    let (_, _, body) = call_with(&app, "GET", &uri, None, &[("cookie", &dana)]).await;
    assert_eq!(error_code(&body), "invalid_filter");
}

/// Страница формы шаблона `one_column` с блоками области main — тело PUT.
fn one_column(blocks: Value) -> Option<Value> {
    Some(json!({ "page": { "template": "one_column", "regions": { "main": blocks } } }))
}

/// Секции и списки страницы в порядке обхода: области header, main, side; блоки
/// вкладок — на месте своего набора.
fn page_blocks(layout: &Value) -> Vec<&Value> {
    let mut found = Vec::new();
    for region in ["header", "main", "side"] {
        for block in layout["page"]["regions"][region].as_array().into_iter().flatten() {
            if block["type"] == "tabs" {
                for tab in block["tabs"].as_array().unwrap() {
                    found.extend(tab["blocks"].as_array().unwrap());
                }
            } else {
                found.push(block);
            }
        }
    }
    found
}

/// Поля формы по секциям: `Details: name, industry? | More: phone`; знак вопроса — у поля или секции есть условие.
fn form_text(layout: &Value) -> String {
    let mark = |v: &Value| if v["visibility"].is_null() { "" } else { "?" };
    page_blocks(layout)
        .into_iter()
        .filter(|b| b["type"] == "section")
        .map(|s| {
            let fields: Vec<String> = s["fields"]
                .as_array()
                .unwrap()
                .iter()
                .map(|f| format!("{}{}", f["field"].as_str().unwrap(), mark(f)))
                .collect();
            format!("{}{}/{}: {}", s["label"].as_str().unwrap(), mark(s), s["columns"], fields.join(", "))
        })
        .collect::<Vec<_>>()
        .join(" | ")
}

/// Устройство страницы одной строкой:
/// `header: S(Main) / main: T[details](details: S(More); related?: L(contact.account_id)) / side: `;
/// S — секция, L — список, H — история, T[default] — набор вкладок (`-` — без default), `?` — у вкладки есть условия.
fn outline(layout: &Value) -> String {
    let leaf = |b: &Value| match b["type"].as_str().unwrap() {
        "section" => format!("S({})", b["label"].as_str().unwrap()),
        "related_list" => format!("L({}.{})", b["object"].as_str().unwrap(), b["field"].as_str().unwrap()),
        "history" => "H".to_string(),
        other => panic!("unexpected block {other}"),
    };
    let regions = layout["page"]["regions"].as_object().unwrap();
    ["header", "main", "side"]
        .into_iter()
        .filter(|region| regions.contains_key(*region))
        .map(|region| {
            let blocks: Vec<String> = regions[region]
                .as_array()
                .unwrap()
                .iter()
                .map(|b| {
                    if b["type"] != "tabs" {
                        return leaf(b);
                    }
                    let tabs: Vec<String> = b["tabs"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|t| {
                            let mark = if t["visibility"].is_null() { "" } else { "?" };
                            let inner: Vec<String> = t["blocks"].as_array().unwrap().iter().map(leaf).collect();
                            format!("{}{mark}: {}", t["id"].as_str().unwrap(), inner.join("; "))
                        })
                        .collect();
                    format!("T[{}]({})", b["default"].as_str().unwrap_or("-"), tabs.join("; "))
                })
                .collect();
            format!("{region}: {}", blocks.join(" "))
        })
        .collect::<Vec<_>>()
        .join(" / ")
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn record_layouts(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let path = "objects/account/layout";

    // Пока форму не настроили, её нет: клиент строит стандартную.
    assert_eq!(u.ok("dana", "GET", path, None).await, json!({ "layout": null }));

    let banking = json!({ "conditions": [{ "field": "industry", "op": "eq", "value": "Banking" }] });
    let body = one_column(json!([
        { "type": "section", "label": "  Main  ", "columns": 2, "fields": [
            { "field": "name" },
            { "field": "industry", "visibility": { "conditions": [] } },
            { "field": "annual_revenue", "visibility": banking },
        ] },
        { "type": "section", "label": "Mine", "columns": 1, "fields": [{ "field": "phone", "visibility": null }],
          "visibility": { "logic": "or", "conditions": [
              { "field": "owner_id", "op": "me" },
              { "field": "created_date", "op": "eq", "value": "this_month" },
          ] } },
        { "type": "section", "label": "Empty", "fields": [] },
    ]));

    // Настраивает администратор, видит всякий, кто читает записи объекта.
    u.refused("dana", "PUT", path, body.clone(), "forbidden").await;
    u.refused("dana", "DELETE", path, None, "forbidden").await;
    let saved = u.ok("root", "PUT", path, body.clone()).await;
    assert_eq!(
        form_text(&saved["layout"]),
        "Main/2: name, industry, annual_revenue? | Mine?/1: phone | Empty/2: "
    );
    assert_eq!(saved["layout"]["last_modified_by"], "root");
    assert!(saved["layout"]["last_modified_date"].is_string());
    let main = &saved["layout"]["page"]["regions"]["main"];
    assert_eq!(main[0]["fields"][2]["visibility"], banking);
    assert_eq!(main[1]["visibility"]["logic"], "or");
    assert_eq!(saved["layout"]["page"]["template"], "one_column");
    assert_eq!(u.ok("dana", "GET", path, None).await, saved);
    // У других объектов форма осталась стандартной.
    assert_eq!(u.ok("dana", "GET", "objects/contact/layout", None).await["layout"], Value::Null);

    // Форма заменяется целиком.
    let simple = one_column(json!([{ "type": "section", "label": "Only", "columns": 3, "fields": [{ "field": "name" }] }]));
    let replaced = u.ok("root", "PUT", path, simple.clone()).await;
    assert_eq!(form_text(&replaced["layout"]), "Only/3: name");

    // Новое поле объекта встаёт в конец первой секции; системные и чужие — нет.
    let field = json!({ "name": "tier", "type": "picklist", "label": "Tier" });
    u.ok("root", "POST", "objects/account/fields", Some(field)).await;
    let field = json!({ "name": "nickname", "type": "text", "label": "Nickname" });
    u.ok("root", "POST", "objects/contact/fields", Some(field)).await;
    assert_eq!(form_text(&u.ok("root", "GET", path, None).await["layout"]), "Only/3: name, tier");
    // Новое поле скрыто от ролей, пока его не откроют (MC-14), — и на форме тоже.
    assert_eq!(form_text(&u.ok("eve", "GET", path, None).await["layout"]), "Only/3: name");

    // Негодные формы.
    let section = |extra: Value| {
        let mut section = json!({ "type": "section", "label": "S", "fields": [{ "field": "name" }] });
        section.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        one_column(json!([section]))
    };
    let rejected = [
        (one_column(json!([])), "validation_failed", Value::Null),
        (section(json!({ "label": "   " })), "validation_failed", Value::Null),
        (section(json!({ "label": "x".repeat(81) })), "validation_failed", Value::Null),
        (section(json!({ "columns": 0 })), "validation_failed", Value::Null),
        (section(json!({ "columns": 4 })), "validation_failed", Value::Null),
        (section(json!({ "fields": [{ "field": "nope" }] })), "unknown_field", json!("nope")),
        (
            section(json!({ "fields": [{ "field": "name" }, { "field": "phone" }, { "field": "name" }] })),
            "validation_failed",
            json!("name"),
        ),
        // Условия видимости проверяются так же, как условия списка.
        (
            section(json!({ "visibility": { "conditions": [{ "field": "nope", "op": "eq", "value": "x" }] } })),
            "unknown_field",
            json!("nope"),
        ),
        (
            section(json!({ "visibility": { "conditions": [{ "field": "name", "op": "gt", "value": "x" }] } })),
            "invalid_filter",
            json!("name"),
        ),
        (
            section(json!({ "fields": [{ "field": "name", "visibility": {
                "conditions": [{ "field": "created_date", "op": "eq", "value": "this_decade" }] } }] })),
            "invalid_filter",
            json!("created_date"),
        ),
        (section(json!({ "visibility": { "rules": [] } })), "invalid_filter", Value::Null),
        // Только поля самой записи: связанных записей у формы под рукой нет.
        (
            section(json!({ "visibility": {
                "conditions": [{ "field": "owner_id.username", "op": "eq", "value": "dana" }] } })),
            "invalid_filter",
            json!("owner_id.username"),
        ),
    ];
    for (body, code, field) in rejected {
        let (status, answer) = u.call("root", "PUT", path, body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}: {answer}");
        assert_eq!(error_code(&answer), code, "{body:?}: {answer}");
        assert_eq!(answer["error"]["field"], field, "{body:?}: {answer}");
    }
    // Одно и то же поле в двух секциях — тоже дважды.
    let twice = one_column(json!([
        { "type": "section", "label": "A", "fields": [{ "field": "name" }] },
        { "type": "section", "label": "B", "fields": [{ "field": "name" }] },
    ]));
    u.refused("root", "PUT", path, twice, "validation_failed").await;
    // Негодное тело: секция без полей, прежний формат формы.
    for body in [
        one_column(json!([{ "type": "section", "label": "S" }])),
        Some(json!({ "sections": [{ "label": "S", "fields": [{ "field": "name" }] }] })),
    ] {
        let (status, answer) = u.call("root", "PUT", path, body).await;
        assert_eq!((status, error_code(&answer)), (StatusCode::UNPROCESSABLE_ENTITY, "invalid_body"), "{answer}");
    }
    u.refused("root", "PUT", "objects/nope/layout", simple.clone(), "not_found").await;
    u.refused("root", "GET", "objects/nope/layout", None, "not_found").await;
    // Отказы форму не тронули.
    assert_eq!(form_text(&u.ok("root", "GET", path, None).await["layout"]), "Only/3: name, tier");

    // Кому не видны записи объекта, тому не видна и его форма.
    u.give_role("eve", "Contacts only", json!({ "contact": full() })).await;
    u.refused("eve", "GET", path, None, "forbidden").await;
    u.ok("eve", "GET", "objects/contact/layout", None).await;

    // Сброс возвращает стандартную форму; повторный — не ошибка.
    let (status, _) = u.call("root", "DELETE", path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = u.call("root", "DELETE", path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(u.ok("dana", "GET", path, None).await, json!({ "layout": null }));

    // Без сессии формы не отдаются.
    let (status, _) = call(&u.app, "GET", "/api/objects/account/layout", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn record_page_templates_and_tabs(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let path = "objects/account/layout";
    let section = |label: &str, fields: &[&str]| {
        let fields: Vec<Value> = fields.iter().map(|f| json!({ "field": f })).collect();
        json!({ "type": "section", "label": label, "fields": fields })
    };
    let list = |object: &str| json!({ "type": "related_list", "object": object, "field": "account_id" });
    let page = |template: &str, regions: Value| Some(json!({ "page": { "template": template, "regions": regions } }));

    // Шапка, вкладки в основной области, список сбоку; сервер хранит нормализованно.
    let industrial = json!({ "conditions": [{ "field": "industry", "op": "eq", "value": "Industrial" }] });
    let body = page("header_main_side", json!({
        "header": [section("Key", &["name"])],
        "main": [{ "type": "tabs", "default": "related", "tabs": [
            { "id": "details", "label": " Details ", "blocks": [section("More", &["industry", "phone"])] },
            { "id": "related", "label": "Related", "visibility": industrial,
              "blocks": [list("contact"), section("Notes", &["description"])] },
        ] }],
        "side": [list("opportunity")],
    }));
    u.refused("dana", "PUT", path, body.clone(), "forbidden").await;
    let saved = u.ok("root", "PUT", path, body).await;
    assert_eq!(
        outline(&saved["layout"]),
        "header: S(Key) / main: T[related](details: S(More); related?: L(contact.account_id); S(Notes)) \
         / side: L(opportunity.account_id)"
    );
    assert_eq!(
        saved["layout"]["page"]["regions"]["main"][0]["tabs"][0],
        json!({ "id": "details", "label": "Details", "visibility": null, "blocks": [
            { "type": "section", "label": "More", "columns": 2, "visibility": null, "fields": [
                { "field": "industry", "visibility": null }, { "field": "phone", "visibility": null }] }] })
    );
    assert_eq!(saved["layout"]["page"]["regions"]["main"][0]["tabs"][1]["visibility"], industrial);
    assert_eq!(
        saved["layout"]["page"]["regions"]["side"][0],
        json!({ "type": "related_list", "object": "opportunity", "field": "account_id", "label": null,
                "columns": null, "sort": "created_date", "rows": 10, "visibility": null })
    );
    assert_eq!(u.ok("dana", "GET", path, None).await, saved);

    // В regions — ровно области шаблона: недостающие пустые.
    let saved = u.ok("root", "PUT", path, page("main_side", json!({ "main": [section("Main", &["name"])] }))).await;
    assert_eq!(saved["layout"]["page"]["regions"], json!({
        "main": [{ "type": "section", "label": "Main", "columns": 2, "visibility": null,
                   "fields": [{ "field": "name", "visibility": null }] }],
        "side": [] }));
    let saved = u.ok("root", "PUT", path, page("header_two_columns", json!({ "side": [list("contact")] }))).await;
    assert_eq!(outline(&saved["layout"]), "header:  / main:  / side: L(contact.account_id)");
    // Набор без default, условия вкладки без условий — null; id из цифр, «_» и «-» длиной 40.
    let long_id = format!("0_{}-", "a".repeat(37));
    let saved = u
        .ok("root", "PUT", path, one_column(json!([{ "type": "tabs", "tabs": [
            { "id": long_id, "label": "Long", "visibility": { "conditions": [] }, "blocks": [list("contact")] },
        ] }])))
        .await;
    assert_eq!(saved["layout"]["page"]["regions"]["main"][0]["default"], Value::Null);
    assert_eq!(saved["layout"]["page"]["regions"]["main"][0]["tabs"][0]["visibility"], Value::Null);
    assert_eq!(saved["layout"]["page"]["regions"]["main"][0]["tabs"][0]["id"], long_id.as_str());

    // Негодные страницы.
    let tab = |id: &str, blocks: Value| json!({ "id": id, "label": "Tab", "blocks": blocks });
    let tabs = |default: Value, tabs: Value| json!({ "type": "tabs", "default": default, "tabs": tabs });
    let one_tab = |tab: Value| one_column(json!([tabs(Value::Null, json!([tab]))]));
    let main = json!([section("Main", &["name"])]);
    let many_tabs: Vec<Value> = (0..21).map(|n| tab(&format!("t{n}"), json!([section(&format!("S{n}"), &[])]))).collect();
    let many_sets: Vec<Value> =
        (0..11).map(|n| tabs(Value::Null, json!([tab(&format!("t{n}"), json!([section(&format!("S{n}"), &[])]))]))).collect();
    let many_sections: Vec<Value> = (0..51).map(|n| section(&format!("S{n}"), &[])).collect();
    let rejected = [
        (page("three_columns", json!({ "main": main })), "validation_failed", Value::Null),
        (page("", json!({ "main": main })), "validation_failed", Value::Null),
        // Области, которых в шаблоне нет.
        (page("one_column", json!({ "main": main, "side": [] })), "validation_failed", Value::Null),
        (page("main_side", json!({ "header": [], "main": main })), "validation_failed", Value::Null),
        (page("one_column", json!({ "footer": main })), "validation_failed", Value::Null),
        // На странице хотя бы один блок.
        (page("main_side", json!({ "main": [], "side": [] })), "validation_failed", Value::Null),
        (page("one_column", json!({})), "validation_failed", Value::Null),
        // Вкладки во вкладке.
        (one_tab(tab("outer", json!([tabs(Value::Null, json!([tab("inner", main.clone())]))]))), "validation_failed", Value::Null),
        // id вкладки.
        (one_tab(tab("Details", main.clone())), "validation_failed", Value::Null),
        (one_tab(tab("", main.clone())), "validation_failed", Value::Null),
        (one_tab(tab("-details", main.clone())), "validation_failed", Value::Null),
        (one_tab(tab("_details", main.clone())), "validation_failed", Value::Null),
        (one_tab(tab("my details", main.clone())), "validation_failed", Value::Null),
        (one_tab(tab("détails", main.clone())), "validation_failed", Value::Null),
        (one_tab(tab(&"a".repeat(41), main.clone())), "validation_failed", Value::Null),
        (
            one_column(json!([tabs(Value::Null, json!([tab("same", main.clone()), tab("same", json!([list("contact")]))]))])),
            "validation_failed",
            Value::Null,
        ),
        // Уникален на всей странице, а не только в наборе.
        (
            page("main_side", json!({
                "main": [tabs(Value::Null, json!([tab("same", main.clone())]))],
                "side": [tabs(Value::Null, json!([tab("same", json!([list("contact")]))]))],
            })),
            "validation_failed",
            Value::Null,
        ),
        // Подпись вкладки.
        (one_tab(json!({ "id": "t", "label": "  ", "blocks": main })), "validation_failed", Value::Null),
        (one_tab(json!({ "id": "t", "label": "x".repeat(81), "blocks": main })), "validation_failed", Value::Null),
        // Пустая вкладка, пустой набор, слишком много вкладок и наборов.
        (one_tab(tab("empty", json!([]))), "validation_failed", Value::Null),
        (one_column(json!([tabs(Value::Null, json!([]))])), "validation_failed", Value::Null),
        (one_column(json!([tabs(Value::Null, json!(many_tabs))])), "validation_failed", Value::Null),
        (one_column(json!(many_sets)), "validation_failed", Value::Null),
        (one_column(json!(many_sections)), "validation_failed", Value::Null),
        // default — вкладка этого набора.
        (one_column(json!([tabs(json!("other"), json!([tab("details", main.clone())]))])), "validation_failed", Value::Null),
        (
            page("main_side", json!({
                "main": [tabs(json!("notes"), json!([tab("details", main.clone())]))],
                "side": [tabs(Value::Null, json!([tab("notes", json!([list("contact")]))]))],
            })),
            "validation_failed",
            Value::Null,
        ),
        (one_column(json!([tabs(json!(""), json!([tab("details", main.clone())]))])), "validation_failed", Value::Null),
        // Условия вкладки — как у секций.
        (
            one_tab(json!({ "id": "t", "label": "T", "blocks": main,
                            "visibility": { "conditions": [{ "field": "nope", "op": "not_empty" }] } })),
            "unknown_field",
            json!("nope"),
        ),
        (
            one_tab(json!({ "id": "t", "label": "T", "blocks": main,
                            "visibility": { "conditions": [{ "field": "owner_id.username", "op": "not_empty" }] } })),
            "invalid_filter",
            json!("owner_id.username"),
        ),
        // Поле и связь — не более раза на всей странице, хоть и на разных вкладках.
        (
            one_column(json!([tabs(Value::Null, json!([
                tab("a", json!([section("A", &["name", "phone"])])),
                tab("b", json!([section("B", &["phone"])])),
            ]))])),
            "validation_failed",
            json!("phone"),
        ),
        (
            page("header_main_side", json!({
                "header": [section("Key", &["name"])],
                "main": [tabs(Value::Null, json!([tab("a", json!([section("A", &["name"])]))]))],
            })),
            "validation_failed",
            json!("name"),
        ),
        (
            one_column(json!([tabs(Value::Null, json!([
                tab("a", json!([list("contact")])),
                tab("b", json!([list("opportunity"), list("contact")])),
            ]))])),
            "validation_failed",
            json!("contact.account_id"),
        ),
        (
            page("main_side", json!({ "main": [list("contact")],
                                      "side": [tabs(Value::Null, json!([tab("a", json!([list("contact")]))]))] })),
            "validation_failed",
            json!("contact.account_id"),
        ),
        // Блоки во вкладке проверяются так же, как в области.
        (one_tab(tab("t", json!([section("S", &["nope"])]))), "unknown_field", json!("nope")),
        (
            one_tab(tab("t", json!([{ "type": "related_list", "object": "nope", "field": "account_id" }]))),
            "unknown_relationship",
            json!("nope.account_id"),
        ),
    ];
    for (body, code, field) in rejected {
        let (status, answer) = u.call("root", "PUT", path, body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}: {answer}");
        assert_eq!(error_code(&answer), code, "{body:?}: {answer}");
        assert_eq!(answer["error"]["field"], field, "{body:?}: {answer}");
    }
    // Тело, которое не разобрать: без type, неизвестный type, лишний ключ.
    for body in [
        one_column(json!([{ "label": "S", "fields": [] }])),
        one_column(json!([{ "type": "chart", "label": "S" }])),
        one_column(json!([tabs(Value::Null, json!([{ "id": "t", "label": "T", "blocks": main, "icon": "x" }]))])),
        one_column(json!([{ "type": "tabs", "tabs": [tab("t", main.clone())], "style": "pills" }])),
        Some(json!({ "page": { "template": "one_column", "regions": { "main": main }, "theme": "dark" } })),
    ] {
        let (status, answer) = u.call("root", "PUT", path, body.clone()).await;
        assert_eq!((status, error_code(&answer)), (StatusCode::UNPROCESSABLE_ENTITY, "invalid_body"), "{body:?}: {answer}");
    }
    // Отказы форму не тронули.
    assert_eq!(u.ok("dana", "GET", path, None).await, saved);
}

/// Связанные списки формы одной строкой, в порядке обхода страницы:
/// «contact.account_id[Staff] name,email -last_name 5? | opportunity.account_id * created_date 10».
fn lists_text(layout: &Value) -> String {
    let texts: Vec<String> = page_blocks(layout)
        .into_iter()
        .filter(|b| b["type"] == "related_list")
        .map(|list| {
            let text = |key: &str| list[key].as_str().unwrap().to_string();
            let label = list["label"].as_str().map(|label| format!("[{label}]")).unwrap_or_default();
            let columns = match list["columns"].as_array() {
                Some(columns) => columns.iter().map(|c| c.as_str().unwrap()).collect::<Vec<_>>().join(","),
                None => "*".to_string(),
            };
            let conditional = if list["visibility"].is_null() { "" } else { "?" };
            format!("{}.{}{label} {columns} {} {}{conditional}", text("object"), text("field"), text("sort"), list["rows"])
        })
        .collect();
    texts.join(" | ")
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn related_lists_on_forms(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let path = "objects/account/layout";
    // Секция Main, за ней списки — в области main.
    let form = |lists: Value| {
        let mut blocks = vec![json!({ "type": "section", "label": "Main", "fields": [{ "field": "name" }] })];
        for mut list in lists.as_array().cloned().unwrap_or_default() {
            list["type"] = json!("related_list");
            blocks.push(list);
        }
        one_column(Value::Array(blocks))
    };

    // Без списков их на форме нет.
    let saved = u.ok("root", "PUT", path, form(json!([]))).await;
    assert_eq!(lists_text(&saved["layout"]), "");

    // Какие списки, в каком порядке и что в них показано.
    let banking = json!({ "conditions": [{ "field": "industry", "op": "eq", "value": "Banking" }] });
    let lists = json!([
        { "object": "contact", "field": "account_id", "label": "  Staff ", "columns": ["name", "email"],
          "sort": "-last_name", "rows": 5, "visibility": banking },
        { "object": "opportunity", "field": "account_id", "label": "  ", "visibility": { "conditions": [] } },
    ]);
    u.refused("dana", "PUT", path, form(lists.clone()), "forbidden").await;
    let saved = u.ok("root", "PUT", path, form(lists.clone())).await;
    assert_eq!(
        lists_text(&saved["layout"]),
        "contact.account_id[Staff] name,email -last_name 5? | opportunity.account_id * created_date 10"
    );
    let main = &saved["layout"]["page"]["regions"]["main"];
    assert_eq!(main[1]["visibility"], banking);
    assert_eq!(main[2]["label"], Value::Null);
    assert_eq!(u.ok("dana", "GET", path, None).await, saved);

    // Негодные списки.
    let list = |extra: Value| {
        let mut list = json!({ "object": "contact", "field": "account_id" });
        list.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        form(json!([list]))
    };
    let many: Vec<String> = (0..16).map(|n| format!("c{n}")).collect();
    let rejected = [
        (list(json!({ "object": "nope" })), "unknown_relationship", json!("nope.account_id")),
        // Поле есть, но ссылается не на этот объект.
        (list(json!({ "field": "owner_id" })), "unknown_relationship", json!("contact.owner_id")),
        (list(json!({ "field": "email" })), "unknown_relationship", json!("contact.email")),
        (list(json!({ "label": "x".repeat(81) })), "validation_failed", json!("contact.account_id")),
        (list(json!({ "columns": [] })), "validation_failed", json!("contact.account_id")),
        (list(json!({ "columns": many })), "validation_failed", json!("contact.account_id")),
        (list(json!({ "columns": ["name", "nope"] })), "unknown_field", json!("nope")),
        (list(json!({ "columns": ["name", "email", "name"] })), "validation_failed", json!("name")),
        // Колонки — только поля самих записей списка.
        (list(json!({ "columns": ["owner_id.username"] })), "unknown_field", json!("owner_id.username")),
        (list(json!({ "sort": "nope" })), "unknown_field", json!("nope")),
        (list(json!({ "sort": "-nope" })), "unknown_field", json!("nope")),
        (list(json!({ "rows": 0 })), "validation_failed", json!("contact.account_id")),
        (list(json!({ "rows": 51 })), "validation_failed", json!("contact.account_id")),
        // Условия видимости — по главной записи, а не по записям списка.
        (
            list(json!({ "visibility": { "conditions": [{ "field": "email", "op": "not_empty" }] } })),
            "unknown_field",
            json!("email"),
        ),
        (
            form(json!([
                { "object": "contact", "field": "account_id" },
                { "object": "contact", "field": "account_id", "label": "Again" },
            ])),
            "validation_failed",
            json!("contact.account_id"),
        ),
    ];
    for (body, code, field) in rejected {
        let (status, answer) = u.call("root", "PUT", path, body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body:?}: {answer}");
        assert_eq!(error_code(&answer), code, "{body:?}: {answer}");
        assert_eq!(answer["error"]["field"], field, "{body:?}: {answer}");
    }
    let (status, answer) = u.call("root", "PUT", path, list(json!({ "limit": 5 }))).await;
    assert_eq!((status, error_code(&answer)), (StatusCode::UNPROCESSABLE_ENTITY, "invalid_body"), "{answer}");
    assert_eq!(u.ok("dana", "GET", path, None).await, saved, "refusals leave the form alone");

    // О списках объектов, которые роль читать не разрешает, пользователь не узнаёт.
    u.give_role("eve", "No contacts", json!({ "account": { "read": true }, "opportunity": { "read": true } })).await;
    assert_eq!(lists_text(&u.ok("eve", "GET", path, None).await["layout"]), "opportunity.account_id * created_date 10");

    // Новая связь встаёт сразу за последним списком; на форме без списков и
    // вкладок — в конец main.
    u.ok("root", "PUT", "objects/contact/layout", form(json!([]))).await;
    u.ok("root", "PUT", path, form(lists.clone())).await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "visit", "label": "Visit" }))).await;
    for field in [
        json!({ "name": "account_id", "type": "lookup", "label": "Account", "references": "account" }),
        json!({ "name": "contact_id", "type": "lookup", "label": "Contact", "references": "contact" }),
        json!({ "name": "code", "type": "text", "label": "Code" }),
    ] {
        u.ok("root", "POST", "objects/visit/fields", Some(field)).await;
    }
    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "tier", "type": "text", "label": "Tier" }))).await;
    let layout = u.ok("root", "GET", path, None).await["layout"].clone();
    assert_eq!(
        lists_text(&layout),
        "contact.account_id[Staff] name,email -last_name 5? | opportunity.account_id * created_date 10 \
         | visit.account_id * created_date 10"
    );
    assert_eq!(
        outline(&u.ok("root", "GET", "objects/contact/layout", None).await["layout"]),
        "main: S(Main) L(visit.contact_id)"
    );

    // Удаление поля: списки перестают его упоминать, и об этом сказано заранее.
    let by_tier = json!({ "conditions": [{ "field": "tier", "op": "not_empty" }] });
    let lists = json!([
        { "object": "visit", "field": "account_id", "columns": ["code", "name"], "sort": "-code" },
        { "object": "contact", "field": "account_id", "visibility": by_tier },
    ]);
    let saved = u.ok("root", "PUT", path, form(lists)).await;
    assert_eq!(
        lists_text(&saved["layout"]),
        "visit.account_id code,name -code 10 | contact.account_id * created_date 10?"
    );
    let usage = u.ok("root", "GET", "objects/visit/fields/code/usage", None).await;
    assert_eq!(
        usage["related_lists"],
        json!([{ "object": "account", "object_label": "Account", "columns": true, "sort": true }])
    );
    let usage = u.ok("root", "GET", "objects/visit/fields/contact_id/usage", None).await;
    assert_eq!(usage["related_lists"], json!([]));
    let usage = u.ok("root", "GET", "objects/account/fields/tier/usage", None).await;
    assert_eq!(usage["layout"], json!({ "placed": false, "conditions": 1 }));
    u.ok("root", "DELETE", "objects/visit/fields/code", None).await;
    u.ok("root", "DELETE", "objects/account/fields/tier", None).await;
    assert_eq!(
        lists_text(&u.ok("root", "GET", path, None).await["layout"]),
        "visit.account_id name created_date 10 | contact.account_id * created_date 10"
    );

    // Удаление объекта уносит и его список.
    let (status, answer) = u.call("root", "DELETE", "objects/visit", None).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{answer}");
    assert_eq!(
        lists_text(&u.ok("root", "GET", path, None).await["layout"]),
        "contact.account_id * created_date 10"
    );

    // Сброс формы возвращает и стандартные списки.
    u.ok("root", "DELETE", path, None).await;
    assert_eq!(u.ok("dana", "GET", path, None).await, json!({ "layout": null }));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn related_lists_on_tabs(db: PgPool) {
    let u = Users::new(&db, &["root", "eve"]).await;
    let path = "objects/account/layout";
    let list = |object: &str, field: &str| json!({ "type": "related_list", "object": object, "field": field });
    let tab = |id: &str, blocks: Value| json!({ "id": id, "label": id, "blocks": blocks });
    let main = json!({ "type": "section", "label": "Main", "fields": [{ "field": "name" }] });

    // Списков на странице нет, набор вкладок есть: новая связь приходит своей вкладкой Related.
    let body = json!({ "page": { "template": "one_column", "regions": { "main": [
        { "type": "tabs", "default": "details", "tabs": [tab("details", json!([main]))] }] } } });
    u.ok("root", "PUT", path, Some(body)).await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "visit", "label": "Visit" }))).await;
    let lookup = json!({ "name": "account_id", "type": "lookup", "label": "Account", "references": "account" });
    u.ok("root", "POST", "objects/visit/fields", Some(lookup)).await;
    let layout = u.ok("root", "GET", path, None).await["layout"].clone();
    assert_eq!(outline(&layout), "main: T[details](details: S(Main); related: L(visit.account_id))");
    assert_eq!(layout["page"]["regions"]["main"][0]["tabs"][1]["label"], "Related");

    // Читающему не видны списки объектов, которых его роль не читает; вкладки и
    // наборы, опустевшие от этого, тоже; default на убранную вкладку — null.
    let body = json!({ "page": { "template": "header_main_side", "regions": {
        "header": [list("account", "parent_id")],
        "main": [{ "type": "tabs", "default": "staff", "tabs": [
            tab("details", json!([main, list("visit", "account_id")])),
            tab("staff", json!([list("contact", "account_id")])),
            tab("deals", json!([list("opportunity", "account_id")])),
        ] }],
        "side": [{ "type": "tabs", "default": "leads", "tabs": [
            tab("leads", json!([list("lead", "converted_account_id")])),
        ] }],
    } } });
    let saved = u.ok("root", "PUT", path, Some(body.clone())).await;
    let everything = "header: L(account.parent_id) \
        / main: T[staff](details: S(Main); L(visit.account_id); staff: L(contact.account_id); deals: L(opportunity.account_id)) \
        / side: T[leads](leads: L(lead.converted_account_id))";
    assert_eq!(outline(&saved["layout"]), everything);
    u.give_role("eve", "Accounts and deals", json!({ "account": { "read": true }, "opportunity": { "read": true } })).await;
    let seen = u.ok("eve", "GET", path, None).await;
    assert_eq!(
        outline(&seen["layout"]),
        "header: L(account.parent_id) / main: T[-](details: S(Main); deals: L(opportunity.account_id)) / side: "
    );
    assert_eq!(seen["layout"]["last_modified_by"], "root");
    // Хранится всё: администратор видит страницу целиком.
    assert_eq!(u.ok("root", "GET", path, None).await, saved);

    // default на оставшуюся вкладку остаётся.
    let mut body = body;
    body["page"]["regions"]["main"][0]["default"] = json!("deals");
    u.ok("root", "PUT", path, Some(body)).await;
    assert_eq!(
        outline(&u.ok("eve", "GET", path, None).await["layout"]),
        "header: L(account.parent_id) / main: T[deals](details: S(Main); deals: L(opportunity.account_id)) / side: "
    );
}

/// Новая связь встаёт сразу за последним списком: блок History и секция, стоявшие
/// за списками в том же контейнере, остаются ниже (MC-9).
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn new_relationship_lands_right_after_the_last_list(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let path = "objects/account/layout";
    let list = |object: &str, field: &str| json!({ "type": "related_list", "object": object, "field": field });
    let body = json!({ "page": { "template": "main_side", "regions": {
        "main": [{ "type": "tabs", "default": "details", "tabs": [
            { "id": "details", "label": "Details", "blocks": [section_with("Main", "name")] },
            { "id": "related", "label": "Related", "blocks": [
                list("contact", "account_id"), { "type": "history" }, section_with("More", "phone")] },
        ] }],
        "side": [list("opportunity", "account_id"), section_with("Side", "industry")],
    } } });
    u.ok("root", "PUT", path, Some(body)).await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "visit", "label": "Visit" }))).await;
    for name in ["account_id", "other_id"] {
        let lookup = json!({ "name": name, "type": "lookup", "label": name, "references": "account" });
        u.ok("root", "POST", "objects/visit/fields", Some(lookup)).await;
    }
    // Последний при обходе список — в side: новые встают за ним, перед секцией Side.
    let layout = u.ok("root", "GET", path, None).await["layout"].clone();
    assert_eq!(
        outline(&layout),
        "main: T[details](details: S(Main); related: L(contact.account_id); H; S(More)) \
         / side: L(opportunity.account_id) L(visit.account_id) L(visit.other_id) S(Side)"
    );

    // Последний список — на вкладке перед History: новый встаёт между ними.
    let body = json!({ "page": { "template": "one_column", "regions": { "main": [
        { "type": "tabs", "default": "details", "tabs": [
            { "id": "details", "label": "Details", "blocks": [section_with("Main", "name")] },
            { "id": "related", "label": "Related", "blocks": [
                list("contact", "account_id"), { "type": "history" }, section_with("More", "phone")] },
        ] },
        section_with("Bottom", "industry"),
    ] } } });
    u.ok("root", "PUT", path, Some(body)).await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "call", "label": "Call" }))).await;
    let lookup = json!({ "name": "account_id", "type": "lookup", "label": "Account", "references": "account" });
    u.ok("root", "POST", "objects/call/fields", Some(lookup)).await;
    let layout = u.ok("root", "GET", path, None).await["layout"].clone();
    assert_eq!(
        outline(&layout),
        "main: T[details](details: S(Main); related: L(contact.account_id); L(call.account_id); H; S(More)) S(Bottom)"
    );
}

/// Объект `item` со ссылками `a0`…`a{count-1}` на Account; форма Account ещё стандартная,
/// поэтому новые связи на неё не попадают.
async fn item_with_lookups(u: &Users, count: usize) {
    u.ok("root", "POST", "objects", Some(json!({ "name": "item", "label": "Item" }))).await;
    for n in 0..count {
        add_item_lookup(u, n).await;
    }
}

async fn add_item_lookup(u: &Users, n: usize) {
    let body = json!({ "name": format!("a{n}"), "type": "lookup", "label": format!("A{n}"), "references": "account" });
    u.ok("root", "POST", "objects/item/fields", Some(body)).await;
}

/// Списки `item.a{from}`…`item.a{to-1}` — блоки формы.
fn item_lists(from: usize, to: usize) -> Vec<Value> {
    (from..to).map(|n| json!({ "type": "related_list", "object": "item", "field": format!("a{n}") })).collect()
}

/// Сохранённая форма объекта по-прежнему проходит проверку сервера: GET → PUT того же page.
async fn form_still_saves(u: &Users, object: &str) -> Value {
    let path = format!("objects/{object}/layout");
    let page = u.ok("root", "GET", &path, None).await["layout"]["page"].clone();
    let saved = u.ok("root", "PUT", &path, Some(json!({ "page": page.clone() }))).await;
    assert_eq!(saved["layout"]["page"], page, "the form was saved as it was");
    page
}

/// Пределы формы в триггере новой связи (MC-9): на странице с 50 списками
/// (связанные и History вместе) новый список не встаёт.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn new_relationship_respects_the_list_limit(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let path = "objects/account/layout";
    item_with_lookups(&u, 49).await;
    let count = |page: &Value| {
        let layout = json!({ "page": page });
        page_blocks(&layout).iter().filter(|b| b["type"] == "related_list").count()
    };

    // 49 списков — пятидесятый ещё встаёт.
    u.ok("root", "PUT", path, one_column(json!(item_lists(0, 49)))).await;
    add_item_lookup(&u, 49).await;
    assert_eq!(count(&form_still_saves(&u, "account").await), 50);

    // 50 списков — следующий не встаёт, форма остаётся допустимой.
    add_item_lookup(&u, 50).await;
    let page = form_still_saves(&u, "account").await;
    assert_eq!(count(&page), 50);
    assert_eq!(page["regions"]["main"].as_array().unwrap().last().unwrap()["field"], "a49");

    // History считается списком: 49 списков и History — тоже предел.
    let mut blocks = item_lists(0, 49);
    blocks.push(json!({ "type": "history" }));
    u.ok("root", "PUT", path, one_column(json!(blocks))).await;
    add_item_lookup(&u, 51).await;
    let page = form_still_saves(&u, "account").await;
    assert_eq!(count(&page), 49);
    assert!(!page.to_string().contains("\"a51\""), "{page}");
}

/// Пределы формы в триггере новой связи (MC-9): вкладка Related не становится
/// 21-й в первом наборе — список уходит в конец main.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn new_relationship_respects_the_tab_limit(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let path = "objects/account/layout";
    item_with_lookups(&u, 0).await;
    let tabs = |count: usize| {
        let tabs: Vec<Value> = (0..count)
            .map(|n| json!({ "id": format!("t{n}"), "label": format!("T{n}"),
                             "blocks": [{ "type": "section", "label": format!("S{n}"), "fields": [] }] }))
            .collect();
        json!({ "type": "tabs", "default": null, "tabs": tabs })
    };
    let tab_ids = |page: &Value| {
        page["regions"]["main"][0]["tabs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };

    // 19 вкладок — Related встаёт двадцатой.
    u.ok("root", "PUT", path, one_column(json!([tabs(19), section_with("After", "name")]))).await;
    add_item_lookup(&u, 0).await;
    let page = form_still_saves(&u, "account").await;
    assert_eq!(tab_ids(&page).len(), 20);
    assert_eq!(tab_ids(&page)[19], "related");
    assert_eq!(page["regions"]["main"][0]["tabs"][19]["blocks"][0]["field"], "a0");

    // 20 вкладок и ни одного списка — список в конец main, за секцией.
    u.ok("root", "PUT", path, one_column(json!([tabs(20), section_with("After", "name")]))).await;
    add_item_lookup(&u, 1).await;
    let page = form_still_saves(&u, "account").await;
    assert_eq!(tab_ids(&page).len(), 20);
    assert!(!tab_ids(&page).contains(&"related".to_string()));
    let main = page["regions"]["main"].as_array().unwrap();
    assert_eq!(main.len(), 3, "{page}");
    assert_eq!(main[1]["label"], "After");
    assert_eq!(main[2], json!({ "type": "related_list", "object": "item", "field": "a1", "label": null,
                                "columns": null, "sort": "created_date", "rows": 10, "visibility": null }));
}

/// Новая связь на странице без связанных списков, но с History: список встаёт сразу
/// перед History, в его контейнер — и в main, и на вкладке; вкладка Related не заводится (MC-9).
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn new_relationship_lands_before_history_when_no_lists(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let path = "objects/account/layout";
    item_with_lookups(&u, 0).await;

    u.ok("root", "PUT", path, one_column(json!([section_with("Main", "name"), { "type": "history" },
                                                section_with("After", "phone")]))).await;
    add_item_lookup(&u, 0).await;
    let layout = u.ok("root", "GET", path, None).await["layout"].clone();
    assert_eq!(outline(&layout), "main: S(Main) L(item.a0) H S(After)");

    let body = json!({ "page": { "template": "one_column", "regions": { "main": [
        { "type": "tabs", "default": "details", "tabs": [
            { "id": "details", "label": "Details", "blocks": [section_with("Main", "name")] },
            { "id": "log", "label": "Log", "blocks": [section_with("Top", "phone"), { "type": "history" }] },
        ] }] } } });
    u.ok("root", "PUT", path, Some(body)).await;
    add_item_lookup(&u, 1).await;
    let layout = u.ok("root", "GET", path, None).await["layout"].clone();
    assert_eq!(outline(&layout), "main: T[details](details: S(Main); log: S(Top); L(item.a1); H)");
    form_still_saves(&u, "account").await;
}

/// Первый набор вкладок полон, на странице есть второй набор, списков нет: список уходит
/// в конец main, а не во второй набор (MC-9).
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn new_relationship_ignores_the_second_tab_set(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let path = "objects/account/layout";
    item_with_lookups(&u, 0).await;
    let tabs = |prefix: &str, count: usize| {
        let tabs: Vec<Value> = (0..count)
            .map(|n| json!({ "id": format!("{prefix}{n}"), "label": format!("T{n}"),
                             "blocks": [{ "type": "section", "label": format!("S{n}"), "fields": [] }] }))
            .collect();
        json!({ "type": "tabs", "default": null, "tabs": tabs })
    };
    u.ok("root", "PUT", path, one_column(json!([tabs("a", 20), tabs("b", 2)]))).await;
    add_item_lookup(&u, 0).await;
    let page = form_still_saves(&u, "account").await;
    let main = page["regions"]["main"].as_array().unwrap();
    assert_eq!(main.len(), 3, "{page}");
    assert_eq!(main[0]["tabs"].as_array().unwrap().len(), 20);
    assert_eq!(main[1]["tabs"].as_array().unwrap().len(), 2);
    assert_eq!(main[2]["field"], "a0");
}

/// Граница предела со списком History: 48 списков и History — новая связь встаёт (итого 50),
/// следующая — нет (MC-9).
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn new_relationship_limit_boundary_with_history(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let path = "objects/account/layout";
    item_with_lookups(&u, 48).await;
    let lists = |page: &Value| {
        page_blocks(&json!({ "page": page })).iter().filter(|b| b["type"] != "section").count()
    };
    let mut blocks = item_lists(0, 48);
    blocks.push(json!({ "type": "history" }));
    u.ok("root", "PUT", path, one_column(json!(blocks))).await;

    add_item_lookup(&u, 48).await;
    let page = form_still_saves(&u, "account").await;
    assert_eq!(lists(&page), 50);
    assert!(page.to_string().contains("\"a48\""), "{page}");

    add_item_lookup(&u, 49).await;
    let page = form_still_saves(&u, "account").await;
    assert_eq!(lists(&page), 50);
    assert!(!page.to_string().contains("\"a49\""), "{page}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn invalid_writes_are_rejected(db: PgPool) {
    let app = test_app(&db).await;
    let user = system_user(&db).await;
    let (_, acme) = call(&app, "POST", "/api/records/account", Some(json!({ "name": "Acme" }))).await;
    let acme_id = acme["id"].as_str().unwrap();
    let uri = format!("/api/records/account/{acme_id}");

    let cases: Vec<(&str, &str, Value, &str, Option<&str>)> = vec![
        ("POST", "/api/records/account", json!({ "name": "x", "nope": 1 }), "unknown_field", Some("nope")),
        ("POST", "/api/records/account", json!({ "name": "x", "id": "001000000000000AAA" }), "read_only_field", Some("id")),
        ("POST", "/api/records/account", json!({ "name": "x", "created_by_id": user }), "read_only_field", Some("created_by_id")),
        ("POST", "/api/records/account", json!({ "phone": "1" }), "required_field", Some("name")),
        ("POST", "/api/records/account", json!({ "name": "   " }), "validation_failed", None),
        ("POST", "/api/records/account", json!({ "name": "x", "number_of_employees": "many" }), "invalid_value", None),
        ("POST", "/api/records/account", json!({ "name": "x", "parent_id": "001zzzzzzzzzzzzAAA" }), "invalid_reference", Some("parent_id")),
        ("POST", "/api/records/account", json!({ "name": "x", "parent_id": "short" }), "invalid_reference", Some("parent_id")),
        ("POST", "/api/records/account", json!({ "name": "x", "parent_id": 1 }), "invalid_value", Some("parent_id")),
        ("POST", "/api/records/account", json!([1, 2]), "invalid_body", None),
        ("POST", "/api/records/contact", json!({ "first_name": "NoLast" }), "required_field", Some("last_name")),
        ("POST", "/api/records/contact", json!({ "last_name": "x", "name": "Custom" }), "read_only_field", Some("name")),
        ("POST", "/api/records/contact", json!({ "last_name": "x", "account_id": user }), "invalid_reference", Some("account_id")),
        ("POST", "/api/records/contact", json!({ "last_name": "x", "birthdate": "not a date" }), "invalid_value", None),
        ("PATCH", uri.as_str(), json!({}), "invalid_body", None),
        ("PATCH", uri.as_str(), json!({ "name": null }), "required_field", Some("name")),
        ("PATCH", uri.as_str(), json!({ "system_modstamp": "2020-01-01T00:00:00Z" }), "read_only_field", Some("system_modstamp")),
        ("PATCH", uri.as_str(), json!({ "parent_id": acme_id }), "validation_failed", None),
    ];
    for (method, uri, body, code, field) in cases {
        let (status, response) = call(&app, method, uri, Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{method} {uri} {body}: {response}");
        assert_eq!(error_code(&response), code, "{method} {uri} {body}: {response}");
        assert_eq!(response["error"]["field"].as_str(), field, "{method} {uri} {body}: {response}");
    }

    // Чужой или испорченный Id — это «не найдено», а не ошибка сервера.
    for id in [user.as_str(), "001zzzzzzzzzzzzAAA", "short", "001000000000000AA%27"] {
        let uri = format!("/api/records/account/{id}");
        for method in ["GET", "DELETE"] {
            let (status, body) = call(&app, method, &uri, None).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{method} {uri}: {body}");
        }
        let (status, body) = call(&app, "PATCH", &uri, Some(json!({ "phone": "1" }))).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "PATCH {uri}: {body}");
    }

    // Неудачные запросы ничего не изменили.
    let (_, listed) = call(&app, "GET", "/api/records/account", None).await;
    assert_eq!(listed["total"], 1);
    let (_, got) = call(&app, "GET", &uri, None).await;
    assert_eq!(got["name"], "Acme");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn object_manager(db: PgPool) {
    let app = test_app(&db).await;

    // Новый объект с автонумерацией Name.
    let (status, project) = call(
        &app,
        "POST",
        "/api/objects",
        Some(json!({ "name": "project", "label": "Project", "name_format": "PRJ-{000}" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{project}");
    assert_eq!(project["name"], "project");
    let prefix = project["key_prefix"].as_str().unwrap().to_string();
    assert!(prefix.starts_with('a') && prefix.len() == 3, "custom prefix: {prefix}");
    assert_eq!(field(&project, "name")["type"], "autonumber");
    assert_eq!(field(&project, "name")["read_only"], true);
    assert_eq!(project["fields"].as_array().unwrap().len(), 10, "system fields only");

    // Поля разных типов.
    let fields = [
        json!({ "name": "budget", "type": "decimal", "label": "Budget", "precision": 12, "scale": 2 }),
        json!({ "name": "code", "type": "text", "label": "Code", "required": true, "length": 8 }),
        json!({ "name": "stage", "type": "picklist", "label": "Stage" }),
        json!({ "name": "tags", "type": "multipicklist", "label": "Tags" }),
        json!({ "name": "is_internal", "type": "checkbox", "label": "Internal" }),
        json!({ "name": "account_id", "type": "lookup", "label": "Account", "references": "account" }),
    ];
    let mut described = Value::Null;
    for body in fields {
        let (status, response) = call(&app, "POST", "/api/objects/project/fields", Some(body.clone())).await;
        assert_eq!(status, StatusCode::CREATED, "{body}: {response}");
        described = response;
    }
    assert_eq!(described["fields"].as_array().unwrap().len(), 16);
    assert_eq!(field(&described, "budget")["precision"], 12);
    assert_eq!(field(&described, "code")["required"], true);
    assert_eq!(field(&described, "code")["length"], 8);
    assert_eq!(field(&described, "account_id")["references"], "account");
    assert_eq!(field(&described, "stage")["picklist_values"], json!([]));

    // Значения пиклиста: замена списка сохраняет порядок и убирает лишнее.
    let values_uri = "/api/objects/project/fields/stage/picklist-values";
    let (status, described) = call(
        &app,
        "PUT",
        values_uri,
        Some(json!([{ "value": "new", "label": "New", "default": true },
                    { "value": "active" },
                    { "value": "done", "label": "Done" }])),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{described}");
    assert_eq!(
        field(&described, "stage")["picklist_values"],
        json!([{ "value": "new", "label": "New", "active": true, "default": true },
               { "value": "active", "label": "active", "active": true, "default": false },
               { "value": "done", "label": "Done", "active": true, "default": false }])
    );
    let (status, described) = call(
        &app,
        "PUT",
        values_uri,
        Some(json!([{ "value": "done", "label": "Closed", "active": false }, { "value": "new", "label": "New" }])),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        field(&described, "stage")["picklist_values"],
        json!([{ "value": "done", "label": "Closed", "active": false, "default": false },
               { "value": "new", "label": "New", "active": true, "default": false }])
    );

    // Записи нового объекта.
    let (_, acme) = call(&app, "POST", "/api/records/account", Some(json!({ "name": "Acme" }))).await;
    let (status, record) = call(
        &app,
        "POST",
        "/api/records/project",
        Some(json!({ "code": "APOLLO", "budget": 1500.5, "stage": "new", "tags": ["a", "b"],
                     "account_id": acme["id"] })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{record}");
    assert_eq!(record["name"], "PRJ-001");
    assert!(record["id"].as_str().unwrap().starts_with(&prefix));
    assert_eq!(record["budget"], 1500.5);
    assert_eq!(record["tags"], json!(["a", "b"]));
    assert_eq!(record["is_internal"], false);
    assert_eq!(record["account_id"], acme["id"]);

    let (status, body) = call(&app, "POST", "/api/records/project", Some(json!({ "budget": 1 }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"]["field"], "code");
    let (status, body) =
        call(&app, "POST", "/api/records/project", Some(json!({ "code": "TOO-LONG-CODE" }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error_code(&body), "validation_failed");
    let (status, body) =
        call(&app, "POST", "/api/records/project", Some(json!({ "code": "X", "name": "Mine" }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error_code(&body), "read_only_field");

    // Объект с пустым телом записи: все поля необязательны, Name нумеруется.
    let (status, _) = call(
        &app,
        "POST",
        "/api/objects",
        Some(json!({ "name": "ticket", "label": "Ticket", "name_format": "T-{0}" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let (status, ticket) = call(&app, "POST", "/api/records/ticket", Some(json!({}))).await;
    assert_eq!(status, StatusCode::CREATED, "{ticket}");
    assert_eq!(ticket["name"], "T-1");

    // Ошибки менеджера объектов.
    let bad_objects = [
        json!({ "name": "project", "label": "Again" }),
        json!({ "name": "Bad Name", "label": "x" }),
        json!({ "name": "v_thing", "label": "x" }),
        json!({ "name": "field", "label": "x" }),
        json!({ "name": "thing", "label": "  " }),
        json!({ "name": "thing", "label": "x", "name_format": "no-number" }),
    ];
    for body in bad_objects {
        let (status, response) = call(&app, "POST", "/api/objects", Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}: {response}");
    }
    let bad_fields = [
        json!({ "name": "code", "type": "text", "label": "Dup" }),
        json!({ "name": "name", "type": "text", "label": "Dup" }),
        json!({ "name": "x1", "type": "json", "label": "x" }),
        json!({ "name": "x1", "type": "lookup", "label": "x" }),
        json!({ "name": "x1", "type": "integer", "label": "x", "length": 3 }),
        json!({ "name": "Bad Name", "type": "text", "label": "x" }),
    ];
    for body in bad_fields {
        let (status, response) = call(&app, "POST", "/api/objects/project/fields", Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}: {response}");
    }
    let (status, _) = call(
        &app,
        "POST",
        "/api/objects/project/fields",
        Some(json!({ "name": "x1", "type": "lookup", "label": "x", "references": "nope" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call(
        &app,
        "POST",
        "/api/objects/nope/fields",
        Some(json!({ "name": "x1", "type": "text", "label": "x" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) =
        call(&app, "PUT", "/api/objects/project/fields/code/picklist-values", Some(json!([]))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error_code(&body), "not_a_picklist");
    let (status, _) =
        call(&app, "PUT", "/api/objects/project/fields/nope/picklist-values", Some(json!([]))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) =
        call(&app, "PUT", values_uri, Some(json!([{ "value": "a" }, { "value": "a" }]))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error_code(&body), "duplicate_value");

    // Неудачные попытки не оставили следов: полей столько же, новых объектов нет.
    let (_, described) = call(&app, "GET", "/api/objects/project", None).await;
    assert_eq!(described["fields"].as_array().unwrap().len(), 16);
    let (_, objects) = call(&app, "GET", "/api/objects", None).await;
    assert_eq!(objects["objects"].as_array().unwrap().len(), 17);
}

/// Представление списка одной строкой: «поля условий | сортировка | колонки».
fn view_text(view: &Value) -> String {
    let fields: Vec<&str> =
        view["filter"]["conditions"].as_array().unwrap().iter().map(|c| c["field"].as_str().unwrap()).collect();
    let columns = match view["columns"].as_array() {
        Some(columns) => columns.iter().map(|c| c.as_str().unwrap()).collect::<Vec<_>>().join(","),
        None => "-".to_string(),
    };
    format!("{} | {} | {columns}", fields.join(","), view["sort"].as_str().unwrap())
}

/// Представление объекта с таким названием, каким его видит пользователь.
async fn view_of(u: &Users, who: &str, object: &str, label: &str) -> String {
    let views = u.ok(who, "GET", &format!("objects/{object}/views"), None).await;
    let view = views["views"].as_array().unwrap().iter().find(|v| v["label"] == label);
    view_text(view.unwrap_or_else(|| panic!("{who} sees no view \"{label}\" of {object}: {views}")))
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn schema_changes(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;

    // Стандартное и своё: описание говорит, что можно менять и удалять.
    let account = u.ok("dana", "GET", "objects/account", None).await;
    assert_eq!(account["custom"], false);
    assert_eq!(field(&account, "industry")["custom"], false);
    assert_eq!(field(&account, "name")["custom"], false);
    let gadget =
        u.ok("root", "POST", "objects", Some(json!({ "name": "gadget", "label": "Gadget", "owner": true }))).await;
    assert_eq!(gadget["custom"], true);
    assert_eq!(field(&gadget, "owner_id")["custom"], true);
    assert_eq!(field(&gadget, "name")["custom"], false, "system fields are not custom");
    u.ok("root", "POST", "objects", Some(json!({ "name": "part", "label": "Part", "name_format": "P-{00}" }))).await;
    let new_fields = [
        ("gadget", json!({ "name": "code", "type": "text", "label": "Code", "length": 10 })),
        ("gadget", json!({ "name": "weight", "type": "decimal", "label": "Weight", "precision": 8, "scale": 2 })),
        ("gadget", json!({ "name": "notes", "type": "textarea", "label": "Notes" })),
        ("gadget", json!({ "name": "color", "type": "picklist", "label": "Color" })),
        ("gadget", json!({ "name": "account_id", "type": "lookup", "label": "Account", "references": "account" })),
        ("part", json!({ "name": "gadget_id", "type": "masterdetail", "label": "Gadget", "references": "gadget" })),
        ("part", json!({ "name": "qty", "type": "integer", "label": "Quantity" })),
        ("gadget", json!({ "name": "part_qty", "type": "rollup", "label": "Parts",
                           "rollup": { "object": "part", "function": "sum", "field": "qty" } })),
        ("account", json!({ "name": "tier", "type": "text", "label": "Tier" })),
    ];
    for (object, body) in new_fields {
        let described = u.ok("root", "POST", &format!("objects/{object}/fields"), Some(body.clone())).await;
        assert_eq!(field(&described, body["name"].as_str().unwrap())["custom"], true, "{object} {body}");
    }
    let objects = u.ok("root", "GET", "objects", None).await;
    let custom: Vec<&str> = objects["objects"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|o| o["custom"] == true)
        .map(|o| o["name"].as_str().unwrap())
        .collect();
    assert_eq!(custom, ["gadget", "part"]);
    let access = json!({ "gadget": full(), "part": full(), "account": full() });
    let builder = u.give_role("dana", "Builder", access).await;

    // Схему меняет и её зависимости смотрит только администратор.
    for (method, path, body) in [
        ("PATCH", "objects/gadget", Some(json!({ "label": "X" }))),
        ("DELETE", "objects/gadget", None),
        ("GET", "objects/gadget/usage", None),
        ("PATCH", "objects/gadget/fields/code", Some(json!({ "label": "X" }))),
        ("DELETE", "objects/gadget/fields/code", None),
        ("GET", "objects/gadget/fields/code/usage", None),
    ] {
        u.refused("dana", method, path, body, "forbidden").await;
    }

    // Объект: подпись и формат нумерации; имя не меняется.
    let described = u.ok("root", "PATCH", "objects/gadget", Some(json!({ "label": " Widget " }))).await;
    assert_eq!((&described["label"], &described["name"]), (&json!("Widget"), &json!("gadget")));
    let described = u.ok("root", "PATCH", "objects/part", Some(json!({ "name_format": "PART-{000}" }))).await;
    assert_eq!(described["name_format"], "PART-{000}");
    assert_eq!(u.ok("root", "PATCH", "objects/account", Some(json!({ "label": "Company" }))).await["label"], "Company");
    assert_eq!(u.ok("root", "PATCH", "objects/gadget", Some(json!({}))).await["label"], "Widget");
    for (path, body, code, text) in [
        ("objects/gadget", json!({ "label": "  " }), "rejected", "label is required"),
        ("objects/gadget", json!({ "name_format": "G-{0}" }), "rejected", "named by hand"),
        ("objects/part", json!({ "name_format": "nope" }), "rejected", "place for the number"),
        ("objects/gadget", json!({ "name": "thing" }), "invalid_body", "unknown field"),
        ("objects/nope", json!({ "label": "x" }), "not_found", "not found"),
    ] {
        let message = refusal(&u, "root", "PATCH", path, Some(body.clone()), code).await;
        assert!(message.contains(text), "{path} {body}: {message}");
    }

    let acme = u.create("root", "account", json!({ "name": "Acme", "tier": "gold" })).await;
    let g1 = u
        .create(
            "dana",
            "gadget",
            json!({ "name": "G1", "code": "ALPHA", "weight": 1.25, "notes": "some long notes", "color": "red",
                    "account_id": acme }),
        )
        .await;
    let g2 = u.create("dana", "gadget", json!({ "name": "G2" })).await;
    let p1 = u.ok("dana", "POST", "records/part", Some(json!({ "gadget_id": g1, "qty": 3 }))).await;
    assert_eq!(p1["name"], "PART-001", "the new format numbers new records");

    // Поле: подпись, обязательность, длина, разрядность. Введённое не портится.
    let code = "objects/gadget/fields/code";
    let described = u.ok("root", "PATCH", code, Some(json!({ "label": "Gadget Code" }))).await;
    assert_eq!(field(&described, "code")["label"], "Gadget Code");
    let message = refusal(&u, "root", "PATCH", code, Some(json!({ "required": true })), "rejected").await;
    assert!(message.contains("1 record without a value (out of 2"), "{message}");
    u.ok("dana", "PATCH", &format!("records/gadget/{g2}"), Some(json!({ "code": "BETA" }))).await;
    let described = u.ok("root", "PATCH", code, Some(json!({ "required": true, "length": 20 }))).await;
    assert_eq!((&field(&described, "code")["required"], &field(&described, "code")["length"]), (&json!(true), &json!(20)));
    assert_eq!(u.refused("dana", "POST", "records/gadget", Some(json!({ "name": "G3" })), "required_field").await, "code");
    let notes = "objects/gadget/fields/notes";
    let weight = "objects/gadget/fields/weight";
    for (path, body, code, text) in [
        (code, json!({ "length": 3 }), "rejected", "2 records with longer text"),
        (code, json!({ "length": 0 }), "validation_failed", "must be positive"),
        (code, json!({ "length": null }), "rejected", "between 1 and 255"),
        (code, json!({ "precision": 5 }), "rejected", "only to decimal"),
        (code, json!({ "type": "integer" }), "invalid_body", "unknown field"),
        (notes, json!({ "length": 5 }), "rejected", "1 record with longer text"),
        (weight, json!({ "scale": 1 }), "rejected", "1 record with values that do not fit"),
        (weight, json!({ "precision": 1 }), "rejected", "scale 0..precision"),
        ("objects/gadget/fields/nope", json!({ "label": "x" }), "not_found", "not found"),
        ("objects/nope/fields/code", json!({ "label": "x" }), "not_found", "not found"),
        // У системных, стандартных и сводных полей меняется только подпись.
        ("objects/gadget/fields/name", json!({ "required": false }), "rejected", "a system field"),
        ("objects/account/fields/industry", json!({ "required": true }), "rejected", "a standard field"),
        ("objects/gadget/fields/part_qty", json!({ "required": true }), "rejected", "a roll-up summary field"),
        ("objects/part/fields/gadget_id", json!({ "required": false }), "rejected", "always required"),
        ("objects/gadget/fields/owner_id", json!({ "required": false }), "rejected", "always has an owner"),
    ] {
        let message = refusal(&u, "root", "PATCH", path, Some(body.clone()), code).await;
        assert!(message.contains(text), "{path} {body}: {message}");
    }
    assert_eq!(field(&u.ok("root", "PATCH", notes, Some(json!({ "length": 100 }))).await, "notes")["length"], 100);
    assert_eq!(field(&u.ok("root", "PATCH", notes, Some(json!({ "length": null }))).await, "notes")["length"], Value::Null);
    let described = u.ok("root", "PATCH", weight, Some(json!({ "precision": 10, "scale": 3 }))).await;
    assert_eq!((&field(&described, "weight")["precision"], &field(&described, "weight")["scale"]), (&json!(10), &json!(3)));
    assert_eq!(u.ok("dana", "GET", &format!("records/gadget/{g1}"), None).await["weight"], 1.25);
    for (path, label) in [
        ("objects/gadget/fields/name", "Gadget Name"),
        ("objects/account/fields/industry", "Sector"),
        ("objects/gadget/fields/part_qty", "Parts in total"),
    ] {
        let described = u.ok("root", "PATCH", path, Some(json!({ "label": label }))).await;
        assert_eq!(field(&described, path.rsplit('/').next().unwrap())["label"], label);
    }

    // Где поле упоминается: форма, общие и личные представления, триггеры.
    let coded = json!({ "conditions": [{ "field": "code", "op": "not_empty" }] });
    let alpha_red = json!({ "conditions": [{ "field": "code", "op": "eq", "value": "ALPHA" },
                                           { "field": "color", "op": "eq", "value": "red" }] });
    let layout = one_column(json!([
        { "type": "section", "label": "Main", "columns": 2, "fields": [
            { "field": "name" }, { "field": "code" }, { "field": "weight", "visibility": coded },
            { "field": "color" }] },
        { "type": "section", "label": "More", "columns": 1, "visibility": alpha_red,
          "fields": [{ "field": "notes" }, { "field": "account_id" }] },
    ]));
    u.ok("root", "PUT", "objects/gadget/layout", layout).await;
    let views = [
        ("root", "gadget", json!({ "label": "By code", "shared": true, "sort": "-code",
            "filter": { "logic": "or", "conditions": [{ "field": "code", "op": "starts_with", "value": "A" },
                                                      { "field": "color", "op": "eq", "value": "red" }] },
            "columns": ["name", "code", "color"] })),
        ("root", "gadget", json!({ "label": "Gold", "shared": true, "sort": "account_id.tier",
            "filter": { "conditions": [{ "field": "account_id.tier", "op": "eq", "value": "gold" }] },
            "columns": ["name", "account_id.tier", "account_id"] })),
        ("root", "part", json!({ "label": "Coded parts", "shared": true, "sort": "gadget_id.code",
            "filter": { "conditions": [{ "field": "gadget_id.code", "op": "not_empty" }] },
            "columns": ["name", "gadget_id.code", "qty"] })),
        ("dana", "gadget", json!({ "label": "Mine", "columns": ["code"] })),
    ];
    for (who, object, body) in views {
        u.ok(who, "POST", &format!("objects/{object}/views"), Some(body)).await;
    }
    add_trigger(&u, "gadget", "Default code", "before insert", "if (record.code === null) record.code = 'NEW';").await;
    add_trigger(&u, "part", "Barcode", "before insert", "const barcode = record.qty;").await;

    let usage = u.ok("root", "GET", "objects/gadget/fields/code/usage", None).await;
    assert_eq!(usage["records"], 2, "{usage}");
    assert_eq!(usage["blockers"], json!([]), "{usage}");
    assert_eq!(usage["layout"], json!({ "placed": true, "conditions": 2 }), "{usage}");
    let used: Vec<String> = usage["views"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| format!("{}/{}:{}{}{}", v["object"].as_str().unwrap(), v["label"].as_str().unwrap(),
                         v["filter"], v["sort"], v["columns"]))
        .collect();
    assert_eq!(used, ["part/Coded parts:truetruetrue", "gadget/By code:truetruetrue"], "{usage}");
    assert_eq!(usage["personal_views"], 1, "{usage}");
    assert_eq!(usage["triggers"].as_array().unwrap().len(), 1, "{usage}");
    assert_eq!(usage["triggers"][0]["label"], "Default code", "{usage}");
    assert_eq!(usage["triggers"][0]["object"], "gadget", "{usage}");

    // Что удалить нельзя — и почему.
    for (path, text) in [
        ("objects/gadget/fields/name", "it is a system field"),
        ("objects/account/fields/industry", "it is a standard field"),
        ("objects/part/fields/qty", "roll-up summary field \"Parts in total\" of Widget is calculated from it"),
        ("objects/part/fields/gadget_id", "roll-up summary field \"Parts in total\" of Widget is calculated from it"),
    ] {
        let usage = u.ok("root", "GET", &format!("{path}/usage"), None).await;
        assert_eq!(usage["blockers"], json!([text]), "{path}");
        let message = refusal(&u, "root", "DELETE", path, None, "rejected").await;
        assert!(message.contains("cannot be deleted") && message.contains(text), "{path}: {message}");
    }
    u.share("gadget", "private").await;
    let message = refusal(&u, "root", "DELETE", "objects/gadget/fields/owner_id", None, "rejected").await;
    assert!(message.contains("records of other users are private"), "{message}");
    u.share("gadget", "read_write").await;
    u.refused("root", "DELETE", "objects/gadget/fields/nope", None, "not_found").await;
    u.refused("root", "GET", "objects/gadget/fields/nope/usage", None, "not_found").await;

    // Удаление поля: значения, колонка и упоминания пропадают, остальное на месте.
    let described = u.ok("root", "DELETE", code, None).await;
    assert!(described["fields"].as_array().unwrap().iter().all(|f| f["name"] != "code"), "{described}");
    let record = u.ok("dana", "GET", &format!("records/gadget/{g1}"), None).await;
    assert!(record.get("code").is_none() && record["color"] == "red", "{record}");
    let saved = u.ok("dana", "GET", "objects/gadget/layout", None).await;
    assert_eq!(form_text(&saved["layout"]), "Main/2: name, weight, color | More?/1: notes, account_id");
    assert_eq!(
        saved["layout"]["page"]["regions"]["main"][1]["visibility"],
        json!({ "conditions": [{ "field": "color", "op": "eq", "value": "red" }] })
    );
    assert_eq!(view_of(&u, "dana", "gadget", "By code").await, "color | name | name,color");
    assert_eq!(view_of(&u, "dana", "gadget", "Mine").await, " | name | -");
    assert_eq!(view_of(&u, "dana", "part", "Coded parts").await, " | name | name,qty");
    assert_eq!(view_of(&u, "dana", "gadget", "Gold").await, "account_id.tier | account_id.tier | name,account_id.tier,account_id");
    // Удалённое поле больше не поле; запись создаётся и без него, хотя оно было обязательным.
    u.refused("dana", "PATCH", &format!("records/gadget/{g1}"), Some(json!({ "code": "X" })), "unknown_field").await;
    let by_code = format!("records/gadget?{}", filter_param(json!([{ "field": "code", "op": "eq", "value": "X" }])));
    u.refused("dana", "GET", &by_code, None, "unknown_field").await;
    // Триггер, упоминавший поле, никто не правил: его код теперь ошибается, и сервер об этом скажет.
    let message = refusal(&u, "dana", "POST", "records/gadget", Some(json!({ "name": "G3" })), "trigger_failed").await;
    assert!(message.contains("unknown field \"code\""), "{message}");
    let triggers = u.ok("root", "GET", "objects/gadget/triggers", None).await;
    let trigger = triggers["triggers"][0]["id"].as_str().unwrap();
    u.ok("root", "DELETE", &format!("objects/gadget/triggers/{trigger}"), None).await;
    u.create("dana", "gadget", json!({ "name": "G3" })).await;

    // Поле связанного объекта: представления, смотревшие на него через ссылку, тоже чистятся.
    let usage = u.ok("root", "GET", "objects/account/fields/tier/usage", None).await;
    assert_eq!(usage["views"][0]["label"], "Gold", "{usage}");
    assert_eq!(usage["records"], 1, "{usage}");
    u.ok("root", "DELETE", "objects/account/fields/tier", None).await;
    assert_eq!(view_of(&u, "dana", "gadget", "Gold").await, " | name | name,account_id");
    // Ссылка: без неё пропадает и связанный список у Account.
    let account = u.ok("root", "GET", "objects/account", None).await;
    assert!(account["child_relationships"].as_array().unwrap().iter().any(|r| r["object"] == "gadget"));
    u.ok("root", "DELETE", "objects/gadget/fields/account_id", None).await;
    let account = u.ok("root", "GET", "objects/account", None).await;
    assert!(account["child_relationships"].as_array().unwrap().iter().all(|r| r["object"] != "gadget"));
    assert_eq!(view_of(&u, "dana", "gadget", "Gold").await, " | name | name");

    // Объект: пока на него ссылаются или по нему считают, удалить нельзя.
    let usage = u.ok("root", "GET", "objects/gadget/usage", None).await;
    assert_eq!(usage["blockers"], json!(["field \"Gadget\" of Part refers to it"]), "{usage}");
    assert_eq!((&usage["records"], &usage["deleted_records"]), (&json!(3), &json!(0)), "{usage}");
    let message = refusal(&u, "root", "DELETE", "objects/gadget", None, "rejected").await;
    assert!(message.contains("object \"Widget\" cannot be deleted: field \"Gadget\" of Part refers to it"), "{message}");
    let usage = u.ok("root", "GET", "objects/part/usage", None).await;
    assert_eq!(
        usage["blockers"],
        json!(["roll-up summary field \"Parts in total\" of Widget is calculated from its records"]),
        "{usage}"
    );
    let message = refusal(&u, "root", "DELETE", "objects/account", None, "rejected").await;
    assert!(message.contains("it is a standard object"), "{message}");
    u.refused("root", "DELETE", "objects/nope", None, "not_found").await;
    u.refused("root", "GET", "objects/nope/usage", None, "not_found").await;

    // Сводное поле убрано — дочерний объект свободен; с ним уходят записи, корзина и настройки.
    u.ok("root", "DELETE", "objects/gadget/fields/part_qty", None).await;
    let p2 = u.create("dana", "part", json!({ "gadget_id": g2, "qty": 1 })).await;
    u.ok("dana", "DELETE", &format!("records/part/{p2}"), None).await;
    let usage = u.ok("root", "GET", "objects/part/usage", None).await;
    assert_eq!(
        usage,
        json!({ "records": 1, "deleted_records": 1, "blockers": [], "fields": 2, "views": 1, "triggers": 1,
                "roles": 1, "layout": false, "mentions": [] })
    );
    assert_eq!(binned(&u, "dana", "").await.len(), 1);
    let (status, _) = u.call("root", "DELETE", "objects/part", None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    u.refused("root", "GET", "objects/part", None, "not_found").await;
    u.refused("dana", "GET", "records/part", None, "not_found").await;
    u.refused("dana", "GET", &format!("records/part/{}", p1["id"].as_str().unwrap()), None, "not_found").await;
    assert!(binned(&u, "dana", "").await.is_empty(), "its deleted records left the recycle bin");
    let objects = u.ok("dana", "GET", "objects", None).await;
    assert!(objects["objects"].as_array().unwrap().iter().all(|o| o["name"] != "part"), "{objects}");
    // Роль пережила объект, на который давала права.
    let granted = u.ok("root", "GET", &format!("roles/{builder}/permissions"), None).await;
    assert!(granted["permissions"].get("part").is_none(), "{granted}");
    assert_eq!(granted["permissions"]["gadget"]["read"], true, "{granted}");
    assert_eq!(u.listed("dana", "gadget").await, ["G1", "G2", "G3"]);

    // Теперь свободен и главный объект; имя можно занять заново.
    assert_eq!(u.ok("root", "GET", "objects/gadget/usage", None).await["blockers"], json!([]));
    assert_eq!(u.call("root", "DELETE", "objects/gadget", None).await.0, StatusCode::NO_CONTENT);
    u.refused("dana", "GET", "records/gadget", None, "not_found").await;
    let again = u.ok("root", "POST", "objects", Some(json!({ "name": "gadget", "label": "Gadget" }))).await;
    assert_ne!(again["key_prefix"], gadget["key_prefix"], "an Id prefix is never given out twice");
    assert_eq!(again["fields"].as_array().unwrap().len(), 10, "nothing of the old object is left");
    assert_eq!(u.ok("root", "GET", "objects/gadget/views", None).await["views"], json!([]));
    assert_eq!(u.ok("root", "GET", "objects/gadget/layout", None).await, json!({ "layout": null }));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn malformed_bodies_get_json_errors(db: PgPool) {
    let app = test_app(&db).await;

    let request = Request::builder()
        .method("POST")
        .uri("/api/records/account")
        .header("content-type", "application/json")
        .body(Body::from("{oops"))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let body: Value = serde_json::from_slice(&bytes).expect("error body is JSON");
    assert_eq!(error_code(&body), "invalid_body");

    // Лишний или недостающий ключ в запросе к менеджеру объектов.
    for body in [json!({ "name": "thing" }), json!({ "name": "thing", "label": "x", "extra": 1 })] {
        let (status, response) = call(&app, "POST", "/api/objects", Some(body.clone())).await;
        assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{body}: {response}");
        assert_eq!(error_code(&response), "invalid_body");
    }
    let (_, objects) = call(&app, "GET", "/api/objects", None).await;
    assert_eq!(objects["objects"].as_array().unwrap().len(), 15);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn search_and_names(db: PgPool) {
    let app = test_app(&db).await;
    let user = system_user(&db).await;
    let mut ids = Vec::new();
    for name in ["Acme Corp", "ACME West", "Globex", "100% Pure_Co"] {
        let (_, record) = call(&app, "POST", "/api/records/account", Some(json!({ "name": name }))).await;
        ids.push(record["id"].as_str().unwrap().to_string());
    }
    let (_, john) = call(
        &app,
        "POST",
        "/api/records/contact",
        Some(json!({ "first_name": "John", "last_name": "Smith" })),
    )
    .await;
    let john_id = john["id"].as_str().unwrap().to_string();
    let names = |body: &Value| -> Vec<String> {
        body["records"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap().to_string()).collect()
    };

    // Поиск по вхождению в Name без учёта регистра; total считает найденное.
    let (status, body) = call(&app, "GET", "/api/records/account?q=acme", None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(names(&body), ["Acme Corp", "ACME West"]);
    assert_eq!(body["total"], 2);
    let (_, body) = call(&app, "GET", "/api/records/account?q=acme&limit=1&offset=1", None).await;
    assert_eq!(names(&body), ["ACME West"]);
    assert_eq!(body["total"], 2);
    // Знаки % и _ ищутся буквально.
    let (_, body) = call(&app, "GET", "/api/records/account?q=%25", None).await;
    assert_eq!(names(&body), ["100% Pure_Co"]);
    let (_, body) = call(&app, "GET", "/api/records/account?q=_", None).await;
    assert_eq!(names(&body), ["100% Pure_Co"]);
    let (_, body) = call(&app, "GET", "/api/records/account?q=nothing", None).await;
    assert_eq!(body["total"], 0);
    let (_, body) = call(&app, "GET", "/api/records/account?q=", None).await;
    assert_eq!(body["total"], 4);

    // Названия записей разных объектов одним запросом.
    call(&app, "DELETE", &format!("/api/records/account/{}", ids[2]), None).await;
    let (status, body) = call(
        &app,
        "POST",
        "/api/names",
        Some(json!({ "ids": [ids[0], ids[2], john_id, user, "001zzzzzzzzzzzzAAA", "garbage"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["names"],
        json!({
            ids[0].as_str(): { "name": "Acme Corp", "object": "account" },
            john_id.as_str(): { "name": "John Smith", "object": "contact" },
            user.as_str(): { "name": "System", "object": "app_user" },
        }),
        "deleted and unknown ids are left out"
    );
    let (status, me) = call(&app, "GET", "/api/me", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        me,
        json!({ "id": user, "name": "System", "username": "system", "is_admin": true, "system_user_id": user,
            "manages_pricing": true })
    );

    let (status, body) = call(&app, "POST", "/api/names", Some(json!({ "ids": [] }))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["names"], json!({}));
    let too_many: Vec<String> = (0..501).map(|i| format!("001{i:015}")).collect();
    let (status, _) = call(&app, "POST", "/api/names", Some(json!({ "ids": too_many }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

/// Клиенты разных пользователей над одним приложением.
struct Users {
    app: Router,
    cookies: std::collections::HashMap<&'static str, String>,
    ids: std::collections::HashMap<&'static str, String>,
}

impl Users {
    /// `root` — администратор, остальные — с ролью «Standard User».
    async fn new(db: &PgPool, names: &[&'static str]) -> Self {
        let app = anonymous_app(db);
        let (mut cookies, mut ids) = (std::collections::HashMap::new(), std::collections::HashMap::new());
        for name in names {
            let id = user_with_password(db, name, "correct horse").await;
            if *name == "root" {
                as_system(db, "UPDATE crm.app_user SET is_admin = true WHERE id = $1", &id).await;
            }
            cookies.insert(*name, sign_in(&app, name, "correct horse").await);
            ids.insert(*name, id);
        }
        Users { app, cookies, ids }
    }

    async fn call(&self, who: &str, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let uri = format!("/api/{path}");
        let (status, _, body) = call_with(&self.app, method, &uri, body, &[("cookie", &self.cookies[who])]).await;
        (status, body)
    }

    /// Запрос, который обязан удаться.
    async fn ok(&self, who: &str, method: &str, path: &str, body: Option<Value>) -> Value {
        let (status, answer) = self.call(who, method, path, body).await;
        assert!(status.is_success(), "{who} {method} {path}: {status} {answer}");
        answer
    }

    async fn create(&self, who: &str, object: &str, body: Value) -> String {
        let record = self.ok(who, "POST", &format!("records/{object}"), Some(body)).await;
        record["id"].as_str().unwrap().to_string()
    }

    /// Запрос, который обязан получить отказ; возвращает поле ошибки.
    async fn refused(&self, who: &str, method: &str, path: &str, body: Option<Value>, code: &str) -> Value {
        let (_, answer) = self.call(who, method, path, body).await;
        assert_eq!(error_code(&answer), code, "{who} {method} {path}: {answer}");
        answer["error"]["field"].clone()
    }

    /// Названия записей, которые пользователь видит в списке; общее число должно с ними сойтись.
    async fn listed(&self, who: &str, object: &str) -> Vec<String> {
        let list = self.ok(who, "GET", &format!("records/{object}"), None).await;
        let names: Vec<String> =
            list["records"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(list["total"], names.len(), "{who} {object}");
        names
    }

    async fn share(&self, object: &str, sharing: &str) {
        let described =
            self.ok("root", "PUT", &format!("objects/{object}/sharing"), Some(json!({ "sharing": sharing }))).await;
        assert_eq!(described["sharing"], sharing);
    }

    /// Заводит роль с правами и назначает её пользователю. Все поля названных объектов,
    /// какие уже есть, роль видит и меняет (`open_fields`).
    async fn give_role(&self, who: &str, name: &str, permissions: Value) -> String {
        let role = self.create("root", "role", json!({ "name": name })).await;
        let body = json!({ "permissions": permissions });
        self.ok("root", "PUT", &format!("roles/{role}/permissions"), Some(body)).await;
        self.open_fields(&role).await;
        let user = format!("records/app_user/{}", self.ids[who]);
        self.ok("root", "PATCH", &user, Some(json!({ "role_id": role }))).await;
        role
    }

    /// Даёт роли право менять все настраиваемые поля объектов, которые она читает
    /// (MC-14: без настройки поле скрыто), через `PUT /api/roles/{id}/permissions`.
    async fn open_fields(&self, role: &str) {
        let path = format!("roles/{role}/permissions");
        let current = self.ok("root", "GET", &path, None).await;
        let mut fields = serde_json::Map::new();
        for (object, permissions) in current["permissions"].as_object().unwrap() {
            if permissions["read"] != true {
                continue;
            }
            let levels: serde_json::Map<String, Value> = current["fields"][object]
                .as_array()
                .unwrap()
                .iter()
                .map(|f| (f["name"].as_str().unwrap().to_string(), json!("edit")))
                .collect();
            fields.insert(object.clone(), Value::Object(levels));
        }
        let body = json!({ "permissions": current["permissions"], "fields": fields });
        self.ok("root", "PUT", &path, Some(body)).await;
    }

    /// Роль пользователя.
    async fn role_of(&self, who: &str) -> String {
        let user = self.ok("root", "GET", &format!("records/app_user/{}", self.ids[who]), None).await;
        user["role_id"].as_str().unwrap().to_string()
    }
}

/// Права роли на объекты ровно такие, как `permissions`: остальные права сняты поимённо
/// (`PUT` меняет только названное, MC-20). Ответ `PUT`.
async fn set_rights(u: &Users, role: &str, permissions: Value) -> Value {
    let path = format!("roles/{role}/permissions");
    let mut all = u.ok("root", "GET", &path, None).await["permissions"].clone();
    for (object, rights) in all.as_object_mut().unwrap() {
        for (key, given) in rights.as_object_mut().unwrap() {
            *given = json!(permissions[object][key] == true);
        }
    }
    u.ok("root", "PUT", &path, Some(json!({ "permissions": all }))).await
}

fn full() -> Value {
    json!({ "read": true, "create": true, "edit": true, "delete": true })
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn roles_limit_objects(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    let binned = u.create("dana", "account", json!({ "name": "Binned" })).await;
    u.ok("dana", "DELETE", &format!("records/account/{binned}"), None).await;

    // Без роли: видны только пользователи и роли.
    let eve = format!("records/app_user/{}", u.ids["eve"]);
    u.ok("root", "PATCH", &eve, Some(json!({ "role_id": null }))).await;
    let objects = u.ok("eve", "GET", "objects", None).await;
    let names: Vec<&str> = objects["objects"].as_array().unwrap().iter().map(|o| o["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["user_group", "role", "app_user"]);
    let body = || Some(json!({ "name": "x" }));
    let attempts = [
        ("GET", "objects/account".to_string(), None),
        ("GET", "objects/account/views".to_string(), None),
        ("POST", "objects/account/views".to_string(), Some(json!({ "label": "Mine" }))),
        ("GET", "records/account".to_string(), None),
        ("GET", acme_path.clone(), None),
        ("POST", "records/account".to_string(), body()),
        ("PATCH", acme_path.clone(), body()),
        ("DELETE", acme_path.clone(), None),
        ("DELETE", format!("records/account/{binned}?permanent=true"), None),
        ("POST", format!("records/account/{binned}/undelete"), None),
    ];
    for (method, path, body) in attempts.clone() {
        u.refused("eve", method, &path, body, "forbidden").await;
    }
    let names = u.ok("eve", "POST", "names", Some(json!({ "ids": [acme, u.ids["dana"]] }))).await;
    assert_eq!(names["names"], json!({ u.ids["dana"].clone(): { "name": "dana", "object": "app_user" } }));

    // Только чтение: список и карточка открыты, остальное — нет.
    let role = u.give_role("eve", "Reader", json!({ "account": { "read": true } })).await;
    assert_eq!(u.listed("eve", "account").await, ["Acme"]);
    let record = u.ok("eve", "GET", &acme_path, None).await;
    assert_eq!(record["_access"], json!({ "read": true, "edit": false, "delete": false, "share": false }));
    let described = u.ok("eve", "GET", "objects/account", None).await;
    assert_eq!(
        described["permissions"],
        json!({ "read": true, "create": false, "edit": false, "delete": false, "view_all": false, "modify_all": false })
    );
    assert_eq!(described["sharing"], "read_write");
    // Связанные списки — только объектов, которые видны.
    let children: Vec<&str> =
        described["child_relationships"].as_array().unwrap().iter().map(|r| r["object"].as_str().unwrap()).collect();
    assert_eq!(children, ["account"]);
    for (method, path, body) in attempts.into_iter().skip(5) {
        u.refused("eve", method, &path, body, "forbidden").await;
    }

    // Права действуют сразу и по отдельности.
    let role_path = format!("roles/{role}/permissions");
    let set = |p: Value| set_rights(&u, &role, json!({ "account": p }));
    set(json!({ "read": true, "create": true })).await;
    u.create("eve", "account", json!({ "name": "Eve Ltd" })).await;
    u.refused("eve", "PATCH", &acme_path, body(), "forbidden").await;
    set(json!({ "read": true, "edit": true })).await;
    u.refused("eve", "POST", "records/account", body(), "forbidden").await;
    u.ok("eve", "PATCH", &acme_path, Some(json!({ "phone": "1" }))).await;
    u.refused("eve", "DELETE", &acme_path, None, "forbidden").await;
    set(json!({ "read": true, "edit": true, "delete": true })).await;
    u.ok("eve", "DELETE", &acme_path, None).await;
    u.ok("eve", "POST", &format!("{acme_path}/undelete"), None).await;
    u.ok("eve", "DELETE", &format!("records/account/{binned}?permanent=true"), None).await;

    // Меняются только названные права (MC-20): права на Account прежние.
    let before = u.ok("root", "GET", &role_path, None).await;
    let answer = u.ok("root", "PUT", &role_path, Some(json!({ "permissions": { "lead": { "read": true } } }))).await;
    assert_eq!(answer["permissions"]["account"], before["permissions"]["account"]);
    assert_eq!(answer["permissions"]["account"]["delete"], true);
    let answer = set_rights(&u, &role, json!({ "lead": { "read": true } })).await;
    assert_eq!(answer["permissions"]["account"]["read"], false);
    assert_eq!(answer["permissions"]["lead"]["read"], true);
    assert!(answer["permissions"].get("app_user").is_none() && answer["permissions"].get("role").is_none());
    assert_eq!(u.ok("root", "GET", &role_path, None).await, answer);
    u.refused("eve", "GET", "records/account", None, "forbidden").await;

    // Негодные права ничего не меняют.
    for p in [
        json!({ "account": { "create": true } }),
        json!({ "account": { "edit": true } }),
        json!({ "account": { "view_all": true } }),
        json!({ "account": { "read": true, "delete": true } }),
        json!({ "account": { "read": true, "edit": true, "delete": true, "modify_all": true } }),
        json!({ "app_user": { "read": true } }),
        json!({ "role": full() }),
    ] {
        let object = p.as_object().unwrap().keys().next().unwrap().clone();
        assert_eq!(u.refused("root", "PUT", &role_path, Some(json!({ "permissions": p })), "validation_failed").await, object);
    }
    let unknown = Some(json!({ "permissions": { "nope": full() } }));
    assert_eq!(u.refused("root", "PUT", &role_path, unknown, "not_found").await, "nope");
    u.refused("root", "GET", &format!("roles/{acme}/permissions"), None, "not_found").await;
    assert_eq!(u.ok("root", "GET", &role_path, None).await, answer);

    // Ролями и доступом распоряжается только администратор.
    let permissions = json!({ "permissions": {} });
    for (method, path, body) in [
        ("GET", role_path.clone(), None),
        ("PUT", role_path.clone(), Some(permissions)),
        ("PUT", "objects/account/sharing".to_string(), Some(json!({ "sharing": "private" }))),
        ("POST", "objects/product/owner".to_string(), None),
        ("POST", "records/role".to_string(), body()),
        ("PATCH", format!("records/role/{role}"), body()),
        ("DELETE", format!("records/role/{role}"), None),
        ("PATCH", eve.clone(), Some(json!({ "role_id": null }))),
    ] {
        u.refused("dana", method, &path, body, "forbidden").await;
    }

    // Назначенную роль удалить нельзя, свободную — можно; без роли доступа нет.
    u.refused("root", "DELETE", &format!("records/role/{role}"), None, "record_in_use").await;
    u.ok("root", "PATCH", &eve, Some(json!({ "role_id": null }))).await;
    u.ok("root", "DELETE", &format!("records/role/{role}"), None).await;
    u.refused("root", "GET", &role_path, None, "not_found").await;
    assert_eq!(u.refused("root", "PATCH", &eve, Some(json!({ "role_id": role })), "invalid_reference").await, "role_id");
    u.refused("eve", "GET", "records/lead", None, "forbidden").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn sharing_limits_records(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "mark"]).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    let globex = u.create("eve", "account", json!({ "name": "Globex" })).await;
    let phone = || Some(json!({ "phone": "1" }));

    // Чужие записи открыты: так было до появления прав.
    u.ok("eve", "PATCH", &acme_path, phone()).await;
    assert_eq!(u.ok("eve", "GET", &acme_path, None).await["_access"]["delete"], true);

    // Только чтение чужих.
    u.share("account", "read").await;
    assert_eq!(u.listed("eve", "account").await, ["Acme", "Globex"]);
    assert_eq!(
        u.ok("eve", "GET", &acme_path, None).await["_access"],
        json!({ "read": true, "edit": false, "delete": false, "share": false })
    );
    u.refused("eve", "PATCH", &acme_path, phone(), "forbidden").await;
    u.refused("eve", "DELETE", &acme_path, None, "forbidden").await;
    u.ok("dana", "PATCH", &acme_path, phone()).await;

    // Чужие скрыты: их нет ни в списке, ни по ссылке, ни по названию, ни в корзине.
    u.share("account", "private").await;
    assert_eq!(u.listed("eve", "account").await, ["Globex"]);
    assert_eq!(u.listed("root", "account").await, ["Acme", "Globex"]);
    u.refused("eve", "GET", &acme_path, None, "not_found").await;
    u.refused("eve", "PATCH", &acme_path, phone(), "not_found").await;
    u.refused("eve", "DELETE", &acme_path, None, "not_found").await;
    let found = u.ok("eve", "GET", "records/account?q=acm", None).await;
    assert_eq!(found["total"], 0);
    let any = percent_encode(
        &json!({ "logic": "or", "conditions": [{ "field": "name", "op": "eq", "value": "Acme" },
                                              { "field": "phone", "op": "not_empty" }] }).to_string());
    assert_eq!(u.ok("eve", "GET", &format!("records/account?filter={any}"), None).await["total"], 0);
    let names = u.ok("eve", "POST", "names", Some(json!({ "ids": [acme, globex] }))).await;
    assert_eq!(names["names"], json!({ globex.clone(): { "name": "Globex", "object": "account" } }));
    u.ok("dana", "DELETE", &acme_path, None).await;
    u.refused("eve", "POST", &format!("{acme_path}/undelete"), None, "not_found").await;
    u.refused("eve", "DELETE", &format!("{acme_path}?permanent=true"), None, "not_found").await;
    u.ok("dana", "POST", &format!("{acme_path}/undelete"), None).await;
    u.refused("dana", "DELETE", &format!("{acme_path}?permanent=true"), None, "not_in_recycle_bin").await;

    // Сослаться на невидимую запись нельзя; ответ не выдаёт, что она есть.
    let contact = |account: &str| Some(json!({ "last_name": "Lee", "account_id": account }));
    assert_eq!(
        u.refused("eve", "POST", "records/contact", contact(&acme), "invalid_reference").await,
        u.refused("eve", "POST", "records/contact", contact("001zzzzzzzzzzzzAAA"), "invalid_reference").await
    );
    // Но ссылка, поставленная другим, правке остальных полей не мешает.
    let lee = u.create("dana", "contact", json!({ "last_name": "Lee", "account_id": acme })).await;
    let lee_path = format!("records/contact/{lee}");
    u.ok("eve", "PATCH", &lee_path, Some(json!({ "title": "CTO", "account_id": acme }))).await;
    u.ok("eve", "PATCH", &lee_path, Some(json!({ "account_id": globex }))).await;
    u.refused("eve", "PATCH", &lee_path, Some(json!({ "account_id": acme })), "invalid_reference").await;

    // Отданная другому запись перестаёт быть видна прежнему владельцу.
    let given = u.ok("dana", "PATCH", &acme_path, Some(json!({ "owner_id": u.ids["eve"] }))).await;
    assert_eq!(given["_access"], json!({ "read": false, "edit": false, "delete": false, "share": false }));
    u.refused("dana", "GET", &acme_path, None, "not_found").await;
    u.ok("eve", "PATCH", &acme_path, Some(json!({ "owner_id": u.ids["dana"] }))).await;

    // View all показывает чужие записи, Modify all — даёт их менять.
    let see = json!({ "account": { "read": true, "create": true, "edit": true, "delete": true, "view_all": true } });
    let role = u.give_role("mark", "Manager", see).await;
    assert_eq!(u.listed("mark", "account").await, ["Acme", "Globex"]);
    u.refused("mark", "PATCH", &acme_path, phone(), "forbidden").await;
    u.refused("mark", "DELETE", &acme_path, None, "forbidden").await;
    let all = json!({ "permissions": { "account": { "read": true, "edit": true, "delete": true,
                                                    "view_all": true, "modify_all": true } } });
    u.ok("root", "PUT", &format!("roles/{role}/permissions"), Some(all)).await;
    u.ok("mark", "PATCH", &acme_path, phone()).await;
    u.ok("mark", "DELETE", &acme_path, None).await;

    // Настройка: только там, где есть смысл.
    for (object, sharing, code) in [
        ("product", "private", "rejected"),
        ("opportunity_product", "read", "rejected"),
        ("app_user", "read", "rejected"),
        ("account", "public", "invalid_value"),
    ] {
        let path = format!("objects/{object}/sharing");
        u.refused("root", "PUT", &path, Some(json!({ "sharing": sharing })), code).await;
    }
    // У объекта без владельца «только чтение» значит: меняет лишь тот, у кого Modify all.
    let gadget = u.create("dana", "product", json!({ "name": "Gadget" })).await;
    u.share("product", "read").await;
    let gadget_path = format!("records/product/{gadget}");
    u.refused("dana", "PATCH", &gadget_path, Some(json!({ "name": "x" })), "forbidden").await;
    u.ok("root", "PATCH", &gadget_path, Some(json!({ "name": "Gizmo" }))).await;

    // Владелец: у существующего объекта — добавить, у нового — сразу.
    let described = u.ok("root", "POST", "objects/product/owner", None).await;
    assert_eq!(field(&described, "owner_id")["label"], "Product Owner");
    u.share("product", "private").await;
    assert_eq!(u.listed("dana", "product").await, ["Gizmo"], "the creator became the owner");
    assert!(u.listed("eve", "product").await.is_empty());
    u.refused("root", "POST", "objects/role/owner", None, "validation_failed").await;
    u.refused("root", "POST", "objects/opportunity_product/owner", None, "rejected").await;
    let body = json!({ "name": "project", "label": "Project", "owner": true });
    let described = u.ok("root", "POST", "objects", Some(body)).await;
    assert_eq!(field(&described, "owner_id")["required"], true);
    u.share("project", "private").await;
    // Новый объект закрыт, пока роль не получит на него прав.
    u.refused("dana", "GET", "records/project", None, "forbidden").await;
}

/// Корзина показывает только то, что пользователь вправе удалить, поэтому восстановление
/// и окончательное удаление записи в корзине, которую он лишь видит, отвечают как на
/// несуществующую (`404`), а не `403`: иначе ответ раскрыл бы, что запись там (MC-17).
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn recycle_bin_does_not_reveal_records_the_user_cannot_delete(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let users = &u;
    // Ответ неотличим от ответа на тот же запрос к id, которого никогда не было (с точностью до самого id).
    let refused_404 = move |who: &'static str, method: &'static str, path: String, id: String| async move {
        // Id того же формата, что у настоящих записей (18 символов), записи с таким id нет.
        let missing = format!("{}{}", &id[..3], "0".repeat(15));
        assert!(missing.len() == 18 && missing != id && missing.bytes().all(|b| b.is_ascii_alphanumeric()));
        let (status, answer) = users.call(who, method, &path, None).await;
        assert_eq!((status, error_code(&answer)), (StatusCode::NOT_FOUND, "not_found"), "{who} {method} {path}: {answer}");
        let (status, never) = users.call(who, method, &path.replace(&id, &missing), None).await;
        assert_eq!((status, error_code(&never)), (StatusCode::NOT_FOUND, "not_found"), "{who} {method} {path}: {never}");
        assert_eq!(answer["error"].to_string(), never["error"].to_string().replace(&missing, &id), "{who} {method} {path}");
    };

    // Чужие записи только читаются: живую dana видит, удалить не может — по-прежнему 403.
    u.share("account", "read").await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    let (undelete, purge) = (format!("{acme_path}/undelete"), format!("{acme_path}?permanent=true"));
    assert_eq!(u.ok("dana", "GET", &acme_path, None).await["_access"]["delete"], false);
    let (status, _) = u.call("dana", "DELETE", &acme_path, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    u.ok("root", "DELETE", &acme_path, None).await;
    assert!(binned(&u, "dana", "?object=account").await.is_empty());
    refused_404("dana", "POST", undelete.clone(), acme.clone()).await;
    refused_404("dana", "DELETE", purge.clone(), acme.clone()).await;
    // Запись на месте, в корзине владельца.
    assert_eq!(binned(&u, "root", "?object=account").await, ["Acme"]);
    // Тот, кто вправе удалить, восстанавливает и удаляет окончательно; живую — 409, как раньше.
    u.ok("root", "POST", &undelete, None).await;
    let (status, answer) = u.call("root", "DELETE", &purge, None).await;
    assert_eq!((status, error_code(&answer)), (StatusCode::CONFLICT, "not_in_recycle_bin"), "{answer}");
    u.ok("root", "DELETE", &acme_path, None).await;
    u.ok("root", "DELETE", &purge, None).await;
    refused_404("root", "POST", undelete, acme.clone()).await;

    // Ручной доступ (MC-15): перечень записи в корзине хранится, получатель её видит, но не
    // удаляет — тот же ответ, что на несуществующую. Владелец свою восстанавливает.
    u.share("account", "private").await;
    for level in ["read", "edit"] {
        let globex = u.create("eve", "account", json!({ "name": format!("Globex {level}") })).await;
        let globex_path = format!("records/account/{globex}");
        share_record(&u, "eve", "account", &globex, "dana", level).await;
        u.ok("eve", "DELETE", &globex_path, None).await;
        assert_eq!(share_rows(&db, &globex).await, 1, "{level}");
        assert!(binned(&u, "dana", "?object=account").await.is_empty());
        refused_404("dana", "POST", format!("{globex_path}/undelete"), globex.clone()).await;
        refused_404("dana", "DELETE", format!("{globex_path}?permanent=true"), globex.clone()).await;
        assert_eq!(binned(&u, "eve", "?object=account").await, [format!("Globex {level}")]);
        u.ok("eve", "POST", &format!("{globex_path}/undelete"), None).await;
        assert_eq!(u.ok("dana", "GET", &globex_path, None).await["_access"]["delete"], false);
    }
}

/// Список по просьбе говорит про каждую запись, что с ней можно делать: так правка
/// в ячейках списка (MC-11) знает, какие строки править нельзя.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn list_tells_what_may_be_done_with_each_record(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme", "industry": "Banking" })).await;
    u.create("eve", "account", json!({ "name": "Globex", "parent_id": acme })).await;
    u.share("account", "read").await;
    let access = |body: &Value| -> Vec<Value> {
        body["records"].as_array().unwrap().iter().map(|r| r["_access"].clone()).collect()
    };

    let body = u.ok("eve", "GET", "records/account?sort=name&access=true", None).await;
    assert_eq!(
        access(&body),
        [
            json!({ "read": true, "edit": false, "delete": false, "share": false }),
            json!({ "read": true, "edit": true, "delete": true, "share": true }),
        ]
    );
    // Вместе с полями связанных записей.
    let body = u.ok("eve", "GET", "records/account?sort=name&access=true&include=parent_id.industry", None).await;
    assert_eq!(body["records"][1]["parent_id.industry"], "Banking");
    assert_eq!(body["records"][1]["_access"]["edit"], true);
    assert_eq!(body["records"][0]["_access"]["edit"], false);
    // Без просьбы ключа нет.
    let body = u.ok("eve", "GET", "records/account?sort=name", None).await;
    assert!(body["records"][0].get("_access").is_none());
    let body = u.ok("eve", "GET", "records/account?sort=name&access=false", None).await;
    assert!(body["records"][0].get("_access").is_none());
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn detail_records_follow_the_master(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let product = u.create("root", "product", json!({ "name": "Gadget" })).await;
    let book = u.create("root", "pricebook", json!({ "name": "Retail" })).await;
    let entry = u
        .create("root", "pricebook_entry", json!({ "pricebook_id": book, "product_id": product, "unit_price": 10 }))
        .await;
    let deal = u
        .create("dana", "opportunity", json!({ "name": "Deal", "stage": "Prospecting", "close_date": "2027-01-01" }))
        .await;
    let line = |quantity: i32| json!({ "opportunity_id": deal, "pricebook_entry_id": entry, "quantity": quantity });
    let first = u.create("eve", "opportunity_product", line(1)).await;
    let first_path = format!("records/opportunity_product/{first}");
    assert_eq!(u.ok("eve", "GET", "objects/opportunity_product", None).await["sharing"], "master");

    // Чужую сделку видно, но не изменить — так же и её строки.
    u.share("opportunity", "read").await;
    assert_eq!(u.listed("eve", "opportunity_product").await.len(), 1);
    assert_eq!(
        u.ok("eve", "GET", &first_path, None).await["_access"],
        json!({ "read": true, "edit": false, "delete": false, "share": false })
    );
    let field = u.refused("eve", "POST", "records/opportunity_product", Some(line(2)), "forbidden").await;
    assert_eq!(field, "opportunity_id");
    u.refused("eve", "PATCH", &first_path, Some(json!({ "quantity": 5 })), "forbidden").await;
    u.refused("eve", "DELETE", &first_path, None, "forbidden").await;
    u.ok("dana", "PATCH", &first_path, Some(json!({ "quantity": 5 }))).await;

    // Скрытая сделка скрывает и строки.
    u.share("opportunity", "private").await;
    assert!(u.listed("eve", "opportunity_product").await.is_empty());
    u.refused("eve", "GET", &first_path, None, "not_found").await;
    u.refused("eve", "POST", "records/opportunity_product", Some(line(2)), "invalid_reference").await;
    let names = u.ok("eve", "POST", "names", Some(json!({ "ids": [first] }))).await;
    assert_eq!(names["names"], json!({}));
    assert_eq!(u.listed("dana", "opportunity_product").await.len(), 1);

    // Строка в корзине вместе со сделкой по-прежнему принадлежит владельцу сделки.
    u.ok("dana", "DELETE", &first_path, None).await;
    u.refused("eve", "POST", &format!("{first_path}/undelete"), None, "not_found").await;
    u.ok("dana", "POST", &format!("{first_path}/undelete"), None).await;

    // Права на строки без прав на сделку ничего не открывают; без права менять
    // сделку её строки доступны только для чтения.
    u.give_role("dana", "Lines only", json!({ "opportunity_product": full() })).await;
    assert!(u.listed("dana", "opportunity_product").await.is_empty());
    u.give_role("dana", "Deals read", json!({ "opportunity_product": full(), "opportunity": { "read": true } })).await;
    assert_eq!(u.listed("dana", "opportunity_product").await.len(), 1);
    u.refused("dana", "PATCH", &first_path, Some(json!({ "quantity": 6 })), "forbidden").await;

    // У строки прайс-листа две главные записи: нужен доступ к обеим.
    u.ok("root", "POST", "objects/product/owner", None).await;
    u.share("product", "private").await;
    assert!(u.listed("eve", "pricebook_entry").await.is_empty());
    u.ok("root", "PATCH", &format!("records/product/{product}"), Some(json!({ "owner_id": u.ids["eve"] }))).await;
    assert_eq!(u.listed("eve", "pricebook_entry").await.len(), 1);
    u.share("pricebook", "read").await;
    let entry_path = format!("records/pricebook_entry/{entry}");
    u.refused("eve", "PATCH", &entry_path, Some(json!({ "unit_price": 11 })), "forbidden").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn lead_conversion_needs_permissions(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let person = json!({ "last_name": "Lee", "company": "Globex" });
    let lead = u.create("dana", "lead", person.clone()).await;
    let path = format!("leads/{lead}/convert");
    let hidden = u.create("dana", "account", json!({ "name": "Hidden" })).await;
    let hidden_contact = u.create("dana", "contact", json!({ "last_name": "Ray", "account_id": hidden })).await;
    for object in ["account", "contact"] {
        u.share(object, "private").await;
    }

    u.share("lead", "private").await;
    u.refused("eve", "POST", &path, Some(json!({})), "not_found").await;
    u.share("lead", "read").await;
    u.refused("eve", "POST", &path, Some(json!({})), "forbidden").await;
    u.share("lead", "read_write").await;

    let field = u.refused("eve", "POST", &path, Some(json!({ "account_id": hidden })), "invalid_reference").await;
    assert_eq!(field, "account_id");
    let field =
        u.refused("eve", "POST", &path, Some(json!({ "contact_id": hidden_contact })), "invalid_reference").await;
    assert_eq!(field, "contact_id");

    // Без права создавать объект его запись не появится и через конвертацию.
    let read = json!({ "read": true });
    let own = u.create("eve", "account", json!({ "name": "Own" })).await;
    let own_contact = u.create("eve", "contact", json!({ "last_name": "Own", "account_id": own })).await;
    u.give_role("eve", "No accounts", json!({ "lead": full(), "account": read, "contact": full(), "opportunity": full() }))
        .await;
    u.refused("eve", "POST", &path, Some(json!({})), "forbidden").await;
    u.give_role("eve", "No contacts", json!({ "lead": full(), "account": full(), "contact": read, "opportunity": full() }))
        .await;
    u.refused("eve", "POST", &path, Some(json!({ "account_id": own })), "forbidden").await;
    u.give_role("eve", "No deals", json!({ "lead": full(), "account": read, "contact": read })).await;
    u.refused("eve", "POST", &path, Some(json!({ "contact_id": own_contact })), "forbidden").await;
    let chosen = json!({ "contact_id": own_contact, "create_opportunity": false });
    let converted = u.ok("eve", "POST", &path, Some(chosen)).await;
    assert_eq!(converted["account_id"], own.as_str());
}

/// Добавляет триггер от имени администратора; возвращает его id.
async fn add_trigger(u: &Users, object: &str, label: &str, when: &str, source: &str) -> String {
    let (timing, events) = when.split_once(' ').unwrap();
    let events: Vec<&str> = events.split(',').collect();
    let body = json!({ "label": label, "timing": timing, "events": events, "source": source });
    let created = u.ok("root", "POST", &format!("objects/{object}/triggers"), Some(body)).await;
    created["id"].as_str().unwrap().to_string()
}

/// Запрос, который обязан получить отказ; возвращает текст ошибки.
async fn refusal(u: &Users, who: &str, method: &str, path: &str, body: Option<Value>, code: &str) -> String {
    let (_, answer) = u.call(who, method, path, body).await;
    assert_eq!(error_code(&answer), code, "{who} {method} {path}: {answer}");
    answer["error"]["message"].as_str().unwrap().to_string()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn triggers_are_managed_by_administrators(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let body = json!({ "label": " Check name ", "timing": "before", "events": ["insert", "update"],
                       "source": "const x: string = record.name;" });
    let path = "objects/account/triggers";
    let created = u.ok("root", "POST", path, Some(body.clone())).await;
    assert_eq!(created["label"], "Check name");
    assert_eq!((&created["active"], &created["order"]), (&json!(true), &json!(0)));
    assert_eq!(created["last_modified_by"], "root");
    let one = format!("{path}/{}", created["id"].as_str().unwrap());

    // Список — по порядку выполнения, у каждого объекта свой.
    let mut second = body.clone();
    second["label"] = json!("Another");
    second["order"] = json!(-1);
    u.ok("root", "POST", path, Some(second)).await;
    u.ok("root", "POST", "objects/contact/triggers", Some(body.clone())).await;
    let labels = |list: &Value| -> Vec<String> {
        list["triggers"].as_array().unwrap().iter().map(|t| t["label"].as_str().unwrap().to_string()).collect()
    };
    assert_eq!(labels(&u.ok("root", "GET", path, None).await), ["Another", "Check name"]);

    let with = |key: &str, value: Value| {
        let mut changed = body.clone();
        changed[key] = value;
        Some(changed)
    };
    let invalid = [
        ("label", json!(" "), "validation_failed", "label"),
        ("label", json!("x".repeat(81)), "validation_failed", "label"),
        ("label", json!("another"), "duplicate_value", "label"),
        ("timing", json!("during"), "validation_failed", "timing"),
        ("events", json!([]), "validation_failed", "events"),
        ("events", json!(["merge"]), "validation_failed", "events"),
        ("events", json!(["insert", "insert"]), "validation_failed", "events"),
        ("events", json!(["undelete"]), "validation_failed", "events"),
        ("source", json!("let a = ;"), "invalid_script", "source"),
        ("source", json!(format!("//{}", "x".repeat(100_000))), "validation_failed", "source"),
    ];
    for (key, value, code, field) in invalid {
        assert_eq!(u.refused("root", "POST", path, with(key, value.clone()), code).await, field);
        assert_eq!(u.refused("root", "PUT", &one, with(key, value), code).await, field);
    }
    assert_eq!(
        refusal(&u, "root", "POST", path, with("source", json!("let a = 1;\nlet b = ;")), "invalid_script").await,
        "line 2: Unexpected token"
    );

    let changed = u.ok("root", "PUT", &one, with("active", json!(false))).await;
    assert_eq!((&changed["active"], &changed["id"]), (&json!(false), &created["id"]));

    // Чужой объект, чужой id, чужие права.
    let foreign = one.replace("account", "contact");
    for (method, path) in [("PUT", foreign.as_str()), ("DELETE", &foreign), ("DELETE", "objects/account/triggers/nope")] {
        let body = (method == "PUT").then(|| body.clone());
        u.refused("root", method, path, body, "not_found").await;
    }
    u.refused("root", "GET", "objects/nope/triggers", None, "not_found").await;
    let test = json!({ "timing": "before", "event": "insert", "source": "" });
    for (method, path, body) in [
        ("GET", path, None),
        ("POST", path, Some(body.clone())),
        ("PUT", &one, Some(body.clone())),
        ("DELETE", &one, None),
        ("POST", "objects/account/triggers/test", Some(test)),
    ] {
        u.refused("dana", method, path, body, "forbidden").await;
    }
    assert_eq!(u.call("root", "DELETE", &one, None).await.0, StatusCode::NO_CONTENT);
    assert_eq!(labels(&u.ok("root", "GET", path, None).await), ["Another"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn before_triggers_change_and_reject(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let accounts = "records/account";
    // Виден и набор значений по умолчанию, и то, чего ещё нет.
    add_trigger(
        &u,
        "account",
        "1 Defaults",
        "before insert",
        "if (record.id !== null || old !== null || event !== 'insert') fail('wrong input');
         if (record.owner_id !== user.id) fail(`owner is ${record.owner_id}`);
         if (record.annual_revenue === null) record.annual_revenue = '1000.50' as any;",
    )
    .await;
    // Следующий триггер получает уже число, а не строку.
    add_trigger(
        &u,
        "account",
        "2 Tier",
        "before insert,update",
        "if (typeof record.annual_revenue !== 'number') fail('not a number');
         record.description = `${record.name}: ${record.annual_revenue + 1}`;
         if (changed('phone') && record.phone === '13') fail('Bad luck', 'phone');",
    )
    .await;
    let acme = u.ok("dana", "POST", accounts, Some(json!({ "name": "Acme" }))).await;
    assert_eq!(acme["annual_revenue"], json!(1000.5));
    assert_eq!(acme["description"], "Acme: 1001.5");
    let path = format!("{accounts}/{}", acme["id"].as_str().unwrap());

    let field = u.refused("dana", "PATCH", &path, Some(json!({ "phone": "13" })), "trigger_rejected").await;
    assert_eq!(field, "phone");
    assert_eq!(refusal(&u, "dana", "POST", accounts, Some(json!({ "name": "A", "phone": "13" })), "trigger_rejected").await, "Bad luck");
    assert_eq!(u.listed("dana", "account").await, ["Acme"], "a rejected record is not saved");
    // Значение триггера важнее присланного; автор изменений — пользователь.
    let updated = u.ok("dana", "PATCH", &path, Some(json!({ "annual_revenue": 5, "description": "mine" }))).await;
    assert_eq!(updated["description"], "Acme: 6");
    assert_eq!(updated["last_modified_by_id"], u.ids["dana"].as_str());

    // Негодные значения — ошибка с именем триггера, а не испорченная запись.
    let bad = add_trigger(&u, "account", "3 Bad", "before update", "record.industry = record.site_visits;").await;
    let message = refusal(&u, "dana", "PATCH", &path, Some(json!({ "phone": "1" })), "trigger_failed").await;
    assert!(message.starts_with("trigger \"3 Bad\" failed on line 1: unknown field \"site_visits\""), "{message}");
    for (source, code, field) in [
        ("record.annual_revenue = 'lots' as any;", "invalid_value", json!(null)),
        ("record.industry = { a: 1 } as any;", "invalid_value", json!("industry")),
        ("record.owner_id = '005000000000000AAA';", "invalid_reference", json!("owner_id")),
        ("record.name = null;", "required_field", json!("name")),
        ("record.number_of_employees = 0 / 0;", "trigger_failed", json!(null)),
    ] {
        let body = json!({ "label": "3 Bad", "timing": "before", "events": ["update"], "source": source });
        u.ok("root", "PUT", &format!("objects/account/triggers/{bad}"), Some(body)).await;
        assert_eq!(u.refused("dana", "PATCH", &path, Some(json!({ "phone": "1" })), code).await, field, "{source}");
    }
    let body = json!({ "label": "3 Bad", "timing": "before", "events": ["update"], "active": false, "source": "fail('x')" });
    u.ok("root", "PUT", &format!("objects/account/triggers/{bad}"), Some(body)).await;
    u.ok("dana", "PATCH", &path, Some(json!({ "phone": "1" }))).await;

    // Триггер передаёт запись другому владельцу; создавший её больше не видит,
    // но сохранение удаётся.
    u.share("account", "private").await;
    let eve = &u.ids["eve"];
    add_trigger(&u, "account", "4 Assign", "before insert", &format!("record.owner_id = '{eve}';")).await;
    let assigned = u.ok("dana", "POST", accounts, Some(json!({ "name": "Globex" }))).await;
    assert_eq!(assigned["owner_id"], eve.as_str());
    assert_eq!(assigned["_access"]["read"], false);
    assert_eq!(u.listed("eve", "account").await, ["Globex"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn after_triggers_work_with_other_records(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    // Скриптам доступно всё, даже если пользователю — нет; автор — пользователь.
    u.give_role("dana", "Accounts only", json!({ "account": full() })).await;
    add_trigger(
        &u,
        "account",
        "Contact",
        "after insert,update,delete,undelete",
        "const main = db.query('contact', { where: { account_id: record.id }, sort: '-last_name', limit: 1 })[0];
         if (event === 'insert') {
             const made = db.insert('contact', { last_name: record.name, account_id: record.id });
             if (made.name !== record.name || '_access' in made) fail('wrong answer');
         } else if (event === 'update' && changed('phone')) {
             db.update('contact', main.id, { phone: record.phone, title: `was ${old!.phone}` });
         } else if (event === 'delete') {
             if (db.get('account', record.id) !== null) fail('still there');
             for (const c of db.query('contact', { where: { last_name: record.name } })) db.delete('contact', c.id);
         } else if (event === 'undelete') {
             db.insert('contact', { last_name: 'Back', account_id: record.id });
         }",
    )
    .await;
    let acme = u.create("dana", "account", json!({ "name": "Acme", "phone": "1" })).await;
    let path = format!("records/account/{acme}");
    u.refused("dana", "GET", "records/contact", None, "forbidden").await;
    let contact = async || u.ok("root", "GET", "records/contact", None).await["records"][0].clone();
    assert_eq!(contact().await["last_name"], "Acme");
    assert_eq!(contact().await["created_by_id"], u.ids["dana"].as_str());
    u.ok("dana", "PATCH", &path, Some(json!({ "phone": "2" }))).await;
    assert_eq!((&contact().await["phone"], &contact().await["title"]), (&json!("2"), &json!("was 1")));
    u.ok("dana", "DELETE", &path, None).await;
    assert_eq!(u.listed("root", "contact").await, Vec::<String>::new());
    u.ok("dana", "POST", &format!("{path}/undelete"), None).await;
    assert_eq!(u.listed("root", "contact").await, ["Back"]);

    // Ошибка после записи отменяет всё: и запись, и то, что сделал скрипт.
    add_trigger(
        &u,
        "opportunity",
        "Strict",
        "after insert",
        "db.update('account', record.account_id!, { phone: 'lost' });\n\nif (record.name === 'Bad') throw new Error('no');",
    )
    .await;
    let deal = |name: &str| json!({ "name": name, "account_id": acme, "stage": "Prospecting", "close_date": "2026-12-31" });
    let message = refusal(&u, "root", "POST", "records/opportunity", Some(deal("Bad")), "trigger_failed").await;
    assert_eq!(message, "trigger \"Strict\" failed on line 3: no");
    assert_eq!(u.listed("root", "opportunity").await, Vec::<String>::new());
    assert_eq!(u.ok("dana", "GET", &path, None).await["phone"], "2");

    // Перехваченная ошибка базы не мешает остальному, а её следов не остаётся.
    add_trigger(
        &u,
        "contact",
        "Veto",
        "after insert",
        "if (record.last_name !== 'Veto') return;
         if (record.account_id) db.update('account', record.account_id, { phone: 'veto' });
         fail('No', 'last_name');",
    )
    .await;
    add_trigger(
        &u,
        "opportunity",
        "Careful",
        "after insert",
        "const seen: string[] = [];
         for (const values of [{ last_name: 'Veto', account_id: record.account_id }, { title: 'x' }, { nope: 1 }])
             try { db.insert('contact', values); } catch (e: any) { seen.push(e.code); }
         try { db.update('account', '001000000000000AAA', { phone: 1 }); } catch (e: any) { seen.push(e.code); }
         db.update('opportunity', record.id, { description: seen.join() });",
    )
    .await;
    let saved = u.ok("root", "POST", "records/opportunity", Some(deal("Good"))).await;
    assert_eq!(saved["description"], "trigger_rejected,required_field,unknown_field,not_found");
    assert_eq!(u.ok("dana", "GET", &path, None).await["phone"], "lost");
    assert_eq!(u.listed("root", "contact").await, ["Back"]);

    // Отказ вложенного триггера доходит до пользователя как отказ, без поля чужой записи.
    add_trigger(&u, "account", "Veto", "after update", "if (record.description === 'x') db.insert('contact', { last_name: 'Veto' });")
        .await;
    let (_, answer) = u.call("dana", "PATCH", &path, Some(json!({ "description": "x" }))).await;
    assert_eq!(answer["error"], json!({ "code": "trigger_rejected", "message": "No", "field": null }));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn trigger_queries(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "annual_revenue": 5, "number_of_employees": 7 })).await;
    u.create("root", "account", json!({ "name": "Globex", "annual_revenue": 10 })).await;
    u.create("root", "account", json!({ "name": "Initech", "industry": "Technology" })).await;
    let binned = u.create("root", "account", json!({ "name": "Binned" })).await;
    u.ok("root", "DELETE", &format!("records/account/{binned}"), None).await;
    u.create("root", "opportunity", json!({ "name": "Deal", "account_id": acme, "stage": "Closed Won", "close_date": "2026-12-31" })).await;
    let found = async |query: &str| {
        let source = format!("{query}\nconsole.log(Array.isArray(r) ? r.map((x: any) => x.name) : r);");
        let body = json!({ "timing": "before", "event": "insert", "source": source, "values": { "name": "X" } });
        let answer = u.ok("root", "POST", "objects/account/triggers/test", Some(body)).await;
        match &answer["error"]["message"] {
            Value::Null => answer["log"][0]["text"].as_str().unwrap().to_string(),
            message => message.as_str().unwrap().to_string(),
        }
    };
    for (query, expected) in [
        ("const r = db.query('account');", r#"["Acme","Globex","Initech"]"#),
        ("const r = db.query('account', { sort: '-name', limit: 1, offset: 1 });", r#"["Globex"]"#),
        ("const r = db.query('account', { where: { name: 'Acme', annual_revenue: 5 } });", r#"["Acme"]"#),
        ("const r = db.query('account', { where: { name: 'acm' } });", "[]"),
        ("const r = db.query('account', { where: { annual_revenue: null } });", r#"["Initech"]"#),
        ("const r = db.query('account', { where: { id: user.id } });", "[]"),
        (
            "const r = db.query('account', { logic: 'or', filter: [{ field: 'annual_revenue', op: 'gt', value: 5 }, { field: 'industry', op: 'not_empty' }] });",
            r#"["Globex","Initech"]"#,
        ),
        (
            "const r = db.query('account', { where: { name: 'Globex' }, logic: 'or', filter: [{ field: 'annual_revenue', op: 'gt', value: 5 }, { field: 'industry', op: 'not_empty' }] });",
            r#"["Globex"]"#,
        ),
        ("const r = db.query('opportunity', { where: { close_date: '2026-12-31' } });", r#"["Deal"]"#),
        (
            "const r = db.query('opportunity', { filter: [{ field: 'created_date', op: 'eq', value: 'last_n_days:2' }] });",
            r#"["Deal"]"#,
        ),
        ("const r = db.query('opportunity', { where: { created_date: 'tomorrow' } });", "[]"),
        ("const r = db.query('app_user', { where: { username: 'root', is_admin: true } });", r#"["root"]"#),
        ("const r = db.query('app_user', { where: { username: 'root', is_admin: false } });", "[]"),
        ("const r = db.count('account', { where: { annual_revenue: 5 } });", "1"),
        ("const r = db.count('account');", "3"),
        ("const r = db.get('account', '001000000000000AAA');", "null"),
        ("const r = db.query('account', { limit: 501 });", "limit must be between 1 and 500"),
        ("const r = db.query('account', { where: { nope: 1 } });", "unknown filter field \"nope\""),
        ("const r = db.query('nope');", "object \"nope\" not found"),
        ("const r = db.query('account', { sort: 'nope' });", "unknown sort field \"nope\""),
    ] {
        assert_eq!(found(query).await, expected, "{query}");
    }
    assert!(found(&format!("const r = db.get('account', '{acme}');")).await.contains(r#""name":"Acme""#));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn triggers_are_limited(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let create = async |source: &str| {
        let id = add_trigger(&u, "account", "T", "after insert,update", source).await;
        let path = format!("objects/account/triggers/{id}");
        let (_, answer) = u.call("root", "POST", "records/account", Some(json!({ "name": "Acme" }))).await;
        u.ok("root", "DELETE", &path, None).await;
        answer
    };
    let answer = create("db.insert('account', { name: record.name + '!' });").await;
    assert_eq!(
        answer["error"]["message"],
        "trigger \"T\" was not run: triggers call each other more than 10 levels deep"
    );

    let answer = create("for (let i = 0; i < 1001; i++) db.count('account');").await;
    assert!(answer["error"]["message"].as_str().unwrap().contains("at most 1000 db calls"), "{answer}");
    // Обращения в журнал в счёт не идут.
    let answer = create("for (let i = 0; i < 1001; i++) console.log(i);").await;
    assert_eq!(answer["name"], "Acme");

    // Сохранённую и удаляемую запись через record не изменить.
    let answer = create("record.phone = '1';").await;
    assert!(answer["error"]["message"].as_str().unwrap().contains("already saved, use db.update"), "{answer}");

    let answer = create("db.delete('account', record.id);").await;
    assert!(answer["error"]["message"].as_str().unwrap().contains("deleted this record"), "{answer}");
    assert_eq!(u.listed("root", "account").await, ["Acme"]);

    // Запись, которую сейчас сохраняют, меняют через record.
    let id = u.create("root", "account", json!({ "name": "Globex" })).await;
    for source in ["db.update('account', record.id, { phone: '1' });", "db.delete('account', record.id);"] {
        let trigger = add_trigger(&u, "account", "T", "before update,delete", source).await;
        for method in ["PATCH", "DELETE"] {
            let body = (method == "PATCH").then(|| json!({ "phone": "2" }));
            let message = refusal(&u, "root", method, &format!("records/account/{id}"), body, "trigger_failed").await;
            assert!(message.contains("change the fields of `record` instead"), "{message}");
        }
        u.ok("root", "DELETE", &format!("objects/account/triggers/{trigger}"), None).await;
    }
}

/// Ждёт, пока выйдет время на триггеры, поэтому отдельно от остальных.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn endless_triggers_are_stopped(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    add_trigger(&u, "account", "Endless", "before insert", "for (;;) { try { db.count('account'); } catch {} }").await;
    let started = std::time::Instant::now();
    let message =
        refusal(&u, "root", "POST", "records/account", Some(json!({ "name": "Acme" })), "trigger_failed").await;
    assert!(message.contains("at most 10 seconds"), "{message}");
    assert!((9..15).contains(&started.elapsed().as_secs()), "{:?}", started.elapsed());
    // Соединение возвращается в пул без ограничения времени.
    let timeout: String = sqlx::query_scalar("SHOW statement_timeout").fetch_one(&db).await.unwrap();
    assert_eq!(timeout, "0");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn trigger_drafts_are_tested_without_saving(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "phone": "1" })).await;
    let id = add_trigger(&u, "account", "Saved", "before update", "record.description = 'saved';").await;
    add_trigger(&u, "account", "Other", "after update", "console.log('other', record.description, old!.phone);").await;
    let test = async |body: Value| u.ok("root", "POST", "objects/account/triggers/test", Some(body)).await;

    // Черновик встаёт на место сохранённого, остальные триггеры работают как обычно.
    let draft = json!({ "id": id, "timing": "before", "event": "update", "record_id": acme,
                        "values": { "phone": "2" },
                        "source": "console.log({ a: [1, null] }, 'x');\nrecord.description = 'draft';" });
    let answer = test(draft.clone()).await;
    assert_eq!(answer["error"], Value::Null, "{answer}");
    assert_eq!(
        answer["log"],
        json!([{ "trigger": "Draft", "text": "{\"a\":[1,null]} x" }, { "trigger": "Other", "text": "other draft 1" }])
    );
    let mut changes = answer["changes"].as_array().unwrap().clone();
    changes.sort_by_key(|c| c["field"].as_str().unwrap().to_string());
    assert_eq!(
        json!(changes),
        json!([{ "field": "description", "from": null, "to": "draft" }, { "field": "phone", "from": "1", "to": "2" }])
    );
    // Без новых значений запись сохраняется как есть.
    let mut same = draft.clone();
    same["values"] = json!({});
    assert_eq!(test(same).await["changes"], json!([{ "field": "description", "from": null, "to": "draft" }]));
    let record = u.ok("root", "GET", &format!("records/account/{acme}"), None).await;
    assert_eq!((&record["phone"], &record["description"]), (&json!("1"), &Value::Null), "nothing is saved");

    // Ошибка чужого триггера показывает и виновника, и строку черновика, которая его вызвала.
    let broken = add_trigger(&u, "contact", "Broken", "after insert", "missing();").await;
    let body = json!({ "timing": "after", "event": "update", "record_id": acme,
                       "source": "\ndb.insert('contact', { last_name: 'X' });" });
    assert_eq!(
        test(body).await["error"],
        json!({ "message": "trigger \"Broken\" failed on line 1: missing is not defined", "line": 2, "field": null })
    );
    u.ok("root", "DELETE", &format!("objects/contact/triggers/{broken}"), None).await;

    // Ошибки приходят со строкой черновика.
    let failing = |event: &str, source: &str| {
        json!({ "timing": "after", "event": event, "record_id": acme, "source": source })
    };
    let answer = test(failing("update", "type A = string;\n\nmissing();")).await;
    assert_eq!(answer["error"], json!({ "message": "missing is not defined", "line": 3, "field": null }));
    assert_eq!(answer["log"], json!([{ "trigger": "Other", "text": "other saved 1" }]), "the saved one still runs");
    // Перехваченная ошибка черновика не подменяет настоящую причину.
    let source = "if (record.name === 'Inner') missing();
                  try { db.insert('account', { name: 'Inner' }); } catch {}
                  fail('Outer');";
    let answer = test(json!({ "timing": "after", "event": "insert", "values": { "name": "X" }, "source": source })).await;
    assert_eq!(answer["error"], json!({ "message": "Outer", "line": null, "field": null }));
    let answer = test(failing("update", "let a = ;")).await;
    assert_eq!(answer["error"]["line"], 1);
    let answer = test(failing("update", "fail('No', 'phone')")).await;
    assert_eq!(answer["error"], json!({ "message": "No", "line": null, "field": "phone" }));

    // Остальные события.
    for event in ["delete", "undelete"] {
        let answer = test(failing(event, "console.log(event, record.name, old);")).await;
        assert_eq!(answer["error"], Value::Null, "{answer}");
        assert_eq!(answer["log"][0]["text"], format!("{event} Acme null"));
        assert_eq!(answer["changes"], json!([]));
    }
    let answer = test(json!({ "timing": "before", "event": "insert", "record_id": acme, "values": { "name": "Copy" },
                              "source": "record.description = record.phone;" }))
        .await;
    let field = |name: &str| answer["changes"].as_array().unwrap().iter().find(|c| c["field"] == name).cloned();
    assert_eq!(field("name").unwrap()["to"], "Copy");
    assert_eq!(field("description").unwrap()["to"], "1");
    assert_eq!(u.listed("root", "account").await, ["Acme"]);

    let path = "objects/account/triggers/test";
    let no_record = json!({ "timing": "after", "event": "update", "source": "" });
    assert_eq!(u.refused("root", "POST", path, Some(no_record), "validation_failed").await, "record_id");
    let unknown = json!({ "timing": "after", "event": "update", "source": "", "record_id": "nope" });
    assert_eq!(u.refused("root", "POST", path, Some(unknown), "not_found").await, "record_id");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn lead_conversion_runs_triggers(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let person = json!({ "last_name": "Lee", "company": "Globex" });
    let lead = u.create("dana", "lead", person.clone()).await;
    add_trigger(&u, "account", "A", "before insert", "record.description = 'by trigger';").await;
    add_trigger(
        &u,
        "opportunity",
        "O",
        "after insert",
        "db.update('account', record.account_id!, { phone: record.name });",
    )
    .await;
    add_trigger(
        &u,
        "lead",
        "L",
        "before update",
        "if (changed('is_converted') && record.is_converted) record.title = `${old!.is_converted} ${record.status}`;",
    )
    .await;
    add_trigger(
        &u,
        "lead",
        "L2",
        "after update",
        "if (!record.is_converted) return;
         let title = 'changed';
         try { db.update('lead', record.id, { title: 'x' }); } catch (e: any) { title = e.code; }
         db.update('contact', record.converted_contact_id!, { title });",
    )
    .await;
    // Конвертирует другой пользователь: владелец — прежний, автор — он.
    let body = json!({ "opportunity_name": " Big ", "status": "Qualified" });
    let converted = u.ok("eve", "POST", &format!("leads/{lead}/convert"), Some(body)).await;
    let get = async |object: &str, key: &str| {
        u.ok("root", "GET", &format!("records/{object}/{}", converted[key].as_str().unwrap()), None).await
    };
    let account = get("account", "account_id").await;
    assert_eq!((&account["description"], &account["phone"]), (&json!("by trigger"), &json!("Big")));
    assert_eq!(account["owner_id"], u.ids["dana"].as_str());
    assert_eq!(account["created_by_id"], u.ids["eve"].as_str());
    // Уже конвертированный лид не может изменить и триггер самой конвертации.
    assert_eq!(get("contact", "contact_id").await["title"], "rejected");
    let saved = u.ok("root", "GET", &format!("records/lead/{lead}"), None).await;
    assert_eq!((&saved["title"], &saved["is_converted"]), (&json!("false Qualified"), &json!(true)));
    // Режим конвертации не остаётся включённым для остальных операций.
    u.refused("root", "PATCH", &format!("records/lead/{lead}"), Some(json!({ "title": "x" })), "rejected").await;

    // Отказ триггера отменяет конвертацию целиком.
    let second = u.create("dana", "lead", person).await;
    add_trigger(&u, "opportunity", "No", "before insert", "fail('Not today', 'stage')").await;
    let field =
        u.refused("eve", "POST", &format!("leads/{second}/convert"), Some(json!({})), "trigger_rejected").await;
    assert_eq!(field, Value::Null, "the conversion form has no such field");
    assert_eq!(u.listed("root", "account").await, ["Globex"]);
    let saved = u.ok("root", "GET", &format!("records/lead/{second}"), None).await;
    assert_eq!(saved["is_converted"], false);

    // Контакт без Account и контакт другого Account для конвертации не годятся.
    let loner = u.create("dana", "contact", json!({ "last_name": "Loner" })).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    for body in [json!({ "contact_id": loner }), json!({ "contact_id": loner, "account_id": acme })] {
        u.refused("eve", "POST", &format!("leads/{second}/convert"), Some(body), "rejected").await;
    }
    // Account берётся у выбранного контакта.
    let smith = u.create("dana", "contact", json!({ "last_name": "Smith", "account_id": acme })).await;
    let body = json!({ "contact_id": smith, "create_opportunity": false });
    let converted = u.ok("eve", "POST", &format!("leads/{second}/convert"), Some(body)).await;
    assert_eq!(converted, json!({ "account_id": acme, "contact_id": smith, "opportunity_id": null }));
}

/// Названия записей в корзине пользователя; общее число должно с ними сойтись.
async fn binned(u: &Users, who: &str, query: &str) -> Vec<String> {
    let bin = u.ok(who, "GET", &format!("recycle-bin{query}"), None).await;
    let names: Vec<String> =
        bin["records"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap().to_string()).collect();
    assert_eq!(bin["total"], names.len(), "{who} {query}");
    names
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn recycle_bin_lists_deleted_records(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    assert!(binned(&u, "dana", "").await.is_empty());

    let mut ids = std::collections::HashMap::new();
    for (who, object, name) in [
        ("root", "account", "beta"),
        ("dana", "contact", "Alpha"),
        ("root", "account", "Gamma 100%"),
        ("dana", "lead", "delta"),
    ] {
        let body = match object {
            "account" => json!({ "name": name }),
            "contact" => json!({ "last_name": name }),
            _ => json!({ "last_name": name, "company": "X" }),
        };
        let id = u.create("root", object, body).await;
        u.ok(who, "DELETE", &format!("records/{object}/{id}"), None).await;
        ids.insert(name, id);
    }
    u.create("root", "account", json!({ "name": "alive" })).await;

    // Сначала удалённые последними, кто бы их ни удалил и ни создал.
    let all = ["delta", "Gamma 100%", "Alpha", "beta"];
    assert_eq!(binned(&u, "dana", "").await, all);
    assert_eq!(binned(&u, "root", "").await, all);
    let bin = u.ok("root", "GET", "recycle-bin", None).await;
    let first = &bin["records"][0];
    assert_eq!(first["id"], ids["delta"]);
    assert_eq!(first["object"], "lead");
    assert_eq!(first["deleted_by"], json!({ "id": u.ids["dana"], "name": "dana" }));
    assert_eq!(first["details"], 0);
    assert!(first["deleted_date"].is_string());

    for (query, expected) in [
        ("?sort=name", vec!["Alpha", "beta", "delta", "Gamma 100%"]),
        ("?sort=-name", vec!["Gamma 100%", "delta", "beta", "Alpha"]),
        ("?sort=deleted_date", vec!["beta", "Alpha", "Gamma 100%", "delta"]),
        ("?object=account", vec!["Gamma 100%", "beta"]),
        ("?mine=true", vec!["delta", "Alpha"]),
        ("?mine=true&object=account", vec![]),
        ("?q=%20LTA%20", vec!["delta"]),
        ("?q=%25", vec!["Gamma 100%"]),
    ] {
        assert_eq!(binned(&u, "dana", query).await, expected, "{query}");
    }
    let objects = |bin: &Value| -> Vec<String> {
        bin["records"].as_array().unwrap().iter().map(|r| r["object"].as_str().unwrap().to_string()).collect()
    };
    let bin = u.ok("dana", "GET", "recycle-bin?sort=object", None).await;
    assert_eq!(objects(&bin), ["account", "account", "contact", "lead"]);
    let bin = u.ok("dana", "GET", "recycle-bin?sort=deleted_by", None).await;
    let by: Vec<&Value> = bin["records"].as_array().unwrap().iter().map(|r| &r["deleted_by"]["name"]).collect();
    assert_eq!(by, ["dana", "dana", "root", "root"]);

    let page = u.ok("dana", "GET", "recycle-bin?sort=name&limit=2&offset=1", None).await;
    assert_eq!(page["total"], 4);
    assert_eq!(page["records"][0]["name"], "beta");
    assert_eq!(page["records"].as_array().unwrap().len(), 2);

    for (query, code) in [
        ("?sort=id", "unknown_field"),
        ("?limit=0", "invalid_parameter"),
        ("?limit=501", "invalid_parameter"),
        ("?offset=-1", "invalid_parameter"),
        ("?object=nothing", "not_found"),
        ("?object=app_user", "forbidden"),
    ] {
        u.refused("dana", "GET", &format!("recycle-bin{query}"), None, code).await;
    }

    // Восстановленное и удалённое насовсем из корзины уходит; удалённое заново
    // считается удалённым тем, кто удалил последним.
    u.ok("dana", "POST", &format!("records/account/{}/undelete", ids["beta"]), None).await;
    u.ok("dana", "DELETE", &format!("records/lead/{}?permanent=true", ids["delta"]), None).await;
    assert_eq!(binned(&u, "dana", "").await, ["Gamma 100%", "Alpha"]);
    u.ok("dana", "DELETE", &format!("records/account/{}", ids["beta"]), None).await;
    assert_eq!(binned(&u, "dana", "?mine=true").await, ["beta", "Alpha"]);

    // Объект, созданный в менеджере, — тоже; пользователи — только у администратора.
    u.ok("root", "POST", "objects", Some(json!({ "name": "project", "label": "Project" }))).await;
    let project = u.create("root", "project", json!({ "name": "Moon" })).await;
    u.ok("root", "DELETE", &format!("records/project/{project}"), None).await;
    let guest = u.create("root", "app_user", json!({ "name": "Guest", "username": "guest" })).await;
    u.ok("root", "DELETE", &format!("records/app_user/{guest}"), None).await;
    assert_eq!(binned(&u, "root", "").await, ["Guest", "Moon", "beta", "Gamma 100%", "Alpha"]);
    assert_eq!(binned(&u, "dana", "").await, ["beta", "Gamma 100%", "Alpha"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn recycle_bin_follows_access(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let deal = |name: &str| json!({ "name": name, "stage": "Prospecting", "close_date": "2027-01-01" });
    for (who, name) in [("dana", "Dana deal"), ("eve", "Eve deal")] {
        let id = u.create(who, "opportunity", deal(name)).await;
        u.ok(who, "DELETE", &format!("records/opportunity/{id}"), None).await;
    }
    let contact = u.create("eve", "contact", json!({ "last_name": "Ann" })).await;
    u.ok("eve", "DELETE", &format!("records/contact/{contact}"), None).await;
    assert_eq!(binned(&u, "dana", "").await, ["Ann", "Eve deal", "Dana deal"]);

    // Чужую запись не вернуть ни когда она видна, ни когда скрыта.
    for sharing in ["read", "private"] {
        u.share("opportunity", sharing).await;
        assert_eq!(binned(&u, "dana", "").await, ["Ann", "Dana deal"], "{sharing}");
        assert_eq!(binned(&u, "root", "").await, ["Ann", "Eve deal", "Dana deal"], "{sharing}");
    }

    // Без права удалять объект его записей в корзине нет.
    u.give_role("dana", "Deals", json!({ "opportunity": full(), "contact": { "read": true, "edit": true } })).await;
    assert_eq!(binned(&u, "dana", "").await, ["Dana deal"]);
    u.refused("dana", "GET", "recycle-bin?object=contact", None, "forbidden").await;
    u.give_role("dana", "Nothing", json!({})).await;
    assert!(binned(&u, "dana", "").await.is_empty());
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn recycle_bin_and_detail_records(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let field = |name: &str, master: &str| {
        json!({ "name": name, "label": name, "type": "masterdetail", "references": master })
    };
    for (name, label) in [("invoice", "Invoice"), ("invoice_line", "Line"), ("line_note", "Note")] {
        u.ok("root", "POST", "objects", Some(json!({ "name": name, "label": label }))).await;
    }
    u.ok("root", "POST", "objects/invoice_line/fields", Some(field("invoice_id", "invoice"))).await;
    u.ok("root", "POST", "objects/line_note/fields", Some(field("line_id", "invoice_line"))).await;

    let invoice = u.create("root", "invoice", json!({ "name": "Inv 1" })).await;
    let mut lines = Vec::new();
    for name in ["Line 1", "Line 2", "Line 3"] {
        lines.push(u.create("root", "invoice_line", json!({ "name": name, "invoice_id": invoice })).await);
    }
    u.create("root", "line_note", json!({ "name": "Note 1", "line_id": lines[0] })).await;

    // Строка удалена сама, затем счёт увёл за собой остальные и примечание.
    u.ok("root", "DELETE", &format!("records/invoice_line/{}", lines[2]), None).await;
    u.ok("root", "DELETE", &format!("records/invoice/{invoice}"), None).await;
    assert_eq!(binned(&u, "root", "").await, ["Inv 1", "Line 3"]);
    let bin = u.ok("root", "GET", "recycle-bin", None).await;
    assert_eq!(bin["records"][0]["details"], 3, "two lines and the note of one of them");
    assert_eq!(bin["records"][1]["details"], 0);

    let undelete = format!("records/invoice_line/{}/undelete", lines[2]);
    let (_, answer) = u.call("root", "POST", &undelete, None).await;
    assert_eq!(answer["error"]["message"], "Invoice \"Inv 1\" is in the recycle bin; restore it first");
    u.ok("root", "POST", &format!("records/invoice/{invoice}/undelete"), None).await;
    assert_eq!(binned(&u, "root", "").await, ["Line 3"]);
    u.ok("root", "POST", &undelete, None).await;
    assert_eq!(u.listed("root", "invoice_line").await.len(), 3);
    assert_eq!(u.listed("root", "line_note").await.len(), 1);

    // Окончательное удаление счёта забирает и строку, удалённую раньше сама.
    u.ok("root", "DELETE", &format!("records/invoice_line/{}", lines[2]), None).await;
    u.ok("root", "DELETE", &format!("records/invoice/{invoice}"), None).await;
    u.ok("root", "DELETE", &format!("records/invoice/{invoice}?permanent=true"), None).await;
    assert!(binned(&u, "root", "").await.is_empty());
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn recycle_bin_filters_by_objects_and_who_deleted(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    for (who, object, name) in [
        ("root", "account", "beta"),
        ("dana", "contact", "Alpha"),
        ("eve", "account", "Gamma"),
        ("dana", "lead", "delta"),
    ] {
        let body = match object {
            "account" => json!({ "name": name }),
            "contact" => json!({ "last_name": name }),
            _ => json!({ "last_name": name, "company": "X" }),
        };
        let id = u.create("root", object, body).await;
        u.ok(who, "DELETE", &format!("records/{object}/{id}"), None).await;
    }
    let (root, dana, eve) = (&u.ids["root"], &u.ids["dana"], &u.ids["eve"]);

    for (query, expected) in [
        ("?object=account,contact".to_string(), vec!["Gamma", "Alpha", "beta"]),
        ("?object=account,%20contact,account,".to_string(), vec!["Gamma", "Alpha", "beta"]),
        ("?object=account,lead&sort=name".to_string(), vec!["beta", "delta", "Gamma"]),
        ("?object=".to_string(), vec!["delta", "Gamma", "Alpha", "beta"]),
        (format!("?deleted_by={eve}"), vec!["Gamma"]),
        (format!("?deleted_by={root},%20{eve}"), vec!["Gamma", "beta"]),
        (format!("?deleted_by={root},{eve}&object=account,lead"), vec!["Gamma", "beta"]),
        (format!("?deleted_by={root}&object=contact,lead"), vec![]),
        // С «только мои» действуют оба отбора.
        (format!("?deleted_by={root},{eve}&mine=true"), vec![]),
        (format!("?deleted_by={dana},{eve}&mine=true"), vec!["delta", "Alpha"]),
        (format!("?deleted_by={dana},{eve}&q=A&object=account,contact"), vec!["Gamma", "Alpha"]),
        ("?deleted_by=".to_string(), vec!["delta", "Gamma", "Alpha", "beta"]),
    ] {
        assert_eq!(binned(&u, "dana", &query).await, expected, "{query}");
    }

    // Неверный Id в SQL не попадает: отказ с полем.
    for ids in ["abc".to_string(), format!("{root},x"), format!("{root}'%20OR%20true%20--"), "%25".to_string()] {
        let field = u.refused("dana", "GET", &format!("recycle-bin?deleted_by={ids}"), None, "invalid_value").await;
        assert_eq!(field, "deleted_by", "{ids}");
    }
    u.refused("dana", "GET", "recycle-bin?object=account,nothing", None, "not_found").await;
    u.refused("dana", "GET", "recycle-bin?object=account,app_user", None, "forbidden").await;

    // Один объект без права удалять — отказ всему запросу, а не тихий пропуск.
    u.give_role("dana", "Accounts", json!({ "account": full(), "contact": { "read": true, "edit": true } })).await;
    assert_eq!(binned(&u, "dana", "?object=account").await, ["Gamma", "beta"]);
    u.refused("dana", "GET", "recycle-bin?object=account,contact", None, "forbidden").await;
    u.refused("dana", "GET", "recycle-bin?object=contact,account", None, "forbidden").await;
}

/// Названия записей в корзине пользователя, запрошенной из часового пояса `zone`.
async fn binned_in(u: &Users, who: &str, zone: Option<&str>, query: &str) -> Vec<String> {
    let cookie = u.cookies[who].as_str();
    let mut headers = vec![("cookie", cookie)];
    headers.extend(zone.map(|zone| ("x-time-zone", zone)));
    let uri = format!("/api/recycle-bin{query}");
    let (status, _, bin) = call_with(&u.app, "GET", &uri, None, &headers).await;
    assert_eq!(status, StatusCode::OK, "{query}: {bin}");
    let names: Vec<String> =
        bin["records"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap().to_string()).collect();
    assert_eq!(bin["total"], names.len(), "{who} {zone:?} {query}");
    names
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn recycle_bin_filters_by_days_in_the_client_time_zone(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let id = u.create("root", "account", json!({ "name": "Old" })).await;
    u.ok("root", "DELETE", &format!("records/account/{id}"), None).await;
    u.create("root", "account", json!({ "name": "alive" })).await;
    // День удаления в поясе, со сдвигом на `shift` дней. Между Киритимати (UTC+14) и
    // Паго-Паго (UTC−11) 25 часов: там день удаления всегда позже, чем здесь.
    let day = async |zone: &str, shift: i32| -> String {
        sqlx::query_scalar(
            "SELECT ((last_modified_date AT TIME ZONE $2)::date + $3)::text FROM crm.account WHERE id = $1",
        )
        .bind(&id)
        .bind(zone)
        .bind(shift)
        .fetch_one(&db)
        .await
        .unwrap()
    };
    let (kiritimati, pago) = ("Pacific/Kiritimati", "Pacific/Pago_Pago");
    let k = day(kiritimati, 0).await;
    let p = day(pago, 0).await;
    let u0 = day("UTC", 0).await;
    let found = vec!["Old".to_string()];
    let none: Vec<String> = vec![];
    for (zone, query, expected) in [
        // Границы включительно: день удаления — и первый, и последний.
        (Some(kiritimati), format!("?deleted_from={k}&deleted_to={k}"), &found),
        (Some(kiritimati), format!("?deleted_from={k}"), &found),
        (Some(kiritimati), format!("?deleted_to={k}"), &found),
        (Some(kiritimati), format!("?deleted_from={}", day(kiritimati, 1).await), &none),
        (Some(kiritimati), format!("?deleted_to={}", day(kiritimati, -1).await), &none),
        (Some(kiritimati), format!("?deleted_to={p}"), &none),
        (Some(pago), format!("?deleted_from={p}&deleted_to={p}"), &found),
        (Some(pago), format!("?deleted_from={k}"), &none),
        (Some(pago), format!("?deleted_to={}", day(pago, -1).await), &none),
        // Незнакомый базе пояс и пояса нет — UTC.
        (Some("Mars/Base"), format!("?deleted_from={u0}&deleted_to={u0}"), &found),
        (Some("Mars/Base"), format!("?deleted_to={}", day("UTC", -1).await), &none),
        (None, format!("?deleted_from={u0}&deleted_to={u0}"), &found),
        (None, format!("?deleted_from={}", day("UTC", 1).await), &none),
        // С другими отборами — по И.
        (Some(pago), format!("?deleted_from={p}&q=ol&object=account"), &found),
        (Some(pago), format!("?deleted_from={p}&q=nothing"), &none),
    ] {
        assert_eq!(&binned_in(&u, "root", zone, &query).await, expected, "{zone:?} {query}");
    }

    for (query, field) in [
        ("deleted_from=2026-02-30", "deleted_from"),
        ("deleted_from=2026-1-05", "deleted_from"),
        ("deleted_to=05.01.2026", "deleted_to"),
        ("deleted_to=today", "deleted_to"),
        ("deleted_from=2026-01-01'", "deleted_from"),
        ("deleted_from=2026-01-01&deleted_to=2026-13-01", "deleted_to"),
    ] {
        let path = format!("recycle-bin?{query}");
        assert_eq!(u.refused("root", "GET", &path, None, "invalid_value").await, field, "{query}");
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn recycle_bin_day_filter_follows_a_short_dst_day(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    // Берлин 2026-03-29 — 23 часа: с 2026-03-28 23:00 UTC до 2026-03-29 22:00 UTC (не включая).
    let moments = [
        ("before", "2026-03-28 22:59:59+00"),
        ("first", "2026-03-28 23:00:00+00"),
        ("midday", "2026-03-29 12:00:00+00"),
        ("last", "2026-03-29 21:59:59+00"),
        ("after", "2026-03-29 22:00:00+00"),
    ];
    for (name, at) in moments {
        let id = u.create("root", "account", json!({ "name": name })).await;
        u.ok("root", "DELETE", &format!("records/account/{id}"), None).await;
        // Время удаления — время последнего изменения удалённой записи.
        let mut tx = db.begin().await.unwrap();
        // Триггеры не пускают правку удалённой записи: на время правки они отключены.
        sqlx::query("SET LOCAL session_replication_role = replica").execute(&mut *tx).await.unwrap();
        sqlx::query("UPDATE crm.account SET last_modified_date = $2::timestamptz WHERE id = $1")
            .bind(&id)
            .bind(at)
            .execute(&mut *tx)
            .await
            .unwrap();
        tx.commit().await.unwrap();
    }
    let berlin = Some("Europe/Berlin");
    let sorted = async |zone, query: &str| {
        let mut names = binned_in(&u, "root", zone, query).await;
        names.sort();
        names
    };
    assert_eq!(
        sorted(berlin, "?deleted_from=2026-03-29&deleted_to=2026-03-29").await,
        ["first", "last", "midday"]
    );
    assert_eq!(sorted(berlin, "?deleted_to=2026-03-28").await, ["before"]);
    assert_eq!(sorted(berlin, "?deleted_from=2026-03-30").await, ["after"]);
}

/// Кто удалил записи из корзины пользователя: Id по порядку ответа.
async fn deleters(u: &Users, who: &str) -> Vec<String> {
    let answer = u.ok(who, "GET", "recycle-bin/deleted-by", None).await;
    answer["users"].as_array().unwrap().iter().map(|r| r["id"].as_str().unwrap().to_string()).collect()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn recycle_bin_lists_who_deleted_what_the_user_sees(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let (root, dana, eve) = (u.ids["root"].clone(), u.ids["dana"].clone(), u.ids["eve"].clone());
    assert!(deleters(&u, "dana").await.is_empty());

    // Имена без учёта регистра, при равных — по Id.
    for (id, name) in [(&root, "Root"), (&eve, "DANA")] {
        u.ok("root", "PATCH", &format!("records/app_user/{id}"), Some(json!({ "name": name }))).await;
    }
    let account = u.create("root", "account", json!({ "name": "Acme" })).await;
    u.ok("root", "DELETE", &format!("records/account/{account}"), None).await;
    let contact = u.create("dana", "contact", json!({ "last_name": "Ann" })).await;
    u.ok("dana", "DELETE", &format!("records/contact/{contact}"), None).await;
    // Сделку Евы Дана не видит.
    u.share("opportunity", "private").await;
    let deal = json!({ "name": "Eve deal", "stage": "Prospecting", "close_date": "2027-01-01" });
    let deal = u.create("eve", "opportunity", deal).await;
    u.ok("eve", "DELETE", &format!("records/opportunity/{deal}"), None).await;

    assert_eq!(deleters(&u, "dana").await, [dana.clone(), root.clone()]);
    let same_name = if dana < eve { [dana.clone(), eve.clone()] } else { [eve.clone(), dana.clone()] };
    assert_eq!(deleters(&u, "root").await, [same_name[0].clone(), same_name[1].clone(), root.clone()]);
    let answer = u.ok("root", "GET", "recycle-bin/deleted-by", None).await;
    assert_eq!(answer["users"][2], json!({ "id": root, "name": "Root" }));
    // Восстановленное больше не считается.
    u.ok("root", "POST", &format!("records/account/{account}/undelete"), None).await;
    assert_eq!(deleters(&u, "dana").await, std::slice::from_ref(&dana));

    // Дочерние записи, ушедшие за главной, не считаются: их отдельно в корзине нет.
    for (name, label) in [("invoice", "Invoice"), ("invoice_line", "Line")] {
        u.ok("root", "POST", "objects", Some(json!({ "name": name, "label": label }))).await;
    }
    let field = json!({ "name": "invoice_id", "label": "Invoice", "type": "masterdetail", "references": "invoice" });
    u.ok("root", "POST", "objects/invoice_line/fields", Some(field)).await;
    u.share("invoice", "read_write").await;
    let invoice = u.create("root", "invoice", json!({ "name": "Inv 1" })).await;
    u.create("root", "invoice_line", json!({ "name": "Line 1", "invoice_id": invoice })).await;
    u.ok("root", "DELETE", &format!("records/invoice/{invoice}"), None).await;
    let edit = json!({ "read": true, "edit": true });
    let rights = json!({ "invoice": edit, "invoice_line": full(), "contact": full() });
    u.give_role("dana", "Lines", rights).await;
    assert_eq!(binned(&u, "dana", "").await, ["Ann"]);
    assert_eq!(deleters(&u, "dana").await, std::slice::from_ref(&dana));

    // Ни одного объекта, который можно удалять, — никого.
    u.give_role("dana", "Nothing", json!({})).await;
    assert!(deleters(&u, "dana").await.is_empty());
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn recycle_bin_refusals_are_explained(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let message = async |method: &str, path: String, code: &str| {
        let (status, answer) = u.call("root", method, &path, None).await;
        assert_eq!(status, StatusCode::CONFLICT, "{answer}");
        assert_eq!(error_code(&answer), code, "{answer}");
        assert_eq!(answer["error"]["field"], Value::Null);
        answer["error"]["message"].as_str().unwrap().to_string()
    };

    // Автора записей насовсем не удалить: на него ссылаются системные поля. Как и
    // владельца, даже если все записи создал кто-то другой.
    u.create("dana", "account", json!({ "name": "Acme" })).await;
    let owner = u.create("root", "app_user", json!({ "name": "Owner", "username": "owner" })).await;
    u.create("root", "account", json!({ "name": "Owned", "owner_id": owner })).await;
    for id in [&u.ids["dana"], &owner] {
        u.ok("root", "DELETE", &format!("records/app_user/{id}"), None).await;
        let text = message("DELETE", format!("records/app_user/{id}?permanent=true"), "record_in_use").await;
        assert!(text.contains("can only stay in the recycle bin"), "{text}");
    }
    assert_eq!(binned(&u, "root", "").await, ["Owner", "dana"], "nothing was lost");

    // Место записи занято: одинаковых строк в прайс-листе не бывает.
    let product = u.create("root", "product", json!({ "name": "Gadget" })).await;
    let book = u.create("root", "pricebook", json!({ "name": "Retail" })).await;
    let entry = json!({ "pricebook_id": book, "product_id": product, "unit_price": 10 });
    let old = u.create("root", "pricebook_entry", entry.clone()).await;
    u.ok("root", "DELETE", &format!("records/pricebook_entry/{old}"), None).await;
    let entry = u.create("root", "pricebook_entry", entry).await;
    let text = message("POST", format!("records/pricebook_entry/{old}/undelete"), "duplicate_value").await;
    assert_eq!(text, "another record now has the same values, and they must be unique");

    // Обязательный lookup: строка сделки не живёт без своей строки прайс-листа.
    let deal = json!({ "name": "Deal", "stage": "Prospecting", "close_date": "2027-01-01" });
    let deal = u.create("root", "opportunity", deal).await;
    let line = json!({ "opportunity_id": deal, "pricebook_entry_id": entry, "quantity": 1 });
    u.create("root", "opportunity_product", line).await;
    u.ok("root", "DELETE", &format!("records/pricebook_entry/{entry}"), None).await;
    let text = message("DELETE", format!("records/pricebook_entry/{entry}?permanent=true"), "record_in_use").await;
    assert!(text.contains("can only stay in the recycle bin"), "{text}");
}

// ---------------------------------------------------------------------------
// Импорт CSV (docs/csv-import-export.md)
// ---------------------------------------------------------------------------

/// Объект `gizmo` с полями всех типов, которые приводит импорт.
async fn gizmo(u: &Users) {
    u.ok("root", "POST", "objects", Some(json!({ "name": "gizmo", "label": "Gizmo" }))).await;
    let fields = [
        json!({ "name": "qty", "type": "integer", "label": "Quantity" }),
        json!({ "name": "price", "type": "decimal", "label": "Price", "precision": 8, "scale": 2 }),
        json!({ "name": "active", "type": "checkbox", "label": "Active" }),
        json!({ "name": "made", "type": "date", "label": "Made" }),
        json!({ "name": "seen", "type": "datetime", "label": "Seen" }),
        json!({ "name": "kind", "type": "picklist", "label": "Kind" }),
        json!({ "name": "tags", "type": "multipicklist", "label": "Tags" }),
        json!({ "name": "account_id", "type": "lookup", "label": "Account", "references": "account" }),
        json!({ "name": "code", "type": "text", "label": "Code", "length": 5 }),
    ];
    for body in fields {
        u.ok("root", "POST", "objects/gizmo/fields", Some(body)).await;
    }
    let values = json!([{ "value": "a", "label": "Alpha" }, { "value": "b", "label": "Beta" },
                        { "value": "old", "label": "Old", "active": false }, { "value": "dash", "label": "-Dash" }]);
    u.ok("root", "PUT", "objects/gizmo/fields/kind/picklist-values", Some(values.clone())).await;
    let mut tags = values;
    tags[1]["default"] = json!(true);
    u.ok("root", "PUT", "objects/gizmo/fields/tags/picklist-values", Some(tags)).await;
}

async fn import(u: &Users, who: &str, object: &str, mode: &str, rows: Value) -> Vec<Value> {
    let body = json!({ "mode": mode, "time_zone": "Europe/Moscow", "rows": rows });
    let answer = u.ok(who, "POST", &format!("records/{object}/import"), Some(body)).await;
    answer["results"].as_array().unwrap().clone()
}

/// Код и поле ошибки строки импорта.
fn row_error(result: &Value) -> (&str, &str) {
    let error = &result["error"];
    assert!(error.is_object(), "not an error: {result}");
    (error["code"].as_str().unwrap(), error["field"].as_str().unwrap_or(""))
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_converts_cells_row_by_row(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    u.create("root", "account", json!({ "name": "Twin" })).await;
    u.create("root", "account", json!({ "name": "twin" })).await;
    let plus = u.create("root", "account", json!({ "name": "+7 Group" })).await;

    let results = import(&u, "root", "gizmo", "insert", json!([
        { "name": "Full", "qty": "1 200", "price": "1 234,5", "active": "yes", "made": "05.03.2024",
          "seen": "2026-12-15 09:30", "kind": "beta", "tags": "Alpha; b; alpha", "account_id": " acme ",
          "code": "'=1+2" },
        { "name": "Bad qty", "qty": "many" },
        { "name": "Inactive", "kind": "Old" },
        { "name": "No account", "account_id": "Globex" },
        { "name": "Twin", "account_id": "TWIN" },
        { "name": "Long", "code": "abcdef" },
        { "name": "Too big", "price": "1000000" },
        { "name": "By id", "account_id": acme, "made": "", "seen": "2026-12-15T09:30:00Z", "active": "0" },
        { "name": "Bad date", "made": "31.02.2024" },
        // Так экспорт выгружает «формулы»: апостроф снимается у ссылок и пиклистов тоже.
        { "name": "Escaped", "account_id": "'+7 Group", "kind": "'-Dash", "tags": "'-Dash; Beta", "code": " ab " },
        { "name": "Bad zone", "seen": "2026-12-15 09:30" },
    ])).await;
    assert_eq!(results.len(), 11);
    assert_eq!(results[0]["action"], "created", "{:?}", results[0]);
    assert_eq!(row_error(&results[1]), ("invalid_value", "qty"));
    assert_eq!(row_error(&results[2]), ("invalid_value", "kind"));
    assert_eq!(row_error(&results[3]), ("invalid_reference", "account_id"));
    assert_eq!(row_error(&results[4]), ("ambiguous_reference", "account_id"));
    assert_eq!(row_error(&results[5]), ("invalid_value", "code"));
    assert_eq!(row_error(&results[6]), ("invalid_value", "price"));
    assert_eq!(results[7]["action"], "created", "{:?}", results[7]);
    assert_eq!(row_error(&results[8]), ("invalid_value", "made"));
    let escaped = u.ok("root", "GET", &format!("records/gizmo/{}", results[9]["id"].as_str().unwrap()), None).await;
    assert_eq!(escaped["account_id"], plus.as_str());
    assert_eq!((&escaped["kind"], &escaped["tags"]), (&json!("dash"), &json!(["dash", "b"])));
    // Текст — как есть, с пробелами по краям.
    assert_eq!(escaped["code"], " ab ");
    assert_eq!(results[10]["action"], "created");

    let full = u.ok("root", "GET", &format!("records/gizmo/{}", results[0]["id"].as_str().unwrap()), None).await;
    assert_eq!(full["qty"], 1200);
    assert_eq!(full["price"], json!(1234.5));
    assert_eq!(full["active"], true);
    assert_eq!(full["made"], "2024-03-05");
    assert_eq!(full["kind"], "b");
    assert_eq!(full["tags"], json!(["a", "b"]));
    assert_eq!(full["account_id"], acme.as_str());
    assert_eq!(full["code"], "=1+2");
    // Время без пояса — в поясе из запроса (Москва, UTC+3).
    let seen: String = sqlx::query_scalar("SELECT seen::text FROM crm.gizmo WHERE name = 'Full'")
        .fetch_one(&db)
        .await
        .unwrap();
    let utc: String = sqlx::query_scalar("SELECT ($1::timestamptz AT TIME ZONE 'UTC')::text")
        .bind(&seen)
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(utc, "2026-12-15 06:30:00");

    let by_id = u.ok("root", "GET", &format!("records/gizmo/{}", results[7]["id"].as_str().unwrap()), None).await;
    assert_eq!(by_id["account_id"], acme.as_str());
    assert_eq!(by_id["active"], false);
    assert_eq!(by_id["made"], Value::Null);
    // Умолчание пиклиста ставится, как в форме новой записи.
    assert_eq!(by_id["tags"], json!(["b"]));
    assert_eq!(by_id["kind"], Value::Null);
    // Плохие строки не сохранились.
    assert_eq!(u.listed("root", "gizmo").await, vec!["Bad zone", "By id", "Escaped", "Full"]);

    // Неизвестный базе пояс — ошибка только строк со временем без пояса.
    let body = json!({ "mode": "insert", "time_zone": "Mars/Base",
                       "rows": [{ "name": "Zoned", "seen": "2026-12-15 09:30" }, { "name": "Plain" }] });
    let results = u.ok("root", "POST", "records/gizmo/import", Some(body)).await["results"].clone();
    assert_eq!(row_error(&results[0]), ("invalid_value", "seen"));
    assert_eq!(results[1]["action"], "created");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_upserts_by_id(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    let first = u.create("root", "gizmo", json!({ "name": "First", "qty": 1, "code": "A" })).await;
    let second = u.create("root", "gizmo", json!({ "name": "Second", "qty": 2 })).await;

    let results = import(&u, "root", "gizmo", "upsert", json!([
        { "id": first, "name": "First!", "qty": "", "code": "B" },
        { "id": second, "name": "", "qty": "" },
        { "id": "", "name": "Third", "qty": "3" },
        { "name": "Fourth" },
        { "id": "001000000000000XYZ", "name": "Ghost" },
        { "id": "not an id", "name": "Ghost" },
        // Мульти-пиклист из одних разделителей — значения нет: поле не очищается.
        { "id": second, "tags": " ; " },
    ])).await;
    assert_eq!(results[6]["action"], "unchanged", "{:?}", results[6]);
    assert_eq!(results[0]["action"], "updated", "{:?}", results[0]);
    assert_eq!(results[1], json!({ "id": second, "action": "unchanged" }));
    assert_eq!(results[2]["action"], "created");
    assert_eq!(results[3]["action"], "created");
    assert_eq!(row_error(&results[4]), ("not_found", "id"));
    assert_eq!(row_error(&results[5]), ("not_found", "id"));
    let updated = u.ok("root", "GET", &format!("records/gizmo/{first}"), None).await;
    // Пустая ячейка поле не меняет.
    assert_eq!((&updated["name"], &updated["qty"], &updated["code"]), (&json!("First!"), &json!(1), &json!("B")));

    // Ошибки сопоставления отказывают всему запросу.
    let refuse = |body: Value, code: &'static str| {
        let u = &u;
        async move { u.refused("root", "POST", "records/gizmo/import", Some(body), code).await }
    };
    let field = refuse(json!({ "mode": "insert", "rows": [{ "id": first, "name": "X" }] }), "read_only_field").await;
    assert_eq!(field, "id");
    let field = refuse(json!({ "mode": "upsert", "rows": [{ "nope": "X" }] }), "unknown_field").await;
    assert_eq!(field, "nope");
    refuse(json!({ "mode": "upsert", "rows": [{ "created_date": "2026-01-01" }] }), "read_only_field").await;
    refuse(json!({ "mode": "merge", "rows": [{ "name": "X" }] }), "invalid_body").await;
    refuse(json!({ "mode": "insert", "rows": [] }), "invalid_body").await;
    let many: Vec<Value> = (0..201).map(|i| json!({ "name": format!("N{i}") })).collect();
    refuse(json!({ "mode": "insert", "rows": many }), "invalid_body").await;
    refuse(json!({ "mode": "insert", "rows": [{ "qty": 5 }] }), "invalid_body").await;
    assert_eq!(u.listed("root", "gizmo").await.len(), 4);

    // Права — как у обычного сохранения: роль dana объект не видит вовсе.
    u.refused("dana", "POST", "records/gizmo/import", Some(json!({ "mode": "insert", "rows": [{ "name": "D" }] })), "forbidden")
        .await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_respects_record_access(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    u.share("account", "private").await;
    let hidden = u.create("root", "account", json!({ "name": "Hidden" })).await;
    let own = u.create("dana", "account", json!({ "name": "Own" })).await;

    let missing = "001000000000000XYZ";
    let results = import(&u, "dana", "contact", "insert", json!([
        { "last_name": "One", "account_id": "own" },
        { "last_name": "Two", "account_id": "Hidden" },
        { "last_name": "Three", "account_id": hidden },
        { "last_name": "Four", "account_id": missing },
        // Ошибка самой базы (NOT NULL) прерывает транзакцию; точка сохранения её возвращает.
        { "first_name": "No last name" },
        { "last_name": "Five" },
    ])).await;
    assert_eq!(results[0]["action"], "created", "{:?}", results[0]);
    assert_eq!(row_error(&results[1]), ("invalid_reference", "account_id"));
    assert_eq!(row_error(&results[2]), ("invalid_reference", "account_id"));
    // Невидимая запись и несуществующая дают один и тот же ответ.
    let message = |r: &Value, id: &str| r["error"]["message"].as_str().unwrap().replace(id, "<id>");
    assert_eq!(message(&results[2], &hidden), message(&results[3], missing));
    assert_eq!(row_error(&results[4]), ("required_field", "last_name"));
    assert_eq!(results[5]["action"], "created", "{:?}", results[5]);
    let contact = u.ok("dana", "GET", &format!("records/contact/{}", results[0]["id"].as_str().unwrap()), None).await;
    assert_eq!(contact["account_id"], own.as_str());

    let results = import(&u, "dana", "account", "upsert", json!([
        { "id": hidden, "name": "Mine now" },
        { "id": own, "name": "Own!" },
    ])).await;
    assert_eq!(row_error(&results[0]).0, "not_found");
    assert_eq!(results[1]["action"], "updated");

    // Пользователь в ссылке — по имени или логину.
    let results = import(&u, "root", "account", "upsert", json!([{ "id": own, "owner_id": "ROOT" }])).await;
    assert_eq!(results[0]["action"], "updated", "{:?}", results[0]);
    let account = u.ok("root", "GET", &format!("records/account/{own}"), None).await;
    assert_eq!(account["owner_id"], u.ids["root"].as_str());
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_runs_triggers_and_rolls_back_failed_rows(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    add_trigger(&u, "gizmo", "Default code", "before insert", "if (record.code === null) record.code = 'NEW';").await;
    add_trigger(
        &u,
        "gizmo",
        "Audit",
        "after insert",
        "db.insert('account', { name: 'Audit ' + record.name }); if (record.qty === 13) fail('unlucky', 'qty');",
    )
    .await;

    let results = import(&u, "root", "gizmo", "insert", json!([
        { "name": "Lucky", "qty": "7" },
        { "name": "Unlucky", "qty": "13" },
    ])).await;
    assert_eq!(results[0]["action"], "created");
    assert_eq!(row_error(&results[1]), ("trigger_rejected", "qty"));
    let lucky = u.ok("root", "GET", &format!("records/gizmo/{}", results[0]["id"].as_str().unwrap()), None).await;
    assert_eq!(lucky["code"], "NEW");
    // Запись, сделанная триггером отклонённой строки, откатилась вместе с ней.
    assert_eq!(u.listed("root", "account").await, vec!["Audit Lucky"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_checks_dependent_picklists(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    // Kind зависит от флажка Active: при true — только Alpha, при false — только Beta.
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await.unwrap();
    sqlx::query("UPDATE crm.field SET controlling_field = 'active' WHERE object_rel = 'crm.gizmo'::regclass AND column_name = 'kind'")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO crm.picklist_dependency VALUES ('crm.gizmo', 'kind', 'true', 'a'), ('crm.gizmo', 'kind', 'false', 'b')",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    // Умолчание Alpha ставится, только где оно разрешено.
    u.ok("root", "PUT", "objects/gizmo/fields/kind/picklist-values",
        Some(json!([{ "value": "a", "label": "Alpha", "default": true }, { "value": "b", "label": "Beta" }]))).await;
    let existing = u.create("root", "gizmo", json!({ "name": "On", "active": true, "kind": "a" })).await;

    let results = import(&u, "root", "gizmo", "upsert", json!([
        { "name": "Default off", "kind": "Beta" },
        { "name": "Default off, Alpha", "kind": "Alpha" },
        { "name": "On", "active": "yes", "kind": "Alpha" },
        { "id": existing, "kind": "Beta" },
        { "id": existing, "active": "no", "kind": "Beta" },
        // Kind теперь Beta: включить флажок нельзя — оставшийся Kind при нём недопустим.
        { "id": existing, "active": "yes" },
        { "id": existing, "active": "no" },
    ])).await;
    assert_eq!(row_error(&results[5]), ("invalid_value", "kind"));
    assert_eq!(results[6]["action"], "updated", "{:?}", results[6]);
    assert_eq!(results[0]["action"], "created", "{:?}", results[0]);
    assert_eq!(row_error(&results[1]), ("invalid_value", "kind"));
    assert_eq!(results[2]["action"], "created", "{:?}", results[2]);
    assert_eq!(row_error(&results[3]), ("invalid_value", "kind"));
    assert_eq!(results[4]["action"], "updated", "{:?}", results[4]);

    let results = import(&u, "root", "gizmo", "insert", json!([
        { "name": "Defaults on", "active": "yes" },
        { "name": "Defaults off" },
    ])).await;
    let kinds: Vec<Value> = created_kinds(&u, &results).await;
    assert_eq!(kinds, vec![json!("a"), Value::Null]);
}

/// Умолчание пиклиста при импорте теряется только из-за зависимостей, касающихся его самого
/// (общее правило с пачкой, MC-17): зависимый пиклист строки, чьё значение разрешит лишь
/// умолчание управляющего, не лишает умолчания независимый пиклист, стоящий по имени раньше.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_defaults_ignore_unrelated_dependencies(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "plan", "label": "Plan" }))).await;
    for (name, label) in [("aspect", "Aspect"), ("color", "Color"), ("detail", "Detail")] {
        u.ok("root", "POST", "objects/plan/fields", Some(json!({ "name": name, "type": "picklist", "label": label }))).await;
    }
    let values = |default: Option<&str>| {
        Some(Value::Array(["x", "y"].iter().map(|v| json!({ "value": v, "label": v, "default": Some(*v) == default }))
            .collect()))
    };
    u.ok("root", "PUT", "objects/plan/fields/aspect/picklist-values", values(Some("x"))).await;
    u.ok("root", "PUT", "objects/plan/fields/color/picklist-values", values(Some("x"))).await;
    u.ok("root", "PUT", "objects/plan/fields/detail/picklist-values", values(None)).await;
    // Detail зависит от Color: при x — только y.
    as_system(&db, "UPDATE crm.field SET controlling_field = 'color' WHERE object_rel = 'crm.plan'::regclass AND column_name = $1",
        "detail").await;
    as_system(&db, "INSERT INTO crm.picklist_dependency VALUES ('crm.plan', 'detail', 'x', $1)", "y").await;

    let results = import(&u, "root", "plan", "insert", json!([{ "name": "P", "detail": "y" }])).await;
    let id = results[0]["id"].as_str().unwrap_or_else(|| panic!("not created: {results:?}"));
    let plan = u.ok("root", "GET", &format!("records/plan/{id}"), None).await;
    assert_eq!((&plan["aspect"], &plan["color"], &plan["detail"]), (&json!("x"), &json!("x"), &json!("y")), "{plan}");
}

/// Пиклисту ставится первое из активных умолчаний, мультипиклисту — все: импорт и пачка
/// (закрытым для пользователя пиклистам) — по одному правилу (MC-17).
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn picklist_defaults_take_the_first_active_default(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    let values = json!([{ "value": "old", "label": "Old", "active": false, "default": true },
                        { "value": "a", "label": "Alpha", "default": true }, { "value": "b", "label": "Beta", "default": true }]);
    u.ok("root", "PUT", "objects/gizmo/fields/kind/picklist-values", Some(values.clone())).await;
    u.ok("root", "PUT", "objects/gizmo/fields/tags/picklist-values", Some(values)).await;
    let expected = (json!(["a", "b"]), json!("a"));

    let results = import(&u, "root", "gizmo", "insert", json!([{ "name": "Imported" }])).await;
    let id = results[0]["id"].as_str().unwrap_or_else(|| panic!("not created: {results:?}")).to_string();
    assert_eq!(gizmo_choices(&u, id).await, expected);

    let role = u.give_role("dana", "Gizmos", json!({ "gizmo": full() })).await;
    set_fields(&u, &role, "gizmo", json!({ "tags": "none", "kind": "read" })).await;
    let created = u.ok("dana", "POST", "records/gizmo", Some(json!({ "name": "Posted" }))).await;
    assert_eq!(gizmo_choices(&u, created["id"].as_str().unwrap().to_string()).await, expected);
}

/// Объект с управляющим пиклистом `zone` (умолчание x) и зависимым `area` (умолчание y, разрешено при x):
/// по имени `area` стоит раньше `zone`, так что умолчание зависимого считается верно, только если
/// сначала ставятся независимые (MC-17, порядок кандидатов в `Picklists::add_defaults`).
async fn zone_area(u: &Users, db: &PgPool) {
    u.ok("root", "POST", "objects", Some(json!({ "name": "plot", "label": "Plot" }))).await;
    for (name, label) in [("area", "Area"), ("zone", "Zone")] {
        u.ok("root", "POST", "objects/plot/fields", Some(json!({ "name": name, "type": "picklist", "label": label }))).await;
        let values = json!([{ "value": "x", "label": "x", "default": name == "zone" },
                            { "value": "y", "label": "y", "default": name == "area" }]);
        u.ok("root", "PUT", &format!("objects/plot/fields/{name}/picklist-values"), Some(values)).await;
    }
    as_system(db, "UPDATE crm.field SET controlling_field = 'zone' WHERE object_rel = 'crm.plot'::regclass AND column_name = $1",
        "area").await;
    as_system(db, "INSERT INTO crm.picklist_dependency VALUES ('crm.plot', 'area', 'x', $1)", "y").await;
}

async fn plot_area(u: &Users, id: &str) -> Value {
    u.ok("root", "GET", &format!("records/plot/{id}"), None).await["area"].clone()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_defaults_set_independent_picklists_before_dependent_ones(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    zone_area(&u, &db).await;
    let results = import(&u, "root", "plot", "insert", json!([{ "name": "Imported" }])).await;
    let id = results[0]["id"].as_str().unwrap_or_else(|| panic!("not created: {results:?}"));
    assert_eq!(plot_area(&u, id).await, json!("y"));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn batch_defaults_set_independent_picklists_before_dependent_ones(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    zone_area(&u, &db).await;
    let role = u.give_role("dana", "Plots", json!({ "plot": full() })).await;
    set_fields(&u, &role, "plot", json!({ "zone": "read", "area": "read" })).await;
    let results = batch(&u, "dana", "plot", false, json!([{ "name": "Posted" }])).await;
    let id = results[0]["id"].as_str().unwrap_or_else(|| panic!("not created: {results:?}"));
    assert_eq!(plot_area(&u, id).await, json!("y"));
}

/// Управляющее поле, скрытое от пользователя, умолчанию зависимого пиклиста при импорте не
/// мешает: для пользователя пиклист независим, как в описании объекта (MC-17, `known`).
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_defaults_do_not_check_a_hidden_controlling_field(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    depend_kind_on_active(&db).await;
    u.ok("root", "PUT", "objects/gizmo/fields/kind/picklist-values",
        Some(json!([{ "value": "a", "label": "Alpha", "default": true }, { "value": "b", "label": "Beta" }]))).await;
    let role = u.give_role("dana", "Gizmos", json!({ "gizmo": full() })).await;
    // Видимый флажок снят по умолчанию — Alpha при нём не разрешена.
    for (hidden, expected) in [(false, Value::Null), (true, json!("a"))] {
        if hidden {
            set_fields(&u, &role, "gizmo", json!({ "active": "none" })).await;
        }
        let results = import(&u, "dana", "gizmo", "insert", json!([{ "name": "G" }])).await;
        let id = results[0]["id"].as_str().unwrap_or_else(|| panic!("not created: {results:?}")).to_string();
        assert_eq!(gizmo_choices(&u, id).await.1, expected, "hidden: {hidden}");
    }
}

/// Правка импортом только зависимого пиклиста проверяется по значению управляющего поля,
/// которое уже хранится в записи (общий разбор `picklists::Picklists::controlling_key`).
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_checks_a_dependent_value_against_the_stored_controlling_value(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    depend_kind_on_active(&db).await;
    let on = u.create("root", "gizmo", json!({ "name": "On", "active": true })).await;
    let results = import(&u, "root", "gizmo", "upsert", json!([{ "id": on, "kind": "Alpha" }, { "id": on, "kind": "Beta" }]))
        .await;
    assert_eq!(results[0]["action"], "updated", "{results:?}");
    assert_eq!(row_error(&results[1]), ("invalid_value", "kind"));
    assert_eq!(gizmo_choices(&u, on).await.1, json!("a"));
}

async fn created_kinds(u: &Users, results: &[Value]) -> Vec<Value> {
    let mut kinds = Vec::new();
    for result in results {
        let id = result["id"].as_str().unwrap_or_else(|| panic!("not created: {result}"));
        kinds.push(u.ok("root", "GET", &format!("records/gizmo/{id}"), None).await["kind"].clone());
    }
    kinds
}

// ---------------------------------------------------------------------------
// Правила проверки (MC-6, docs/validation-rules.md).
// ---------------------------------------------------------------------------

async fn add_rule(u: &Users, object: &str, label: &str, conditions: Value, message: &str, field: Option<&str>) -> String {
    let body = json!({ "label": label, "condition": { "conditions": conditions }, "message": message,
                       "error_field": field });
    let created = u.ok("root", "POST", &format!("objects/{object}/rules"), Some(body)).await;
    created["id"].as_str().unwrap().to_string()
}

/// Сообщения и поля всех сработавших правил: «Quantity is at most 10 @qty».
fn rule_errors(answer: &Value) -> Vec<String> {
    assert_eq!(error_code(answer), "validation_failed", "{answer}");
    answer["error"]["errors"]
        .as_array()
        .unwrap_or_else(|| panic!("no errors: {answer}"))
        .iter()
        .map(|e| match e["field"].as_str() {
            Some(field) => format!("{} @{field}", e["message"].as_str().unwrap()),
            None => e["message"].as_str().unwrap().to_string(),
        })
        .collect()
}

/// Правило о сохранении удалению не мешает; правило «запись удаляется» держит только свои записи.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_rule_can_forbid_deletion(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let ids = accounts(&u, &["Free", "Kept", "Gone"]).await;
    let contact = u.create("root", "contact", json!({ "last_name": "Doe", "account_id": ids[1] })).await;
    add_rule(&u, "account", "No Kept", json!([{ "field": "name", "op": "eq", "value": "Free" }]), "saving only", None).await;
    let rule = json!({ "label": "Keep", "message": "Kept stays", "error_field": "name",
        "condition": { "expression": "1 AND (2 OR 3 OR 4)", "conditions": [
            { "field": "name", "op": "eq", "value": "Kept" },
            { "field": "$record", "op": "new" },
            { "field": "website", "op": "changed" },
            { "field": "$record", "op": "deleted" }] } });
    u.ok("root", "POST", "objects/account/rules", Some(rule)).await;
    add_rule(&u, "contact", "Of Kept", json!([{ "field": "account_id.name", "op": "eq", "value": "Kept" },
        { "field": "$record", "op": "deleted" }]), "contact of Kept", None).await;

    let all: Vec<&str> = ids.iter().map(String::as_str).collect();
    let results = batch_delete(&u, "root", "account", false, &all).await;
    assert_eq!((&results[0]["action"], &results[2]["action"]), (&json!("deleted"), &json!("deleted")), "{results:?}");
    assert_eq!(rule_errors(&results[1]), ["Kept stays @name"]);
    let (status, answer) = u.call("root", "DELETE", &format!("records/account/{}", ids[1]), None).await;
    assert_eq!((status, rule_errors(&answer)), (StatusCode::BAD_REQUEST, vec!["Kept stays @name".to_string()]));
    // Поле связанной записи; то же правило сохранению не мешает.
    u.ok("root", "PATCH", &format!("records/contact/{contact}"), Some(json!({ "title": "CTO" }))).await;
    let (_, answer) = u.call("root", "DELETE", &format!("records/contact/{contact}"), None).await;
    assert_eq!(rule_errors(&answer), ["contact of Kept"]);
    // Другие части того же правила работают при сохранении.
    u.ok("root", "PATCH", &format!("records/account/{}", ids[1]), Some(json!({ "phone": "1" }))).await;
    let (_, answer) =
        u.call("root", "PATCH", &format!("records/account/{}", ids[1]), Some(json!({ "website": "x" }))).await;
    assert_eq!(rule_errors(&answer), ["Kept stays @name"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn validation_rules_are_managed_by_administrators(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    let rules = "objects/gizmo/rules";
    u.refused("dana", "GET", rules, None, "forbidden").await;
    let body = |label: &str, conditions: Value, message: &str, field: Value| {
        json!({ "label": label, "condition": { "conditions": conditions }, "message": message, "error_field": field })
    };
    let qty = json!([{ "field": "qty", "op": "gt", "value": 10 }]);
    u.refused("dana", "POST", rules, Some(body("Qty", qty.clone(), "Too many", Value::Null)), "forbidden").await;

    // Негодное правило не сохраняется, а ошибка указывает, что поправить.
    let bad = [
        (body(" ", qty.clone(), "Too many", Value::Null), "validation_failed", "label"),
        (body("Qty", qty.clone(), "  ", Value::Null), "validation_failed", "message"),
        (body("Qty", qty.clone(), &"x".repeat(256), Value::Null), "validation_failed", "message"),
        (body("Qty", json!([]), "Too many", Value::Null), "validation_failed", "condition"),
        (body("Qty", json!([{ "field": "weight", "op": "gt", "value": 1 }]), "m", Value::Null), "unknown_field", "weight"),
        (body("Qty", json!([{ "field": "qty", "op": "contains", "value": 1 }]), "m", Value::Null), "invalid_filter", "qty"),
        (body("Qty", json!([{ "field": "account_id.name", "op": "changed" }]), "m", Value::Null),
         "invalid_filter", "account_id.name"),
        (body("Qty", json!([{ "field": "qty", "op": "changed", "value": 1 }]), "m", Value::Null), "invalid_filter", "qty"),
        (body("Qty", json!([{ "field": "$record", "op": "eq", "value": 1 }]), "m", Value::Null),
         "invalid_filter", "$record"),
        // Число и дату база проверила бы только при сохранении записи — и отказывала бы каждой.
        (body("Qty", json!([{ "field": "qty", "op": "gt", "value": "ten" }]), "m", Value::Null), "invalid_filter", "qty"),
        (body("Qty", json!([{ "field": "made", "op": "lt", "value": "2024-02-30" }]), "m", Value::Null),
         "invalid_filter", "made"),
        (body("Qty", json!([{ "field": "made", "op": "lt", "value": 5 }]), "m", Value::Null), "invalid_filter", "made"),
        (body("Qty", json!([{ "field": "account_id.annual_revenue", "op": "gt", "value": "1e3" }]), "m", Value::Null),
         "invalid_filter", "account_id.annual_revenue"),
        (body("Qty", qty.clone(), "Too many", json!("weight")), "unknown_field", "error_field"),
        (body("Qty", qty.clone(), "Too many", json!("created_date")), "validation_failed", "error_field"),
    ];
    for (body, code, field) in bad {
        let got = u.refused("root", "POST", rules, Some(body.clone()), code).await;
        assert_eq!(got, field, "{body}");
    }
    let message = refusal(&u, "root", "POST", rules,
        Some(body("Qty", json!([{ "field": "$record", "op": "eq", "value": 1 }]), "m", Value::Null)), "invalid_filter").await;
    assert!(message.contains("unknown operator \"eq\""), "{message}");
    // Годные число и период проходят.
    let fine = json!([{ "field": "price", "op": "gte", "value": "-1.5" }, { "field": "made", "op": "lt", "value": "last_n_days:7" }]);
    let created = u.ok("root", "POST", rules, Some(body("Fine", fine, "m", Value::Null))).await;
    u.ok("root", "DELETE", &format!("{rules}/{}", created["id"].as_str().unwrap()), None).await;
    // Условий с особыми операциями фильтр списка не принимает.
    let filter = filter_param(json!([{ "field": "qty", "op": "changed" }]));
    u.refused("root", "GET", &format!("records/gizmo?filter={filter}"), None, "invalid_filter").await;

    let created = u.ok("root", "POST", rules, Some(body(" Qty limit ", qty.clone(), " Too many ", json!("qty")))).await;
    assert_eq!(created["label"], "Qty limit");
    assert_eq!(created["message"], "Too many");
    assert_eq!(created["active"], true);
    assert_eq!(created["error_field"], "qty");
    assert_eq!(created["last_modified_by"], "root");
    let id = created["id"].as_str().unwrap();
    let field = u.refused("root", "POST", rules, Some(body("QTY LIMIT", qty.clone(), "m", Value::Null)), "duplicate_value").await;
    assert_eq!(field, "label");
    add_rule(&u, "gizmo", "Another", json!([{ "field": "$record", "op": "new" }]), "Never", None).await;

    let mut replaced = body("Big quantity", qty.clone(), "At most 10", Value::Null);
    replaced["active"] = json!(false);
    let updated = u.ok("root", "PUT", &format!("{rules}/{id}"), Some(replaced.clone())).await;
    assert_eq!((updated["label"].as_str(), updated["active"].as_bool()), (Some("Big quantity"), Some(false)));
    assert_eq!(updated["error_field"], Value::Null);
    let listed = u.ok("root", "GET", rules, None).await;
    let labels: Vec<&str> = listed["rules"].as_array().unwrap().iter().map(|r| r["label"].as_str().unwrap()).collect();
    assert_eq!(labels, ["Another", "Big quantity"]);

    u.refused("root", "PUT", &format!("{rules}/not-a-rule"), Some(replaced), "not_found").await;
    let (status, _) = u.call("root", "DELETE", &format!("{rules}/{id}"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    u.refused("root", "DELETE", &format!("{rules}/{id}"), None, "not_found").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn validation_rules_reject_records(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    u.give_role("dana", "Gizmo maker", json!({ "gizmo": full(), "account": full() })).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    let limit = add_rule(&u, "gizmo", "Qty limit", json!([{ "field": "qty", "op": "gt", "value": 10 }]),
                         "Quantity is at most 10", Some("qty")).await;
    add_rule(&u, "gizmo", "Beta needs an account",
             json!([{ "field": "kind", "op": "eq", "value": "b" }, { "field": "account_id", "op": "empty" }]),
             "Beta needs an account", None).await;

    // Сработали оба правила: видны оба сообщения, по имени правила; ничего не сохранено.
    let (status, answer) = u.call("dana", "POST", "records/gizmo", Some(json!({ "name": "G", "qty": 11, "kind": "b" }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(rule_errors(&answer), ["Beta needs an account", "Quantity is at most 10 @qty"]);
    assert_eq!(answer["error"]["message"], "Beta needs an account; Quantity is at most 10");
    assert_eq!(answer["error"]["field"], Value::Null);
    assert!(u.listed("dana", "gizmo").await.is_empty());

    // Пустое значение условию не удовлетворяет: без количества правило молчит.
    let g = u.create("dana", "gizmo", json!({ "name": "G", "kind": "b", "account_id": acme })).await;
    let path = format!("records/gizmo/{g}");
    let (_, answer) = u.call("dana", "PATCH", &path, Some(json!({ "qty": 20 }))).await;
    assert_eq!(rule_errors(&answer), ["Quantity is at most 10 @qty"]);
    assert_eq!(answer["error"]["field"], "qty");
    assert_eq!(u.ok("dana", "GET", &path, None).await["qty"], Value::Null);
    let (_, answer) = u.call("dana", "PATCH", &path, Some(json!({ "account_id": null }))).await;
    assert_eq!(rule_errors(&answer), ["Beta needs an account"]);

    // Выключенное правило не проверяется.
    let body = json!({ "label": "Qty limit", "active": false, "message": "Quantity is at most 10",
                       "condition": { "conditions": [{ "field": "qty", "op": "gt", "value": 10 }] } });
    u.ok("root", "PUT", &format!("objects/gizmo/rules/{limit}"), Some(body)).await;
    assert_eq!(u.ok("dana", "PATCH", &path, Some(json!({ "qty": 20 }))).await["qty"], 20);

    // «Изменилось» и «новая запись»: новая запись не меняет полей, правка — меняет.
    add_rule(&u, "gizmo", "Kind is locked",
             json!([{ "field": "kind", "op": "changed" }, { "field": "active", "op": "eq", "value": true }]),
             "Kind cannot change while active", Some("kind")).await;
    add_rule(&u, "gizmo", "New ones need a code",
             json!([{ "field": "$record", "op": "new" }, { "field": "code", "op": "empty" }]),
             "Give new gizmos a code", Some("code")).await;
    let (_, answer) = u.call("dana", "POST", "records/gizmo", Some(json!({ "name": "H", "active": true, "kind": "a" }))).await;
    assert_eq!(rule_errors(&answer), ["Give new gizmos a code @code"]);
    let h = u.create("dana", "gizmo", json!({ "name": "H", "active": true, "kind": "a", "code": "h1" })).await;
    let path = format!("records/gizmo/{h}");
    let (_, answer) = u.call("dana", "PATCH", &path, Some(json!({ "kind": "b", "account_id": acme }))).await;
    assert_eq!(rule_errors(&answer), ["Kind cannot change while active @kind"]);
    // Правка без кода и без смены вида проходит: правило «новых» к ней не относится.
    u.ok("dana", "PATCH", &path, Some(json!({ "code": null, "qty": 1 }))).await;
    // Правило видит запись целиком, после правки: неактивной можно сменить вид.
    let changed = u.ok("dana", "PATCH", &path, Some(json!({ "active": false, "kind": "dash" }))).await;
    assert_eq!(changed["kind"], "dash");
    // Обратное условие: у новой записи поле считается неизменным.
    add_rule(&u, "gizmo", "Price only with kind",
             json!([{ "field": "price", "op": "not_empty" }, { "field": "kind", "op": "unchanged" }]),
             "Set the price together with the kind", Some("price")).await;
    let (_, answer) = u.call("dana", "POST", "records/gizmo", Some(json!({ "name": "P", "code": "p", "price": 5 }))).await;
    assert_eq!(rule_errors(&answer), ["Set the price together with the kind @price"]);
    let (_, answer) = u.call("dana", "PATCH", &path, Some(json!({ "price": 5 }))).await;
    assert_eq!(rule_errors(&answer), ["Set the price together with the kind @price"]);
    u.ok("dana", "PATCH", &path, Some(json!({ "price": 5, "kind": "a" }))).await;

    // Импорт: строка, которую отклонило правило, уходит в отчёт, остальные сохраняются.
    let results = import(&u, "dana", "gizmo", "insert", json!([
        { "name": "I1", "code": "i1" }, { "name": "I2" }, { "name": "I3", "code": "i3" },
    ])).await;
    assert_eq!(results[0]["action"], "created");
    assert_eq!(row_error(&results[1]), ("validation_failed", "code"));
    assert_eq!(results[1]["error"]["message"], "Give new gizmos a code");
    assert_eq!(results[2]["action"], "created");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn validation_rules_follow_triggers_and_related_records(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    u.give_role("dana", "Gizmo maker", json!({ "gizmo": full(), "account": full() })).await;
    u.share("account", "private").await;
    let bank = u.create("root", "account", json!({ "name": "Bank", "industry": "Banking" })).await;
    let shop = u.create("dana", "account", json!({ "name": "Shop", "industry": "Retail" })).await;
    add_rule(&u, "gizmo", "No banks", json!([{ "field": "account_id.industry", "op": "eq", "value": "Banking" }]),
             "Gizmos are not sold to banks", Some("account_id")).await;
    add_rule(&u, "gizmo", "Qty limit", json!([{ "field": "qty", "op": "gt", "value": 10 }]),
             "Quantity is at most 10", Some("qty")).await;
    // Before-триггер ставит значения до проверки и может сослаться на запись, которую
    // пользователь не видит; его записи в другие объекты откатываются вместе с отказом.
    add_trigger(&u, "gizmo", "Fill", "before insert",
                "if (record.name === 'Big') record.qty = 100;
                 if (record.name === 'For bank') record.account_id = db.query('account', { where: { name: 'Bank' } })[0].id;
                 if (record.name !== 'Nested') db.insert('account', { name: `Made by ${record.name}` });").await;

    let (_, answer) = u.call("dana", "POST", "records/gizmo", Some(json!({ "name": "Big", "code": "b" }))).await;
    assert_eq!(rule_errors(&answer), ["Quantity is at most 10 @qty"]);
    let (_, answer) = u.call("dana", "POST", "records/gizmo", Some(json!({ "name": "For bank" }))).await;
    assert_eq!(rule_errors(&answer), ["Gizmos are not sold to banks @account_id"]);
    let ok = u.create("dana", "gizmo", json!({ "name": "For shop", "account_id": shop })).await;
    let mut accounts = u.listed("root", "account").await;
    accounts.sort();
    assert_eq!(accounts, ["Bank", "Made by For shop", "Shop"]);
    // Связанная запись в корзине считается пустой.
    u.ok("root", "PATCH", &format!("records/account/{shop}"), Some(json!({ "industry": "Banking" }))).await;
    let path = format!("records/gizmo/{ok}");
    let (_, answer) = u.call("dana", "PATCH", &path, Some(json!({ "qty": 1 }))).await;
    assert_eq!(rule_errors(&answer), ["Gizmos are not sold to banks @account_id"]);
    let (status, _) = u.call("root", "DELETE", &format!("records/account/{shop}"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    u.ok("dana", "PATCH", &path, Some(json!({ "qty": 2 }))).await;
    let _ = bank;

    // Отказ правила во вложенной записи из триггера — отказ всей операции.
    add_trigger(&u, "account", "Gizmo for each", "after insert",
                "db.insert('gizmo', { name: record.name, qty: 50 });").await;
    let (_, answer) = u.call("root", "POST", "records/account", Some(json!({ "name": "Nested" }))).await;
    assert_eq!(error_code(&answer), "trigger_failed", "{answer}");
    assert!(answer["error"]["message"].as_str().unwrap().contains("Quantity is at most 10"), "{answer}");
    assert!(!u.listed("root", "account").await.contains(&"Nested".to_string()));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn validation_rules_count_days_in_the_client_time_zone(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    add_rule(&u, "gizmo", "Not in the future", json!([{ "field": "made", "op": "gt", "value": "today" }]),
             "Made cannot be in the future", Some("made")).await;
    // Между этими поясами 25 часов: сегодняшний день в Киритимати всегда завтра (или
    // послезавтра) на Паго-Паго.
    let kiritimati: String =
        sqlx::query_scalar("SELECT (now() AT TIME ZONE 'Pacific/Kiritimati')::date::text").fetch_one(&db).await.unwrap();
    let post = |zone: &'static str| {
        let body = json!({ "name": "G", "made": kiritimati });
        let cookie = u.cookies["root"].clone();
        let app = u.app.clone();
        async move {
            let headers = [("cookie", cookie.as_str()), ("x-time-zone", zone)];
            let (status, _, answer) = call_with(&app, "POST", "/api/records/gizmo", Some(body), &headers).await;
            (status, answer)
        }
    };
    assert_eq!(post("Pacific/Kiritimati").await.0, StatusCode::CREATED);
    let (status, answer) = post("Pacific/Pago_Pago").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(rule_errors(&answer), ["Made cannot be in the future @made"]);
    // Незнакомый базе пояс — UTC, а не отказ каждому сохранению. Сегодня на Паго-Паго
    // ещё не позже, чем по UTC.
    let pago: String =
        sqlx::query_scalar("SELECT (now() AT TIME ZONE 'Pacific/Pago_Pago')::date::text").fetch_one(&db).await.unwrap();
    let headers = [("cookie", u.cookies["root"].as_str()), ("x-time-zone", "Mars/Base")];
    let body = json!({ "name": "H", "made": pago });
    let (status, _, answer) = call_with(&u.app, "POST", "/api/records/gizmo", Some(body), &headers).await;
    assert_eq!(status, StatusCode::CREATED, "{answer}");
    // Импорт считает дни в поясе из своего тела.
    let body = json!({ "mode": "insert", "time_zone": "Pacific/Pago_Pago", "rows": [{ "name": "I", "made": kiritimati }] });
    let answer = u.ok("root", "POST", "records/gizmo/import", Some(body)).await;
    assert_eq!(row_error(&answer["results"][0]), ("validation_failed", "made"));
}

/// Логика по номерам (MC-27): скобки, `NOT`, условия о сохраняемой записи, отказы.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn validation_rules_combine_conditions_by_number(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    let rules = "objects/gizmo/rules";
    let conditions = json!([{ "field": "name", "op": "eq", "value": "Bad" },
                            { "field": "qty", "op": "gt", "value": 10 },
                            { "field": "price", "op": "gt", "value": 5 }]);
    let body = |condition: Value| Some(json!({ "label": "R", "message": "No", "condition": condition }));
    let condition = json!({ "conditions": conditions, "expression": "1 AND (2 OR 3)" });
    let created = u.ok("root", "POST", rules, body(condition.clone())).await;
    assert_eq!(created["condition"], condition);
    let path = format!("{rules}/{}", created["id"].as_str().unwrap());
    let saves = async |values: Value| {
        let (status, answer) = u.call("root", "POST", "records/gizmo", Some(values)).await;
        if status != StatusCode::CREATED && status != StatusCode::OK {
            assert_eq!(rule_errors(&answer), ["No"]);
            return false;
        }
        true
    };
    assert!(!saves(json!({ "name": "Bad", "qty": 11 })).await);
    assert!(!saves(json!({ "name": "Bad", "price": 6 })).await);
    assert!(saves(json!({ "name": "Bad", "qty": 1 })).await);
    assert!(saves(json!({ "name": "Good", "qty": 11, "price": 6 })).await);

    // NOT от условия по пустому полю истинно: условие не выполнено.
    u.ok("root", "PUT", &path, body(json!({ "conditions": conditions, "expression": "not (2 or 3) and 1" }))).await;
    assert!(!saves(json!({ "name": "Bad" })).await);
    assert!(saves(json!({ "name": "Bad", "qty": 11 })).await);
    assert!(saves(json!({ "name": "Good" })).await);

    // Условия о самой записи: «создаётся или меняется количество».
    let saving = json!([{ "field": "$record", "op": "new" }, { "field": "qty", "op": "changed" },
                        { "field": "name", "op": "eq", "value": "Bad" }]);
    u.ok("root", "PUT", &path, body(json!({ "conditions": saving, "expression": "(1 OR 2) AND 3" }))).await;
    assert!(!saves(json!({ "name": "Bad" })).await);
    let good = u.create("root", "gizmo", json!({ "name": "Good" })).await;
    let record = format!("records/gizmo/{good}");
    u.ok("root", "PATCH", &record, Some(json!({ "name": "Bad" }))).await;
    let (_, answer) = u.call("root", "PATCH", &record, Some(json!({ "qty": 2 }))).await;
    assert_eq!(rule_errors(&answer), ["No"]);

    for (condition, text) in [
        (json!({ "conditions": conditions, "expression": "1 AND 2 OR 3" }), "parentheses"),
        (json!({ "conditions": conditions, "expression": "1 AND 2" }), "condition 3 is not used"),
        (json!({ "conditions": conditions, "expression": "1 AND 2 AND 3 AND 4" }), "no condition 4"),
        (json!({ "conditions": conditions, "expression": "1 AND 2 AND 3", "logic": "or" }), "not both"),
        (json!({ "conditions": [], "expression": "1" }), "no condition 1"),
        (json!({ "conditions": conditions, "expression": null }), "invalid type: null"),
        (json!({ "conditions": conditions, "logic": null }), "null"),
    ] {
        let (_, answer) = u.call("root", "PUT", &path, body(condition)).await;
        assert_eq!(error_code(&answer), "invalid_filter", "{answer}");
        assert!(answer["error"]["message"].as_str().unwrap().contains(text), "{answer}");
    }

    // Фильтр списка, сохранённое представление и db.query выражения не принимают.
    let filter = json!({ "conditions": conditions, "expression": "1 AND (2 OR 3)" });
    let view = json!({ "label": "V", "filter": filter });
    u.refused("root", "POST", "objects/gizmo/views", Some(view), "invalid_filter").await;
    let null = json!({ "label": "V", "filter": { "conditions": conditions, "expression": null } });
    u.refused("root", "POST", "objects/gizmo/views", Some(null), "invalid_filter").await;
    let param = format!("filter={}", percent_encode(&filter.to_string()));
    u.refused("root", "GET", &format!("records/gizmo?{param}"), None, "invalid_filter").await;
}

/// Логика по номерам в видимости на форме: проверка при сохранении и форма того, от кого
/// скрыто поле условия.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn visibility_by_expression_hides_unknown_conditions(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full() })).await;
    set_fields(&u, &role, "account", json!({ "industry": "none" })).await;
    let industry = json!({ "field": "industry", "op": "eq", "value": "Banking" });
    let phone = json!({ "field": "phone", "op": "not_empty" });
    let name = json!({ "field": "name", "op": "eq", "value": "Acme" });
    let conditions = json!([industry, phone, name]);
    let path = "objects/account/layout";
    let form = |expressions: &[&str]| {
        let sections: Vec<Value> = expressions.iter().map(|e| json!({ "type": "section", "label": e, "fields": [],
            "visibility": { "conditions": conditions, "expression": e } })).collect();
        one_column(json!(sections))
    };
    u.refused("root", "PUT", path, form(&["1 AND 2 OR 3"]), "invalid_filter").await;
    let null = json!([{ "type": "section", "label": "S", "fields": [],
                        "visibility": { "conditions": conditions, "expression": null } }]);
    u.refused("root", "PUT", path, one_column(null), "invalid_filter").await;
    let all = ["1 AND (2 OR 3)", "2 AND (1 OR 3)", "(1 AND 2) OR 3", "NOT 1 AND 2 AND 3", "NOT (1 AND 2) AND 3",
               "NOT (1 OR 2) OR 3"];
    let saved = u.ok("root", "PUT", path, form(&all)).await;
    assert_eq!(u.ok("root", "GET", path, None).await["layout"]["page"], saved["layout"]["page"]);
    let seen = u.ok("dana", "GET", path, None).await;
    let left: Vec<(&str, &Value)> = seen["layout"]["page"]["regions"]["main"].as_array().unwrap().iter()
        .map(|s| (s["label"].as_str().unwrap(), &s["visibility"])).collect();
    assert_eq!(left, [
        ("2 AND (1 OR 3)", &json!({ "conditions": [phone, name], "expression": "1 AND 2" })),
        ("(1 AND 2) OR 3", &json!({ "conditions": [name], "expression": "1" })),
        ("NOT (1 AND 2) AND 3", &json!({ "conditions": [phone, name], "expression": "NOT 1 AND 2" })),
        ("NOT (1 OR 2) OR 3", &json!({ "conditions": [name], "expression": "1" })),
    ]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn validation_rules_see_what_changed(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    let big = json!({ "name": "big", "type": "decimal", "label": "Big", "precision": 18, "scale": 2 });
    u.ok("root", "POST", "objects/gizmo/fields", Some(big)).await;
    let changed = |field: &str| json!({ "field": field, "op": "changed" });
    let body = json!({ "label": "Frozen", "message": "Frozen", "condition": { "logic": "or", "conditions": [
        changed("made"), changed("seen"), changed("tags"), changed("big"), changed("price"), changed("account_id"),
    ] } });
    u.ok("root", "POST", "objects/gizmo/rules", Some(body)).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    let g = u.create("root", "gizmo", json!({ "name": "G", "made": "2024-03-05", "seen": "2026-12-15T09:30:00Z",
        "tags": ["b", "a"], "big": "1234567890123456.78", "price": 12.5, "account_id": acme })).await;
    let path = format!("records/gizmo/{g}");
    // Правка других полей ничего из этого не меняет, даже длинное число.
    u.ok("root", "PATCH", &path, Some(json!({ "name": "G2", "qty": 1 }))).await;
    for change in [json!({ "made": "2024-03-06" }), json!({ "tags": ["a"] }), json!({ "big": "1234567890123456.79" }),
                   json!({ "account_id": null })] {
        let (_, answer) = u.call("root", "PATCH", &path, Some(change.clone())).await;
        assert_eq!(rule_errors(&answer), ["Frozen"], "{change}");
    }
    // То же значение — не изменение.
    u.ok("root", "PATCH", &path, Some(json!({ "made": "2024-03-05", "price": "12.50" }))).await;

    // Изменение, сделанное before-триггером правки, тоже изменение.
    add_rule(&u, "gizmo", "Qty is locked", json!([{ "field": "qty", "op": "changed" }, { "field": "$record", "op": "existing" }]),
             "Quantity is locked", Some("qty")).await;
    add_trigger(&u, "gizmo", "Bump", "before update", "if (record.name === 'Bump') record.qty = 7;").await;
    let (_, answer) = u.call("root", "PATCH", &path, Some(json!({ "name": "Bump" }))).await;
    assert_eq!(rule_errors(&answer), ["Quantity is locked @qty"]);

    // Скрипт, поймавший отказ правила, продолжает, но отклонённой записи нет.
    add_rule(&u, "gizmo", "Qty limit", json!([{ "field": "qty", "op": "gt", "value": 100 }]), "At most 100", None).await;
    add_trigger(&u, "account", "Try a gizmo", "after insert",
                "try { db.insert('gizmo', { name: 'Caught', qty: 500 }); } catch (e) { console.log(String(e)); }").await;
    u.create("root", "account", json!({ "name": "Caller" })).await;
    let names = u.listed("root", "gizmo").await;
    assert_eq!(names, ["G2"]);
    // Правка из триггера проверяется так же.
    let source = format!("db.update('gizmo', '{g}', {{ made: '2001-01-01' }});");
    add_trigger(&u, "account", "Touch the gizmo", "after update", &source).await;
    let (_, answer) = u.call("root", "PATCH", &format!("records/account/{acme}"), Some(json!({ "phone": "1" }))).await;
    assert_eq!(error_code(&answer), "trigger_failed", "{answer}");
    assert!(answer["error"]["message"].as_str().unwrap().contains("Frozen"), "{answer}");
    assert_eq!(u.ok("root", "GET", &format!("records/account/{acme}"), None).await["phone"], Value::Null);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn validation_rules_skip_lead_conversion_mark(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    add_rule(&u, "lead", "Status is locked", json!([{ "field": "status", "op": "changed" }]),
             "Status changes only by conversion", Some("status")).await;
    let lead = u.create("root", "lead", json!({ "last_name": "Lee", "company": "Globex" })).await;
    let (_, answer) = u.call("root", "PATCH", &format!("records/lead/{lead}"), Some(json!({ "status": "Working - Contacted" }))).await;
    assert_eq!(rule_errors(&answer), ["Status changes only by conversion @status"]);
    // Отметка лида конвертированным меняет статус, но правила её не проверяют.
    u.ok("root", "POST", &format!("leads/{lead}/convert"), Some(json!({}))).await;
    assert_eq!(u.ok("root", "GET", &format!("records/lead/{lead}"), None).await["is_converted"], true);

    // Правило новой записи Account конвертацию останавливает; поля формы конвертации не указываются.
    add_rule(&u, "account", "Needs a phone", json!([{ "field": "phone", "op": "empty" }]), "Account needs a phone",
             Some("phone")).await;
    let second = u.create("root", "lead", json!({ "last_name": "Kim", "company": "Initech" })).await;
    let (status, answer) = u.call("root", "POST", &format!("leads/{second}/convert"), Some(json!({}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(rule_errors(&answer), ["Account needs a phone"]);
    assert_eq!(answer["error"]["field"], Value::Null);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn fields_used_by_validation_rules_are_kept(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "tier", "type": "text", "label": "Tier" }))).await;
    let by_tier = add_rule(&u, "gizmo", "Gold only", json!([{ "field": "account_id.tier", "op": "ne", "value": "Gold" }]),
                           "Only for gold accounts", None).await;
    add_rule(&u, "gizmo", "Code shown", json!([{ "field": "qty", "op": "gt", "value": 1 }]), "Too many", Some("code")).await;

    for (object, field, rule) in [("account", "tier", "Gold only"), ("gizmo", "account_id", "Gold only"),
                                  ("gizmo", "code", "Code shown"), ("gizmo", "qty", "Code shown")] {
        let usage = u.ok("root", "GET", &format!("objects/{object}/fields/{field}/usage"), None).await;
        let blocker = format!("validation rule \"{rule}\" of Gizmo uses it");
        assert_eq!(usage["blockers"], json!([blocker]), "{object}.{field}");
        let message = refusal(&u, "root", "DELETE", &format!("objects/{object}/fields/{field}"), None, "rejected").await;
        assert!(message.contains(&blocker), "{message}");
    }
    let (status, _) = u.call("root", "DELETE", &format!("objects/gizmo/rules/{by_tier}"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    u.ok("root", "DELETE", "objects/account/fields/tier", None).await;
    u.ok("root", "DELETE", "objects/gizmo/fields/account_id", None).await;
    // Объект уходит вместе со своими правилами.
    let (status, _) = u.call("root", "DELETE", "objects/gizmo", None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.validation_rule WHERE object_rel NOT IN ('crm.quote'::regclass, 'crm.quote_line'::regclass)")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(left, 0);
}

// ---------------------------------------------------------------------------
// История полей (docs/field-history.md)
// ---------------------------------------------------------------------------

/// Отмечает поле для истории или снимает отметку; возвращает описание объекта.
async fn track(u: &Users, object: &str, field: &str, on: bool) -> Value {
    u.ok("root", "PATCH", &format!("objects/{object}/fields/{field}"), Some(json!({ "track_history": on }))).await
}

/// Стоит ли на таблице объекта триггер истории.
async fn history_trigger(db: &PgPool, object: &str) -> bool {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = ('crm.' || $1)::regclass AND tgname = '_field_history')",
    )
    .bind(object)
    .fetch_one(db)
    .await
    .unwrap()
}

/// Сколько строк истории у записи; без Id — у всех записей.
async fn history_rows(db: &PgPool, id: Option<&str>) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM crm.field_history WHERE $1::text IS NULL OR record_id = $1")
        .bind(id)
        .fetch_one(db)
        .await
        .unwrap()
}

/// История записи глазами root, новые сверху: `created`, `changed qty: 1 -> 2` и т. п.
async fn history(u: &Users, object: &str, id: &str) -> Vec<String> {
    let answer = u.ok("root", "GET", &format!("records/{object}/{id}/history?limit=200"), None).await;
    let rows = answer["rows"].as_array().unwrap();
    assert_eq!(answer["total"], rows.len(), "{answer}");
    rows.iter()
        .map(|r| match r["event"].as_str().unwrap() {
            "changed" => format!("changed {}: {} -> {}", r["field"].as_str().unwrap(), r["old"], r["new"]),
            event => {
                assert_eq!((&r["field"], &r["old"], &r["new"]), (&Value::Null, &Value::Null, &Value::Null), "{r}");
                event.to_string()
            }
        })
        .collect()
}

/// Ответ истории как есть, текстом, и его `Content-Type`.
async fn history_text(u: &Users, object: &str, id: &str) -> (String, String) {
    let request = Request::builder()
        .method("GET")
        .uri(format!("/api/records/{object}/{id}/history"))
        .header("cookie", &u.cookies["root"])
        .body(Body::empty())
        .unwrap();
    let response = u.app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let content_type = response.headers()["content-type"].to_str().unwrap().to_string();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (String::from_utf8(bytes.to_vec()).unwrap(), content_type)
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_history_is_chosen_per_field(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    // Пока ничего не отмечено, триггера нет и история не пишется.
    let g = u.create("root", "gizmo", json!({ "name": "G", "qty": 1 })).await;
    u.ok("root", "PATCH", &format!("records/gizmo/{g}"), Some(json!({ "qty": 2 }))).await;
    assert!(!history_trigger(&db, "gizmo").await);
    assert_eq!(history_rows(&db, None).await, 0);
    assert!(history(&u, "gizmo", &g).await.is_empty());

    let described = track(&u, "gizmo", "qty", true).await;
    assert_eq!(field(&described, "qty")["track_history"], true);
    assert_eq!(field(&described, "price")["track_history"], false);
    assert!(history_trigger(&db, "gizmo").await);
    // Повтор ничего не меняет.
    track(&u, "gizmo", "qty", true).await;
    let body = || Some(json!({ "track_history": true }));
    u.refused("dana", "PATCH", "objects/gizmo/fields/price", body(), "forbidden").await;

    // Значения, которые ставит система или считает база, не отслеживаются.
    for (object, name) in [("gizmo", "id"), ("gizmo", "created_date"), ("gizmo", "is_deleted"),
                           ("gizmo", "last_modified_by_id"), ("contact", "name")] {
        let path = format!("objects/{object}/fields/{name}");
        assert_eq!(u.refused("root", "PATCH", &path, body(), "not_trackable").await, "track_history", "{object}.{name}");
    }
    u.ok("root", "POST", "objects", Some(json!({ "name": "part", "label": "Part" }))).await;
    let master = json!({ "name": "gizmo_id", "type": "masterdetail", "label": "Gizmo", "references": "gizmo" });
    u.ok("root", "POST", "objects/part/fields", Some(master)).await;
    let rollup = json!({ "name": "parts", "type": "rollup", "label": "Parts", "rollup": { "object": "part", "function": "count" } });
    u.ok("root", "POST", "objects/gizmo/fields", Some(rollup)).await;
    let message = refusal(&u, "root", "PATCH", "objects/gizmo/fields/parts", body(), "not_trackable").await;
    assert_eq!(message, "field \"Parts\" cannot track history: it is a roll-up summary field");

    // Стандартные поля — можно, и вместе с подписью.
    let changes = json!({ "label": "Main Phone", "track_history": true });
    let described = u.ok("root", "PATCH", "objects/account/fields/phone", Some(changes)).await;
    assert_eq!((&field(&described, "phone")["label"], &field(&described, "phone")["track_history"]),
               (&json!("Main Phone"), &json!(true)));
    for name in ["name", "owner_id"] {
        assert_eq!(field(&track(&u, "account", name, true).await, name)["track_history"], true);
    }
    // Чего у стандартного поля менять нельзя, то не меняется и вместе с флажком.
    let changes = json!({ "required": true, "track_history": false });
    u.refused("root", "PATCH", "objects/account/fields/phone", Some(changes), "rejected").await;
    assert_eq!(field(&u.ok("root", "GET", "objects/account", None).await, "phone")["track_history"], true);

    // Не больше 20 полей на объект.
    for n in 1..=11 {
        let body = json!({ "name": format!("f{n}"), "type": "text", "label": format!("F{n}") });
        u.ok("root", "POST", "objects/gizmo/fields", Some(body)).await;
    }
    let mut names: Vec<String> =
        ["name", "price", "active", "made", "seen", "kind", "tags", "account_id", "code"].map(String::from).into();
    names.extend((1..=10).map(|n| format!("f{n}")));
    for name in &names {
        track(&u, "gizmo", name, true).await;
    }
    let message = refusal(&u, "root", "PATCH", "objects/gizmo/fields/f11", body(), "history_limit").await;
    assert_eq!(message, "at most 20 fields of an object can track history");
    track(&u, "gizmo", "f10", false).await;
    track(&u, "gizmo", "f11", true).await;

    // Снят последний флажок — триггера больше нет.
    names.retain(|name| name != "f10");
    names.extend(["qty".to_string(), "f11".to_string()]);
    for name in &names {
        track(&u, "gizmo", name, false).await;
    }
    let described = u.ok("root", "GET", "objects/gizmo", None).await;
    assert!(described["fields"].as_array().unwrap().iter().all(|f| f["track_history"] == false), "{described}");
    assert!(!history_trigger(&db, "gizmo").await);
    let before = history_rows(&db, None).await;
    u.create("root", "gizmo", json!({ "name": "Quiet" })).await;
    assert_eq!(history_rows(&db, None).await, before);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_history_follows_every_way_of_saving(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    for name in ["qty", "tags", "account_id"] {
        track(&u, "gizmo", name, true).await;
    }
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    let g = u.create("root", "gizmo", json!({ "name": "G", "qty": 1, "tags": ["a"] })).await;
    let path = format!("records/gizmo/{g}");
    assert_eq!(history(&u, "gizmo", &g).await, ["created"]);

    // Неотмеченные поля и то же значение не пишутся; правки одного сохранения — в порядке полей.
    u.ok("root", "PATCH", &path, Some(json!({ "name": "G2", "price": 3, "qty": 2, "tags": ["a", "b"] }))).await;
    u.ok("root", "PATCH", &path, Some(json!({ "qty": 2, "tags": ["a", "b"], "code": "X" }))).await;
    u.ok("root", "PATCH", &path, Some(json!({ "account_id": acme }))).await;
    assert_eq!(history(&u, "gizmo", &g).await, [
        format!("changed account_id: null -> \"{acme}\""),
        "changed qty: 1 -> 2".to_string(),
        "changed tags: [\"a\"] -> [\"a\",\"b\"]".to_string(),
        "created".to_string(),
    ]);
    let answer = u.ok("root", "GET", &format!("{path}/history"), None).await;
    assert_eq!(answer["rows"][0]["by"], json!({ "id": u.ids["root"], "name": "root" }));

    // Импорт: принятая строка пишет историю, отклонённая — нет.
    add_rule(&u, "gizmo", "Qty limit", json!([{ "field": "qty", "op": "gt", "value": 100 }]), "At most 100", Some("qty")).await;
    let results = import(&u, "root", "gizmo", "upsert", json!([
        { "id": g, "qty": "5" },
        { "id": g, "qty": "500" },
        { "name": "Too many", "qty": "500" },
        { "name": "Imported", "qty": "6" },
    ])).await;
    assert_eq!(results[0]["action"], "updated", "{:?}", results[0]);
    assert_eq!(row_error(&results[1]).0, "validation_failed");
    assert_eq!(row_error(&results[2]).0, "validation_failed");
    let imported = results[3]["id"].as_str().unwrap();
    assert_eq!(history(&u, "gizmo", imported).await, ["created"]);
    assert_eq!(history(&u, "gizmo", &g).await[0], "changed qty: 2 -> 5");
    let created: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.field_history WHERE event = 'created'")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(created, 2, "G and Imported");

    // Правка из триггера другого объекта.
    let source = format!("db.update('gizmo', '{g}', {{ qty: 7 }});");
    add_trigger(&u, "account", "Touch the gizmo", "after update", &source).await;
    u.ok("root", "PATCH", &format!("records/account/{acme}"), Some(json!({ "phone": "1" }))).await;
    assert_eq!(history(&u, "gizmo", &g).await[0], "changed qty: 5 -> 7");
    // Отказ правила откатывает и правку, и её историю.
    let (status, _) = u.call("root", "PATCH", &path, Some(json!({ "qty": 700 }))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(history(&u, "gizmo", &g).await.len(), 6);

    // Снятый флажок останавливает запись, а записанное остаётся.
    track(&u, "gizmo", "qty", false).await;
    u.ok("root", "PATCH", &path, Some(json!({ "qty": 8 }))).await;
    let seen = history(&u, "gizmo", &g).await;
    assert_eq!(seen.len(), 6);
    assert_eq!(seen[0], "changed qty: 5 -> 7");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_history_follows_the_recycle_bin(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    for (name, label) in [("invoice", "Invoice"), ("invoice_line", "Line")] {
        u.ok("root", "POST", "objects", Some(json!({ "name": name, "label": label }))).await;
    }
    let master = json!({ "name": "invoice_id", "type": "masterdetail", "label": "Invoice", "references": "invoice" });
    u.ok("root", "POST", "objects/invoice_line/fields", Some(master)).await;
    track(&u, "invoice", "name", true).await;
    track(&u, "invoice_line", "name", true).await;
    let invoice = u.create("root", "invoice", json!({ "name": "Inv" })).await;
    let line = u.create("root", "invoice_line", json!({ "name": "Line", "invoice_id": invoice })).await;

    // Корзина и возвращение из неё, и каскадом у строки счёта.
    u.ok("root", "DELETE", &format!("records/invoice/{invoice}"), None).await;
    u.ok("root", "POST", &format!("records/invoice/{invoice}/undelete"), None).await;
    assert_eq!(history(&u, "invoice", &invoice).await, ["restored", "deleted", "created"]);
    assert_eq!(history(&u, "invoice_line", &line).await, ["restored", "deleted", "created"]);

    // Окончательное удаление стирает историю записи и её строк.
    u.ok("root", "DELETE", &format!("records/invoice/{invoice}"), None).await;
    u.ok("root", "DELETE", &format!("records/invoice/{invoice}?permanent=true"), None).await;
    assert_eq!(history_rows(&db, Some(&invoice)).await, 0);
    assert_eq!(history_rows(&db, Some(&line)).await, 0);

    // Очистка ссылки на удалённую насовсем запись — тоже изменение.
    gizmo(&u).await;
    track(&u, "gizmo", "account_id", true).await;
    track(&u, "gizmo", "code", true).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    let g = u.create("root", "gizmo", json!({ "name": "G", "account_id": acme, "code": "A" })).await;
    u.ok("root", "PATCH", &format!("records/gizmo/{g}"), Some(json!({ "code": "B" }))).await;
    u.ok("root", "DELETE", &format!("records/account/{acme}"), None).await;
    u.ok("root", "DELETE", &format!("records/account/{acme}?permanent=true"), None).await;
    assert_eq!(history(&u, "gizmo", &g).await, [
        format!("changed account_id: \"{acme}\" -> null"),
        "changed code: \"A\" -> \"B\"".to_string(),
        "created".to_string(),
    ]);

    // Удалённое поле уносит свою историю; последнее отмеченное — и триггер.
    u.ok("root", "DELETE", "objects/gizmo/fields/code", None).await;
    assert_eq!(history(&u, "gizmo", &g).await.len(), 2);
    assert!(history_trigger(&db, "gizmo").await);
    u.ok("root", "DELETE", "objects/gizmo/fields/account_id", None).await;
    assert_eq!(history(&u, "gizmo", &g).await, ["created"]);
    assert!(!history_trigger(&db, "gizmo").await);

    // Удалённый объект — всю.
    track(&u, "gizmo", "qty", true).await;
    u.create("root", "gizmo", json!({ "name": "G2" })).await;
    let (status, _) = u.call("root", "DELETE", "objects/gizmo", None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(history_rows(&db, None).await, 0);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_history_keeps_values_exact(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    let big = json!({ "name": "big", "type": "decimal", "label": "Big", "precision": 18, "scale": 2 });
    u.ok("root", "POST", "objects/gizmo/fields", Some(big)).await;
    for name in ["big", "tags", "made", "active"] {
        track(&u, "gizmo", name, true).await;
    }
    let g = u.create("root", "gizmo", json!({ "name": "G", "big": "1234567890123456.78", "tags": ["b"] })).await;
    let changes = json!({ "big": "1234567890123456.79", "tags": ["a", "b"], "made": "2024-03-05", "active": true });
    u.ok("root", "PATCH", &format!("records/gizmo/{g}"), Some(changes)).await;
    let (text, content_type) = history_text(&u, "gizmo", &g).await;
    assert_eq!(content_type, "application/json");
    assert!(text.contains("\"new\": 1234567890123456.79"), "{text}");
    assert!(text.contains("\"old\": 1234567890123456.78"), "{text}");
    assert_eq!(history(&u, "gizmo", &g).await, [
        "changed active: false -> true",
        "changed made: null -> \"2024-03-05\"",
        "changed tags: [\"b\"] -> [\"a\",\"b\"]",
        "changed big: 1234567890123456.8 -> 1234567890123456.8",
        "created",
    ]);
    // Правка другого поля длинное число не «меняет».
    u.ok("root", "PATCH", &format!("records/gizmo/{g}"), Some(json!({ "name": "G2" }))).await;
    assert_eq!(history(&u, "gizmo", &g).await.len(), 5);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_history_is_paged_and_follows_access(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("account", "private").await;
    track(&u, "account", "phone", true).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme", "phone": "0" })).await;
    for n in 1..=12 {
        u.ok("dana", "PATCH", &format!("records/account/{acme}"), Some(json!({ "phone": n.to_string() }))).await;
    }
    let path = format!("records/account/{acme}/history");

    let page = u.ok("dana", "GET", &path, None).await;
    assert_eq!(page["total"], 13);
    let rows = page["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 10, "ten by default");
    assert_eq!((&rows[0]["event"], &rows[0]["field"], &rows[0]["old"], &rows[0]["new"]),
               (&json!("changed"), &json!("phone"), &json!("11"), &json!("12")));
    assert_eq!(rows[0]["by"], json!({ "id": u.ids["dana"], "name": "dana" }));
    assert!(rows[0]["date"].as_str().is_some(), "{}", rows[0]);
    let ids: Vec<i64> = rows.iter().map(|r| r["id"].as_i64().unwrap()).collect();
    assert!(ids.windows(2).all(|w| w[0] > w[1]), "newest first: {ids:?}");

    let rest = u.ok("dana", "GET", &format!("{path}?offset=10&limit=10"), None).await;
    assert_eq!(rest["total"], 13);
    let rows = rest["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert!(rows[0]["id"].as_i64().unwrap() < ids[9]);
    assert_eq!((&rows[2]["event"], &rows[2]["field"]), (&json!("created"), &Value::Null));
    let far = u.ok("dana", "GET", &format!("{path}?offset=50&limit=200"), None).await;
    assert_eq!(far, json!({ "total": 13, "rows": [] }));

    for query in ["limit=0", "limit=201", "offset=-1"] {
        u.refused("dana", "GET", &format!("{path}?{query}"), None, "invalid_parameter").await;
    }
    // Чужая закрытая запись и несуществующая неотличимы.
    u.refused("eve", "GET", &path, None, "not_found").await;
    u.refused("dana", "GET", "records/account/001000000000000XYZ/history", None, "not_found").await;
    // Запись в корзине — как и сама карточка.
    u.ok("dana", "DELETE", &format!("records/account/{acme}"), None).await;
    u.refused("dana", "GET", &path, None, "not_found").await;
    // Объект, который роль не читает.
    u.give_role("eve", "Nothing", json!({})).await;
    u.refused("eve", "GET", &path, None, "forbidden").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn history_block_on_forms(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    let path = "objects/gizmo/layout";
    let section = json!({ "type": "section", "label": "Main", "fields": [{ "field": "name" }] });
    let standard = json!({ "type": "history", "label": null, "rows": 10, "visibility": null });

    // Стандартной форме блок не нужен: клиент покажет историю сам.
    track(&u, "gizmo", "qty", true).await;
    assert_eq!(u.ok("root", "GET", path, None).await, json!({ "layout": null }));
    track(&u, "gizmo", "qty", false).await;

    // Первое отмеченное поле ставит блок в конец main — один раз.
    u.ok("root", "PUT", path, one_column(json!([section]))).await;
    track(&u, "gizmo", "qty", true).await;
    track(&u, "gizmo", "price", true).await;
    let main = || async { u.ok("root", "GET", path, None).await["layout"]["page"]["regions"]["main"].clone() };
    let types = |main: Value| main.as_array().unwrap().iter().map(|b| b["type"].clone()).collect::<Vec<_>>();
    assert_eq!(types(main().await), ["section", "history"]);
    assert_eq!(main().await[1], standard);
    track(&u, "gizmo", "qty", false).await;
    track(&u, "gizmo", "price", false).await;
    track(&u, "gizmo", "qty", true).await;
    assert_eq!(types(main().await), ["section", "history"]);

    // Блок в области — с подписью, числом строк и условием.
    let by_kind = json!({ "conditions": [{ "field": "kind", "op": "eq", "value": "a" }] });
    let block = json!({ "type": "history", "label": "  Changes ", "rows": 5, "visibility": by_kind });
    let saved = u.ok("root", "PUT", path, one_column(json!([section, block]))).await;
    assert_eq!(saved["layout"]["page"]["regions"]["main"][1],
               json!({ "type": "history", "label": "Changes", "rows": 5, "visibility": by_kind }));
    let usage = u.ok("root", "GET", "objects/gizmo/fields/kind/usage", None).await;
    assert_eq!(usage["layout"]["conditions"], 1, "{usage}");
    // Удалённое поле уходит из условий блока.
    u.ok("root", "DELETE", "objects/gizmo/fields/kind", None).await;
    assert_eq!(main().await[1]["visibility"], Value::Null);

    // Блок на вкладке, со значениями по умолчанию; страница из одной истории — тоже страница.
    let tabs = |history: Value| json!({ "type": "tabs", "default": null, "tabs": [
        { "id": "details", "label": "Details", "blocks": [section] },
        { "id": "history", "label": "History", "blocks": [history] },
    ] });
    let saved = u.ok("root", "PUT", path, one_column(json!([tabs(json!({ "type": "history", "label": " " }))]))).await;
    assert_eq!(saved["layout"]["page"]["regions"]["main"][0]["tabs"][1]["blocks"][0], standard);
    u.ok("root", "PUT", path, one_column(json!([{ "type": "history" }]))).await;

    // Негодные блоки.
    let history = |extra: Value| {
        let mut block = json!({ "type": "history" });
        block.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        block
    };
    for (page, code) in [
        (one_column(json!([section, history(json!({})), history(json!({}))])), "validation_failed"),
        (one_column(json!([history(json!({})), tabs(history(json!({})))])), "validation_failed"),
        (one_column(json!([history(json!({ "rows": 0 }))])), "validation_failed"),
        (one_column(json!([history(json!({ "rows": 51 }))])), "validation_failed"),
        (one_column(json!([history(json!({ "label": "x".repeat(81) }))])), "validation_failed"),
        (one_column(json!([history(json!({ "object": "contact" }))])), "invalid_body"),
        (one_column(json!([history(json!({ "visibility": { "conditions": [
            { "field": "account_id.name", "op": "eq", "value": "A" }] } }))])), "invalid_filter"),
    ] {
        u.refused("root", "PUT", path, page.clone(), code).await;
    }

    // Читающий форму видит историю.
    u.give_role("dana", "Gizmos", json!({ "gizmo": { "read": true } })).await;
    let seen = u.ok("dana", "GET", path, None).await;
    assert_eq!(seen["layout"]["page"]["regions"]["main"], json!([standard]));

    // Есть связанные списки — блок встаёт к последнему из них.
    let list = json!({ "type": "related_list", "object": "contact", "field": "account_id" });
    let page = json!({ "page": { "template": "main_side", "regions": {
        "main": [{ "type": "tabs", "default": "details", "tabs": [
            { "id": "details", "label": "Details", "blocks": [section] },
            { "id": "related", "label": "Related", "blocks": [list] },
        ] }],
        "side": [section_with("Side", "phone")],
    } } });
    u.ok("root", "PUT", "objects/account/layout", Some(page)).await;
    track(&u, "account", "phone", true).await;
    let layout = u.ok("root", "GET", "objects/account/layout", None).await;
    let related = &layout["layout"]["page"]["regions"]["main"][0]["tabs"][1]["blocks"];
    assert_eq!(related.as_array().unwrap().len(), 2, "{layout}");
    assert_eq!(related[0]["type"], "related_list");
    assert_eq!(related[1], standard);
    assert_eq!(layout["layout"]["page"]["regions"]["side"].as_array().unwrap().len(), 1);
}

fn section_with(label: &str, field: &str) -> Value {
    json!({ "type": "section", "label": label, "fields": [{ "field": field }] })
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_history_follows_lead_conversion(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    track(&u, "lead", "status", true).await;
    for (object, name) in [("account", "name"), ("contact", "last_name"), ("opportunity", "name")] {
        track(&u, object, name, true).await;
    }
    let lead = u.create("dana", "lead", json!({ "last_name": "Lee", "company": "Globex" })).await;
    let converted = u.ok("dana", "POST", &format!("leads/{lead}/convert"), Some(json!({ "status": "Qualified" }))).await;

    let lead_history = history(&u, "lead", &lead).await;
    assert_eq!(lead_history.len(), 2, "{lead_history:?}");
    assert!(lead_history[0].starts_with("changed status: ") && lead_history[0].ends_with(" -> \"Qualified\""),
            "{lead_history:?}");
    assert_eq!(lead_history[1], "created");
    for (object, key) in [("account", "account_id"), ("contact", "contact_id"), ("opportunity", "opportunity_id")] {
        let id = converted[key].as_str().unwrap();
        assert_eq!(history(&u, object, id).await, ["created"], "{object}");
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_history_is_rolled_back_with_failed_trigger_calls(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    track(&u, "gizmo", "qty", true).await;
    add_trigger(&u, "gizmo", "Veto", "after insert", "if (record.name === 'bad') fail('No', 'name');").await;
    add_trigger(
        &u,
        "account",
        "Make",
        "after insert",
        "try { db.insert('gizmo', { name: 'bad', qty: 1 }); } catch {}
         db.insert('gizmo', { name: 'good', qty: 2 });",
    )
    .await;
    u.create("root", "account", json!({ "name": "Acme" })).await;
    let gizmos = u.listed("root", "gizmo").await;
    assert_eq!(gizmos, ["good"]);
    // Упавший вызов не оставил истории: только создание записи `good`.
    assert_eq!(history_rows(&db, None).await, 1);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn history_block_counts_as_a_related_list(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "item", "label": "Item" }))).await;
    for n in 0..50 {
        let body = json!({ "name": format!("a{n}"), "type": "lookup", "label": format!("A{n}"), "references": "account" });
        u.ok("root", "POST", "objects/item/fields", Some(body)).await;
    }
    let list = |n: usize| json!({ "type": "related_list", "object": "item", "field": format!("a{n}") });
    let history = json!({ "type": "history" });
    let lists = |count: usize| (0..count).map(list).collect::<Vec<_>>();
    let page = |count: usize, extra: Value| {
        let mut blocks = lists(count);
        blocks.push(extra);
        one_column(json!(blocks))
    };
    u.ok("root", "PUT", "objects/account/layout", one_column(json!(lists(50)))).await;
    u.ok("root", "PUT", "objects/account/layout", page(49, history.clone())).await;
    u.refused("root", "PUT", "objects/account/layout", page(50, history), "validation_failed").await;
}

/// Предел списков в Track history (MC-9): на странице с 50 списками блок History не встаёт.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn history_block_respects_the_list_limit(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let path = "objects/account/layout";
    item_with_lookups(&u, 50).await;
    let has_history = |page: &Value| {
        let layout = json!({ "page": page });
        page_blocks(&layout).iter().any(|b| b["type"] == "history")
    };

    // 50 списков — History не добавляется, форма остаётся допустимой; флажок стоит.
    u.ok("root", "PUT", path, one_column(json!(item_lists(0, 50)))).await;
    let described = track(&u, "account", "phone", true).await;
    let phone = described["fields"].as_array().unwrap().iter().find(|f| f["name"] == "phone").unwrap();
    assert_eq!(phone["track_history"], true, "{phone}");
    assert!(history_trigger(&db, "account").await);
    assert!(!has_history(&form_still_saves(&u, "account").await));

    // 49 списков — History встаёт пятидесятым.
    track(&u, "account", "phone", false).await;
    u.ok("root", "PUT", path, one_column(json!(item_lists(0, 49)))).await;
    track(&u, "account", "phone", true).await;
    assert!(has_history(&form_still_saves(&u, "account").await));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_history_outlives_its_author(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    track(&u, "account", "phone", true).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "phone": "1" })).await;
    sqlx::query("INSERT INTO crm.field_history (object_rel, record_id, event, created_by_id, created_date)
                 SELECT 'crm.account'::regclass, $1, 'restored', $2, now()")
        .bind(&acme)
        .bind(&u.ids["dana"])
        .execute(&db)
        .await
        .unwrap();
    let by = || async { u.ok("root", "GET", &format!("records/account/{acme}/history"), None).await["rows"][0]["by"].clone() };
    assert_eq!(by().await, json!({ "id": u.ids["dana"], "name": "dana" }));
    let dana = format!("records/app_user/{}", u.ids["dana"]);
    u.ok("root", "DELETE", &dana, None).await;
    u.ok("root", "DELETE", &format!("{dana}?permanent=true"), None).await;
    assert_eq!(by().await, Value::Null);
    assert_eq!(history_rows(&db, Some(&acme)).await, 2);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_history_flag_restores_a_lost_trigger(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    track(&u, "gizmo", "qty", true).await;
    track(&u, "gizmo", "price", true).await;
    sqlx::query("DROP TRIGGER _field_history ON crm.gizmo").execute(&db).await.unwrap();
    let g = u.create("root", "gizmo", json!({ "name": "G", "qty": 1 })).await;
    assert_eq!(history_rows(&db, Some(&g)).await, 0);

    // Повторная отметка уже отмеченного поля ставит триггер обратно.
    track(&u, "gizmo", "qty", true).await;
    assert!(history_trigger(&db, "gizmo").await);
    u.ok("root", "PATCH", &format!("records/gizmo/{g}"), Some(json!({ "qty": 2 }))).await;
    assert_eq!(history(&u, "gizmo", &g).await, ["changed qty: 1 -> 2"]);

    // Снимается триггер только вместе с последним флажком, и без триггера — без ошибки.
    track(&u, "gizmo", "qty", false).await;
    assert!(history_trigger(&db, "gizmo").await);
    sqlx::query("DROP TRIGGER _field_history ON crm.gizmo").execute(&db).await.unwrap();
    track(&u, "gizmo", "price", false).await;
    assert!(!history_trigger(&db, "gizmo").await);
    // Снятый флажок на снятом поле не трогает триггер другого.
    track(&u, "gizmo", "qty", true).await;
    track(&u, "gizmo", "price", false).await;
    assert!(history_trigger(&db, "gizmo").await);
}

// ---------------------------------------------------------------------------
// Глобальный поиск (docs/global-search.md)
// ---------------------------------------------------------------------------

/// Отмечает поле для поиска или снимает отметку; возвращает описание объекта.
async fn searchable(u: &Users, object: &str, field: &str, on: bool) -> Value {
    u.ok("root", "PATCH", &format!("objects/{object}/fields/{field}"), Some(json!({ "searchable": on }))).await
}

/// Стоит ли на колонке объекта индекс поиска (GIN, `gin_trgm_ops`).
async fn search_index(db: &PgPool, object: &str, column: &str) -> bool {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_indexes
                         WHERE schemaname = 'crm' AND tablename = $1
                           AND indexdef LIKE '%USING gin (' || $2 || ' %gin_trgm_ops)')",
    )
    .bind(object)
    .bind(column)
    .fetch_one(db)
    .await
    .unwrap()
}

/// Отмеченные для поиска поля объекта по описанию, кроме Name.
fn searchable_fields(described: &Value) -> Vec<String> {
    described["fields"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|f| f["searchable"] == true && f["name"] != "name")
        .map(|f| f["name"].as_str().unwrap().to_string())
        .collect()
}

/// Ответ поиска; `params` — строка запроса после `search?`.
async fn search(u: &Users, who: &str, params: &str) -> Value {
    u.ok(who, "GET", &format!("search?{params}"), None).await
}

/// Найденное текстом: `account (2): Acme, Acme West` по группе на строку.
async fn found(u: &Users, who: &str, query: &str) -> Vec<String> {
    let answer = search(u, who, &format!("q={}", percent_encode(query))).await;
    assert_eq!(answer["q"], query);
    groups_text(&answer)
}

fn groups_text(answer: &Value) -> Vec<String> {
    answer["groups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| {
            let names: Vec<&str> = g["records"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap()).collect();
            format!("{} ({}): {}", g["object"].as_str().unwrap(), g["total"], names.join(", "))
        })
        .collect()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn search_flag_is_chosen_per_field(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    // Name ищется всегда, и у нового объекта у него сразу есть индекс.
    let described = u.ok("root", "GET", "objects/gizmo", None).await;
    assert_eq!(field(&described, "name")["searchable"], true);
    assert!(searchable_fields(&described).is_empty(), "{described}");
    assert!(search_index(&db, "gizmo", "name").await);
    assert!(!search_index(&db, "gizmo", "code").await);

    let described = searchable(&u, "gizmo", "code", true).await;
    assert_eq!(searchable_fields(&described), ["code"]);
    assert!(search_index(&db, "gizmo", "code").await);
    // Повтор ничего не меняет.
    searchable(&u, "gizmo", "code", true).await;
    let body = || Some(json!({ "searchable": true }));
    u.refused("dana", "PATCH", "objects/gizmo/fields/code", body(), "forbidden").await;

    // Только текст, который вводят; Name снять нельзя, отметить — можно, это ничего не меняет.
    for name in ["qty", "price", "active", "made", "kind", "tags", "account_id", "id", "created_date", "is_deleted"] {
        let path = format!("objects/gizmo/fields/{name}");
        assert_eq!(u.refused("root", "PATCH", &path, body(), "not_searchable").await, "searchable", "{name}");
        // Отказ и при false: у такого поля флажок не бывает ни включён, ни выключен.
        let off = Some(json!({ "searchable": false }));
        assert_eq!(u.refused("root", "PATCH", &path, off, "not_searchable").await, "searchable", "{name}");
    }
    let message = refusal(&u, "root", "PATCH", "objects/gizmo/fields/qty", body(), "not_searchable").await;
    assert_eq!(message, "field \"Quantity\" cannot be searched: only text and text area fields can");
    let off = Some(json!({ "searchable": false }));
    let message = refusal(&u, "root", "PATCH", "objects/gizmo/fields/name", off, "not_searchable").await;
    assert_eq!(message, "field \"Name\" is always searched");
    assert_eq!(field(&searchable(&u, "gizmo", "name", true).await, "name")["searchable"], true);
    assert!(search_index(&db, "gizmo", "name").await);
    let described = u.ok("root", "GET", "objects/gizmo", None).await;
    assert_eq!(searchable_fields(&described), ["code"]);

    // Стандартные поля — можно, и вместе с подписью; textarea — тоже.
    let changes = json!({ "label": "Fax Number", "searchable": true });
    let described = u.ok("root", "PATCH", "objects/account/fields/fax", Some(changes)).await;
    assert_eq!((&field(&described, "fax")["label"], &field(&described, "fax")["searchable"]),
               (&json!("Fax Number"), &json!(true)));
    assert!(search_index(&db, "account", "fax").await);
    u.ok("root", "POST", "objects/gizmo/fields", Some(json!({ "name": "notes", "type": "textarea", "label": "Notes" }))).await;
    assert_eq!(searchable_fields(&searchable(&u, "gizmo", "notes", true).await), ["code", "notes"]);
    assert!(search_index(&db, "gizmo", "notes").await);

    // Снятый флажок снимает индекс.
    let described = searchable(&u, "gizmo", "code", false).await;
    assert_eq!(searchable_fields(&described), ["notes"]);
    assert!(!search_index(&db, "gizmo", "code").await);
    // Удалённое поле уносит индекс.
    u.ok("root", "DELETE", "objects/gizmo/fields/notes", None).await;
    assert!(!search_index(&db, "gizmo", "notes").await);
    assert!(search_index(&db, "gizmo", "name").await);

    // Повторная отметка ставит пропавший индекс обратно.
    searchable(&u, "gizmo", "code", true).await;
    let index: String = sqlx::query_scalar(
        "SELECT indexname::text FROM pg_indexes WHERE tablename = 'gizmo' AND indexdef LIKE '%(code gin_trgm_ops)'",
    )
    .fetch_one(&db)
    .await
    .unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!("DROP INDEX crm.{index}"))).execute(&db).await.unwrap();
    assert!(!search_index(&db, "gizmo", "code").await);
    searchable(&u, "gizmo", "code", true).await;
    assert!(search_index(&db, "gizmo", "code").await);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn search_defaults_of_standard_objects(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    for (object, fields) in [
        ("account", vec!["account_number", "phone", "website"]),
        ("contact", vec!["email", "phone", "mobile_phone"]),
        ("lead", vec!["company", "email", "phone", "mobile_phone"]),
        ("product", vec!["product_code"]),
        ("app_user", vec!["username", "email"]),
        ("opportunity", vec![]),
        ("role", vec![]),
    ] {
        let described = u.ok("root", "GET", &format!("objects/{object}"), None).await;
        assert_eq!(searchable_fields(&described), fields, "{object}");
        for column in fields.iter().chain(&["name"]) {
            assert!(search_index(&db, object, column).await, "{object}.{column}");
        }
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn global_search_finds_every_word(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    searchable(&u, "account", "description", true).await;
    let long = format!("Notes about zephyr {}", "x".repeat(300));
    u.create("root", "account", json!({ "name": "Zephyr Labs", "phone": "555-0100" })).await;
    u.create("root", "account", json!({ "name": "Old Zephyr" })).await;
    let bluebird = u.create("root", "account", json!({ "name": "Bluebird", "website": "zephyr.example" })).await;
    u.create("root", "account", json!({ "name": "Kite", "description": long })).await;
    // Неотмеченное поле не ищется.
    u.create("root", "account", json!({ "name": "Crow", "billing_city": "Zephyrville" })).await;
    u.create("root", "contact", json!({ "first_name": "Ann", "last_name": "Zephyr" })).await;

    // Подстрока без учёта регистра; группы — в порядке навигации. Внутри объекта:
    // Name начинается с запроса, Name содержит, остальные — новые сверху.
    assert_eq!(
        found(&u, "root", "ZEPHYR").await,
        ["account (4): Zephyr Labs, Old Zephyr, Kite, Bluebird", "contact (1): Ann Zephyr"]
    );
    u.ok("root", "PATCH", &format!("records/account/{bluebird}"), Some(json!({ "phone": "1" }))).await;
    assert_eq!(found(&u, "root", "zephyr").await[0], "account (4): Zephyr Labs, Old Zephyr, Bluebird, Kite");

    // match: null — все слова в Name; иначе первое отмеченное поле, где нашлось
    // слово, которого нет в Name; textarea — до 200 символов.
    let answer = search(&u, "root", "q=zephyr").await;
    let records = answer["groups"][0]["records"].as_array().unwrap();
    assert_eq!(records[0]["match"], Value::Null);
    assert_eq!(records[1]["match"], Value::Null);
    assert_eq!(records[2]["match"], json!({ "field": "website", "label": "Website", "value": "zephyr.example" }));
    let chars: String = long.chars().take(200).collect();
    assert_eq!(records[3]["match"], json!({ "field": "description", "label": "Description", "value": chars }));
    assert_eq!(answer["groups"][0]["label"], "Account");
    assert!(records[0]["id"].as_str().unwrap().starts_with("001"), "{answer}");

    // Каждое слово — хотя бы в одном поле, слова — в разных полях.
    let answer = search(&u, "root", "q=zephyr+0100").await;
    assert_eq!(groups_text(&answer), ["account (1): Zephyr Labs"]);
    assert_eq!(answer["groups"][0]["records"][0]["match"],
               json!({ "field": "phone", "label": "Phone", "value": "555-0100" }));
    assert_eq!(found(&u, "root", "labs  555").await, ["account (1): Zephyr Labs"]);
    // Слово, найденное и в Name, не делает поле найденным: Account Number стоит раньше Website.
    let body = json!({ "name": "Vega", "account_number": "VEGA-7", "website": "orbit.example" });
    u.create("root", "account", body).await;
    let answer = search(&u, "root", "q=vega+orbit").await;
    assert_eq!(answer["groups"][0]["records"][0]["match"],
               json!({ "field": "website", "label": "Website", "value": "orbit.example" }));
    assert_eq!(search(&u, "root", "q=vega").await["groups"][0]["records"][0]["match"], Value::Null);
    assert!(found(&u, "root", "zephyr nowhere").await.is_empty());
    // Больше 10 слов — лишние отбрасываются.
    assert_eq!(found(&u, "root", &format!("labs{} nowhere", " zephyr".repeat(9))).await, ["account (1): Zephyr Labs"]);

    // Знаки %, _ и \ запроса — буквально.
    for name in ["100% Pure_Co", "1000 Pure Co", "A\\B Corp", "AB Corp"] {
        u.create("root", "account", json!({ "name": name })).await;
    }
    assert_eq!(found(&u, "root", "0%").await, ["account (1): 100% Pure_Co"]);
    assert_eq!(found(&u, "root", "e_c").await, ["account (1): 100% Pure_Co"]);
    assert_eq!(found(&u, "root", "a\\b").await, ["account (1): A\\B Corp"]);

    // Корзина не ищется.
    let old = search(&u, "root", "q=old+zeph").await;
    let old = old["groups"][0]["records"][0]["id"].as_str().unwrap().to_string();
    u.ok("root", "DELETE", &format!("records/account/{old}"), None).await;
    assert!(found(&u, "root", "old zeph").await.is_empty());

    // Короткий запрос — пустой ответ, не ошибка.
    for q in ["", "z", "%20z%20", "%20"] {
        let answer = u.ok("root", "GET", &format!("search?q={q}"), None).await;
        assert_eq!(answer["groups"], json!([]), "{q}");
    }
    assert_eq!(u.ok("root", "GET", "search", None).await, json!({ "q": "", "groups": [] }));
    assert_eq!(found(&u, "root", "z y").await.len(), 2, "two letters in two words are enough");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn global_search_cuts_long_text_and_query(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    u.ok("root", "POST", "objects/gizmo/fields", Some(json!({ "name": "blurb", "type": "text", "label": "Blurb", "length": 255 }))).await;
    searchable(&u, "gizmo", "blurb", true).await;
    // Значение text обрезается до 200 символов (по символам, не по байтам).
    let value = format!("щука {}", "ж".repeat(250));
    u.create("root", "gizmo", json!({ "name": "Pike", "blurb": value })).await;
    let answer = search(&u, "root", "q=%D1%89%D1%83%D0%BA%D0%B0").await;
    let expected: String = value.chars().take(200).collect();
    assert_eq!(answer["groups"][0]["records"][0]["match"], json!({ "field": "blurb", "label": "Blurb", "value": expected }));

    // Запрос обрезается до 200 символов (по символам, не по байтам): слова за пределом
    // отбрасываются, а слово на границе укорачивается.
    let cut = format!("pike{}nowhere", " ".repeat(200));
    assert_eq!(found(&u, "root", &cut).await, ["gizmo (1): Pike"]);
    let cyrillic = format!("pike {}", "щ".repeat(150));
    assert!(found(&u, "root", &cyrillic).await.is_empty(), "150 letters of a word nobody has");
    let edge = format!("щука {} nowhere", "ж".repeat(194));
    assert_eq!(found(&u, "root", &edge).await, ["gizmo (1): Pike"], "the tail past 200 characters is dropped");
    let edge = format!("щука {} nowhere", "ж".repeat(193));
    assert!(found(&u, "root", &edge).await.is_empty(), "a word inside 200 characters still counts");

    // Короткий запрос с object: объект проверяется всё равно.
    u.refused("root", "GET", "search?q=a&object=nope", None, "not_found").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn global_search_checks_object_of_short_query(db: PgPool) {
    let u = Users::new(&db, &["root", "eve"]).await;
    gizmo(&u).await;
    u.refused("root", "GET", "search?q=&object=nope", None, "not_found").await;
    u.refused("eve", "GET", "search?q=z&object=gizmo", None, "forbidden").await;
    assert_eq!(u.ok("root", "GET", "search?q=z&object=gizmo", None).await["groups"], json!([]));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn global_search_marks_fields_named_like_sql_keywords(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    for name in ["select", "order"] {
        u.ok("root", "POST", "objects/gizmo/fields", Some(json!({ "name": name, "type": "text", "label": name }))).await;
        searchable(&u, "gizmo", name, true).await;
        assert!(search_index(&db, "gizmo", &format!("\"{name}\"")).await, "{name}");
    }
    u.create("root", "gizmo", json!({ "name": "Kw", "select": "needle-one", "order": "haystack-two" })).await;
    let answer = search(&u, "root", "q=needle").await;
    assert_eq!(answer["groups"][0]["records"][0]["match"],
               json!({ "field": "select", "label": "select", "value": "needle-one" }));
    let answer = search(&u, "root", "q=haystack").await;
    assert_eq!(answer["groups"][0]["records"][0]["match"],
               json!({ "field": "order", "label": "order", "value": "haystack-two" }));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn global_search_pages_one_object(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    for name in ["Nimbus 1", "Nimbus 2", "Nimbus 3", "Nimbus 4"] {
        u.create("root", "account", json!({ "name": name })).await;
    }
    u.create("root", "lead", json!({ "last_name": "Nimbus", "company": "Nimbus Inc" })).await;

    // limit — записей на объект, total — всё найденное.
    let answer = search(&u, "root", "q=nimbus&limit=2").await;
    assert_eq!(groups_text(&answer), ["account (4): Nimbus 4, Nimbus 3", "lead (1): Nimbus"]);
    assert_eq!(groups_text(&search(&u, "root", "q=nimbus").await)[0], "account (4): Nimbus 4, Nimbus 3, Nimbus 2, Nimbus 1");

    // Один объект — страницами.
    let answer = search(&u, "root", "q=nimbus&object=account&offset=1&limit=2").await;
    assert_eq!(groups_text(&answer), ["account (4): Nimbus 3, Nimbus 2"]);
    let answer = search(&u, "root", "q=nimbus&object=account&offset=4").await;
    assert_eq!(groups_text(&answer), ["account (4): "]);
    assert!(search(&u, "root", "q=nimbus&object=contact").await["groups"].as_array().unwrap().is_empty());

    for params in ["q=nimbus&limit=0", "q=nimbus&limit=51", "q=nimbus&offset=-1"] {
        u.refused("root", "GET", &format!("search?{params}"), None, "invalid_parameter").await;
    }
    assert_eq!(search(&u, "root", "q=nimbus&limit=50").await["groups"][0]["total"], 4);
    u.refused("root", "GET", "search?q=nimbus&object=nope", None, "not_found").await;

    // Name с автонумерацией ищется так же.
    let body = json!({ "name": "invoice", "label": "Invoice", "name_format": "INV-{0000}" });
    u.ok("root", "POST", "objects", Some(body)).await;
    u.create("root", "invoice", json!({})).await;
    assert_eq!(found(&u, "root", "inv-00").await, ["invoice (1): INV-0001"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn global_search_follows_access(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.create("dana", "account", json!({ "name": "Quasar One" })).await;
    u.create("eve", "account", json!({ "name": "Quasar Two" })).await;
    u.create("root", "lead", json!({ "last_name": "Quasar", "company": "Quasar Co" })).await;
    gizmo(&u).await;
    u.create("root", "gizmo", json!({ "name": "Quasar Gizmo" })).await;
    assert_eq!(
        found(&u, "root", "quasar").await,
        ["account (2): Quasar Two, Quasar One", "gizmo (1): Quasar Gizmo", "lead (1): Quasar"]
    );

    // Объект без права Read пропускается молча, а спрошенный прямо — отказ.
    assert_eq!(found(&u, "eve", "quasar").await, ["account (2): Quasar Two, Quasar One", "lead (1): Quasar"]);
    u.refused("eve", "GET", "search?q=quasar&object=gizmo", None, "forbidden").await;
    u.give_role("eve", "Reader", json!({ "account": { "read": true } })).await;
    assert_eq!(found(&u, "eve", "quasar").await, ["account (2): Quasar Two, Quasar One"]);
    u.refused("eve", "GET", "search?q=quasar&object=lead", None, "forbidden").await;

    // Чужие записи закрытого объекта не находятся.
    u.share("account", "private").await;
    assert_eq!(found(&u, "eve", "quasar").await, ["account (1): Quasar Two"]);
    assert_eq!(found(&u, "dana", "quasar").await, ["account (1): Quasar One", "lead (1): Quasar"]);
    let answer = search(&u, "eve", "q=quasar&object=account").await;
    assert_eq!(groups_text(&answer), ["account (1): Quasar Two"]);
}

// ---------------------------------------------------------------------------
// Иерархия руководителей (docs/role-hierarchy.md)
// ---------------------------------------------------------------------------

/// Администратор назначает пользователю руководителя (`None` — снимает).
async fn set_manager(u: &Users, who: &str, manager: Option<&str>) -> (StatusCode, Value) {
    let body = json!({ "manager_id": manager.map(|m| u.ids[m].clone()) });
    u.call("root", "PATCH", &format!("records/app_user/{}", u.ids[who]), Some(body)).await
}

/// Названия записей в списке пользователя по алфавиту.
async fn listed_sorted(u: &Users, who: &str, object: &str) -> Vec<String> {
    let mut names = u.listed(who, object).await;
    names.sort();
    names
}

/// Отказ из-за цикла руководителей: 400, код `manager_cycle`, поле `manager_id`.
fn assert_manager_cycle((status, answer): (StatusCode, Value)) {
    assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
    assert_eq!(error_code(&answer), "manager_cycle", "{answer}");
    assert_eq!(answer["error"]["field"], "manager_id", "{answer}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn managers_reach_records_of_their_subordinates(db: PgPool) {
    let u = Users::new(&db, &["root", "boss", "lead", "dana", "eve"]).await;
    // boss ← lead ← dana, eve: eve — коллега dana того же уровня.
    for (who, manager) in [("lead", "boss"), ("dana", "lead"), ("eve", "lead")] {
        let (status, answer) = set_manager(&u, who, Some(manager)).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["manager_id"], u.ids[manager].as_str());
    }
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    let lead_ltd = u.create("lead", "account", json!({ "name": "Lead Ltd" })).await;
    u.create("eve", "account", json!({ "name": "Eve Co" })).await;

    // Руководитель и руководитель руководителя видят записи подчинённых; коллега и
    // подчинённый (запись руководителя) — нет.
    assert_eq!(listed_sorted(&u, "boss", "account").await, ["Acme", "Eve Co", "Lead Ltd"]);
    assert_eq!(listed_sorted(&u, "lead", "account").await, ["Acme", "Eve Co", "Lead Ltd"]);
    assert_eq!(listed_sorted(&u, "dana", "account").await, ["Acme"]);
    assert_eq!(listed_sorted(&u, "eve", "account").await, ["Eve Co"]);
    for who in ["boss", "lead"] {
        let record = u.ok(who, "GET", &acme_path, None).await;
        assert_eq!(record["_access"], json!({ "read": true, "edit": true, "delete": true, "share": true }), "{who}");
    }
    u.refused("eve", "GET", &acme_path, None, "not_found").await;
    u.refused("dana", "GET", &format!("records/account/{lead_ltd}"), None, "not_found").await;
    let names = u.ok("boss", "POST", "names", Some(json!({ "ids": [acme] }))).await;
    assert_eq!(names["names"][&acme]["name"], "Acme");

    // Глобальный поиск и история полей — по тем же правилам.
    assert_eq!(found(&u, "boss", "acme").await, ["account (1): Acme"]);
    assert!(found(&u, "eve", "acme").await.is_empty());
    track(&u, "account", "phone", true).await;
    u.ok("dana", "PATCH", &acme_path, Some(json!({ "phone": "1" }))).await;
    let history = u.ok("boss", "GET", &format!("{acme_path}/history"), None).await;
    assert_eq!(history["rows"][0]["event"], "changed", "{history}");
    u.refused("eve", "GET", &format!("{acme_path}/history"), None, "not_found").await;

    // Ссылка на запись подчинённого проходит проверку при сохранении.
    let contact = || Some(json!({ "last_name": "Lee", "account_id": acme }));
    u.ok("lead", "POST", "records/contact", contact()).await;
    u.refused("eve", "POST", "records/contact", contact(), "invalid_reference").await;

    // Руководитель меняет и удаляет запись подчинённого; удалённая подчинённым — в его корзине.
    u.ok("lead", "PATCH", &acme_path, Some(json!({ "phone": "2" }))).await;
    u.ok("dana", "DELETE", &acme_path, None).await;
    assert_eq!(binned(&u, "boss", "?object=account").await, ["Acme"]);
    assert!(binned(&u, "eve", "?object=account").await.is_empty());
    u.ok("boss", "POST", &format!("{acme_path}/undelete"), None).await;
    u.ok("lead", "DELETE", &acme_path, None).await;
    u.ok("lead", "POST", &format!("{acme_path}/undelete"), None).await;

    // Дочерние записи master-detail следуют за главной.
    let product = u.create("root", "product", json!({ "name": "Gadget" })).await;
    let book = u.create("root", "pricebook", json!({ "name": "Retail" })).await;
    let entry = u
        .create("root", "pricebook_entry", json!({ "pricebook_id": book, "product_id": product, "unit_price": 10 }))
        .await;
    let deal = u
        .create("dana", "opportunity", json!({ "name": "Deal", "stage": "Prospecting", "close_date": "2027-01-01" }))
        .await;
    let line = json!({ "opportunity_id": deal, "pricebook_entry_id": entry, "quantity": 1 });
    let line = u.create("dana", "opportunity_product", line).await;
    let line_path = format!("records/opportunity_product/{line}");
    u.share("opportunity", "private").await;
    assert_eq!(u.listed("lead", "opportunity_product").await.len(), 1);
    u.ok("lead", "PATCH", &line_path, Some(json!({ "quantity": 2 }))).await;
    assert!(u.listed("eve", "opportunity_product").await.is_empty());
    u.refused("eve", "GET", &line_path, None, "not_found").await;

    // Пользователь в корзине остаётся звеном цепочки.
    let lead_user = format!("records/app_user/{}", u.ids["lead"]);
    u.ok("root", "DELETE", &lead_user, None).await;
    assert_eq!(listed_sorted(&u, "boss", "account").await, ["Acme", "Eve Co", "Lead Ltd"]);
    u.ok("root", "POST", &format!("{lead_user}/undelete"), None).await;

    // Снятый руководитель теряет доступ сразу, и его руководитель — тоже.
    let (status, answer) = set_manager(&u, "dana", None).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(listed_sorted(&u, "lead", "account").await, ["Eve Co", "Lead Ltd"]);
    assert_eq!(listed_sorted(&u, "boss", "account").await, ["Eve Co", "Lead Ltd"]);
    u.refused("lead", "GET", &acme_path, None, "not_found").await;
    assert!(u.listed("lead", "opportunity_product").await.is_empty());
}

/// Связи записей подчинённых: колонка связанной записи, импорт и дочерние записи master-detail.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn managers_reach_related_records_of_their_subordinates(db: PgPool) {
    let u = Users::new(&db, &["root", "lead", "dana", "eve"]).await;
    for (who, manager) in [("dana", "lead"), ("eve", "lead")] {
        assert_eq!(set_manager(&u, who, Some(manager)).await.0, StatusCode::OK);
    }
    u.share("account", "private").await;
    u.share("opportunity", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    u.create("root", "contact", json!({ "last_name": "Lee", "account_id": acme })).await;

    // Колонка связанной записи: руководителю значение видно, коллеге — пусто.
    let list = "records/contact?include=account_id.name";
    let body = u.ok("lead", "GET", list, None).await;
    assert_eq!(body["records"][0]["account_id.name"], "Acme", "{body}");
    let body = u.ok("eve", "GET", list, None).await;
    assert_eq!(body["records"][0]["account_id.name"], Value::Null, "{body}");

    // Импорт не администратором: ссылка на запись подчинённого.
    let rows = || json!([{ "last_name": "Kim", "account_id": acme }]);
    let results = import(&u, "lead", "contact", "insert", rows()).await;
    assert_eq!(results[0]["action"], "created", "{:?}", results[0]);
    let results = import(&u, "eve", "contact", "insert", rows()).await;
    assert_eq!(row_error(&results[0]), ("invalid_reference", "account_id"));

    // Дочерняя запись под главной записью подчинённого: проверка ссылки с правом Edit.
    let product = u.create("root", "product", json!({ "name": "Gadget" })).await;
    let book = u.create("root", "pricebook", json!({ "name": "Retail" })).await;
    let entry = u
        .create("root", "pricebook_entry", json!({ "pricebook_id": book, "product_id": product, "unit_price": 10 }))
        .await;
    let deal = u
        .create("dana", "opportunity", json!({ "name": "Deal", "stage": "Prospecting", "close_date": "2027-01-01" }))
        .await;
    let line = || Some(json!({ "opportunity_id": deal, "pricebook_entry_id": entry, "quantity": 1 }));
    u.ok("lead", "POST", "records/opportunity_product", line()).await;
    let (status, answer) = u.call("eve", "POST", "records/opportunity_product", line()).await;
    assert!(status.is_client_error(), "{status} {answer}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn managers_change_subordinates_records_as_their_role_allows(db: PgPool) {
    let u = Users::new(&db, &["root", "lead", "dana", "eve"]).await;
    for (who, manager) in [("dana", "lead"), ("eve", "lead")] {
        assert_eq!(set_manager(&u, who, Some(manager)).await.0, StatusCode::OK);
    }
    u.share("account", "read").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    let lead_ltd = format!("records/account/{}", u.create("lead", "account", json!({ "name": "Lead Ltd" })).await);
    let phone = || Some(json!({ "phone": "1" }));

    // Все видят все записи; меняют и удаляют владелец и его руководители.
    assert_eq!(
        u.ok("eve", "GET", &acme_path, None).await["_access"],
        json!({ "read": true, "edit": false, "delete": false, "share": false })
    );
    u.refused("eve", "PATCH", &acme_path, phone(), "forbidden").await;
    u.refused("eve", "DELETE", &acme_path, None, "forbidden").await;
    u.refused("dana", "PATCH", &lead_ltd, phone(), "forbidden").await;
    assert_eq!(
        u.ok("lead", "GET", &acme_path, None).await["_access"],
        json!({ "read": true, "edit": true, "delete": true, "share": true })
    );
    u.ok("lead", "PATCH", &acme_path, phone()).await;
    u.ok("lead", "DELETE", &acme_path, None).await;
    u.ok("lead", "POST", &format!("{acme_path}/undelete"), None).await;

    // Права роли решают по-прежнему: без Edit руководитель запись подчинённого не меняет.
    u.give_role("lead", "Reader", json!({ "account": { "read": true } })).await;
    assert_eq!(
        u.ok("lead", "GET", &acme_path, None).await["_access"],
        json!({ "read": true, "edit": false, "delete": false, "share": true })
    );
    u.refused("lead", "PATCH", &acme_path, phone(), "forbidden").await;
    u.refused("lead", "DELETE", &acme_path, None, "forbidden").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn manager_cycles_are_refused(db: PgPool) {
    let u = Users::new(&db, &["root", "ann", "bob", "cy", "dana"]).await;

    // Сам себе, A → B → A, цепочка из трёх с замыканием.
    assert_manager_cycle(set_manager(&u, "ann", Some("ann")).await);
    assert_eq!(set_manager(&u, "ann", Some("bob")).await.0, StatusCode::OK);
    assert_manager_cycle(set_manager(&u, "bob", Some("ann")).await);
    assert_eq!(set_manager(&u, "bob", Some("cy")).await.0, StatusCode::OK);
    let (status, answer) = set_manager(&u, "cy", Some("ann")).await;
    assert!(answer["error"]["message"].as_str().unwrap().contains("subordinates"), "{answer}");
    assert_manager_cycle((status, answer));
    // Без цикла — можно; тот же руководитель ещё раз — не изменение.
    assert_eq!(set_manager(&u, "cy", Some("dana")).await.0, StatusCode::OK);
    assert_eq!(set_manager(&u, "ann", Some("bob")).await.0, StatusCode::OK);
    let body = json!({ "name": "Fay", "username": "fay", "manager_id": u.ids["ann"] });
    assert_eq!(u.ok("root", "POST", "records/app_user", Some(body)).await["manager_id"], u.ids["ann"].as_str());

    // Руководителя назначает администратор: себе и другим пользователь его не меняет.
    for who in ["dana", "ann"] {
        let path = format!("records/app_user/{}", u.ids[who]);
        u.refused("dana", "PATCH", &path, Some(json!({ "manager_id": u.ids["cy"] })), "forbidden").await;
    }
    let dana = u.ok("root", "GET", &format!("records/app_user/{}", u.ids["dana"]), None).await;
    assert_eq!(dana["manager_id"], Value::Null);

    // Импорт: цикл — ошибка строки, остальные строки проходят.
    let results = import(&u, "root", "app_user", "upsert", json!([
        { "id": u.ids["dana"], "manager_id": "ann" },
        { "id": u.ids["bob"], "manager_id": "root" },
    ])).await;
    assert_eq!(row_error(&results[0]), ("manager_cycle", "manager_id"));
    assert_eq!(results[1]["action"], "updated", "{:?}", results[1]);

    // Встречные правки двух транзакций: вторая ждёт первую и видит цикл.
    let assign = |who: &str, manager: &str| {
        let (db, who, manager) = (db.clone(), u.ids[who].clone(), u.ids[manager].clone());
        async move {
            let mut tx = db.begin().await.unwrap();
            sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)")
                .execute(&mut *tx)
                .await
                .unwrap();
            let updated = sqlx::query("UPDATE crm.app_user SET manager_id = $2 WHERE id = $1")
                .bind(who)
                .bind(manager)
                .execute(&mut *tx)
                .await;
            (tx, updated)
        }
    };
    // dana и root ничем не связаны (bob → root, cy → dana).
    let (first, updated) = assign("dana", "root").await;
    updated.unwrap();
    let second = tokio::spawn({
        let assign = assign("root", "dana");
        async move {
            let (tx, updated) = assign.await;
            match updated {
                Ok(_) => tx.commit().await,
                Err(e) => Err(e),
            }
        }
    });
    // Ждём, пока вторая встанет на блокировку (или, без неё, пройдёт насквозь).
    // pg_locks — на весь сервер: свою базу отбираем явно.
    let mut polls = 0;
    while !second.is_finished() {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
                             WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted)",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        if waiting {
            break;
        }
        polls += 1;
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        assert!(polls < 2_000, "the second change neither waits nor finishes");
    }
    first.commit().await.unwrap();
    let error = second.await.unwrap().expect_err("the second change closes a cycle");
    let error = mycrm_server::error::ApiError::from(error);
    assert_eq!((error.code.as_ref(), error.field.as_deref()), ("manager_cycle", Some("manager_id")));
}

// ---------------------------------------------------------------------------
// Свой ключ записи — External ID (MC-12, docs/import-by-key.md)
// ---------------------------------------------------------------------------

async fn external_id(u: &Users, object: &str, field: &str, on: bool) -> Value {
    u.ok("root", "PATCH", &format!("objects/{object}/fields/{field}"), Some(json!({ "external_id": on }))).await
}

/// Определение уникального индекса ключа на колонке объекта, если он есть.
async fn key_index(db: &PgPool, object: &str, column: &str) -> Option<String> {
    sqlx::query_scalar(
        "SELECT pg_get_indexdef(i.indexrelid)
           FROM pg_index i
           JOIN pg_class ic ON ic.oid = i.indexrelid
          WHERE i.indrelid = ('crm.' || $1)::regclass AND i.indisunique
            AND ic.oid = crm.external_id_index(('crm.' || $1)::regclass, $2)",
    )
    .bind(object)
    .bind(column)
    .fetch_optional(db)
    .await
    .unwrap()
}

/// Поля-ключи объекта по описанию.
fn external_ids(described: &Value) -> Vec<String> {
    described["fields"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|f| f["external_id"] == true)
        .map(|f| f["name"].as_str().unwrap().to_string())
        .collect()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn external_id_flag_is_chosen_per_field(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    let described = u.ok("root", "GET", "objects/gizmo", None).await;
    assert!(described["fields"].as_array().unwrap().iter().all(|f| f["external_id"] == false), "{described}");

    // Текст — без учёта регистра и пробелов по краям; целое — как есть.
    let described = external_id(&u, "gizmo", "code", true).await;
    assert_eq!(external_ids(&described), ["code"]);
    assert!(key_index(&db, "gizmo", "code").await.unwrap().contains("(lower(btrim(code)))"));
    let described = external_id(&u, "gizmo", "qty", true).await;
    assert_eq!(external_ids(&described), ["qty", "code"]);
    assert!(key_index(&db, "gizmo", "qty").await.unwrap().ends_with("(qty)"));
    // Повтор ничего не меняет.
    external_id(&u, "gizmo", "code", true).await;
    let body = |on: bool| Some(json!({ "external_id": on }));
    u.refused("dana", "PATCH", "objects/gizmo/fields/code", body(true), "forbidden").await;

    // Не текст и не целое, Name, системные — ни включить, ни выключить.
    for name in ["price", "active", "made", "seen", "kind", "tags", "account_id", "name", "id", "created_date"] {
        let path = format!("objects/gizmo/fields/{name}");
        for on in [true, false] {
            assert_eq!(u.refused("root", "PATCH", &path, body(on), "not_external_id").await, "external_id", "{name}");
        }
    }
    let message = refusal(&u, "root", "PATCH", "objects/gizmo/fields/price", body(true), "not_external_id").await;
    assert_eq!(message, "field \"Price\" cannot be an external ID: only text and integer fields can");
    let message = refusal(&u, "root", "PATCH", "objects/gizmo/fields/name", body(true), "not_external_id").await;
    assert_eq!(message, "field \"Name\" cannot be an external ID: it is a system field");
    // Сводное поле (целое, только для чтения) — тоже нет.
    u.ok("root", "POST", "objects", Some(json!({ "name": "part", "label": "Part" }))).await;
    let detail = json!({ "name": "gizmo_id", "type": "masterdetail", "label": "Gizmo", "references": "gizmo" });
    u.ok("root", "POST", "objects/part/fields", Some(detail)).await;
    let rollup = json!({ "name": "parts", "type": "rollup", "label": "Parts",
                         "rollup": { "object": "part", "function": "count", "relationship": "gizmo_id" } });
    u.ok("root", "POST", "objects/gizmo/fields", Some(rollup)).await;
    let message = refusal(&u, "root", "PATCH", "objects/gizmo/fields/parts", body(true), "not_external_id").await;
    assert_eq!(message, "field \"Parts\" cannot be an external ID: its value is set by the system");

    // Стандартное поле — можно, вместе с подписью.
    let changes = json!({ "label": "E-mail", "external_id": true });
    let described = u.ok("root", "PATCH", "objects/contact/fields/email", Some(changes)).await;
    assert_eq!((&field(&described, "email")["label"], &field(&described, "email")["external_id"]),
               (&json!("E-mail"), &json!(true)));
    assert!(key_index(&db, "contact", "email").await.is_some());

    // Не больше трёх ключей на объект.
    u.ok("root", "POST", "objects/gizmo/fields", Some(json!({ "name": "sku", "type": "text", "label": "SKU" }))).await;
    u.ok("root", "POST", "objects/gizmo/fields", Some(json!({ "name": "ean", "type": "integer", "label": "EAN" }))).await;
    external_id(&u, "gizmo", "sku", true).await;
    let message = refusal(&u, "root", "PATCH", "objects/gizmo/fields/ean", body(true), "too_many_keys").await;
    assert_eq!(message, "an object can have at most 3 external IDs: switch it off for another field first");
    assert_eq!(u.refused("root", "PATCH", "objects/gizmo/fields/ean", body(true), "too_many_keys").await, "external_id");
    assert!(key_index(&db, "gizmo", "ean").await.is_none());
    // Отмеченное поле при пределе отмечается повторно без отказа; снятый флажок освобождает место.
    external_id(&u, "gizmo", "sku", true).await;
    let described = external_id(&u, "gizmo", "sku", false).await;
    assert_eq!(external_ids(&described), ["qty", "code"]);
    assert!(key_index(&db, "gizmo", "sku").await.is_none());
    // Выключение — без индекса уникальности нет.
    let s1 = u.create("root", "gizmo", json!({ "name": "S1", "sku": "x" })).await;
    u.create("root", "gizmo", json!({ "name": "S2", "sku": " X" })).await;
    external_id(&u, "gizmo", "sku", false).await;

    // Одинаковые ключи, считая корзину, не дают включить флажок.
    let message = refusal(&u, "root", "PATCH", "objects/gizmo/fields/sku", body(true), "duplicate_key").await;
    assert_eq!(message, "2 records share \"x\"; make the values unique first");
    let s2 = u.create("root", "gizmo", json!({ "name": "S3", "sku": "y" })).await;
    u.create("root", "gizmo", json!({ "name": "S4", "sku": "Y " })).await;
    u.ok("root", "DELETE", &format!("records/gizmo/{s2}"), None).await;
    let message = refusal(&u, "root", "PATCH", "objects/gizmo/fields/sku", body(true), "duplicate_key").await;
    assert_eq!(message, "2 records share \"x\"; make the values unique first");
    // Дубль "x" убран, остался "y": одна из двух записей в корзине, и она тоже считается.
    u.ok("root", "PATCH", &format!("records/gizmo/{s1}"), Some(json!({ "sku": "x1" }))).await;
    let message = refusal(&u, "root", "PATCH", "objects/gizmo/fields/sku", body(true), "duplicate_key").await;
    assert_eq!(message, "2 records share \"y\"; make the values unique first");
    assert_eq!(u.refused("root", "PATCH", "objects/gizmo/fields/sku", body(true), "duplicate_key").await, "external_id");
    let described = u.ok("root", "GET", "objects/gizmo", None).await;
    assert_eq!(external_ids(&described), ["qty", "code"]);
    assert!(key_index(&db, "gizmo", "sku").await.is_none());
    // Целые: те же значения.
    u.create("root", "gizmo", json!({ "name": "E1", "ean": 7 })).await;
    u.create("root", "gizmo", json!({ "name": "E2", "ean": 7 })).await;
    external_id(&u, "gizmo", "qty", false).await;
    let message = refusal(&u, "root", "PATCH", "objects/gizmo/fields/ean", body(true), "duplicate_key").await;
    assert_eq!(message, "2 records share \"7\"; make the values unique first");

    // Длина текста-ключа меняется, индекс остаётся; тип поля не меняется вовсе.
    let described = u.ok("root", "PATCH", "objects/gizmo/fields/code", Some(json!({ "length": 20 }))).await;
    assert_eq!((&field(&described, "code")["length"], &field(&described, "code")["external_id"]), (&json!(20), &json!(true)));
    assert!(key_index(&db, "gizmo", "code").await.is_some());
    u.refused("root", "PATCH", "objects/gizmo/fields/code", Some(json!({ "type": "decimal" })), "invalid_body").await;
    // И в обход сервера база не даст ключу другой тип.
    let retyped = sqlx::query("UPDATE crm.field SET type = 'textarea' WHERE object_rel = 'crm.gizmo'::regclass AND column_name = 'code'")
        .execute(&db)
        .await;
    assert!(retyped.unwrap_err().to_string().contains("field_external_id_check"));

    // Удалённое поле уносит индекс.
    let index_name: String =
        sqlx::query_scalar("SELECT crm.external_id_index('crm.gizmo', 'code')::regclass::text").fetch_one(&db).await.unwrap();
    u.ok("root", "DELETE", "objects/gizmo/fields/code", None).await;
    let left: bool = sqlx::query_scalar("SELECT to_regclass($1) IS NOT NULL")
        .bind(&index_name)
        .fetch_one(&db)
        .await
        .unwrap();
    assert!(!left, "{index_name}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn external_id_duplicates_are_refused_on_save(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    external_id(&u, "gizmo", "code", true).await;
    external_id(&u, "gizmo", "qty", true).await;
    let first = u.create("root", "gizmo", json!({ "name": "First", "code": "A-1", "qty": 1 })).await;
    let second = u.create("root", "gizmo", json!({ "name": "Second", "code": "B-1" })).await;

    let (status, answer) = u.call("root", "POST", "records/gizmo", Some(json!({ "name": "Dup", "code": " a-1 " }))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{answer}");
    assert_eq!(answer["error"], json!({ "code": "duplicate_value", "field": "code",
                                        "message": "another record already has this Code: \" a-1 \"" }));
    let path = format!("records/gizmo/{second}");
    let (status, answer) = u.call("root", "PATCH", &path, Some(json!({ "qty": 1 }))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{answer}");
    assert_eq!((error_code(&answer), &answer["error"]["field"]), ("duplicate_value", &json!("qty")));
    assert_eq!(answer["error"]["message"], "another record already has this Quantity: \"1\"");
    // Своё же значение — не дубль.
    u.ok("root", "PATCH", &format!("records/gizmo/{first}"), Some(json!({ "code": "a-1" }))).await;

    // Владелец ключа в корзине — ключ всё равно занят, и об этом сказано.
    u.ok("root", "DELETE", &format!("records/gizmo/{first}"), None).await;
    let (_, answer) = u.call("root", "PATCH", &path, Some(json!({ "code": "A-1" }))).await;
    assert_eq!(error_code(&answer), "duplicate_value");
    assert_eq!(answer["error"]["message"], "another record already has this Code: \"A-1\" (it is in the Recycle Bin)");
    // Возврат из корзины в дубль не упирается.
    u.ok("root", "POST", &format!("records/gizmo/{first}/undelete"), None).await;

    // Прочие нарушения уникальности — как раньше, и на объекте с ключом (свой text-ключ у app_user).
    u.ok("root", "POST", "objects/app_user/fields", Some(json!({ "name": "badge", "type": "text", "label": "Badge" }))).await;
    external_id(&u, "app_user", "badge", true).await;
    let (_, answer) = u.call("root", "POST", "records/app_user", Some(json!({ "name": "Root 3", "username": "root", "badge": "b-1" }))).await;
    assert_eq!(error_code(&answer), "duplicate_value");
    assert_eq!(answer["error"]["field"], Value::Null);
    external_id(&u, "app_user", "badge", false).await;
    let (_, answer) = u.call("root", "POST", "records/app_user", Some(json!({ "name": "Root 2", "username": "root" }))).await;
    assert_eq!(error_code(&answer), "duplicate_value");
    assert_eq!(answer["error"]["field"], Value::Null);

    // Из триггера: db.insert получает ту же ошибку.
    add_trigger(
        &u,
        "account",
        "Gizmo",
        "after insert",
        "try { db.insert('gizmo', { name: record.name, code: 'B-1' }); } catch (e) { fail(e.code + '|' + e.message); }",
    )
    .await;
    let (_, answer) = u.call("root", "POST", "records/account", Some(json!({ "name": "Acme" }))).await;
    assert_eq!(error_code(&answer), "trigger_rejected");
    assert_eq!(answer["error"]["message"], "duplicate_value|another record already has this Code: \"B-1\"");
}

/// Индекс ключа находят по зависимости от колонки, а не по имени: имя, чужое и не
/// совпадающее с номером колонки (как после pg_dump/restore), ничего не ломает.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn external_id_index_is_found_by_its_column_not_its_name(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    external_id(&u, "gizmo", "code", true).await;
    external_id(&u, "gizmo", "qty", true).await;
    // Имена индексов меняются местами: каждый называется как индекс другой колонки.
    let names: Vec<String> = sqlx::query_scalar(
        "SELECT ic.relname::text FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid
          WHERE i.indrelid = 'crm.gizmo'::regclass AND ic.relname LIKE '%\\_extid' ORDER BY ic.relname",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(names.len(), 2, "{names:?}");
    sqlx::query(sqlx::AssertSqlSafe(format!("ALTER INDEX crm.{} RENAME TO tmp_swap", names[0]))).execute(&db).await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!("ALTER INDEX crm.{} RENAME TO {}", names[1], names[0]))).execute(&db).await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!("ALTER INDEX crm.tmp_swap RENAME TO {}", names[1]))).execute(&db).await.unwrap();

    u.create("root", "gizmo", json!({ "name": "First", "code": "A-1", "qty": 1 })).await;
    let (status, answer) = u.call("root", "POST", "records/gizmo", Some(json!({ "name": "Dup", "code": "a-1", "qty": 2 }))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{answer}");
    assert_eq!(answer["error"]["field"], "code", "{answer}");
    let (_, answer) = u.call("root", "POST", "records/gizmo", Some(json!({ "name": "Dup", "code": "B-1", "qty": 1 }))).await;
    assert_eq!(answer["error"]["field"], "qty", "{answer}");

    // Выключение снимает индекс именно этой колонки; другой остаётся.
    external_id(&u, "gizmo", "code", false).await;
    assert!(key_index(&db, "gizmo", "code").await.is_none());
    assert!(key_index(&db, "gizmo", "qty").await.is_some());
    // Включение ставит индекс снова под свободным именем, даже если нужное занято (здесь — таблицей).
    let taken: String = sqlx::query_scalar("SELECT crm.external_id_index_name('crm.gizmo', 'code')").fetch_one(&db).await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!("CREATE TABLE crm.{taken} (id int)"))).execute(&db).await.unwrap();
    external_id(&u, "gizmo", "code", true).await;
    assert!(key_index(&db, "gizmo", "code").await.is_some());
    let (_, answer) = u.call("root", "POST", "records/gizmo", Some(json!({ "name": "Dup", "code": " A-1 " }))).await;
    assert_eq!(answer["error"]["field"], "code", "{answer}");
}

async fn import_by_key(u: &Users, who: &str, object: &str, key: &str, rows: Value) -> Vec<Value> {
    let body = json!({ "mode": "upsert", "key": key, "time_zone": "UTC", "rows": rows });
    let answer = u.ok(who, "POST", &format!("records/{object}/import"), Some(body)).await;
    answer["results"].as_array().unwrap().clone()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_upserts_by_key(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    external_id(&u, "gizmo", "code", true).await;
    external_id(&u, "gizmo", "qty", true).await;
    let first = u.create("root", "gizmo", json!({ "name": "First", "code": "A-1", "qty": 1 })).await;
    let binned = u.create("root", "gizmo", json!({ "name": "Binned", "code": "D-1" })).await;
    u.ok("root", "DELETE", &format!("records/gizmo/{binned}"), None).await;

    let results = import_by_key(&u, "root", "gizmo", "code", json!([
        { "code": " a-1 ", "name": "First!" },
        { "code": "A-1", "name": "" },
        { "code": "N-1", "name": "New" },
        { "code": "n-1", "qty": "5" },
        { "code": "", "name": "Blank" },
        { "name": "No key" },
        { "code": "toolong", "name": "Long" },
        { "code": "d-1", "name": "Back" },
        { "code": "A-1", "qty": "x" },
    ])).await;
    assert_eq!(results[0], json!({ "id": first, "action": "updated" }));
    assert_eq!(results[1], json!({ "id": first, "action": "unchanged" }));
    assert_eq!(results[2]["action"], "created", "{:?}", results[2]);
    // Вторая строка с тем же ключом меняет запись, которую создала первая.
    assert_eq!(results[3], json!({ "id": results[2]["id"], "action": "updated" }));
    assert_eq!(results[4]["action"], "created", "{:?}", results[4]);
    assert_eq!(results[5]["action"], "created", "{:?}", results[5]);
    assert_eq!(row_error(&results[6]), ("invalid_value", "code"));
    assert_eq!(row_error(&results[7]), ("deleted_record", "code"));
    assert_eq!(results[7]["error"]["message"], "the record with this Code is in the Recycle Bin; restore it or change the key");
    assert_eq!(row_error(&results[8]), ("invalid_value", "qty"));

    // Ключ при обновлении не пишется: хранится как был.
    let updated = u.ok("root", "GET", &format!("records/gizmo/{first}"), None).await;
    assert_eq!((&updated["name"], &updated["code"], &updated["qty"]), (&json!("First!"), &json!("A-1"), &json!(1)));
    let created = u.ok("root", "GET", &format!("records/gizmo/{}", results[2]["id"].as_str().unwrap()), None).await;
    // Новая запись — как при создании: ключ как есть, умолчания пиклистов.
    assert_eq!((&created["code"], &created["qty"], &created["tags"]), (&json!("N-1"), &json!(5), &json!(["b"])));
    // Дубль другого ключа — ошибка только этой строки.
    let results = import_by_key(&u, "root", "gizmo", "code", json!([
        { "code": "N-1", "qty": "1" },
        { "code": "N-2", "qty": "1", "name": "Other" },
        { "code": "N-1", "name": "New!" },
    ])).await;
    assert_eq!(row_error(&results[0]), ("duplicate_value", "qty"));
    assert_eq!(results[0]["error"]["message"], "another record already has this Quantity: \"1\"");
    assert_eq!(row_error(&results[1]), ("duplicate_value", "qty"));
    assert_eq!(results[2]["action"], "updated");
    assert_eq!(u.ok("root", "GET", &format!("records/gizmo/{}", created["id"].as_str().unwrap()), None).await["qty"], 5);

    // Целочисленный ключ: пробелы внутри числа не в счёт.
    let results = import_by_key(&u, "root", "gizmo", "qty", json!([
        { "qty": " 1 ", "name": "By qty" },
        { "qty": "x", "name": "Bad" },
        { "qty": "77", "name": "Seventy-seven" },
    ])).await;
    assert_eq!(results[0], json!({ "id": first, "action": "updated" }));
    assert_eq!(row_error(&results[1]), ("invalid_value", "qty"));
    assert_eq!(results[2]["action"], "created");
    assert_eq!(u.ok("root", "GET", &format!("records/gizmo/{first}"), None).await["name"], "By qty");

    // Ошибки всего запроса.
    let refuse = |body: Value, code: &'static str| {
        let u = &u;
        async move {
            let (status, answer) = u.call("root", "POST", "records/gizmo/import", Some(body)).await;
            assert_eq!((status, error_code(&answer)), (StatusCode::BAD_REQUEST, code), "{answer}");
            answer["error"].clone()
        }
    };
    refuse(json!({ "mode": "insert", "key": "code", "rows": [{ "name": "X" }] }), "invalid_body").await;
    for key in ["name", "price", "nope", "id"] {
        let error = refuse(json!({ "mode": "upsert", "key": key, "rows": [{ "name": "X" }] }), "invalid_key").await;
        assert_eq!(error["field"], "key", "{key}");
    }
    let error = refuse(json!({ "mode": "upsert", "key": "code", "rows": [{ "id": "", "code": "Z" }] }), "invalid_body").await;
    assert_eq!(error["message"], "match by Id or by key, not both");
    // Ключ, который сняли, больше не ключ.
    external_id(&u, "gizmo", "qty", false).await;
    refuse(json!({ "mode": "upsert", "key": "qty", "rows": [{ "qty": "1" }] }), "invalid_key").await;
    assert_eq!(u.listed("root", "gizmo").await, vec!["Blank", "By qty", "New!", "No key", "Seventy-seven"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_by_key_respects_record_access(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    external_id(&u, "account", "account_number", true).await;
    let hidden = u.create("root", "account", json!({ "name": "Hidden", "account_number": "H-1" })).await;
    let own = u.create("dana", "account", json!({ "name": "Own", "account_number": "D-1" })).await;

    // Не видна, затем видна без права правки: ошибка строки, записи-дубля нет.
    for sharing in ["private", "read"] {
        u.share("account", sharing).await;
        let results = import_by_key(&u, "dana", "account", "account_number", json!([
            { "account_number": "h-1", "name": "Mine now" },
            { "account_number": "D-1", "name": "Own!" },
        ])).await;
        assert_eq!(row_error(&results[0]), ("forbidden", "account_number"), "{sharing}");
        assert_eq!(results[0]["error"]["message"], "a record with this Account Number exists, but you cannot edit it");
        assert_eq!(results[1], json!({ "id": own, "action": "updated" }));
    }
    let account = u.ok("root", "GET", &format!("records/account/{hidden}"), None).await;
    assert_eq!(account["name"], "Hidden");
    assert_eq!(u.listed("root", "account").await, vec!["Hidden", "Own!"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_resolves_references_by_key(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "ext_no", "type": "integer", "label": "Ext No" })))
        .await;
    external_id(&u, "account", "account_number", true).await;
    external_id(&u, "account", "ext_no", true).await;
    let alpha = u.create("root", "account", json!({ "name": "Alpha", "account_number": "AC-1" })).await;
    // Name совпадает с чужим ключом: ключ важнее.
    u.create("root", "account", json!({ "name": "ac-1" })).await;
    let named = u.create("root", "account", json!({ "name": "AC-2", "account_number": "BX" })).await;
    let gamma = u.create("root", "account", json!({ "name": "Gamma", "ext_no": 42 })).await;
    u.create("root", "account", json!({ "name": "Seven", "account_number": "77" })).await;
    u.create("root", "account", json!({ "name": "Other seven", "ext_no": 77 })).await;
    let gone = u.create("root", "account", json!({ "name": "Gone", "account_number": "G-1" })).await;
    u.ok("root", "DELETE", &format!("records/account/{gone}"), None).await;

    let results = import(&u, "root", "gizmo", "insert", json!([
        { "name": "By key", "account_id": " ac-1 " },
        { "name": "By name", "account_id": "AC-2" },
        { "name": "By number", "account_id": "4 2" },
        { "name": "By name, not a number", "account_id": "gamma" },
        { "name": "Two keys", "account_id": "77" },
        { "name": "Binned", "account_id": "G-1" },
        { "name": "Cached", "account_id": "AC-1" },
    ])).await;
    let account_of = |i: usize| {
        let u = &u;
        let id = results[i]["id"].as_str().map(str::to_string);
        async move {
            let id = id.unwrap_or_else(|| panic!("row {i} failed"));
            u.ok("root", "GET", &format!("records/gizmo/{id}"), None).await["account_id"].clone()
        }
    };
    assert_eq!(account_of(0).await, alpha.as_str());
    assert_eq!(account_of(1).await, named.as_str());
    assert_eq!(account_of(2).await, gamma.as_str());
    assert_eq!(account_of(3).await, gamma.as_str());
    assert_eq!(row_error(&results[4]), ("ambiguous_reference", "account_id"));
    assert_eq!(results[4]["error"]["message"], "\"77\" matches several Account records by different keys; use the Id");
    assert_eq!(row_error(&results[5]), ("invalid_reference", "account_id"));
    assert_eq!(account_of(6).await, alpha.as_str());

    // Только целочисленный ключ: текст, который не число, ищется по названию.
    u.ok("root", "POST", "objects", Some(json!({ "name": "part", "label": "Part" }))).await;
    let lookup = json!({ "name": "gizmo_id", "type": "lookup", "label": "Gizmo", "references": "gizmo" });
    u.ok("root", "POST", "objects/part/fields", Some(lookup)).await;
    external_id(&u, "gizmo", "qty", true).await;
    let five = u.create("root", "gizmo", json!({ "name": "Five", "qty": 5 })).await;
    let results = import(&u, "root", "part", "insert", json!([
        { "name": "P1", "gizmo_id": "5" },
        { "name": "P2", "gizmo_id": "five" },
    ])).await;
    for result in &results {
        let id = result["id"].as_str().unwrap_or_else(|| panic!("{result}"));
        assert_eq!(u.ok("root", "GET", &format!("records/part/{id}"), None).await["gizmo_id"], five.as_str());
    }

    // Ключ ищет среди видимых: чужая закрытая запись — как несуществующая.
    u.share("account", "private").await;
    let results = import(&u, "dana", "contact", "insert", json!([{ "last_name": "Zed", "account_id": "AC-1" }])).await;
    assert_eq!(row_error(&results[0]), ("invalid_reference", "account_id"));
}

// ---------------------------------------------------------------------------
// Пакетное сохранение (MC-13, docs/bulk-save.md).
// ---------------------------------------------------------------------------

/// `POST /api/records/{object}/batch`; ответ — результаты по записям.
async fn batch(u: &Users, who: &str, object: &str, all_or_none: bool, records: Value) -> Vec<Value> {
    let body = json!({ "all_or_none": all_or_none, "records": records });
    let answer = u.ok(who, "POST", &format!("records/{object}/batch"), Some(body)).await;
    answer["results"].as_array().unwrap().clone()
}

/// Триггер с видом: `record` — построчный, `batch` — пакетный.
async fn add_scoped_trigger(u: &Users, object: &str, label: &str, when: &str, scope: &str, order: i32, source: &str) {
    let (timing, events) = when.split_once(' ').unwrap();
    let events: Vec<&str> = events.split(',').collect();
    let body = json!({ "label": label, "timing": timing, "events": events, "scope": scope, "order": order,
                       "source": source });
    let created = u.ok("root", "POST", &format!("objects/{object}/triggers"), Some(body)).await;
    assert_eq!(created["scope"], scope);
}

/// У функции базы не больше 100 аргументов: умолчания многих флажков собираются частями.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn triggers_see_the_defaults_of_many_checkboxes(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "form", "label": "Form" }))).await;
    for n in 0..51 {
        let field = json!({ "name": format!("c{n}"), "label": format!("C{n}"), "type": "checkbox" });
        u.ok("root", "POST", "objects/form/fields", Some(field)).await;
    }
    add_trigger(&u, "form", "Look", "before insert",
        "for (let n = 0; n < 51; n++) if (record[`c${n}`] !== false) fail(`c${n}`); record.c50 = true;").await;
    let id = u.create("root", "form", json!({ "name": "F" })).await;
    let form = u.ok("root", "GET", &format!("records/form/{id}"), None).await;
    assert_eq!((&form["c0"], &form["c50"]), (&json!(false), &json!(true)));
}

/// Счётчик, который переживает откат: Name объекта `tick` нумерует последовательность
/// базы, а последовательность не откатывается. Триггер считает свои вызовы, создавая tick.
async fn ticker(u: &Users) {
    u.ok("root", "POST", "objects", Some(json!({ "name": "tick", "label": "Tick", "name_format": "T-{0}" }))).await;
}

/// Номер нового tick; сам он тоже берёт номер.
async fn ticks(u: &Users) -> i64 {
    let id = u.create("root", "tick", json!({})).await;
    let tick = u.ok("root", "GET", &format!("records/tick/{id}"), None).await;
    tick["name"].as_str().unwrap().trim_start_matches("T-").parse().unwrap()
}

/// Код и поле ошибки записи пачки.
fn record_error(result: &Value) -> (&str, &str) {
    row_error(result)
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn batch_api_saves_records_in_order(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;

    // Создания и правки вперемешку; ошибки — у своих записей, порядок — как в запросе.
    let results = batch(&u, "dana", "account", false, json!([
        { "name": "Globex" },
        { "id": acme, "industry": "Banking" },
        { "name": " " },
        { "nope": 1 },
        { "id": acme.replace("1", "2") },
        { "name": "Initech", "id": null },
    ])).await;
    assert_eq!(results.len(), 6);
    assert_eq!(results[0]["action"], "created", "{:?}", results[0]);
    assert_eq!(results[1], json!({ "id": acme, "action": "updated" }));
    assert_eq!(record_error(&results[2]).0, "validation_failed");
    assert_eq!(record_error(&results[3]), ("unknown_field", "nope"));
    assert_eq!(record_error(&results[4]).0, "not_found");
    assert_eq!(results[5]["action"], "created", "{:?}", results[5]);
    assert_eq!(u.listed("dana", "account").await, ["Acme", "Globex", "Initech"]);
    assert_eq!(u.ok("dana", "GET", &format!("records/account/{acme}"), None).await["industry"], "Banking");

    // Всё или ничего: первая ошибка отменяет пачку, остальные — rolled_back.
    let results = batch(&u, "dana", "account", true, json!([
        { "name": "Hooli" },
        { "id": acme, "phone": "1" },
        { "name": "" },
    ])).await;
    assert_eq!(results[0]["error"], json!({ "code": "rolled_back", "field": null,
        "message": "not saved because other records in the batch failed" }));
    assert_eq!(record_error(&results[1]).0, "rolled_back");
    assert_eq!(record_error(&results[2]).0, "validation_failed");
    assert_eq!(u.listed("dana", "account").await, ["Acme", "Globex", "Initech"]);
    assert_eq!(u.ok("dana", "GET", &format!("records/account/{acme}"), None).await["phone"], Value::Null);
    let results = batch(&u, "dana", "account", true, json!([{ "name": "Hooli" }, { "id": acme, "phone": "1" }])).await;
    assert_eq!((&results[0]["action"], &results[1]["action"]), (&json!("created"), &json!("updated")));

    // Ошибки всего запроса.
    let path = "records/account/batch";
    let body = |records: Value| Some(json!({ "records": records }));
    let message = refusal(&u, "dana", "POST", path, body(json!([{ "id": acme, "phone": "2" }, { "name": "X" },
        { "id": acme, "phone": "3" }])), "duplicate_id").await;
    assert_eq!(message, "record 2 has the same id as record 0");
    let many: Vec<Value> = (0..201).map(|i| json!({ "name": format!("N{i}") })).collect();
    for records in [json!([]), json!(many), json!([{ "name": "X" }, 5]), json!([{ "id": 5 }])] {
        u.refused("dana", "POST", path, body(records), "invalid_body").await;
    }
    u.refused("dana", "POST", path, Some(json!({ "records": [{ "name": "X" }], "mode": "x" })), "invalid_body").await;
    let full: Vec<Value> = (0..200).map(|i| json!({ "name": format!("N{i:03}") })).collect();
    assert!(batch(&u, "dana", "account", true, json!(full)).await.iter().all(|r| r["action"] == "created"));
    assert_eq!(u.ok("dana", "GET", "records/account?limit=1", None).await["total"], 204);

    // Права — по записи: чужая закрытая запись — как несуществующая, объект без прав — отказ.
    u.share("account", "private").await;
    let hidden = u.create("root", "account", json!({ "name": "Hidden" })).await;
    let results = batch(&u, "dana", "account", false, json!([{ "id": hidden, "phone": "1" }, { "id": acme, "phone": "2" }])).await;
    assert_eq!(record_error(&results[0]).0, "not_found");
    assert_eq!(results[1]["action"], "updated");
    let results = batch(&u, "dana", "role", false, json!([{ "name": "Mine" }])).await;
    assert_eq!(record_error(&results[0]).0, "forbidden");
    // Своей учётки администратор не лишит прав и пачкой.
    let root = u.ids["root"].clone();
    let results = batch(&u, "root", "app_user", false, json!([{ "id": root, "is_admin": false }])).await;
    assert_eq!(record_error(&results[0]), ("forbidden", "is_admin"));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn batch_writes_rows_one_by_one_when_the_database_refuses(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    external_id(&u, "gizmo", "code", true).await;
    let taken = u.create("root", "gizmo", json!({ "name": "Taken", "code": "K-1" })).await;

    // Один оператор на пачку упал — записи пишутся по одной, ошибка только у своей.
    let results = batch(&u, "root", "contact", false, json!([{ "last_name": "A" }, { "first_name": "X" }])).await;
    assert_eq!(results[0]["action"], "created");
    assert_eq!(record_error(&results[1]), ("required_field", "last_name"));
    let results = batch(&u, "root", "gizmo", false, json!([
        { "name": "One", "code": " k-1" },
        { "name": "Two", "code": "K-2" },
        { "name": "Three", "code": "k-2 " },
        { "name": "Four", "qty": "many" },
    ])).await;
    assert_eq!(record_error(&results[0]), ("duplicate_value", "code"));
    assert_eq!(results[0]["error"]["message"], "another record already has this Code: \" k-1\"");
    assert_eq!(results[1]["action"], "created");
    assert_eq!(record_error(&results[2]), ("duplicate_value", "code"));
    assert_eq!(record_error(&results[3]).0, "invalid_value");
    let two = results[1]["id"].as_str().unwrap().to_string();
    let results = batch(&u, "root", "gizmo", false, json!([{ "id": two, "code": "k-1" }, { "id": taken, "qty": 5 }])).await;
    assert_eq!(record_error(&results[0]), ("duplicate_value", "code"));
    assert_eq!(results[1]["action"], "updated");
    assert_eq!(u.listed("root", "gizmo").await, ["Taken", "Two"]);

    // Поле, которого нет у части записей пачки, получает у них значение по умолчанию.
    let dana = Users::new(&db, &["dana"]).await.ids["dana"].clone();
    let results = batch(&u, "root", "gizmo", false, json!([
        { "name": "On", "active": true },
        { "name": "Off" },
    ])).await;
    let saved = async |i: usize| u.ok("root", "GET", &format!("records/gizmo/{}", results[i]["id"].as_str().unwrap()), None).await;
    assert_eq!((&saved(0).await["active"], &saved(1).await["active"]), (&json!(true), &json!(false)));
    let results = batch(&u, "root", "account", false, json!([{ "name": "Hers", "owner_id": dana }, { "name": "Mine" }])).await;
    let owner = async |i: usize| {
        u.ok("root", "GET", &format!("records/account/{}", results[i]["id"].as_str().unwrap()), None).await["owner_id"].clone()
    };
    assert_eq!((owner(0).await, owner(1).await), (json!(dana), json!(u.ids["root"])));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn batch_retries_after_failures_after_the_write(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    ticker(&u).await;
    add_trigger(&u, "gizmo", "Before", "before insert", "db.insert('tick', {}); if (record.qty === 1) fail('before', 'qty');")
        .await;
    add_trigger(&u, "gizmo", "After", "after insert", "if (record.qty === 2) fail('after', 'qty');").await;
    add_rule(&u, "gizmo", "Three", json!([{ "field": "qty", "op": "eq", "value": 3 }]), "rule", Some("qty")).await;
    let row = |name: &str, qty: i64| json!({ "name": name, "qty": qty });

    // Отказ до записи и правило падают вместе с after-отказом в одной попытке: повтор
    // без упавших, с before-триггерами заново — 5 вызовов в первой попытке и 2 во второй.
    let start = ticks(&u).await;
    let results = batch(&u, "root", "gizmo", false, json!([row("A", 0), row("B", 1), row("C", 2), row("D", 3), row("E", 0)])).await;
    assert_eq!(ticks(&u).await - start - 1, 7);
    assert_eq!(results[0]["action"], "created", "{:?}", results[0]);
    assert_eq!(record_error(&results[1]), ("trigger_rejected", "qty"));
    assert_eq!(results[1]["error"]["message"], "before");
    assert_eq!(record_error(&results[2]), ("trigger_rejected", "qty"));
    assert_eq!(results[2]["error"]["message"], "after");
    assert_eq!(record_error(&results[3]), ("validation_failed", "qty"));
    assert_eq!(results[4]["action"], "created");
    assert_eq!(u.listed("root", "gizmo").await, ["A", "E"]);
    // Ticks из откаченной попытки ушли вместе с ней.
    assert_eq!(u.listed("root", "tick").await.len(), 2 + 2);

    // Before-триггер делает db.insert, поэтому выпавшая по правилу запись откатывает попытку:
    // повтор без неё — 2 вызова и ещё 1.
    let start = ticks(&u).await;
    let results = batch(&u, "root", "gizmo", false, json!([row("F", 0), row("G", 3)])).await;
    assert_eq!(ticks(&u).await - start - 1, 3);
    assert_eq!((&results[0]["action"], record_error(&results[1]).0), (&json!("created"), "validation_failed"));
    // Отказ before-триггера после db.insert — тоже повтор; без db.* повтора нет
    // (`dropped_records_without_db_calls_are_not_retried`).
    let start = ticks(&u).await;
    let results = batch(&u, "root", "gizmo", false, json!([row("J", 0), row("K", 1)])).await;
    assert_eq!(ticks(&u).await - start - 1, 3);
    assert_eq!((&results[0]["action"], record_error(&results[1]).0), (&json!("created"), "trigger_rejected"));

    // Всё или ничего: без повторов.
    let start = ticks(&u).await;
    let results = batch(&u, "root", "gizmo", true, json!([row("H", 0), row("I", 2)])).await;
    assert_eq!(ticks(&u).await - start - 1, 2);
    assert_eq!((record_error(&results[0]).0, record_error(&results[1]).0), ("rolled_back", "trigger_rejected"));

    // Третья неудача: оставшиеся записи — batch_failed. Пакетный after-триггер
    // каждый раз отклоняет первую запись своей пачки.
    add_scoped_trigger(&u, "gizmo", "First", "after insert", "batch", 0,
        "const mine = records.filter((r) => r.name!.startsWith('R')); if (mine.length > 0) fail(mine[0], 'first');").await;
    let start = ticks(&u).await;
    let results = batch(&u, "root", "gizmo", false, json!([row("R1", 0), row("R2", 0), row("R3", 0), row("R4", 0)])).await;
    assert_eq!(ticks(&u).await - start - 1, 4 + 3 + 2);
    for result in &results[..3] {
        assert_eq!(result["error"]["message"], "first", "{result}");
    }
    assert_eq!(results[3]["error"], json!({ "code": "batch_failed", "field": null,
        "message": "not saved: the batch failed three times; save this record again" }));
    assert_eq!(u.listed("root", "gizmo").await, ["A", "E", "F", "J"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn trigger_limits_are_per_batch(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    let rows = |count: usize| -> Vec<Value> { (0..count).map(|i| json!({ "name": format!("G{i:03}") })).collect() };

    // 200 записей по 6 обращений — больше 1000 на пачку: падает вся попытка.
    add_trigger(&u, "gizmo", "Busy", "before insert", "for (let i = 0; i < 6; i++) db.query('account', { limit: 1 });").await;
    let results = batch(&u, "root", "gizmo", false, json!(rows(200))).await;
    for result in &results {
        assert_eq!(record_error(result).0, "trigger_limit", "{result}");
        let message = result["error"]["message"].as_str().unwrap();
        assert!(message.starts_with("trigger \"Busy\" failed on line 1: one save may make at most 1000 db calls"), "{message}");
    }
    assert_eq!(u.listed("root", "gizmo").await.len(), 0);
    // Импорт — тоже на пачку, а не на строку.
    let cells: Vec<Value> = (0..200).map(|i| json!({ "name": format!("I{i:03}") })).collect();
    let results = import(&u, "root", "gizmo", "insert", json!(cells)).await;
    assert!(results.iter().all(|r| r["error"]["code"] == "trigger_limit"), "{:?}", results[0]);
    // Сто записей укладываются.
    assert!(batch(&u, "root", "gizmo", false, json!(rows(100))).await.iter().all(|r| r["action"] == "created"));

    // Повтор получает новый бюджет: 150 × 5 и 149 × 5 вместе — больше 1000.
    let list = u.ok("root", "GET", "objects/gizmo/triggers", None).await;
    let busy = list["triggers"][0]["id"].as_str().unwrap().to_string();
    u.ok("root", "DELETE", &format!("objects/gizmo/triggers/{busy}"), None).await;
    add_trigger(&u, "gizmo", "Counter", "after insert",
        "for (let i = 0; i < 5; i++) db.count('account'); if (record.name === 'R000') fail('bad');").await;
    let results = batch(&u, "root", "gizmo", false,
        json!((0..150).map(|i| json!({ "name": format!("R{i:03}") })).collect::<Vec<_>>())).await;
    assert_eq!(record_error(&results[0]).0, "trigger_rejected");
    assert!(results[1..].iter().all(|r| r["action"] == "created"), "{:?}", results[1]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn batch_triggers_get_all_records(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    // Построчные и пакетные идут в общем порядке `order`.
    add_scoped_trigger(&u, "account", "Row 1", "before insert", "record", 1, "record.description = 'row';").await;
    add_scoped_trigger(&u, "account", "Batch 2", "before insert,update", "batch", 2,
        "for (const r of records) {
             if (event === 'insert') r.description += `+batch${records.length}`;
             else if (changed(r, 'phone')) r.description = `was ${old[r.id!].phone}`;
             if (r.phone === '13') { fail(r, 'Unlucky', 'phone'); fail(r, 'Really'); }
         }").await;
    add_scoped_trigger(&u, "account", "Row 3", "before insert", "record", 3, "record.description += '+' + record.name;").await;
    let results = batch(&u, "root", "account", false, json!([
        { "name": "A", "phone": "1" },
        { "name": "B", "phone": "13" },
        { "name": "C", "phone": "2" },
    ])).await;
    // Отказ не прерывает скрипт; два сообщения одной записи — оба.
    assert_eq!(results[1]["error"], json!({ "code": "trigger_rejected", "field": "phone", "message": "Unlucky; Really",
        "errors": [{ "message": "Unlucky", "field": "phone" }, { "message": "Really", "field": null }] }));
    let a = results[0]["id"].as_str().unwrap().to_string();
    let c = results[2]["id"].as_str().unwrap().to_string();
    let description = async |id: &str| u.ok("root", "GET", &format!("records/account/{id}"), None).await["description"].clone();
    assert_eq!(description(&a).await, "row+batch3+A");
    // Отклонённую запись следующий триггер не видит.
    assert_eq!(description(&c).await, "row+batch3+C");

    let results = batch(&u, "root", "account", false, json!([{ "id": a, "phone": "5" }, { "id": c, "name": "C!" }])).await;
    assert!(results.iter().all(|r| r["action"] == "updated"), "{results:?}");
    assert_eq!(description(&a).await, "was 1");
    assert_eq!(description(&c).await, "row+batch3+C");

    // Исключение пакетного скрипта роняет все его записи.
    add_scoped_trigger(&u, "contact", "Boom", "after insert", "batch", 0,
        "if (records.some((r) => r.last_name === 'Boom')) throw new Error('boom');").await;
    let results = batch(&u, "root", "contact", false, json!([{ "last_name": "X" }, { "last_name": "Boom" }])).await;
    for result in &results {
        assert_eq!(result["error"]["message"], "trigger \"Boom\" failed on line 1: boom", "{result}");
    }
    assert_eq!(u.listed("root", "contact").await, Vec::<String>::new());

    // `record` в пакетном не определён; записи пачки меняются только через `records`.
    let answer = u.ok("root", "POST", "objects/contact/triggers/test", Some(json!({ "timing": "before", "event": "insert",
        "scope": "batch", "values": { "last_name": "X" }, "source": "console.log(records.length, records[0].last_name);\nrecord;" })))
        .await;
    assert_eq!(answer["log"], json!([{ "trigger": "Draft", "text": "1 X" }]));
    assert_eq!(answer["error"]["line"], 2, "{answer}");
    assert!(answer["error"]["message"].as_str().unwrap().contains("use records"), "{answer}");
    // Пока идут before-триггеры, все записи пачки сохраняются: db.update их не меняет.
    add_scoped_trigger(&u, "account", "Touch", "before update", "batch", 9,
        "if (records.some((r) => r.phone === '8')) db.update('account', records[1].id!, { fax: '7' });").await;
    add_scoped_trigger(&u, "account", "Touch row", "before update", "record", 9,
        &format!("if (record.name === 'C!') db.update('account', '{a}', {{ fax: '7' }});")).await;
    let results = batch(&u, "root", "account", false, json!([{ "id": a, "phone": "8" }, { "id": c, "phone": "9" }])).await;
    for result in &results {
        let message = result["error"]["message"].as_str().unwrap();
        assert!(message.contains("change the fields of `records` instead"), "{message}");
    }
    let results = batch(&u, "root", "account", false, json!([{ "id": a, "phone": "6" }, { "id": c, "phone": "9" }])).await;
    assert_eq!(results[0]["action"], "updated");
    let message = results[1]["error"]["message"].as_str().unwrap();
    assert!(message.contains("change the fields of `record` instead"), "{message}");

    // Вид триггера — `record` или `batch`, по умолчанию построчный.
    let body = json!({ "label": "Bad", "timing": "after", "events": ["insert"], "scope": "rows", "source": "" });
    assert_eq!(u.refused("root", "POST", "objects/account/triggers", Some(body), "validation_failed").await, "scope");
    let list = u.ok("root", "GET", "objects/account/triggers", None).await;
    let scopes: Vec<&str> = list["triggers"].as_array().unwrap().iter().map(|t| t["scope"].as_str().unwrap()).collect();
    assert_eq!(scopes, ["record", "batch", "record", "batch", "record"]);
    add_trigger(&u, "account", "Plain", "after insert", "").await;
    let list = u.ok("root", "GET", "objects/account/triggers", None).await;
    assert!(list["triggers"].as_array().unwrap().iter().any(|t| t["label"] == "Plain" && t["scope"] == "record"));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn scripts_save_arrays_as_one_batch(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let test = async |source: &str| {
        let body = json!({ "timing": "before", "event": "insert", "values": { "name": "X" }, "source": source });
        u.ok("root", "POST", "objects/account/triggers/test", Some(body)).await
    };
    let answer = test(
        "const made = db.insert('contact', [{ last_name: 'A' }, { last_name: 'B' }]);
         const again = db.update('contact', made.map((c) => ({ id: c.id, title: 'T' })));
         console.log(made.map((c) => c.last_name), again.map((c) => c.title), made[0].id === again[0].id);
         try { db.insert('contact', [{ last_name: 'C' }, { first_name: 'X' }]); } catch (e: any) { console.log(e.code, e.index, e.field); }
         console.log(db.count('contact', { where: { last_name: 'C' } }));
         try { db.update('contact', [{ id: made[0].id, title: 'U' }, { id: made[0].id, title: 'V' }]); } catch (e: any) { console.log(e.code, e.index); }
         try { db.update('contact', [{ title: 'U' }]); } catch (e: any) { console.log(e.code, e.index); }
         console.log(db.insert('contact', []).length);",
    )
    .await;
    assert_eq!(answer["error"], Value::Null, "{answer}");
    let log: Vec<&str> = answer["log"].as_array().unwrap().iter().map(|l| l["text"].as_str().unwrap()).collect();
    assert_eq!(log, [r#"["A","B"] ["T","T"] true"#, "required_field 1 last_name", "0", "duplicate_id 1", "invalid_body 0", "0"]);

    // Массив — одно обращение в лимите 1000.
    let answer = test("for (let i = 0; i < 998; i++) db.count('account');
                       db.insert('contact', [{ last_name: 'D' }, { last_name: 'E' }, { last_name: 'F' }]);
                       db.count('account');").await;
    assert_eq!(answer["error"], Value::Null, "{answer}");
    let answer = test("for (let i = 0; i < 1000; i++) db.count('account');\ndb.insert('contact', [{ last_name: 'D' }]);").await;
    assert_eq!(answer["error"]["line"], 2, "{answer}");
    assert!(answer["error"]["message"].as_str().unwrap().contains("at most 1000 db calls"), "{answer}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_cuts_the_batch_at_a_repeated_id(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    let first = u.create("root", "gizmo", json!({ "name": "First", "qty": 0 })).await;
    let results = import(&u, "root", "gizmo", "upsert", json!([
        { "id": first, "qty": "1" },
        { "name": "New" },
        { "id": format!(" {first} "), "qty": "2", "code": "B" },
        { "id": first, "code": "C" },
    ])).await;
    assert_eq!(results[0], json!({ "id": first, "action": "updated" }));
    assert_eq!(results[1]["action"], "created");
    assert_eq!(results[2], json!({ "id": first, "action": "updated" }));
    assert_eq!(results[3], json!({ "id": first, "action": "updated" }));
    let record = u.ok("root", "GET", &format!("records/gizmo/{first}"), None).await;
    assert_eq!((&record["qty"], &record["code"]), (&json!(2), &json!("C")));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn batches_recalculate_rollups_and_keep_history(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    for (name, label) in [("invoice", "Invoice"), ("invoice_line", "Invoice Line")] {
        u.ok("root", "POST", "objects", Some(json!({ "name": name, "label": label }))).await;
    }
    for body in [
        json!({ "name": "invoice_id", "type": "masterdetail", "label": "Invoice", "references": "invoice" }),
        json!({ "name": "amount", "type": "decimal", "label": "Amount", "precision": 10, "scale": 2 }),
    ] {
        u.ok("root", "POST", "objects/invoice_line/fields", Some(body)).await;
    }
    u.ok("root", "POST", "objects/invoice/fields", Some(json!({ "name": "total", "type": "rollup", "label": "Total",
        "rollup": { "object": "invoice_line", "function": "sum", "field": "amount" } }))).await;
    track(&u, "invoice_line", "amount", true).await;
    let invoice = u.create("root", "invoice", json!({ "name": "INV-1" })).await;
    let total = async || u.ok("root", "GET", &format!("records/invoice/{invoice}"), None).await["total"].clone();

    let line = |name: &str, amount: f64| json!({ "name": name, "invoice_id": invoice, "amount": amount });
    let results = batch(&u, "root", "invoice_line", false, json!([line("L1", 1.0), line("L2", 2.0), line("L3", 3.5)])).await;
    assert_eq!(total().await, json!(6.5));
    let ids: Vec<String> = results.iter().map(|r| r["id"].as_str().unwrap().to_string()).collect();
    batch(&u, "root", "invoice_line", false, json!([{ "id": ids[0], "amount": 10 }, { "id": ids[1], "amount": 20 }])).await;
    assert_eq!(total().await, json!(33.5));
    assert_eq!(history(&u, "invoice_line", &ids[0]).await, ["changed amount: 1.0 -> 10.0", "created"]);
    assert_eq!(history(&u, "invoice_line", &ids[1]).await, ["changed amount: 2.0 -> 20.0", "created"]);
    assert_eq!(history(&u, "invoice_line", &ids[2]).await, ["created"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn dropped_records_leave_no_side_effects_of_their_triggers(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    ticker(&u).await;
    add_trigger(&u, "gizmo", "Before", "before insert", "db.insert('tick', {}); if (record.qty === 1) fail('before', 'qty');").await;
    add_rule(&u, "gizmo", "Three", json!([{ "field": "qty", "op": "eq", "value": 3 }]), "rule", Some("qty")).await;
    let row = |name: &str, qty: i64| json!({ "name": name, "qty": qty });

    // A сохранена, B упала в before-триггере, D — на правиле: от B и D tick не остаётся.
    let results = batch(&u, "root", "gizmo", false, json!([row("A", 0), row("B", 1), row("D", 3)])).await;
    assert_eq!(results[0]["action"], "created", "{:?}", results[0]);
    assert_eq!(record_error(&results[1]), ("trigger_rejected", "qty"));
    assert_eq!(record_error(&results[2]), ("validation_failed", "qty"));
    assert_eq!(u.listed("root", "gizmo").await, ["A"]);
    assert_eq!(u.listed("root", "tick").await.len(), 1);

    // Импорт — тот же путь.
    let cells = json!([{ "name": "X", "qty": "0" }, { "name": "Y", "qty": "1" }, { "name": "Z", "qty": "3" }]);
    let results = import(&u, "root", "gizmo", "insert", cells).await;
    assert_eq!(results[0]["action"], "created", "{:?}", results[0]);
    assert_eq!(row_error(&results[1]), ("trigger_rejected", "qty"));
    assert_eq!(row_error(&results[2]), ("validation_failed", "qty"));
    assert_eq!(u.listed("root", "gizmo").await, ["A", "X"]);
    assert_eq!(u.listed("root", "tick").await.len(), 2);

    // Отказ базы (нет обязательного поля) тоже откатывает попытку.
    let results = batch(&u, "root", "gizmo", false, json!([row("E", 0), { "name": "F", "qty": "many" }])).await;
    assert_eq!(results[0]["action"], "created", "{:?}", results[0]);
    assert_eq!(record_error(&results[1]).0, "invalid_value");
    assert_eq!(u.listed("root", "tick").await.len(), 3);

    // Три неудачи подряд — batch_failed, и следов нет. Пакетный after-триггер каждый раз
    // отклоняет первую запись, а before-триггер вставляет tick.
    add_scoped_trigger(&u, "gizmo", "First", "after insert", "batch", 5,
        "const mine = records.filter((r) => r.name!.startsWith('R')); if (mine.length > 0) fail(mine[0], 'first');").await;
    let results = batch(&u, "root", "gizmo", false, json!([row("R1", 0), row("R2", 0), row("R3", 0), row("R4", 0)])).await;
    assert_eq!(results[3]["error"]["code"], "batch_failed", "{:?}", results[3]);
    assert_eq!(u.listed("root", "tick").await.len(), 3);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn dropped_records_without_db_calls_are_not_retried(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    // Номер Name берёт последовательность базы, а она не откатывается: повтор записи A
    // сдвинул бы номер следующей записи.
    u.ok("root", "POST", "objects", Some(json!({ "name": "counted", "label": "Counted", "name_format": "C-{0}" }))).await;
    u.ok("root", "POST", "objects/counted/fields", Some(json!({ "name": "flag", "type": "integer", "label": "Flag" }))).await;
    add_trigger(&u, "counted", "Before", "before insert", "if (record.flag === 1) fail('no', 'flag');").await;
    let results = batch(&u, "root", "counted", false, json!([{ "flag": 0 }, { "flag": 1 }])).await;
    assert_eq!(results[0]["action"], "created", "{:?}", results[0]);
    assert_eq!(record_error(&results[1]), ("trigger_rejected", "flag"));
    let id = u.create("root", "counted", json!({ "flag": 0 })).await;
    let next = u.ok("root", "GET", &format!("records/counted/{id}"), None).await;
    assert_eq!(next["name"], "C-2");

    // Чтение (db.query, db.count) — не изменение.
    add_trigger(&u, "counted", "Reads", "before insert", "db.count('account'); db.query('account', { limit: 1 });").await;
    let results = batch(&u, "root", "counted", false, json!([{ "flag": 0 }, { "flag": 1 }])).await;
    assert_eq!(record_error(&results[1]), ("trigger_rejected", "flag"));
    let id = u.create("root", "counted", json!({ "flag": 0 })).await;
    assert_eq!(u.ok("root", "GET", &format!("records/counted/{id}"), None).await["name"], "C-4");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_batch_of_one_record_is_all_or_nothing(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    add_trigger(&u, "gizmo", "After", "after insert", "if (record.qty === 2) fail('after', 'qty');").await;
    // Исходная ошибка, без повторов и без batch_failed, — как у поштучного POST.
    let results = batch(&u, "root", "gizmo", false, json!([{ "name": "One", "qty": 2 }])).await;
    assert_eq!(record_error(&results[0]), ("trigger_rejected", "qty"));
    assert_eq!(results[0]["error"]["message"], "after");
    let (_, single) = u.call("root", "POST", "records/gizmo", Some(json!({ "name": "One", "qty": 2 }))).await;
    assert_eq!(single["error"]["message"], "after");
    let results = import(&u, "root", "gizmo", "insert", json!([{ "name": "One", "qty": "2" }])).await;
    assert_eq!(row_error(&results[0]), ("trigger_rejected", "qty"));
    assert_eq!(u.listed("root", "gizmo").await.len(), 0);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn batch_api_retries_creates_and_updates_together(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    let first = u.create("root", "gizmo", json!({ "name": "First", "qty": 0 })).await;
    let second = u.create("root", "gizmo", json!({ "name": "Second", "qty": 0 })).await;
    add_trigger(&u, "gizmo", "After", "after insert,update", "if (record.qty === 2) fail('after', 'qty');").await;
    let results = batch(&u, "root", "gizmo", false, json!([
        { "name": "A" },
        { "id": first, "qty": 1 },
        { "name": "C", "qty": 2 },
        { "id": second, "qty": 2 },
        { "name": "E" },
    ])).await;
    assert_eq!(results[0]["action"], "created", "{:?}", results[0]);
    assert_eq!(results[1], json!({ "id": first, "action": "updated" }));
    assert_eq!(record_error(&results[2]), ("trigger_rejected", "qty"));
    assert_eq!(record_error(&results[3]), ("trigger_rejected", "qty"));
    assert_eq!(results[4]["action"], "created", "{:?}", results[4]);
    assert_eq!(u.listed("root", "gizmo").await, ["A", "E", "First", "Second"]);
    assert_eq!(u.ok("root", "GET", &format!("records/gizmo/{first}"), None).await["qty"], 1);
    assert_eq!(u.ok("root", "GET", &format!("records/gizmo/{second}"), None).await["qty"], 0);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn batch_triggers_on_delete_and_undelete_get_one_record(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    add_scoped_trigger(&u, "account", "Del", "before delete", "batch", 0,
        "fail(records[0], `delete of ${records.length}`);").await;
    let path = format!("records/account/{acme}");
    assert_eq!(refusal(&u, "root", "DELETE", &path, None, "trigger_rejected").await, "delete of 1");
    u.ok("root", "GET", &path, None).await;
    let list = u.ok("root", "GET", "objects/account/triggers", None).await;
    let id = list["triggers"][0]["id"].as_str().unwrap().to_string();
    u.ok("root", "DELETE", &format!("objects/account/triggers/{id}"), None).await;
    u.ok("root", "DELETE", &path, None).await;
    add_scoped_trigger(&u, "account", "Undel", "after undelete", "batch", 0,
        "fail(records[0], `undelete of ${records.length}`);").await;
    assert_eq!(refusal(&u, "root", "POST", &format!("{path}/undelete"), None, "trigger_rejected").await, "undelete of 1");
}

/// `POST /api/records/{object}/batch-delete`: исходы по записям.
async fn batch_delete(u: &Users, who: &str, object: &str, all_or_none: bool, ids: &[&str]) -> Vec<Value> {
    let body = json!({ "all_or_none": all_or_none, "ids": ids });
    let answer = u.ok(who, "POST", &format!("records/{object}/batch-delete"), Some(body)).await;
    answer["results"].as_array().unwrap().clone()
}

/// Счёт со строками master-detail и сводным полем — их числом.
async fn bill_with_lines(u: &Users, names: &[&str]) -> (String, Vec<String>) {
    u.ok("root", "POST", "objects", Some(json!({ "name": "bill", "label": "Bill" }))).await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "bill_line", "label": "Bill Line" }))).await;
    for (object, field) in [
        ("bill_line", json!({ "name": "bill_id", "label": "Bill", "type": "masterdetail", "references": "bill" })),
        ("bill", json!({ "name": "lines", "label": "Lines", "type": "rollup",
                         "rollup": { "object": "bill_line", "function": "count" } })),
    ] {
        u.ok("root", "POST", &format!("objects/{object}/fields"), Some(field)).await;
    }
    let bill = u.create("root", "bill", json!({ "name": "One" })).await;
    let mut lines = Vec::new();
    for name in names {
        lines.push(u.create("root", "bill_line", json!({ "name": name, "bill_id": bill })).await);
    }
    (bill, lines)
}

async fn accounts(u: &Users, names: &[&str]) -> Vec<String> {
    let mut ids = Vec::new();
    for name in names {
        ids.push(u.create("root", "account", json!({ "name": name })).await);
    }
    ids
}

async fn names_left(u: &Users) -> Vec<String> {
    let mut names = u.listed("root", "account").await;
    names.sort();
    names
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn batch_delete_answers_for_every_record(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let ids = accounts(&u, &["A", "B", "C"]).await;
    let [a, b, c] = [&ids[0], &ids[1], &ids[2]].map(String::as_str);
    let results = batch_delete(&u, "root", "account", false, &[b, "nothing", "\u{0}", a]).await;
    assert_eq!(results[0], json!({ "id": b, "action": "deleted" }));
    assert_eq!(outcomes(&json!({ "results": results })), ["deleted", "not_found", "invalid_value", "deleted"]);
    assert_eq!(names_left(&u).await, ["C"]);
    // Удалённая раньше — как несуществующая; «всё или ничего» не трогает и остальных.
    let results = batch_delete(&u, "root", "account", true, &[c, a]).await;
    assert_eq!(outcomes(&json!({ "results": results })), ["rolled_back", "not_found"]);
    assert_eq!(results[0]["error"]["message"], "not deleted because other records in the batch failed");
    assert_eq!(names_left(&u).await, ["C"]);
    // Записи лежат в корзине и возвращаются.
    u.ok("root", "POST", &format!("records/account/{a}/undelete"), None).await;
    assert_eq!(names_left(&u).await, ["A", "C"]);

    let path = "records/account/batch-delete";
    u.refused("root", "POST", path, Some(json!({ "ids": [a, c, a] })), "duplicate_id").await;
    u.refused("root", "POST", path, Some(json!({ "ids": [] })), "invalid_body").await;
    u.refused("root", "POST", path, Some(json!({ "ids": vec!["x"; 201] })), "invalid_body").await;
    assert_eq!(names_left(&u).await, ["A", "C"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn batch_delete_checks_rights_to_every_record(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    u.share("account", "read").await;
    let theirs = accounts(&u, &["Theirs"]).await.remove(0);
    u.give_role("dana", "Seller", json!({ "account": full() })).await;
    let own = u.create("dana", "account", json!({ "name": "Own" })).await;
    let results = batch_delete(&u, "dana", "account", false, &[&theirs, &own]).await;
    assert_eq!(outcomes(&json!({ "results": results })), ["forbidden", "deleted"]);
    u.give_role("dana", "Reader", json!({ "account": rights(&["read"]) })).await;
    let results = batch_delete(&u, "dana", "account", false, &[&theirs]).await;
    assert_eq!(outcomes(&json!({ "results": results })), ["forbidden"]);
    assert_eq!(names_left(&u).await, ["Theirs"]);

    // Своя учётка и назначенная роль удаляются не иначе, чем поштучно.
    let results = batch_delete(&u, "root", "app_user", false, &[&u.ids["root"]]).await;
    assert_eq!(results[0]["error"]["message"], "you cannot delete your own user");
    let role = u.role_of("dana").await;
    let results = batch_delete(&u, "root", "role", false, &[&role]).await;
    assert_eq!(outcomes(&json!({ "results": results })), ["record_in_use"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn batch_delete_runs_triggers_once_and_retries_without_the_failed(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let ids = accounts(&u, &["A", "B", "C", "D"]).await;
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    add_scoped_trigger(&u, "account", "Before", "before delete", "batch", 0,
        "db.insert('contact', { last_name: `before ${records.map((r) => r.name)} ${Object.keys(old).length}` });
         for (const r of records) if (r.name === 'A') fail(r, 'keep A');").await;
    add_scoped_trigger(&u, "account", "After", "after delete", "record", 0,
        "if (record.name === 'C') fail('keep C'); db.insert('contact', { last_name: `after ${record.name}` });").await;
    let results = batch_delete(&u, "root", "account", false, &ids).await;
    assert_eq!(outcomes(&json!({ "results": results })), ["trigger_rejected", "deleted", "trigger_rejected", "deleted"]);
    assert_eq!(results[2]["error"]["message"], "keep C");
    assert_eq!(names_left(&u).await, ["A", "C"]);
    // Попытки с отказами откатились вместе с тем, что записали их триггеры.
    let mut left = u.listed("root", "contact").await;
    left.sort();
    assert_eq!(left, ["after B", "after D", "before B,D 0"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn batch_delete_takes_children_and_recalculates_masters(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (bill, lines) = bill_with_lines(&u, &["x", "y", "z"]).await;
    let count = async || u.ok("root", "GET", &format!("records/bill/{bill}"), None).await["lines"].clone();
    assert_eq!(count().await, 3);
    batch_delete(&u, "root", "bill_line", true, &[&lines[0], &lines[2]]).await;
    assert_eq!(count().await, 1);
    // Главная уводит оставшуюся строку и возвращает только её.
    batch_delete(&u, "root", "bill", true, &[&bill]).await;
    assert_eq!(u.listed("root", "bill_line").await.len(), 0);
    u.ok("root", "POST", &format!("records/bill/{bill}/undelete"), None).await;
    assert_eq!(u.listed("root", "bill_line").await, ["y"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn scripts_delete_arrays_as_one_batch(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let source = "
        const made = db.insert('contact', ['A', 'B', 'C'].map((last_name) => ({ last_name }))).map((c) => c.id);
        const left = () => db.query('contact', { sort: 'last_name' }).map((c) => c.last_name).join('');
        const attempt = (ids) => { try { db.delete('contact', ids); console.log('ok'); }
                                   catch (e) { console.log(e.code, e.index ?? '-'); } };
        attempt([made[0], 'nothing']); attempt([made[0], made[0]]); console.log(left());
        attempt([]); attempt([made[2], made[0]]); console.log(left());
        attempt(made[1]); console.log(left());
        attempt(5);";
    let body = json!({ "timing": "before", "event": "insert", "values": { "name": "X" }, "source": source });
    let answer = u.ok("root", "POST", "objects/account/triggers/test", Some(body)).await;
    assert_eq!(answer["error"], Value::Null, "{answer}");
    let log: Vec<&str> = answer["log"].as_array().unwrap().iter().map(|l| l["text"].as_str().unwrap()).collect();
    assert_eq!(log[..8], ["not_found 1", "duplicate_id 1", "ABC", "ok", "ok", "B", "ok", ""], "{log:?}");

    // Запись, которую сейчас удаляют, before-триггер не удалит и в массиве.
    let ids = accounts(&u, &["A", "B"]).await;
    add_scoped_trigger(&u, "account", "Again", "before delete", "batch", 0, "db.delete('account', records.map((r) => r.id));").await;
    let results = batch_delete(&u, "root", "account", false, &[&ids[0], &ids[1]]).await;
    assert_eq!(outcomes(&json!({ "results": results })), ["trigger_failed"; 2]);
    assert_eq!(names_left(&u).await, ["A", "B"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_resolves_references_to_records_created_earlier_in_the_file(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "boss_id", "type": "lookup", "label": "Boss", "references": "account" }))).await;
    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "ext_no", "type": "integer", "label": "Ext No" }))).await;
    external_id(&u, "account", "account_number", true).await;
    external_id(&u, "account", "ext_no", true).await;
    let boss_of = async |name: &str| {
        let list = u.ok("root", "GET", "records/account?limit=50", None).await;
        let found = list["records"].as_array().unwrap().iter().find(|r| r["name"] == name).unwrap().clone();
        found["boss_id"].as_str().map(str::to_string)
    };
    let id_of = async |name: &str| {
        let list = u.ok("root", "GET", "records/account?limit=50", None).await;
        list["records"].as_array().unwrap().iter().find(|r| r["name"] == name).unwrap()["id"].as_str().unwrap().to_string()
    };

    // По названию, по тексту и по целому ключу, без учёта регистра и пробелов.
    let results = import(&u, "root", "account", "insert", json!([
        { "name": "Parent Co", "account_number": "P-1", "ext_no": "7" },
        { "name": "Child Co", "boss_id": " parent co " },
        { "name": "Keyed Child", "boss_id": "p-1" },
        { "name": "Numbered Child", "boss_id": "7" },
        { "name": "Grandchild", "boss_id": "child co" },
        { "name": "Orphan", "boss_id": "Nobody" },
    ])).await;
    for result in &results[..5] {
        assert_eq!(result["action"], "created", "{results:?}");
    }
    assert_eq!(row_error(&results[5]), ("invalid_reference", "boss_id"));
    let parent = id_of("Parent Co").await;
    assert_eq!(boss_of("Child Co").await.as_deref(), Some(parent.as_str()));
    assert_eq!(boss_of("Keyed Child").await.as_deref(), Some(parent.as_str()));
    assert_eq!(boss_of("Numbered Child").await.as_deref(), Some(parent.as_str()));
    assert_eq!(boss_of("Grandchild").await, Some(id_of("Child Co").await));

    // Правка по ключу в той же подпачке: ссылка на только что поменявшееся название.
    let results = import_by_key(&u, "root", "account", "account_number", json!([
        { "account_number": "P-1", "name": "Renamed Co" },
        { "name": "Late Child", "account_number": "L-1", "boss_id": "renamed co" },
    ])).await;
    assert_eq!((&results[0]["action"], &results[1]["action"]), (&json!("updated"), &json!("created")), "{results:?}");
    assert_eq!(boss_of("Late Child").await.as_deref(), Some(parent.as_str()));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_resolves_a_manager_created_earlier_in_the_file(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let results = import(&u, "root", "app_user", "insert", json!([
        { "name": "Big Boss", "username": "bigboss" },
        { "name": "Employee", "username": "emp", "manager_id": "BigBoss" },
        { "name": "Intern", "username": "intern", "manager_id": "Employee" },
    ])).await;
    for result in &results {
        assert_eq!(result["action"], "created", "{results:?}");
    }
    let users = u.ok("root", "GET", "records/app_user?limit=50", None).await;
    let find = |username: &str| users["records"].as_array().unwrap().iter().find(|r| r["username"] == username).unwrap().clone();
    assert_eq!(find("emp")["manager_id"], find("bigboss")["id"]);
    assert_eq!(find("intern")["manager_id"], find("emp")["id"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_goes_on_after_a_trigger_ran_out_of_time(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    let spin = u.create("root", "gizmo", json!({ "name": "Spin", "qty": 0 })).await;
    let names: Vec<Value> = (0..100).map(|i| json!({ "name": format!("Acme {i}") })).collect();
    batch(&u, "root", "account", false, json!(names)).await;
    add_trigger(&u, "gizmo", "Spin", "before update", "if (record.name === 'Spin!') { while (true) {} }").await;
    // Строка 0 исчерпывает срок триггеров, строка 1 с тем же Id режет пачку, дальше — ссылки по названию.
    let mut rows = vec![json!({ "id": spin, "name": "Spin!" }), json!({ "id": spin, "qty": "1" })];
    rows.extend((0..100).map(|i| json!({ "id": "", "name": format!("G{i}"), "account_id": format!("acme {i}") })));
    let results = import(&u, "root", "gizmo", "upsert", json!(rows)).await;
    assert_eq!(results.len(), 102);
    assert_eq!(results[0]["error"]["code"], "trigger_failed", "{:?}", results[0]);
    // Срок пачки запроса вышел, и это отвечает `deadline`: строки следующей подпачки отклоняются
    // как строки (200), с той же ошибкой срока, а не «the save took too long» от обрезанного
    // `statement_timeout` и не 500.
    for result in &results[1..] {
        assert_eq!(result["error"]["code"], "trigger_failed", "{result}");
        assert!(result["error"]["message"].as_str().unwrap().contains("at most 10 seconds"), "{result}");
    }
}


// ---------------------------------------------------------------------------
// Права на поля (MC-14, docs/field-permissions.md)
// ---------------------------------------------------------------------------

/// Уровни доступа роли к полям одного объекта: `{"industry": "none", …}`. Остальные
/// права роли, в том числе на другие поля, — как были.
async fn set_fields(u: &Users, role: &str, object: &str, levels: Value) {
    let path = format!("roles/{role}/permissions");
    let current = u.ok("root", "GET", &path, None).await;
    let mut fields = serde_json::Map::new();
    for (name, list) in current["fields"].as_object().unwrap() {
        let mut map: serde_json::Map<String, Value> = list
            .as_array()
            .unwrap()
            .iter()
            .map(|f| (f["name"].as_str().unwrap().to_string(), f["access"].clone()))
            .collect();
        if name == object {
            map.extend(levels.as_object().unwrap().clone());
        }
        fields.insert(name.clone(), Value::Object(map));
    }
    u.ok("root", "PUT", &path, Some(json!({ "permissions": current["permissions"], "fields": fields }))).await;
}

/// Уровень поля роли по `GET /api/roles/{id}/permissions`.
async fn field_level(u: &Users, role: &str, object: &str, field: &str) -> Value {
    let current = u.ok("root", "GET", &format!("roles/{role}/permissions"), None).await;
    let list = current["fields"][object].as_array().unwrap().clone();
    list.into_iter().find(|f| f["name"] == field).unwrap_or_else(|| panic!("{object}.{field} is not configurable"))
}

fn field_names(described: &Value) -> Vec<String> {
    described["fields"].as_array().unwrap().iter().map(|f| f["name"].as_str().unwrap().to_string()).collect()
}

fn has_key(record: &Value, key: &str) -> bool {
    record.as_object().unwrap_or_else(|| panic!("not a record: {record}")).contains_key(key)
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_permissions_are_set_in_the_role(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let standard = u.role_of("dana").await;
    let path = format!("roles/{standard}/permissions");
    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "contacts", "type": "rollup", "label": "Contacts",
        "rollup": { "object": "contact", "function": "count" } }))).await;
    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "rating", "type": "text", "label": "Rating" })))
        .await;

    // Настраиваемые поля всех объектов, кроме пользователей и ролей, — в порядке описания.
    let current = u.ok("root", "GET", &path, None).await;
    let objects: Vec<&String> = current["fields"].as_object().unwrap().keys().collect();
    let permitted: Vec<&String> = current["permissions"].as_object().unwrap().keys().collect();
    assert_eq!(objects, permitted);
    assert!(!objects.iter().any(|o| *o == "app_user" || *o == "role"));
    let account = u.ok("root", "GET", "objects/account", None).await;
    let configurable: Vec<String> = account["fields"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|f| f["system"] == false && f["required"] == false && f["name"] != "owner_id")
        .map(|f| f["name"].as_str().unwrap().to_string())
        .collect();
    let listed: Vec<&str> =
        current["fields"]["account"].as_array().unwrap().iter().map(|f| f["name"].as_str().unwrap()).collect();
    assert_eq!(listed, configurable);
    assert!(listed.contains(&"industry") && !listed.contains(&"name") && !listed.contains(&"owner_id"));
    // Стандартные поля роль видит и меняет (миграция), новое поле скрыто, сводное — только чтение.
    assert_eq!(field_level(&u, &standard, "account", "industry").await,
        json!({ "name": "industry", "label": "Industry", "access": "edit", "read_only": false }));
    assert_eq!(field_level(&u, &standard, "account", "rating").await["access"], "none");
    assert_eq!(field_level(&u, &standard, "account", "contacts").await["read_only"], true);
    // Поле master-detail открыто всегда.
    let lines = current["fields"]["opportunity_product"].as_array().unwrap();
    assert!(!lines.iter().any(|f| f["name"] == "opportunity_id"), "{lines:?}");

    // fields меняет только названные поля (MC-17): не названное остаётся как было; edit сводного — read.
    let body = json!({ "permissions": current["permissions"],
                       "fields": { "account": { "industry": "read", "fax": "edit", "contacts": "edit" } } });
    let answer = u.ok("root", "PUT", &path, Some(body)).await;
    assert_eq!(answer, u.ok("root", "GET", &path, None).await);
    let level = |name: &str| {
        answer["fields"]["account"].as_array().unwrap().iter().find(|f| f["name"] == name).unwrap()["access"].clone()
    };
    assert_eq!([level("industry"), level("fax"), level("contacts"), level("phone")], ["read", "edit", "read", "edit"]);
    assert_eq!(answer["fields"]["contact"], current["fields"]["contact"]);

    // Без fields права на поля не меняются.
    let body = json!({ "permissions": current["permissions"] });
    assert_eq!(u.ok("root", "PUT", &path, Some(body)).await["fields"], answer["fields"]);

    // Отказы, и ни один ничего не меняет.
    let put = |fields: Value| Some(json!({ "permissions": current["permissions"], "fields": fields }));
    u.refused("root", "PUT", &path, put(json!({ "nope": {} })), "not_found").await;
    let field = u.refused("root", "PUT", &path, put(json!({ "account": { "nope": "read" } })), "unknown_field").await;
    assert_eq!(field, "nope");
    for open in ["name", "owner_id", "created_date"] {
        u.refused("root", "PUT", &path, put(json!({ "account": { open: "read" } })), "validation_failed").await;
    }
    let required = put(json!({ "opportunity": { "stage": "read" } }));
    u.refused("root", "PUT", &path, required, "validation_failed").await;
    let lines = put(json!({ "opportunity_product": { "opportunity_id": "read" } }));
    u.refused("root", "PUT", &path, lines, "validation_failed").await;
    for object in ["app_user", "role"] {
        u.refused("root", "PUT", &path, put(json!({ object: {} })), "validation_failed").await;
    }
    u.refused("root", "PUT", &path, put(json!({ "account": { "fax": "write" } })), "invalid_body").await;
    assert_eq!(u.ok("root", "GET", &path, None).await, answer);
    u.refused("dana", "GET", &path, None, "forbidden").await;
    u.refused("dana", "PUT", &path, put(json!({})), "forbidden").await;
    u.refused("root", "GET", "roles/00e000000000000AAA/permissions", None, "not_found").await;
}

/// Уровни всех настраиваемых полей по ответу `GET`/`PUT /api/roles/{id}/permissions`:
/// `объект.поле` → уровень.
fn field_levels(rights: &Value) -> std::collections::BTreeMap<String, String> {
    let mut levels = std::collections::BTreeMap::new();
    for (object, list) in rights["fields"].as_object().unwrap() {
        for f in list.as_array().unwrap() {
            levels.insert(format!("{object}.{}", f["name"].as_str().unwrap()), f["access"].as_str().unwrap().to_string());
        }
    }
    levels
}

/// Строк `crm.field_permission` у роли на поле.
async fn field_permission_rows(db: &PgPool, role: &str, object: &str, field: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM crm.field_permission
          WHERE role_id = $1 AND object_rel = ('crm.' || $2)::regclass AND column_name = $3",
    )
    .bind(role)
    .bind(object)
    .bind(field)
    .fetch_one(db)
    .await
    .unwrap()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn saving_a_role_changes_only_the_named_fields(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let role = u.create("root", "role", json!({ "name": "Mixed" })).await;
    let path = format!("roles/{role}/permissions");
    let permissions = json!({ "account": full(), "contact": full() });
    let put = |fields: Value| Some(json!({ "permissions": permissions, "fields": fields }));
    let before = u.ok("root", "PUT", &path,
        put(json!({ "account": { "industry": "edit", "fax": "read", "phone": "edit" }, "contact": { "salutation": "read" } })))
        .await;
    let mut expected = field_levels(&before);
    assert_eq!((&expected["account.industry"], &expected["account.fax"], &expected["contact.salutation"]),
               (&"edit".to_string(), &"read".to_string(), &"read".to_string()));

    // Названо одно поле — остальные уровни роли прежние, в том числе на другом объекте.
    let answer = u.ok("root", "PUT", &path, put(json!({ "account": { "fax": "edit" } }))).await;
    expected.insert("account.fax".into(), "edit".into());
    assert_eq!(field_levels(&answer), expected);
    assert_eq!(answer, u.ok("root", "GET", &path, None).await);

    // none удаляет строку права.
    assert_eq!(field_permission_rows(&db, &role, "account", "phone").await, 1);
    let answer = u.ok("root", "PUT", &path, put(json!({ "account": { "phone": "none" } }))).await;
    expected.insert("account.phone".into(), "none".into());
    assert_eq!(field_levels(&answer), expected);
    assert_eq!(field_permission_rows(&db, &role, "account", "phone").await, 0);

    // Пустой fields, объект без полей и тело без fields ничего не меняют.
    for body in [put(json!({})), put(json!({ "account": {} })), Some(json!({ "permissions": permissions }))] {
        assert_eq!(field_levels(&u.ok("root", "PUT", &path, body).await), expected);
    }
}

/// Карточка роли, открытая давно, не закрывает поле, ставшее настраиваемым после её
/// загрузки (MC-17): ни сохранением полного старого набора, ни сохранением изменённого.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_stale_role_card_keeps_fields_that_became_configurable_after_it_was_loaded(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let role = u.create("root", "role", json!({ "name": "Stale" })).await;
    let path = format!("roles/{role}/permissions");
    u.ok("root", "PUT", &path, Some(json!({ "permissions": { "account": full() } }))).await;
    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "tier", "type": "text", "label": "Tier",
        "required": true }))).await;
    // Карточка «загружена»: tier обязательно и в ней его нет.
    let card = u.ok("root", "GET", &path, None).await;
    assert!(!field_levels(&card).contains_key("account.tier"));

    // Поле перестало быть обязательным и получило права; новое поле открыли роли.
    u.ok("root", "PATCH", "objects/account/fields/tier", Some(json!({ "required": false }))).await;
    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "rating", "type": "text", "label": "Rating" })))
        .await;
    u.ok("root", "PUT", &path, Some(json!({ "permissions": card["permissions"], "fields": { "account": { "rating": "read" } } })))
        .await;
    assert_eq!(field_level(&u, &role, "account", "tier").await["access"], "edit");

    // Старая карточка сохраняет полный старый набор: ни tier, ни rating в нём нет.
    let old: serde_json::Map<String, Value> = card["fields"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(object, list)| {
            let levels: serde_json::Map<String, Value> = list.as_array().unwrap().iter()
                .map(|f| (f["name"].as_str().unwrap().to_string(), f["access"].clone()))
                .collect();
            (object.clone(), Value::Object(levels))
        })
        .collect();
    let answer = u.ok("root", "PUT", &path, Some(json!({ "permissions": card["permissions"], "fields": old }))).await;
    let levels = field_levels(&answer);
    assert_eq!((levels["account.tier"].as_str(), levels["account.rating"].as_str()), ("edit", "read"));
    // И только изменённое — тоже.
    let changed = json!({ "permissions": card["permissions"], "fields": { "account": { "industry": "read" } } });
    let levels = field_levels(&u.ok("root", "PUT", &path, Some(changed)).await);
    assert_eq!((levels["account.tier"].as_str(), levels["account.rating"].as_str(), levels["account.industry"].as_str()),
               ("edit", "read", "read"));
}

/// Два администратора правят разные поля роли по очереди, каждый — со своего старого снимка:
/// сохраняются обе правки.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn two_administrators_change_different_fields_of_a_role(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Shared", json!({ "account": full(), "contact": full() })).await;
    let path = format!("roles/{role}/permissions");
    let first = u.ok("root", "GET", &path, None).await;
    let second = u.ok("root", "GET", &path, None).await;
    let mut expected = field_levels(&first);

    u.ok("root", "PUT", &path, Some(json!({ "permissions": first["permissions"],
        "fields": { "account": { "industry": "read" } } }))).await;
    let answer = u.ok("root", "PUT", &path, Some(json!({ "permissions": second["permissions"],
        "fields": { "account": { "fax": "none" }, "contact": { "salutation": "read" } } }))).await;
    expected.insert("account.industry".into(), "read".into());
    expected.insert("account.fax".into(), "none".into());
    expected.insert("contact.salutation".into(), "read".into());
    assert_eq!(field_levels(&answer), expected);
}

/// Карточка называет поле, которое за это время удалили или сделали обязательным: отказ с
/// этим полем, и ничего не меняется — ни другие поля запроса, ни права на объекты.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn saving_a_role_with_a_field_gone_or_always_open_changes_nothing(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    for name in ["rating", "tier"] {
        u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": name, "type": "text", "label": name })))
            .await;
    }
    let role = u.give_role("dana", "Gone", json!({ "account": full(), "contact": full() })).await;
    let path = format!("roles/{role}/permissions");
    let card = u.ok("root", "GET", &path, None).await;
    let mut permissions = card["permissions"].clone();
    permissions["contact"] = json!({ "read": false, "create": false, "edit": false, "delete": false });

    u.ok("root", "DELETE", "objects/account/fields/rating", None).await;
    let before = u.ok("root", "GET", &path, None).await;
    let body = json!({ "permissions": permissions, "fields": { "account": { "fax": "read", "rating": "read" } } });
    assert_eq!(u.refused("root", "PUT", &path, Some(body), "unknown_field").await, "rating");
    assert_eq!(u.ok("root", "GET", &path, None).await, before);

    u.ok("root", "PATCH", "objects/account/fields/tier", Some(json!({ "required": true }))).await;
    let before = u.ok("root", "GET", &path, None).await;
    let body = json!({ "permissions": permissions, "fields": { "account": { "fax": "read", "tier": "read" } } });
    assert_eq!(u.refused("root", "PUT", &path, Some(body), "validation_failed").await, "tier");
    assert_eq!(u.ok("root", "GET", &path, None).await, before);
    assert_eq!(before["permissions"]["contact"]["read"], true);
    assert_eq!(field_levels(&before)["account.fax"], "edit");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn new_fields_are_hidden_until_the_role_opens_them(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let standard = u.role_of("dana").await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "industry": "Banking" })).await;
    let acme_path = format!("records/account/{acme}");
    // Стандартные поля открыты ролям миграцией.
    assert_eq!(u.ok("dana", "GET", &acme_path, None).await["industry"], "Banking");

    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "rating", "type": "text", "label": "Rating" })))
        .await;
    u.ok("root", "PATCH", &acme_path, Some(json!({ "rating": "Hot" }))).await;
    assert!(!field_names(&u.ok("dana", "GET", "objects/account", None).await).contains(&"rating".to_string()));
    assert!(!has_key(&u.ok("dana", "GET", &acme_path, None).await, "rating"));
    assert_eq!(u.ok("root", "GET", &acme_path, None).await["rating"], "Hot", "the administrator sees every field");
    // Новая роль не видит ни одного настраиваемого поля.
    let fresh = u.create("root", "role", json!({ "name": "Fresh" })).await;
    let fresh_fields = u.ok("root", "GET", &format!("roles/{fresh}/permissions"), None).await["fields"].clone();
    assert!(fresh_fields.as_object().unwrap().values().flat_map(|l| l.as_array().unwrap()).all(|f| f["access"] == "none"));

    set_fields(&u, &standard, "account", json!({ "rating": "edit" })).await;
    assert_eq!(u.ok("dana", "GET", &acme_path, None).await["rating"], "Hot");
    u.ok("dana", "PATCH", &acme_path, Some(json!({ "rating": "Cold" }))).await;

    // Обязательное поле открыто всегда; сняли обязательность у поля, которое уже было
    // настраиваемым, — оно возвращается к ролям как было (MC-17): настроенное остаётся, роль без
    // настройки поля не получает. Поле, созданное обязательным, — field_required_once_opens_to_every_role.
    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "tier", "type": "text", "label": "Tier" }))).await;
    u.ok("root", "PATCH", "objects/account/fields/tier", Some(json!({ "required": false }))).await;
    assert_eq!(field_level(&u, &standard, "account", "tier").await["access"], "none", "only taking off the flag opens");
    set_fields(&u, &standard, "account", json!({ "tier": "read" })).await;
    u.ok("root", "PATCH", &acme_path, Some(json!({ "tier": "Gold" }))).await;
    u.ok("root", "PATCH", "objects/account/fields/tier", Some(json!({ "required": true }))).await;
    assert_eq!(u.ok("dana", "GET", &acme_path, None).await["tier"], "Gold");
    u.ok("dana", "PATCH", &acme_path, Some(json!({ "tier": "Silver" }))).await;
    set_fields(&u, &fresh, "account", json!({ "industry": "read" })).await;
    u.ok("root", "PATCH", "objects/account/fields/tier", Some(json!({ "required": false }))).await;
    assert_eq!(field_level(&u, &standard, "account", "tier").await["access"], "read");
    assert_eq!(field_level(&u, &fresh, "account", "tier").await["access"], "none");
    assert_eq!(field_level(&u, &fresh, "account", "industry").await["access"], "read");
    assert_eq!(u.refused("dana", "PATCH", &acme_path, Some(json!({ "tier": "Bronze" })), "read_only_field").await, "tier");
}

/// Снятие обязательности (MC-17): поле, которое роль не видела до того, как оно стало
/// обязательным, после снятия снова скрыто — и от роли, созданной за время обязательности.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn taking_off_required_hides_the_field_again_from_a_role_it_was_hidden_from(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full() })).await;
    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "rating", "type": "text", "label": "Rating" })))
        .await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "rating": "Hot" })).await;
    let acme_path = format!("records/account/{acme}");
    assert!(!has_key(&u.ok("dana", "GET", &acme_path, None).await, "rating"));

    // Обязательное поле открыто всем: dana видит его и меняет.
    u.ok("root", "PATCH", "objects/account/fields/rating", Some(json!({ "required": true }))).await;
    assert_eq!(u.ok("dana", "GET", &acme_path, None).await["rating"], "Hot");
    u.ok("dana", "PATCH", &acme_path, Some(json!({ "rating": "Warm" }))).await;
    let later = u.create("root", "role", json!({ "name": "Later" })).await;

    u.ok("root", "PATCH", "objects/account/fields/rating", Some(json!({ "required": false }))).await;
    assert!(!has_key(&u.ok("dana", "GET", &acme_path, None).await, "rating"));
    assert!(!field_names(&u.ok("dana", "GET", "objects/account", None).await).contains(&"rating".to_string()));
    assert_eq!(field_level(&u, &role, "account", "rating").await["access"], "none");
    assert_eq!(field_level(&u, &later, "account", "rating").await["access"], "none");
    assert_eq!(u.ok("root", "GET", &acme_path, None).await["rating"], "Warm");
}

/// Поле, созданное обязательным, при первом снятии обязательности получают все роли с правом
/// его менять (как до MC-17); дальше оно помнит, что было настраиваемым.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_required_once_opens_to_every_role(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "visit", "label": "Visit" }))).await;
    u.ok("root", "POST", "objects/visit/fields", Some(json!({ "name": "code", "type": "text", "label": "Code",
        "required": true }))).await;
    let role = u.give_role("dana", "Visits", json!({ "visit": full() })).await;
    let other = u.create("root", "role", json!({ "name": "Other" })).await;

    u.ok("root", "PATCH", "objects/visit/fields/code", Some(json!({ "required": false }))).await;
    for r in [&role, &other] {
        assert_eq!(field_level(&u, r, "visit", "code").await["access"], "edit");
    }
    let visit = u.create("dana", "visit", json!({ "name": "V1", "code": "A" })).await;

    // Второй раз — как у поля, которое было настраиваемым: роль, созданная за время
    // обязательности, поля не получает, остальные — как были.
    set_fields(&u, &other, "visit", json!({ "code": "read" })).await;
    u.ok("root", "PATCH", &format!("records/visit/{visit}"), Some(json!({ "code": "B" }))).await;
    u.ok("root", "PATCH", "objects/visit/fields/code", Some(json!({ "required": true }))).await;
    let later = u.create("root", "role", json!({ "name": "Later" })).await;
    u.ok("root", "PATCH", "objects/visit/fields/code", Some(json!({ "required": false }))).await;
    assert_eq!(field_level(&u, &role, "visit", "code").await["access"], "edit");
    assert_eq!(field_level(&u, &other, "visit", "code").await["access"], "read");
    assert_eq!(field_level(&u, &later, "visit", "code").await["access"], "none");
    u.ok("dana", "PATCH", &format!("records/visit/{visit}"), Some(json!({ "code": "C" }))).await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn hidden_and_read_only_fields_in_records(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full(), "contact": full() })).await;
    set_fields(&u, &role, "account", json!({ "industry": "none", "phone": "read" })).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "industry": "Banking", "phone": "1" })).await;
    let acme_path = format!("records/account/{acme}");

    // Описание глазами пользователя; администратору — как было.
    let described = u.ok("dana", "GET", "objects/account", None).await;
    assert!(!field_names(&described).contains(&"industry".to_string()));
    assert_eq!(field(&described, "phone")["read_only"], true);
    assert_eq!(field(&described, "fax")["read_only"], false);
    let full_description = u.ok("root", "GET", "objects/account", None).await;
    assert_eq!(field(&full_description, "industry")["read_only"], false);
    assert_eq!(field(&full_description, "phone")["read_only"], false);

    // Список и карточка: скрытого ключа нет, только читаемое — есть.
    let listed = u.ok("dana", "GET", "records/account", None).await;
    assert!(!has_key(&listed["records"][0], "industry"));
    assert_eq!(listed["records"][0]["phone"], "1");
    let with_access = u.ok("dana", "GET", "records/account?access=true", None).await;
    assert!(!has_key(&with_access["records"][0], "industry"));
    assert_eq!(with_access["records"][0]["_access"]["edit"], true);
    let card = u.ok("dana", "GET", &acme_path, None).await;
    assert!(!has_key(&card, "industry"));
    assert_eq!(card["phone"], "1");
    assert_eq!(u.ok("root", "GET", &acme_path, None).await["industry"], "Banking");
    assert_eq!(u.ok("root", "GET", "records/account", None).await["records"][0]["industry"], "Banking");

    // Запись: скрытое — unknown_field, только чтение — read_only_field; оба с полем.
    for (body, code, name) in [(json!({ "name": "X", "industry": "Retail" }), "unknown_field", "industry"),
                               (json!({ "name": "X", "phone": "2" }), "read_only_field", "phone")] {
        assert_eq!(u.refused("dana", "POST", "records/account", Some(body.clone()), code).await, name);
        assert_eq!(u.refused("dana", "PATCH", &acme_path, Some(body.clone()), code).await, name);
        let results = batch(&u, "dana", "account", false, json!([body, { "id": acme, "fax": "3" }])).await;
        assert_eq!(record_error(&results[0]), (code, name));
        assert_eq!(results[1]["action"], "updated");
    }
    assert_eq!(u.ok("root", "GET", &acme_path, None).await["industry"], "Banking");

    // Триггер ставит закрытые пользователю поля; ответ на сохранение — без скрытого.
    add_trigger(&u, "account", "Defaults", "before insert",
        "if (record.name === 'Globex') { record.industry = 'Retail'; record.phone = '5'; }").await;
    let globex = u.ok("dana", "POST", "records/account", Some(json!({ "name": "Globex", "fax": "7" }))).await;
    assert!(!has_key(&globex, "industry"));
    assert_eq!(globex["phone"], "5");
    let globex_path = format!("records/account/{}", globex["id"].as_str().unwrap());
    assert_eq!(u.ok("root", "GET", &globex_path, None).await["industry"], "Retail");
    let saved = u.ok("dana", "PATCH", &globex_path, Some(json!({ "fax": "8" }))).await;
    assert!(!has_key(&saved, "industry"));
    assert_eq!(saved["fax"], "8");

    // Фильтр, порядок и колонки: скрытое неизвестно, только читаемое работает.
    let filter = |field: &str, value: &str| {
        percent_encode(&json!({ "conditions": [{ "field": field, "op": "eq", "value": value }] }).to_string())
    };
    for params in [format!("filter={}", filter("industry", "Banking")), "sort=industry".to_string(),
                   "sort=-industry".to_string(), "include=industry".to_string()] {
        let field = u.refused("dana", "GET", &format!("records/account?{params}"), None, "unknown_field").await;
        assert_eq!(field, "industry", "{params}");
        u.ok("root", "GET", &format!("records/account?{params}"), None).await;
    }
    let by_phone = u.ok("dana", "GET", &format!("records/account?sort=-phone&filter={}", filter("phone", "1")), None).await;
    assert_eq!(by_phone["total"], 1);

    // Поля связанной записи и путь через скрытую ссылку.
    u.create("root", "contact", json!({ "last_name": "Smith", "account_id": acme })).await;
    for params in [format!("filter={}", filter("account_id.industry", "Banking")), "sort=account_id.industry".to_string(),
                   "include=account_id.industry".to_string()] {
        let field = u.refused("dana", "GET", &format!("records/contact?{params}"), None, "unknown_field").await;
        assert_eq!(field, "account_id.industry", "{params}");
        u.ok("root", "GET", &format!("records/contact?{params}"), None).await;
    }
    let contacts = u.ok("dana", "GET", "records/contact?include=account_id.phone&sort=account_id.phone", None).await;
    assert_eq!(contacts["records"][0]["account_id.phone"], "1");
    let included = u.ok("root", "GET", "records/contact?include=account_id.industry", None).await;
    assert_eq!(included["records"][0]["account_id.industry"], "Banking");

    let children = |described: &Value| -> Vec<String> {
        described["child_relationships"].as_array().unwrap().iter().map(|r| format!("{}.{}", r["object"], r["field"]))
            .map(|s| s.replace('"', "")).collect()
    };
    assert!(children(&u.ok("dana", "GET", "objects/account", None).await).contains(&"contact.account_id".to_string()));
    set_fields(&u, &role, "contact", json!({ "account_id": "none" })).await;
    for params in [format!("filter={}", filter("account_id", &acme)),
                   format!("filter={}", filter("account_id.name", "Acme")),
                   "sort=account_id".to_string(), "sort=account_id.name".to_string(),
                   "include=account_id.name".to_string(), "include=account_id.phone".to_string()] {
        u.refused("dana", "GET", &format!("records/contact?{params}"), None, "unknown_field").await;
    }
    assert!(!has_key(&u.ok("dana", "GET", "records/contact", None).await["records"][0], "account_id"));
    let account_children = children(&u.ok("dana", "GET", "objects/account", None).await);
    assert!(!account_children.contains(&"contact.account_id".to_string()), "{account_children:?}");
    assert!(children(&u.ok("root", "GET", "objects/account", None).await).contains(&"contact.account_id".to_string()));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn hidden_fields_leave_history_and_search(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full() })).await;
    for name in ["industry", "phone"] {
        u.ok("root", "PATCH", &format!("objects/account/fields/{name}"), Some(json!({ "track_history": true }))).await;
    }
    u.ok("root", "PATCH", "objects/account/fields/description", Some(json!({ "searchable": true }))).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "description": "zephyr" })).await;
    let history_path = format!("records/account/{acme}/history");
    u.ok("root", "PATCH", &format!("records/account/{acme}"), Some(json!({ "industry": "Banking", "phone": "1" }))).await;
    set_fields(&u, &role, "account", json!({ "industry": "none", "phone": "read", "description": "none" })).await;

    // История: строк о скрытом поле нет, события записи остаются.
    let rows = |answer: &Value| -> Vec<String> {
        answer["rows"].as_array().unwrap().iter().map(|r| format!("{} {}", r["event"], r["field"])).collect()
    };
    let mine = u.ok("dana", "GET", &history_path, None).await;
    assert_eq!(rows(&mine), ["\"changed\" \"phone\"", "\"created\" null"]);
    assert_eq!(mine["total"], 2);
    let all = u.ok("root", "GET", &history_path, None).await;
    assert_eq!(all["total"], 3);

    // Поиск: по скрытому полю не ищет и совпадение по нему не показывает.
    assert!(search(&u, "dana", "q=zephyr").await["groups"].as_array().unwrap().is_empty());
    assert_eq!(search(&u, "root", "q=zephyr").await["groups"][0]["records"][0]["match"]["field"], "description");
    let answer = search(&u, "dana", "q=acme%20zephyr").await;
    assert!(answer["groups"].as_array().unwrap().is_empty(), "{answer}");
    let answer = search(&u, "dana", "q=acme").await;
    assert_eq!(answer["groups"][0]["records"][0]["match"], Value::Null);
    set_fields(&u, &role, "account", json!({ "description": "read" })).await;
    assert_eq!(search(&u, "dana", "q=zephyr").await["groups"][0]["records"][0]["match"]["field"], "description");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_sees_fields_as_the_user_does(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full(), "contact": full() })).await;
    external_id(&u, "account", "account_number", true).await;
    u.create("root", "account", json!({ "name": "Acme", "account_number": "K-1" })).await;
    set_fields(&u, &role, "account", json!({ "industry": "none", "phone": "read" })).await;

    let body = |rows: Value| Some(json!({ "mode": "insert", "rows": rows }));
    let import_path = "records/account/import";
    let field = u.refused("dana", "POST", import_path, body(json!([{ "name": "A", "industry": "x" }])), "unknown_field");
    assert_eq!(field.await, "industry");
    let field = u.refused("dana", "POST", import_path, body(json!([{ "name": "A", "phone": "1" }])), "read_only_field");
    assert_eq!(field.await, "phone");

    // Ключ, скрытый от пользователя: ни ключом строк, ни для поиска записи за ссылкой.
    let rows = json!([{ "account_id": "K-1", "last_name": "Smith" }]);
    let results = import(&u, "dana", "contact", "insert", rows.clone()).await;
    assert_eq!(results[0]["action"], "created", "the key is visible yet");
    let upsert = json!({ "mode": "upsert", "key": "account_number", "rows": [{ "account_number": "K-1", "fax": "1" }] });
    u.ok("dana", "POST", "records/account/import", Some(upsert.clone())).await;
    set_fields(&u, &role, "account", json!({ "account_number": "none" })).await;
    let field = u.refused("dana", "POST", "records/account/import", Some(upsert), "invalid_key").await;
    assert_eq!(field, "key");
    let results = import(&u, "dana", "contact", "insert", rows.clone()).await;
    assert_eq!(record_error(&results[0]).0, "invalid_reference", "{results:?}");
    let results = import(&u, "root", "contact", "insert", rows).await;
    assert_eq!(results[0]["action"], "created");
}

/// Ключ, который роль только читает, — способ найти запись, а не правка (MC-17): строка, чей
/// ключ нашёл запись, правит её; не нашёл — ошибка строки, запись не создаётся; пустой ключ —
/// создаёт запись без ключа. Прочие колонки только для чтения — по-прежнему отказ запросу.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_finds_records_by_a_key_the_role_only_reads(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full() })).await;
    external_id(&u, "account", "account_number", true).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "account_number": "K-1" })).await;
    set_fields(&u, &role, "account", json!({ "account_number": "read", "phone": "read" })).await;

    let results = import_by_key(&u, "dana", "account", "account_number", json!([
        { "account_number": " k-1 ", "fax": "1" },
        { "account_number": "K-2", "name": "Globex" },
        { "account_number": "", "name": "Keyless" },
        { "name": "No key column" },
    ])).await;
    assert_eq!((&results[0]["action"], &results[0]["id"]), (&json!("updated"), &json!(acme)), "{results:?}");
    assert_eq!(row_error(&results[1]), ("read_only_field", "account_number"));
    assert_eq!(results[1]["error"]["message"],
        "no record that you can edit has this Account Number, and you cannot set the Account Number of a new record");
    assert_eq!((&results[2]["action"], &results[3]["action"]), (&json!("created"), &json!("created")), "{results:?}");
    let saved = u.ok("root", "GET", &format!("records/account/{acme}"), None).await;
    assert_eq!((&saved["account_number"], &saved["fax"]), (&json!("K-1"), &json!("1")));
    let keyless = u.ok("root", "GET", &format!("records/account/{}", results[2]["id"].as_str().unwrap()), None).await;
    assert_eq!(keyless["account_number"], Value::Null);
    let mut names = u.listed("root", "account").await;
    names.sort();
    assert_eq!(names, ["Acme", "Keyless", "No key column"]);

    // Прочие колонки только для чтения и та же колонка не ключом — отказ всему запросу, как раньше.
    let refuse = |body: Value, field: &'static str| {
        let u = &u;
        async move {
            assert_eq!(u.refused("dana", "POST", "records/account/import", Some(body), "read_only_field").await, field);
        }
    };
    refuse(json!({ "mode": "upsert", "key": "account_number", "rows": [{ "account_number": "K-1", "phone": "1" }] }),
        "phone").await;
    refuse(json!({ "mode": "insert", "rows": [{ "name": "X", "account_number": "K-9" }] }), "account_number").await;
    refuse(json!({ "mode": "upsert", "rows": [{ "id": acme, "account_number": "K-9" }] }), "account_number").await;
}

/// Ключ, который роль только читает, не раскрывает существования записей (MC-17): чужая невидимая запись,
/// запись, которую видно, но не правят, запись в корзине и записи нет — одна и та же ошибка строки.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_by_a_read_only_key_does_not_reveal_records(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full() })).await;
    external_id(&u, "account", "account_number", true).await;
    let hidden = u.create("root", "account", json!({ "name": "Hidden", "account_number": "H-1" })).await;
    let binned = u.create("root", "account", json!({ "name": "Binned", "account_number": "B-1" })).await;
    u.ok("root", "DELETE", &format!("records/account/{binned}"), None).await;
    let own = u.create("dana", "account", json!({ "name": "Own", "account_number": "D-1" })).await;
    set_fields(&u, &role, "account", json!({ "account_number": "read" })).await;

    let rows = json!([
        { "account_number": "H-1", "fax": "1" },
        { "account_number": "B-1", "fax": "1" },
        { "account_number": "N-1", "fax": "1" },
    ]);
    let expected = "no record that you can edit has this Account Number, and you cannot set the Account Number of a new record";
    // Невидимая запись (private), затем видимая без права правки (read): три строки неотличимы целиком.
    for sharing in ["private", "read"] {
        u.share("account", sharing).await;
        let results = import_by_key(&u, "dana", "account", "account_number", rows.clone()).await;
        assert_eq!(row_error(&results[0]), ("read_only_field", "account_number"), "{sharing}: {results:?}");
        assert_eq!(results[0]["error"]["message"], expected, "{sharing}");
        assert_eq!(results[0]["error"], results[1]["error"], "{sharing}: {results:?}");
        assert_eq!(results[1]["error"], results[2]["error"], "{sharing}: {results:?}");
        // Ничего не создано и не изменено.
        let mut names = u.listed("root", "account").await;
        names.sort();
        assert_eq!(names, ["Hidden", "Own"], "{sharing}");
        assert_eq!(u.ok("root", "GET", &format!("records/account/{hidden}"), None).await["fax"], Value::Null);
    }
    // Своя запись по ключу по-прежнему правится.
    let results = import_by_key(&u, "dana", "account", "account_number", json!([{ "account_number": "d-1", "fax": "2" }])).await;
    assert_eq!((&results[0]["action"], &results[0]["id"]), (&json!("updated"), &json!(own)), "{results:?}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn errors_do_not_name_hidden_fields(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full(), "contact": full() })).await;
    set_fields(&u, &role, "account", json!({ "industry": "none", "account_number": "none", "phone": "read" })).await;
    add_rule(&u, "account", "A: no mining", json!([{ "field": "industry", "op": "eq", "value": "Mining" }]),
             "No mining", Some("industry")).await;
    add_rule(&u, "account", "B: no mines", json!([{ "field": "name", "op": "eq", "value": "Mine" }]),
             "No mines", Some("phone")).await;
    add_trigger(&u, "account", "Mining", "before insert", "if (record.name === 'Mine') record.industry = 'Mining';").await;

    // Ошибка правила по скрытому полю — без поля, по видимому — с полем.
    let (_, answer) = u.call("dana", "POST", "records/account", Some(json!({ "name": "Mine" }))).await;
    assert_eq!(error_code(&answer), "validation_failed", "{answer}");
    assert_eq!(answer["error"]["errors"], json!([{ "message": "No mining", "field": null },
                                                  { "message": "No mines", "field": "phone" }]));
    assert_eq!(answer["error"]["field"], Value::Null);
    // Текст правила написал администратор: он остаётся, сводный текст согласован с элементами.
    assert_eq!(answer["error"]["message"], "No mining; No mines");
    let (_, answer) = u.call("root", "POST", "records/account", Some(json!({ "name": "Mine" }))).await;
    assert_eq!(answer["error"]["field"], "industry");
    let results = batch(&u, "dana", "account", false, json!([{ "name": "Mine" }])).await;
    assert_eq!(results[0]["error"]["errors"][0]["field"], Value::Null);

    // Дубль скрытого ключа — без поля; триггеру (системный доступ) — с полем.
    external_id(&u, "account", "account_number", true).await;
    u.create("root", "account", json!({ "name": "Acme", "account_number": "K-1" })).await;
    add_trigger(&u, "account", "Key", "before insert", "if (record.name === 'Twin') record.account_number = 'K-1';").await;
    let (_, answer) = u.call("dana", "POST", "records/account", Some(json!({ "name": "Twin" }))).await;
    assert_eq!(error_code(&answer), "duplicate_value", "{answer}");
    assert_eq!(answer["error"]["field"], Value::Null);
    // Текст сервера не называет ни поля, ни значения.
    assert_eq!(answer["error"]["message"], "another record already has the same value in a field you have no access to");
    let (_, answer) = u.call("root", "POST", "records/account", Some(json!({ "name": "Twin" }))).await;
    assert_eq!(answer["error"]["field"], "account_number");
    assert!(answer["error"]["message"].as_str().unwrap().contains("K-1"), "{answer}");
    add_trigger(&u, "contact", "Copy", "before insert",
        "try { db.insert('account', { name: 'Twin' }); } catch (e) { record.title = `${e.code}:${e.field}`; }").await;
    let contact = u.ok("dana", "POST", "records/contact", Some(json!({ "last_name": "Smith" }))).await;
    assert_eq!(contact["title"], "duplicate_value:account_number");
}

/// Описание поля `name` объекта.
fn described_field<'a>(described: &'a Value, name: &str) -> &'a Value {
    described["fields"].as_array().unwrap().iter().find(|f| f["name"] == name).unwrap_or_else(|| panic!("no {name}"))
}

/// Делает `kind` зависимым пиклистом с управляющим флажком `active`.
async fn depend_kind_on_active(db: &PgPool) {
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await.unwrap();
    sqlx::query(
        "UPDATE crm.field SET controlling_field = 'active'
          WHERE object_rel = 'crm.gizmo'::regclass AND column_name = 'kind'",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crm.picklist_dependency
         VALUES ('crm.gizmo', 'kind', 'true', 'a'), ('crm.gizmo', 'kind', 'false', 'b')",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn describe_does_not_name_a_hidden_controlling_field(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    depend_kind_on_active(&db).await;
    let role = u.give_role("dana", "Gizmos", json!({ "gizmo": full() })).await;

    let seen = u.ok("dana", "GET", "objects/gizmo", None).await;
    assert_eq!(described_field(&seen, "kind")["controlling_field"], "active");
    assert_eq!(described_field(&seen, "kind")["dependencies"], json!({ "true": ["a"], "false": ["b"] }));

    set_fields(&u, &role, "gizmo", json!({ "active": "none" })).await;
    let seen = u.ok("dana", "GET", "objects/gizmo", None).await;
    assert!(!field_names(&seen).contains(&"active".to_string()));
    // Как у независимого пиклиста: ни имени управляющего поля, ни его значений.
    let kind = described_field(&seen, "kind");
    let independent = described_field(&seen, "tags");
    assert_eq!((&kind["controlling_field"], &kind["dependencies"]), (&Value::Null, &Value::Null), "{kind}");
    assert_eq!((&independent["controlling_field"], &independent["dependencies"]), (&Value::Null, &Value::Null));
    assert!(!seen.to_string().contains("\"true\":[\"a\"]"), "{seen}");
    let admin = u.ok("root", "GET", "objects/gizmo", None).await;
    assert_eq!(described_field(&admin, "kind")["controlling_field"], "active");
    assert_eq!(described_field(&admin, "kind")["dependencies"], json!({ "true": ["a"], "false": ["b"] }));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_does_not_check_a_hidden_controlling_field(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    depend_kind_on_active(&db).await;
    let role = u.give_role("dana", "Gizmos", json!({ "gizmo": full() })).await;
    let hidden_id = u.create("root", "gizmo", json!({ "name": "Old", "active": true })).await;
    let rows = || json!([{ "name": "A", "kind": "a" }, { "name": "B", "kind": "b" }]);

    // Видимое управляющее поле: «a» при снятом флажке — ошибка с его именем.
    let results = import(&u, "dana", "gizmo", "insert", rows()).await;
    assert_eq!(results[0]["error"]["code"], "invalid_value", "{results:?}");
    assert!(results[0]["error"]["message"].as_str().unwrap().contains("\"active\""));
    assert!(results[1].get("error").is_none(), "{results:?}");

    // Скрытое: значения не проверяются, ошибки нет, имя поля недостижимо.
    set_fields(&u, &role, "gizmo", json!({ "active": "none" })).await;
    let results = import(&u, "dana", "gizmo", "insert", rows()).await;
    assert!(results.iter().all(|r| r.get("error").is_none()), "{results:?}");
    let rows = json!([{ "id": hidden_id, "kind": "b" }, { "id": hidden_id, "kind": "a" }]);
    let results = import(&u, "dana", "gizmo", "upsert", rows).await;
    assert!(results.iter().all(|r| r.get("error").is_none()), "{results:?}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn describe_hides_a_rollup_over_hidden_fields(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    let total = json!({ "name": "total", "type": "rollup", "label": "Total",
                        "rollup": { "object": "gizmo", "relationship": "account_id", "function": "sum", "field": "qty" } });
    u.ok("root", "POST", "objects/account/fields", Some(total)).await;
    let role = u.give_role("dana", "Accounts", json!({ "account": full(), "gizmo": full() })).await;
    let rollup_of = |seen: &Value| described_field(seen, "total").clone();

    let seen = rollup_of(&u.ok("dana", "GET", "objects/account", None).await);
    assert_eq!(seen["rollup"]["field"], "qty", "{seen}");
    // Суммируемое поле, затем связь, затем весь дочерний объект скрыты.
    set_fields(&u, &role, "gizmo", json!({ "qty": "none" })).await;
    let seen = rollup_of(&u.ok("dana", "GET", "objects/account", None).await);
    assert_eq!((&seen["rollup"], &seen["read_only"]), (&Value::Null, &json!(true)), "{seen}");
    set_fields(&u, &role, "gizmo", json!({ "qty": "edit", "account_id": "none" })).await;
    let seen = rollup_of(&u.ok("dana", "GET", "objects/account", None).await);
    assert_eq!(seen["rollup"], Value::Null, "{seen}");
    set_fields(&u, &role, "gizmo", json!({ "account_id": "edit" })).await;
    assert_eq!(rollup_of(&u.ok("dana", "GET", "objects/account", None).await)["rollup"]["field"], "qty");
    let path = format!("roles/{role}/permissions");
    let current = u.ok("root", "GET", &path, None).await;
    let mut permissions = current["permissions"].clone();
    permissions["gizmo"] = json!({ "read": false, "create": false, "edit": false, "delete": false });
    let fields: Value = serde_json::from_value(json!({ "account": current["fields"]["account"].as_array().unwrap().iter()
        .map(|f| (f["name"].as_str().unwrap().to_string(), json!("edit"))).collect::<serde_json::Map<_, _>>() })).unwrap();
    u.ok("root", "PUT", &path, Some(json!({ "permissions": permissions, "fields": fields }))).await;
    let seen = rollup_of(&u.ok("dana", "GET", "objects/account", None).await);
    assert_eq!(seen["rollup"], Value::Null, "{seen}");
    // Администратору — как есть.
    assert_eq!(rollup_of(&u.ok("root", "GET", "objects/account", None).await)["rollup"]["field"], "qty");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn trigger_rejections_after_save_keep_the_text_but_not_a_hidden_field(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full() })).await;
    set_fields(&u, &role, "account", json!({ "industry": "none" })).await;
    add_trigger(&u, "account", "Late", "after insert", "fail('Late says no', 'industry');").await;
    let (_, answer) = u.call("dana", "POST", "records/account", Some(json!({ "name": "A" }))).await;
    assert_eq!(error_code(&answer), "trigger_rejected", "{answer}");
    assert_eq!((&answer["error"]["field"], &answer["error"]["message"]), (&Value::Null, &json!("Late says no")));
    let (_, answer) = u.call("root", "POST", "records/account", Some(json!({ "name": "A" }))).await;
    assert_eq!(answer["error"]["field"], "industry");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn server_texts_about_a_hidden_field_are_generic(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    let role = u.give_role("dana", "Gizmos", json!({ "gizmo": full() })).await;
    set_fields(&u, &role, "gizmo", json!({ "qty": "none" })).await;
    // Триггер поставил скрытому числу негодное значение: ошибка приведения типа.
    add_trigger(&u, "gizmo", "Bad", "before insert", "if (record.name === 'Bad') record.qty = [1];").await;
    let (_, answer) = u.call("dana", "POST", "records/gizmo", Some(json!({ "name": "Bad" }))).await;
    assert_eq!(error_code(&answer), "invalid_value", "{answer}");
    assert_eq!(answer["error"]["field"], Value::Null, "{answer}");
    assert_eq!(answer["error"]["message"], "a value set automatically was rejected");
    let (_, answer) = u.call("root", "POST", "records/gizmo", Some(json!({ "name": "Bad" }))).await;
    assert_eq!(answer["error"]["field"], "qty", "{answer}");

    // Значение не того типа: база не называет колонку, сервер находит её сам.
    add_trigger(&u, "gizmo", "Worse", "before insert", "if (record.name === 'Worse') record.qty = 'many';").await;
    let (_, answer) = u.call("dana", "POST", "records/gizmo", Some(json!({ "name": "Worse" }))).await;
    assert_eq!(error_code(&answer), "invalid_value", "{answer}");
    assert_eq!(answer["error"]["field"], Value::Null, "{answer}");
    assert_eq!(answer["error"]["message"], "a value set automatically was rejected");
    assert!(!answer.to_string().contains("many"), "{answer}");
    // Администратору, как и раньше, без поля, но с полным текстом.
    let (_, answer) = u.call("root", "POST", "records/gizmo", Some(json!({ "name": "Worse" }))).await;
    assert_eq!(answer["error"]["field"], Value::Null, "{answer}");
    assert!(answer["error"]["message"].as_str().unwrap().contains("many"), "{answer}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn delete_and_undelete_trigger_errors_do_not_name_hidden_fields(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full() })).await;
    set_fields(&u, &role, "account", json!({ "industry": "none" })).await;
    let before = add_trigger(&u, "account", "Keep", "before delete", "fail('Keep it', 'industry');").await;
    let id = u.create("dana", "account", json!({ "name": "A" })).await;
    let path = format!("records/account/{id}");
    let (_, answer) = u.call("dana", "DELETE", &path, None).await;
    assert_eq!(error_code(&answer), "trigger_rejected", "{answer}");
    assert_eq!((&answer["error"]["field"], &answer["error"]["message"]), (&Value::Null, &json!("Keep it")));
    let (_, answer) = u.call("root", "DELETE", &path, None).await;
    assert_eq!(answer["error"]["field"], "industry");

    // После удаления.
    u.ok("root", "DELETE", &format!("objects/account/triggers/{before}"), None).await;
    add_trigger(&u, "account", "Tell", "after delete", "fail('Tell it', 'industry');").await;
    let (_, answer) = u.call("dana", "DELETE", &path, None).await;
    assert_eq!((&answer["error"]["field"], &answer["error"]["message"]), (&Value::Null, &json!("Tell it")), "{answer}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn undelete_trigger_errors_do_not_name_hidden_fields(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full() })).await;
    set_fields(&u, &role, "account", json!({ "industry": "none" })).await;
    let id = u.create("dana", "account", json!({ "name": "A" })).await;
    u.ok("dana", "DELETE", &format!("records/account/{id}"), None).await;
    add_trigger(&u, "account", "Back", "after undelete", "fail('Stay away', 'industry');").await;
    let path = format!("records/account/{id}/undelete");
    let (_, answer) = u.call("dana", "POST", &path, None).await;
    assert_eq!(error_code(&answer), "trigger_rejected", "{answer}");
    assert_eq!((&answer["error"]["field"], &answer["error"]["message"]), (&Value::Null, &json!("Stay away")));
    let (_, answer) = u.call("root", "POST", &path, None).await;
    assert_eq!(answer["error"]["field"], "industry");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_hidden_view_condition_error_does_not_name_the_field(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full() })).await;
    u.create("root", "account", json!({ "name": "Acme", "industry": "Banking" })).await;
    let view = u.ok("root", "POST", "objects/account/views", Some(json!({ "label": "Shared", "shared": true,
        "filter": { "conditions": [{ "field": "industry", "op": "eq", "value": "Banking" }] } }))).await;
    let id = view["id"].as_str().unwrap();
    set_fields(&u, &role, "account", json!({ "industry": "none" })).await;
    assert_eq!(shown(&u, "dana", "account", &format!("view={id}")).await, "Acme");
    // Условие по полю, которого в объекте больше нет: ошибка разбора скрытых условий.
    as_system(&db, "UPDATE crm.list_view SET filter = jsonb_set(filter, '{conditions,0,op}', '\"nonsense\"') WHERE id::text = $1", id).await;
    let (status, answer) = u.call("dana", "GET", &format!("records/account?view={id}"), None).await;
    let text = answer.to_string();
    assert!(answer["error"].is_object(), "{answer}");
    assert!(!text.contains("industry") && !text.contains("nonsense") && !text.contains("Banking"), "{answer}");
    // Свой код (MC-17), статус — исходной ошибки разбора (`invalid_filter`, 400).
    assert_eq!((status, error_code(&answer)), (StatusCode::BAD_REQUEST, "view_unavailable"), "{answer}");
    assert_eq!(answer["error"]["field"], Value::Null);
    assert_eq!(answer["error"]["message"],
        "this list view cannot be shown: one of its conditions is not available to you");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn lead_conversion_flag_is_always_open(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let lead = u.create("root", "lead", json!({ "last_name": "Lee", "company": "Lee Co" })).await;
    // Роль без единой строки прав на поля.
    let role = u.create("root", "role", json!({ "name": "Leads" })).await;
    let path = format!("roles/{role}/permissions");
    u.ok("root", "PUT", &path, Some(json!({ "permissions": { "lead": { "read": true } } }))).await;
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["dana"]), Some(json!({ "role_id": role }))).await;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.field_permission WHERE role_id = $1")
        .bind(&role)
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(count, 0);

    let described = u.ok("dana", "GET", "objects/lead", None).await;
    let names = field_names(&described);
    assert!(names.contains(&"is_converted".to_string()));
    assert!(!names.contains(&"converted_date".to_string()), "other conversion fields stay configurable");
    let record = u.ok("dana", "GET", &format!("records/lead/{lead}"), None).await;
    assert_eq!(record["is_converted"], false);
    assert!(!has_key(&record, "converted_date"));

    let listed = u.ok("root", "GET", &path, None).await;
    let configurable: Vec<&str> =
        listed["fields"]["lead"].as_array().unwrap().iter().map(|f| f["name"].as_str().unwrap()).collect();
    assert!(!configurable.contains(&"is_converted") && configurable.contains(&"converted_date"), "{configurable:?}");
    let body = json!({ "permissions": listed["permissions"], "fields": { "lead": { "is_converted": "read" } } });
    let field = u.refused("root", "PUT", &path, Some(body), "validation_failed").await;
    assert_eq!(field, "is_converted");
}

/// Названия записей списка через запятую; `total` должен с ними сойтись.
async fn shown(u: &Users, who: &str, object: &str, query: &str) -> String {
    let body = u.ok(who, "GET", &format!("records/{object}?{query}"), None).await;
    let names: Vec<&str> = body["records"].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap()).collect();
    assert_eq!(body["total"], names.len(), "{who} {object}?{query}");
    names.join(",")
}

/// Параметр `filter` с логикой.
fn filter_with(logic: &str, conditions: Value) -> String {
    format!("filter={}", percent_encode(&json!({ "logic": logic, "conditions": conditions }).to_string()))
}

/// Представление пользователя из `GET /api/objects/{object}/views`.
async fn seen_view(u: &Users, who: &str, object: &str, id: &str) -> Value {
    let views = u.ok(who, "GET", &format!("objects/{object}/views"), None).await;
    views["views"].as_array().unwrap().iter().find(|v| v["id"] == id).cloned().unwrap_or_else(|| panic!("no view {id}"))
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn list_views_hide_fields_but_keep_their_conditions(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full(), "contact": full() })).await;
    u.give_role("eve", "Others", json!({ "account": full(), "contact": full() })).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "industry": "Banking", "phone": "1" })).await;
    let globex = u.create("root", "account", json!({ "name": "Globex", "industry": "Retail", "phone": "1" })).await;
    u.create("root", "account", json!({ "name": "Initech", "industry": "Banking", "phone": "2" })).await;
    u.create("root", "account", json!({ "name": "Umbrella", "phone": "3" })).await;
    u.create("root", "contact", json!({ "last_name": "Smith", "account_id": acme })).await;
    u.create("root", "contact", json!({ "last_name": "Jones", "account_id": globex })).await;

    // Личное представление, пока Industry открыта.
    let retail = json!({ "field": "industry", "op": "eq", "value": "Retail" });
    let phone_1 = json!({ "field": "phone", "op": "eq", "value": "1" });
    let own = u.ok("dana", "POST", "objects/account/views",
        Some(json!({ "label": "Mine", "filter": { "conditions": [retail, phone_1] } }))).await;
    let own_id = own["id"].as_str().unwrap().to_string();
    let untouched = u.ok("dana", "POST", "objects/account/views",
        Some(json!({ "label": "Untouched", "filter": { "conditions": [retail, phone_1] } }))).await;
    let untouched_id = untouched["id"].as_str().unwrap().to_string();
    set_fields(&u, &role, "account", json!({ "industry": "none" })).await;

    // Сохранить представление со скрытым полем нельзя: условие, сортировка, колонка.
    let banking = json!({ "field": "industry", "op": "eq", "value": "Banking" });
    for body in [json!({ "label": "X", "filter": { "conditions": [banking] } }),
                 json!({ "label": "X", "sort": "-industry" }),
                 json!({ "label": "X", "columns": ["name", "industry"] })] {
        let field = u.refused("dana", "POST", "objects/account/views", Some(body.clone()), "unknown_field").await;
        assert_eq!(field, "industry", "{body}");
        let path = format!("objects/account/views/{own_id}");
        assert_eq!(u.refused("dana", "PUT", &path, Some(body), "unknown_field").await, "industry");
    }

    // Общее представление: «и» по видимому и скрытому условию, скрытые колонка и сортировка.
    let shared = |label: &str, logic: &str, conditions: Value, sort: &str, columns: Value| {
        json!({ "label": label, "shared": true, "sort": sort, "columns": columns,
                "filter": { "logic": logic, "conditions": conditions } })
    };
    let banks = u.ok("root", "POST", "objects/account/views",
        Some(shared("Banks", "and", json!([banking, phone_1]), "-industry", json!(["name", "industry", "phone"]))))
        .await;
    let banks_id = banks["id"].as_str().unwrap().to_string();
    let seen = seen_view(&u, "dana", "account", &banks_id).await;
    assert_eq!(seen["filter"], json!({ "logic": "and", "conditions": [phone_1] }));
    assert_eq!(seen["columns"], json!(["name", "phone"]));
    assert_eq!(seen["sort"], "name");
    assert_eq!(seen_view(&u, "root", "account", &banks_id).await, banks, "the administrator sees the view as saved");

    // Список с view= отбирает и по скрытому условию; без него — только по присланному.
    let by_phone = filter_param(json!([phone_1]));
    let in_banks = format!("view={banks_id}");
    assert_eq!(shown(&u, "dana", "account", &format!("{in_banks}&{by_phone}")).await, "Acme");
    assert_eq!(shown(&u, "dana", "account", &by_phone).await, "Acme,Globex");
    // Пустой фильтр — действуют одни скрытые условия.
    assert_eq!(shown(&u, "dana", "account", &in_banks).await, "Acme,Initech");
    assert_eq!(shown(&u, "dana", "account", &format!("{in_banks}&{}", filter_param(json!([])))).await, "Acme,Initech");
    // Запрос добавляет своё условие поверх, сортировка и колонки — из запроса.
    let narrower = filter_param(json!([{ "field": "phone", "op": "eq", "value": "2" }]));
    assert_eq!(shown(&u, "dana", "account", &format!("{in_banks}&{narrower}")).await, "Initech");
    assert_eq!(shown(&u, "dana", "account", &format!("{in_banks}&sort=-name")).await, "Initech,Acme");
    let listed = u.ok("dana", "GET", &format!("records/account?{in_banks}"), None).await;
    assert!(!has_key(&listed["records"][0], "industry"));
    // Скрытое поле в самом запросе по-прежнему неизвестно.
    let by_industry = filter_param(json!([banking]));
    for params in ["sort=industry".to_string(), by_industry] {
        let path = format!("records/account?{in_banks}&{params}");
        assert_eq!(u.refused("dana", "GET", &path, None, "unknown_field").await, "industry");
    }
    // Администратору view= ничего не меняет.
    assert_eq!(shown(&u, "root", "account", &format!("{in_banks}&{by_phone}")).await, "Acme,Globex");
    assert_eq!(shown(&u, "root", "account", &in_banks).await, "Acme,Globex,Initech,Umbrella");

    // «Или»: скрытое условие расширяет отбор.
    let phone_3 = json!({ "field": "phone", "op": "eq", "value": "3" });
    let either = u.ok("root", "POST", "objects/account/views",
        Some(shared("Either", "or", json!([banking, phone_3]), "name", Value::Null))).await;
    let either_id = either["id"].as_str().unwrap().to_string();
    let seen = seen_view(&u, "dana", "account", &either_id).await;
    assert_eq!(seen["filter"], json!({ "logic": "or", "conditions": [phone_3] }));
    let in_either = format!("view={either_id}");
    assert_eq!(shown(&u, "dana", "account", &format!("{in_either}&{}", filter_param(json!([phone_3])))).await,
               "Acme,Initech,Umbrella");
    assert_eq!(shown(&u, "dana", "account", &in_either).await, "Acme,Initech");
    assert_eq!(shown(&u, "dana", "account", &format!("{in_either}&{}", filter_param(json!([])))).await, "Acme,Initech");
    // Свой фильтр с логикой «или» склеивается с «или» представления.
    let either_phone = filter_with("or", json!([phone_3, { "field": "phone", "op": "eq", "value": "1" }]));
    assert_eq!(shown(&u, "dana", "account", &format!("{in_either}&{either_phone}")).await,
               "Acme,Globex,Initech,Umbrella");

    // Все условия и колонки скрыты.
    let only_hidden = u.ok("root", "POST", "objects/account/views",
        Some(shared("Retail", "and", json!([retail]), "industry", json!(["industry"])))).await;
    let only_id = only_hidden["id"].as_str().unwrap().to_string();
    let seen = seen_view(&u, "dana", "account", &only_id).await;
    assert_eq!(seen["filter"], json!({ "logic": "and", "conditions": [] }));
    assert_eq!(seen["columns"], Value::Null);
    assert_eq!(seen["sort"], "name");
    assert_eq!(shown(&u, "dana", "account", &format!("view={only_id}")).await, "Globex");
    assert_eq!(shown(&u, "dana", "account", &format!("view={only_id}&{}", filter_param(json!([])))).await, "Globex");

    // Чужое личное, представление другого объекта, мусор и пустота — 404 (и администратору).
    let others = u.ok("eve", "POST", "objects/account/views", Some(json!({ "label": "Eve's" }))).await;
    let contacts = u.ok("root", "POST", "objects/contact/views", Some(json!({ "label": "All", "shared": true }))).await;
    let missing = "00000000-0000-0000-0000-000000000000";
    for id in [others["id"].as_str().unwrap(), contacts["id"].as_str().unwrap(), "nope", missing] {
        u.refused("dana", "GET", &format!("records/account?view={id}"), None, "not_found").await;
        u.refused("root", "GET", &format!("records/account?view={id}"), None, "not_found").await;
    }
    assert_eq!(shown(&u, "eve", "account", &format!("view={}", others["id"].as_str().unwrap())).await,
               "Acme,Globex,Initech,Umbrella");

    // Личное представление, чьё поле скрыли позже (замена прежних ассертов, где view= применял
    // скрытое условие личного): GET чистит, view= по личному скрытого условия не применяет,
    // PUT сохраняет присланное.
    let seen = seen_view(&u, "dana", "account", &own_id).await;
    assert_eq!(seen["filter"]["conditions"], json!([phone_1]));
    let in_own = format!("view={own_id}&{by_phone}");
    assert_eq!(shown(&u, "dana", "account", &in_own).await, "Acme,Globex", "a personal view has no hidden conditions");
    assert_eq!(shown(&u, "dana", "account", &format!("view={own_id}")).await, "Acme,Globex,Initech,Umbrella");
    let saved = u.ok("dana", "PUT", &format!("objects/account/views/{own_id}"),
        Some(json!({ "label": "Mine", "filter": seen["filter"] }))).await;
    assert_eq!(saved["filter"]["conditions"], json!([phone_1]));
    assert_eq!(shown(&u, "dana", "account", &in_own).await, "Acme,Globex");
    // Не пересохранённое личное: условие в базе цело, но пока поле скрыто, не действует.
    let in_untouched = format!("view={untouched_id}&{by_phone}");
    assert_eq!(shown(&u, "dana", "account", &in_untouched).await, "Acme,Globex");
    set_fields(&u, &role, "account", json!({ "industry": "edit" })).await;
    // Поле открыто снова: условие снова видно и действует.
    assert_eq!(seen_view(&u, "dana", "account", &untouched_id).await["filter"]["conditions"], json!([retail, phone_1]));
    // Видимые условия представления клиент присылает сам: сервер к ним ничего не добавляет.
    assert_eq!(shown(&u, "dana", "account", &format!("view={untouched_id}")).await, "Acme,Globex,Initech,Umbrella");
    assert_eq!(shown(&u, "dana", "account", &format!("view={untouched_id}&{}", filter_param(json!([retail, phone_1])))).await,
               "Globex");
    assert_eq!(seen_view(&u, "dana", "account", &own_id).await["filter"]["conditions"], json!([phone_1]));
    // Поле снова открыто: представления те же, что у администратора, и view= ничего не добавляет.
    assert_eq!(seen_view(&u, "dana", "account", &banks_id).await["filter"], banks["filter"]);
    assert_eq!(shown(&u, "dana", "account", &format!("{in_banks}&{by_phone}")).await, "Acme,Globex");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn list_views_hide_paths_through_hidden_fields(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full(), "contact": full() })).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "industry": "Banking" })).await;
    let globex = u.create("root", "account", json!({ "name": "Globex", "industry": "Retail" })).await;
    u.create("root", "contact", json!({ "last_name": "Smith", "account_id": acme, "title": "CEO" })).await;
    u.create("root", "contact", json!({ "last_name": "Jones", "account_id": globex, "title": "CTO" })).await;
    set_fields(&u, &role, "account", json!({ "industry": "none" })).await;

    // Скрытое поле связанной записи.
    let banking = json!({ "field": "account_id.industry", "op": "eq", "value": "Banking" });
    let ceo = json!({ "field": "title", "op": "ne", "value": "Nobody" });
    let view = u.ok("root", "POST", "objects/contact/views", Some(json!({ "label": "Bankers", "shared": true,
        "filter": { "conditions": [banking, ceo] }, "sort": "-account_id.industry",
        "columns": ["name", "account_id.industry", "account_id.name"] }))).await;
    let id = view["id"].as_str().unwrap().to_string();
    let seen = seen_view(&u, "dana", "contact", &id).await;
    assert_eq!(seen["filter"]["conditions"], json!([ceo]));
    assert_eq!(seen["columns"], json!(["name", "account_id.name"]));
    assert_eq!(seen["sort"], "name");
    assert_eq!(shown(&u, "dana", "contact", &format!("view={id}")).await, "Smith");
    assert_eq!(shown(&u, "dana", "contact", &format!("view={id}&include=account_id.name")).await, "Smith");
    let field = u.refused("dana", "GET", &format!("records/contact?view={id}&include=account_id.industry"), None,
        "unknown_field").await;
    assert_eq!(field, "account_id.industry");
    assert_eq!(shown(&u, "dana", "contact", "").await, "Jones,Smith");

    // Скрытая ссылка: условие по ней самой и путь через неё.
    set_fields(&u, &role, "account", json!({ "industry": "edit" })).await;
    set_fields(&u, &role, "contact", json!({ "account_id": "none" })).await;
    let through = u.ok("root", "POST", "objects/contact/views", Some(json!({ "label": "Acme people", "shared": true,
        "filter": { "conditions": [{ "field": "account_id.name", "op": "eq", "value": "Acme" }] },
        "sort": "account_id", "columns": ["name", "account_id"] }))).await;
    let through_id = through["id"].as_str().unwrap().to_string();
    let link = u.ok("root", "POST", "objects/contact/views", Some(json!({ "label": "Globex people", "shared": true,
        "filter": { "conditions": [{ "field": "account_id", "op": "eq", "value": globex }] } }))).await;
    let link_id = link["id"].as_str().unwrap().to_string();
    for (view, expected) in [(&through_id, "Smith"), (&link_id, "Jones"), (&id, "Smith")] {
        let seen = seen_view(&u, "dana", "contact", view).await;
        assert_eq!(seen["filter"]["conditions"], if *view == id { json!([ceo]) } else { json!([]) }, "{view}");
        assert_eq!(shown(&u, "dana", "contact", &format!("view={view}")).await, expected, "{view}");
        // Пути через скрытую ссылку в самом запросе неизвестны, даже рядом с доверенным разбором.
        for params in ["sort=account_id", "sort=account_id.name", "include=account_id.name"] {
            u.refused("dana", "GET", &format!("records/contact?view={view}&{params}"), None, "unknown_field").await;
        }
    }
    let seen = seen_view(&u, "dana", "contact", &through_id).await;
    assert_eq!((seen["sort"].clone(), seen["columns"].clone()), (json!("name"), json!(["name"])));

    // Ссылка на объект, который роль не читает, — как без прав на поля: условие видно, список отказывает.
    let contacts_only = u.give_role("eve", "Contacts only", json!({ "contact": full() })).await;
    let industry_view = seen_view(&u, "eve", "contact", &id).await;
    assert_eq!(industry_view["filter"]["conditions"], json!([banking, ceo]));
    assert_eq!(industry_view["sort"], "-account_id.industry");
    // Такое условие не скрытое: его шлёт клиент, и отказ — от фильтра запроса.
    assert_eq!(shown(&u, "eve", "contact", &format!("view={id}")).await, "Jones,Smith");
    let filter = filter_param(json!([banking]));
    u.refused("eve", "GET", &format!("records/contact?view={id}&{filter}"), None, "forbidden").await;
    // Скрытое условие через скрытую ссылку на такой объект — тот же статус, но свой код (MC-17)
    // и без имени поля.
    set_fields(&u, &contacts_only, "contact", json!({ "account_id": "none" })).await;
    assert_eq!(seen_view(&u, "eve", "contact", &through_id).await["filter"]["conditions"], json!([]));
    let (status, answer) = u.call("eve", "GET", &format!("records/contact?view={through_id}"), None).await;
    assert_eq!((status, error_code(&answer)), (StatusCode::FORBIDDEN, "view_unavailable"), "{answer}");
    assert_eq!(answer["error"]["field"], Value::Null);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn record_layouts_hide_fields(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full(), "contact": full(), "opportunity": full() }))
        .await;
    set_fields(&u, &role, "account", json!({ "industry": "none", "type": "none", "parent_id": "none" })).await;
    set_fields(&u, &role, "contact", json!({ "title": "none" })).await;
    let path = "objects/account/layout";

    let banking = json!({ "field": "industry", "op": "eq", "value": "Banking" });
    let phone_1 = json!({ "field": "phone", "op": "eq", "value": "1" });
    let and = |conditions: Value| json!({ "logic": "and", "conditions": conditions });
    let or = |conditions: Value| json!({ "logic": "or", "conditions": conditions });
    let page = json!({ "page": { "template": "main_side", "regions": {
        "main": [
            { "type": "section", "label": "Main", "fields": [
                { "field": "name" },
                { "field": "industry" },
                { "field": "phone", "visibility": and(json!([banking, phone_1])) },
                { "field": "fax", "visibility": or(json!([banking, phone_1])) },
                { "field": "annual_revenue", "visibility": or(json!([banking])) },
                { "field": "website", "visibility": and(json!([phone_1])) },
            ] },
            { "type": "section", "label": "Bank", "fields": [{ "field": "account_number" }],
              "visibility": and(json!([banking, phone_1])) },
            { "type": "section", "label": "Either", "fields": [{ "field": "description" }],
              "visibility": or(json!([banking, phone_1])) },
            { "type": "section", "label": "Secret", "fields": [{ "field": "type" }] },
            { "type": "tabs", "default": "secret", "tabs": [
                { "id": "secret", "label": "Secret", "visibility": and(json!([banking])),
                  "blocks": [{ "type": "section", "label": "In secret", "fields": [{ "field": "owner_id" }] }] },
                { "id": "children", "label": "Children",
                  "blocks": [{ "type": "related_list", "object": "account", "field": "parent_id" }] },
                { "id": "info", "label": "Info", "visibility": or(json!([banking, phone_1])),
                  "blocks": [{ "type": "section", "label": "In info", "fields": [{ "field": "number_of_employees" }],
                               "visibility": or(json!([banking, phone_1])) }] },
            ] },
            { "type": "tabs", "default": null, "tabs": [
                { "id": "gone", "label": "Gone", "visibility": or(json!([banking])),
                  "blocks": [{ "type": "section", "label": "In gone", "fields": [{ "field": "billing_city" }] }] },
            ] },
        ],
        "side": [
            { "type": "related_list", "object": "contact", "field": "account_id",
              "columns": ["name", "title", "email"], "sort": "-title" },
            { "type": "related_list", "object": "opportunity", "field": "account_id",
              "visibility": and(json!([banking])) },
            { "type": "history", "visibility": and(json!([phone_1, banking])) },
        ],
    } } });
    let saved = u.ok("root", "PUT", path, Some(page)).await;

    // Администратору — как сохранено.
    assert_eq!(u.ok("root", "GET", path, None).await, saved);
    assert_eq!(outline(&saved["layout"]),
        "main: S(Main) S(Bank) S(Either) S(Secret) T[secret](secret?: S(In secret); children: L(account.parent_id); \
         info?: S(In info)) T[-](gone?: S(In gone)) / side: L(contact.account_id) L(opportunity.account_id) H");

    let seen = u.ok("dana", "GET", path, None).await;
    // Скрытое поле и условия «и» по нему убраны, «или» — без своего условия; пустая секция остаётся;
    // вкладка, опустевшая от скрытой ссылки, и набор без вкладок убраны, default — null.
    assert_eq!(outline(&seen["layout"]),
        "main: S(Main) S(Either) S(Secret) T[-](info?: S(In info)) / side: L(contact.account_id)");
    assert_eq!(form_text(&seen["layout"]),
        "Main/2: name, fax?, website? | Either?/2: description | Secret/2:  | In info?/2: number_of_employees");
    let main = &seen["layout"]["page"]["regions"]["main"];
    assert_eq!(main[0]["fields"][1]["visibility"], or(json!([phone_1])));
    assert_eq!(main[0]["fields"][2]["visibility"], and(json!([phone_1])));
    assert_eq!(main[1]["visibility"], or(json!([phone_1])));
    assert_eq!(main[3]["tabs"][0]["visibility"], or(json!([phone_1])));
    assert_eq!(main[3]["tabs"][0]["blocks"][0]["visibility"], or(json!([phone_1])));
    // Колонки и сортировка списка по скрытому полю дочернего объекта.
    let contacts = &seen["layout"]["page"]["regions"]["side"][0];
    assert_eq!(contacts["columns"], json!(["name", "email"]));
    assert_eq!(contacts["sort"], "created_date");
    assert_eq!(saved["layout"]["page"]["regions"]["side"][0]["sort"], "-title");

    // Все колонки скрыты — стандартный набор; скрытое поле-ссылка дочернего объекта убирает список.
    set_fields(&u, &role, "contact", json!({ "email": "none" })).await;
    let only_hidden = json!({ "page": { "template": "one_column", "regions": { "main": [
        { "type": "related_list", "object": "contact", "field": "account_id", "columns": ["title", "email"] },
        { "type": "related_list", "object": "opportunity", "field": "account_id" },
    ] } } });
    u.ok("root", "PUT", path, Some(only_hidden)).await;
    let seen = u.ok("dana", "GET", path, None).await;
    assert_eq!(seen["layout"]["page"]["regions"]["main"][0]["columns"], Value::Null);
    assert_eq!(seen["layout"]["page"]["regions"]["main"][0]["sort"], "created_date");
    set_fields(&u, &role, "opportunity", json!({ "account_id": "none" })).await;
    assert_eq!(outline(&u.ok("dana", "GET", path, None).await["layout"]), "main: L(contact.account_id)");
    assert_eq!(outline(&u.ok("root", "GET", path, None).await["layout"]),
        "main: L(contact.account_id) L(opportunity.account_id)");

    // Стандартная форма — без изменений.
    u.ok("root", "DELETE", path, None).await;
    assert_eq!(u.ok("dana", "GET", path, None).await, json!({ "layout": null }));
}

/// Tags и Kind записи gizmo глазами администратора.
async fn gizmo_choices(u: &Users, id: String) -> (Value, Value) {
    let record = u.ok("root", "GET", &format!("records/gizmo/{id}"), None).await;
    (record["tags"].clone(), record["kind"].clone())
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn closed_picklists_get_their_defaults_on_create(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    // Kind зависит от флажка Active (по умолчанию снят): при true — только Alpha, при false — только Beta.
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await.unwrap();
    sqlx::query(
        "UPDATE crm.field SET controlling_field = 'active'
          WHERE object_rel = 'crm.gizmo'::regclass AND column_name = 'kind'",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO crm.picklist_dependency
         VALUES ('crm.gizmo', 'kind', 'true', 'a'), ('crm.gizmo', 'kind', 'false', 'b')",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    u.ok("root", "PUT", "objects/gizmo/fields/kind/picklist-values",
        Some(json!([{ "value": "a", "label": "Alpha", "default": true }, { "value": "b", "label": "Beta" }]))).await;
    // Tags — мультипиклист с умолчанием Beta (фикстура).
    let role = u.give_role("dana", "Gizmos", json!({ "gizmo": full() })).await;
    let defaults_off = (json!(["b"]), Value::Null);
    let defaults_on = (json!(["b"]), json!("a"));

    for (tags, kind) in [("none", "read"), ("read", "none")] {
        set_fields(&u, &role, "gizmo", json!({ "tags": tags, "kind": kind })).await;
        // POST: умолчание ставится; зависимому — только разрешённое управляющим полем.
        let created = u.ok("dana", "POST", "records/gizmo", Some(json!({ "name": "Post" }))).await;
        assert_eq!(gizmo_choices(&u, created["id"].as_str().unwrap().to_string()).await, defaults_off, "{tags} {kind}");
        let created = u.ok("dana", "POST", "records/gizmo", Some(json!({ "name": "Post on", "active": true }))).await;
        assert_eq!(gizmo_choices(&u, created["id"].as_str().unwrap().to_string()).await, defaults_on, "{tags} {kind}");
        let read = if tags == "read" { "tags" } else { "kind" };
        assert!(has_key(&created, read) && !has_key(&created, if read == "tags" { "kind" } else { "tags" }));
        // Присланное значение закрытого поля — по-прежнему отказ.
        let code = if tags == "none" { "unknown_field" } else { "read_only_field" };
        u.refused("dana", "POST", "records/gizmo", Some(json!({ "name": "X", "tags": ["a"] })), code).await;

        // Пачка и импорт.
        let records = json!([{ "name": "B" }, { "name": "B on", "active": true }]);
        let results = batch(&u, "dana", "gizmo", false, records).await;
        assert_eq!(gizmo_choices(&u, results[0]["id"].as_str().unwrap().to_string()).await, defaults_off);
        assert_eq!(gizmo_choices(&u, results[1]["id"].as_str().unwrap().to_string()).await, defaults_on);
        let rows = json!([{ "name": "I" }, { "name": "I on", "active": "yes" }]);
        let results = import(&u, "dana", "gizmo", "insert", rows).await;
        assert_eq!(gizmo_choices(&u, results[0]["id"].as_str().unwrap().to_string()).await, defaults_off);
        assert_eq!(gizmo_choices(&u, results[1]["id"].as_str().unwrap().to_string()).await, defaults_on);

        // Правка умолчаний не ставит.
        let id = u.create("root", "gizmo", json!({ "name": "Bare" })).await;
        u.ok("dana", "PATCH", &format!("records/gizmo/{id}"), Some(json!({ "code": "x" }))).await;
        assert_eq!(gizmo_choices(&u, id).await, (Value::Null, Value::Null));
    }

    // Открытое поле — как раньше: умолчание ставит форма или импорт, а не пачка.
    set_fields(&u, &role, "gizmo", json!({ "tags": "edit", "kind": "edit" })).await;
    let id = u.create("dana", "gizmo", json!({ "name": "Open", "active": true })).await;
    assert_eq!(gizmo_choices(&u, id).await, (Value::Null, Value::Null));
    let results = import(&u, "dana", "gizmo", "insert", json!([{ "name": "Open import", "active": "yes" }])).await;
    assert_eq!(gizmo_choices(&u, results[0]["id"].as_str().unwrap().to_string()).await, defaults_on);
    // Права раздельные (MC-19): для новой записи поле закрыто, если его не правит роль с Create, — хотя в
    // существующих его правит другая; и открыто, если правит, — хотя в существующих закрыто.
    set_rights(&u, &role, json!({ "gizmo": { "read": true, "create": true } })).await;
    let editor = role_with(&u, "Editor", json!({ "gizmo": { "read": true, "edit": true } })).await;
    add_role(&u, "dana", &editor).await;
    for (on_create, on_edit, by_batch) in [("read", "edit", defaults_on.clone()), ("edit", "read", (Value::Null, Value::Null))] {
        set_fields(&u, &role, "gizmo", json!({ "tags": on_create, "kind": on_create, "active": "edit" })).await;
        set_fields(&u, &editor, "gizmo", json!({ "tags": on_edit, "kind": on_edit })).await;
        let created = u.ok("dana", "POST", "records/gizmo", Some(json!({ "name": "Split", "active": true }))).await;
        assert_eq!(gizmo_choices(&u, created["id"].as_str().unwrap().to_string()).await, by_batch, "{on_create}/{on_edit}");
        let results = import(&u, "dana", "gizmo", "insert", json!([{ "name": "Split import", "active": "yes" }])).await;
        assert_eq!(results[0]["action"], "created", "{on_create}/{on_edit}: {results:?}");
        assert_eq!(gizmo_choices(&u, results[0]["id"].as_str().unwrap().to_string()).await, defaults_on, "{on_create}/{on_edit}");
    }
    // Администратору — как раньше.
    let id = u.create("root", "gizmo", json!({ "name": "Admin", "active": true })).await;
    assert_eq!(gizmo_choices(&u, id).await, (Value::Null, Value::Null));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_default_is_not_lost_to_an_unrelated_dependency(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    depend_kind_on_active(&db).await;
    let role = u.give_role("dana", "Gizmos", json!({ "gizmo": full() })).await;
    set_fields(&u, &role, "gizmo", json!({ "active": "none", "kind": "edit", "tags": "none" })).await;
    // Kind зависит от скрытого Active, но Tags (умолчание Beta) от него не зависит.
    let without = u.ok("dana", "POST", "records/gizmo", Some(json!({ "name": "P0" }))).await;
    assert_eq!(gizmo_choices(&u, without["id"].as_str().unwrap().to_string()).await.0, json!(["b"]));
    let with = u.ok("dana", "POST", "records/gizmo", Some(json!({ "name": "P", "kind": "a" }))).await;
    assert_eq!(gizmo_choices(&u, with["id"].as_str().unwrap().to_string()).await, (json!(["b"]), json!("a")));
    let results = batch(&u, "dana", "gizmo", false, json!([{ "name": "B", "kind": "a" }])).await;
    assert_eq!(gizmo_choices(&u, results[0]["id"].as_str().unwrap().to_string()).await.0, json!(["b"]));

    // Значение, которое поставил before-триггер, умолчание не затирает.
    add_trigger(&u, "gizmo", "Tags", "before insert", "if (record.name === 'T') record.tags = ['a'];").await;
    let set = u.ok("dana", "POST", "records/gizmo", Some(json!({ "name": "T" }))).await;
    assert_eq!(gizmo_choices(&u, set["id"].as_str().unwrap().to_string()).await.0, json!(["a"]));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_nested_operation_error_reaches_a_user_without_the_hidden_text(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full(), "contact": full() })).await;
    set_fields(&u, &role, "account", json!({ "account_number": "none" })).await;
    external_id(&u, "account", "account_number", true).await;
    u.create("root", "account", json!({ "name": "Acme", "account_number": "K-1" })).await;
    add_trigger(&u, "account", "Key", "before insert", "if (record.name === 'Twin') record.account_number = 'K-1';").await;
    add_trigger(&u, "contact", "Nest", "before insert", "db.insert('account', { name: 'Twin' });").await;
    let body = || Some(json!({ "last_name": "Smith" }));
    let (_, answer) = u.call("dana", "POST", "records/contact", body()).await;
    assert_eq!(error_code(&answer), "trigger_failed", "{answer}");
    let message = answer["error"]["message"].as_str().unwrap();
    assert!(!message.contains("K-1") && !message.contains("Account Number"), "{answer}");
    assert!(message.contains("a field you have no access to"), "{answer}");
    let (_, answer) = u.call("root", "POST", "records/contact", body()).await;
    assert!(answer["error"]["message"].as_str().unwrap().contains("another record already has this Account Number: \"K-1\""), "{answer}");
    // Скрипт видит код и поле отказа, текст у него общий.
    add_trigger(&u, "contact", "Catch", "before insert",
        "try { db.insert('account', { name: 'Twin' }); } catch (e) { record.title = `${e.code}:${e.field}:${e.message}`; }").await;
    u.ok("root", "DELETE", &format!("objects/contact/triggers/{}", 
        u.ok("root", "GET", "objects/contact/triggers", None).await["triggers"].as_array().unwrap().iter()
            .find(|t| t["label"] == "Nest").unwrap()["id"].as_str().unwrap()), None).await;
    let contact = u.ok("dana", "POST", "records/contact", Some(json!({ "last_name": "Smith" }))).await;
    assert_eq!(contact["title"],
        "duplicate_value:account_number:another record already has the same value in a field you have no access to");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_bad_value_in_a_hidden_view_condition_is_not_shown(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    let role = u.give_role("dana", "Gizmos", json!({ "gizmo": full(), "account": full() })).await;
    u.create("root", "gizmo", json!({ "name": "G", "qty": 5 })).await;
    set_fields(&u, &role, "gizmo", json!({ "qty": "none", "made": "none", "seen": "none" })).await;
    set_fields(&u, &role, "account", json!({ "annual_revenue": "none" })).await;
    // Значения, которые сервер принимает при сохранении представления, а база не приводит к типу.
    for (field, op, value) in [("qty", "gt", "abc"), ("made", "eq", "2026-02-30"), ("seen", "eq", "2026-13-45"),
                               ("account_id.annual_revenue", "gt", "abc")] {
        let body = json!({ "label": format!("Bad {field}"), "shared": true,
            "filter": { "conditions": [{ "field": field, "op": op, "value": value }] } });
        let view = u.ok("root", "POST", "objects/gizmo/views", Some(body)).await;
        let (status, answer) =
            u.call("dana", "GET", &format!("records/gizmo?view={}", view["id"].as_str().unwrap()), None).await;
        let text = answer.to_string();
        assert!(answer["error"].is_object(), "{field}: {answer}");
        assert_eq!((status, error_code(&answer)), (StatusCode::BAD_REQUEST, "view_unavailable"), "{field}: {answer}");
        assert!(!text.contains(value) && !text.contains(field) && !text.contains("annual_revenue"), "{field}: {answer}");
        assert_eq!(answer["error"]["field"], Value::Null, "{field}: {answer}");
        assert!(answer["error"]["message"].as_str().unwrap().starts_with("this list view cannot be shown"),
                "{field}: {answer}");
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn lead_conversion_errors_do_not_name_hidden_fields(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Sales",
        json!({ "lead": full(), "account": full(), "contact": full(), "opportunity": full() })).await;
    set_fields(&u, &role, "account", json!({ "account_number": "none" })).await;
    external_id(&u, "account", "account_number", true).await;
    u.create("root", "account", json!({ "name": "Taken", "account_number": "K-1" })).await;
    add_trigger(&u, "account", "Key", "before insert", "if (record.name === 'Lee Co') record.account_number = 'K-1';").await;
    let lead = u.create("root", "lead", json!({ "last_name": "Lee", "company": "Lee Co" })).await;
    let path = format!("leads/{lead}/convert");
    let (_, answer) = u.call("dana", "POST", &path, Some(json!({}))).await;
    assert_eq!(error_code(&answer), "duplicate_value", "{answer}");
    assert_eq!(answer["error"]["field"], Value::Null);
    assert_eq!(answer["error"]["message"], "another record already has the same value in a field you have no access to");
    let (_, answer) = u.call("root", "POST", &path, Some(json!({}))).await;
    assert_eq!(error_code(&answer), "duplicate_value", "{answer}");
    assert!(answer["error"]["message"].as_str().unwrap().contains("K-1"), "{answer}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn batch_trigger_rejections_keep_the_text_but_not_a_hidden_field(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full() })).await;
    set_fields(&u, &role, "account", json!({ "industry": "none" })).await;
    add_scoped_trigger(&u, "account", "Batch", "before insert", "batch", 0,
        "for (const r of records) { if (r.name === 'One') fail(r, 'Just one', 'industry');
           if (r.name === 'Two') { fail(r, 'First', 'industry'); fail(r, 'Second', 'phone'); } }").await;
    let records = json!([{ "name": "One" }, { "name": "Two" }]);
    let results = batch(&u, "dana", "account", false, records.clone()).await;
    assert_eq!((&results[0]["error"]["field"], &results[0]["error"]["message"]), (&Value::Null, &json!("Just one")));
    assert_eq!(results[1]["error"]["errors"], json!([{ "message": "First", "field": null },
                                                      { "message": "Second", "field": "phone" }]));
    assert_eq!(results[1]["error"]["message"], "First; Second");
    let results = batch(&u, "root", "account", false, records).await;
    assert_eq!(results[0]["error"]["field"], "industry");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn hidden_view_conditions_stay_inside_access_and_search(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Limited", json!({ "account": full() })).await;
    u.share("account", "private").await;
    u.create("root", "account", json!({ "name": "Mine of root", "industry": "Banking", "phone": "9" })).await;
    u.create("dana", "account", json!({ "name": "Mine one", "industry": "Banking", "phone": "9" })).await;
    u.create("dana", "account", json!({ "name": "Other", "industry": "Banking", "phone": "9" })).await;
    u.create("dana", "account", json!({ "name": "Mine two", "industry": "Retail", "phone": "1" })).await;
    set_fields(&u, &role, "account", json!({ "industry": "none" })).await;
    let banking = json!({ "field": "industry", "op": "eq", "value": "Banking" });
    let phone_1 = json!({ "field": "phone", "op": "eq", "value": "1" });
    let view = u.ok("root", "POST", "objects/account/views", Some(json!({ "label": "Or", "shared": true,
        "filter": { "logic": "or", "conditions": [banking, phone_1] } }))).await;
    let id = view["id"].as_str().unwrap();
    let own = filter_with("or", json!([phone_1]));
    assert_eq!(shown(&u, "dana", "account", &format!("view={id}&{own}&q=Mine&sort=name")).await, "Mine one,Mine two");
    assert_eq!(shown(&u, "dana", "account", &format!("view={id}&{own}&sort=name")).await, "Mine one,Mine two,Other");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn hidden_view_conditions_count_days_in_the_request_time_zone(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    let role = u.give_role("dana", "Gizmos", json!({ "gizmo": full() })).await;
    u.create("root", "gizmo", json!({ "name": "Late", "seen": "2026-03-01T22:30:00Z" })).await;
    set_fields(&u, &role, "gizmo", json!({ "seen": "none" })).await;
    let view = u.ok("root", "POST", "objects/gizmo/views", Some(json!({ "label": "Second", "shared": true,
        "filter": { "conditions": [{ "field": "seen", "op": "eq", "value": "2026-03-02" }] } }))).await;
    let id = view["id"].as_str().unwrap();
    // 22:30 UTC — уже 2 марта в Киеве.
    assert_eq!(shown(&u, "dana", "gizmo", &format!("view={id}&tz=Europe%2FKyiv")).await, "Late");
    assert_eq!(shown(&u, "dana", "gizmo", &format!("view={id}&tz=UTC")).await, "");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn saving_a_role_keeps_the_level_of_a_field_that_is_required_for_now(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    let role = u.create("root", "role", json!({ "name": "Gizmos" })).await;
    u.ok("root", "PUT", &format!("roles/{role}/permissions"), Some(json!({ "permissions": { "gizmo": full() } }))).await;
    set_fields(&u, &role, "gizmo", json!({ "qty": "read", "price": "edit", "made": "none" })).await;

    // Поле стало обязательным: оно открыто всегда, и карточка роли его не называет.
    for field in ["qty", "price", "made"] {
        u.ok("root", "PATCH", &format!("objects/gizmo/fields/{field}"), Some(json!({ "required": true }))).await;
    }
    set_fields(&u, &role, "gizmo", json!({})).await;
    for field in ["qty", "price", "made"] {
        u.ok("root", "PATCH", &format!("objects/gizmo/fields/{field}"), Some(json!({ "required": false }))).await;
    }
    // Настроенное остаётся как было; поле, которое было настраиваемым, роль без настройки
    // (`none`) не получает (MC-17).
    assert_eq!(field_level(&u, &role, "gizmo", "qty").await["access"], "read");
    assert_eq!(field_level(&u, &role, "gizmo", "price").await["access"], "edit");
    assert_eq!(field_level(&u, &role, "gizmo", "made").await["access"], "none");
}

// ---------------------------------------------------------------------------
// Ручное расшаривание записи (MC-15, docs/record-sharing.md).
// ---------------------------------------------------------------------------

/// `PUT /api/records/{object}/{id}/shares/{user}` от имени `who`; ответ — элемент перечня.
async fn share_record(u: &Users, who: &str, object: &str, id: &str, to: &str, level: &str) -> Value {
    let path = format!("records/{object}/{id}/shares/{}", u.ids[to]);
    u.ok(who, "PUT", &path, Some(json!({ "access": level }))).await
}

/// Перечень записи глазами `who`: `имя:уровень` у пользователя, `role имя:уровень` у
/// роли (MC-18), `group имя:уровень` у группы (MC-23), в порядке ответа.
async fn shares_of(u: &Users, who: &str, object: &str, id: &str) -> Vec<String> {
    let answer = u.ok(who, "GET", &format!("records/{object}/{id}/shares"), None).await;
    answer["shares"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| format!("{}:{}", recipient(s), s["access"].as_str().unwrap()))
        .collect()
}

/// Получатель строки перечня — ровно один: `имя`, `role имя` или `group имя`.
fn recipient(share: &Value) -> String {
    match (share["user_name"].as_str(), share["role_name"].as_str(), share["group_name"].as_str()) {
        (Some(user), None, None) => user.to_string(),
        (None, Some(role), None) => format!("role {role}"),
        (None, None, Some(group)) => format!("group {group}"),
        _ => panic!("exactly one recipient: {share}"),
    }
}

/// Строк `crm.record_share` у записи.
async fn share_rows(db: &PgPool, id: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM crm.record_share WHERE record_id = $1").bind(id).fetch_one(db).await.unwrap()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn shared_records_open_to_recipients(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "finn", "gus"]).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    let lee = u.create("root", "contact", json!({ "last_name": "Lee", "account_id": acme })).await;
    track(&u, "account", "phone", true).await;
    u.ok("dana", "PATCH", &acme_path, Some(json!({ "phone": "1" }))).await;
    u.refused("eve", "GET", &acme_path, None, "not_found").await;

    // Открыта на чтение: элемент перечня называет получателя и того, кто открыл.
    let share = share_record(&u, "dana", "account", &acme, "eve", "read").await;
    assert!(share["created_date"].is_string(), "{share}");
    assert_eq!(
        share,
        json!({ "user_id": u.ids["eve"], "user_name": "eve", "role_id": null, "role_name": null, "group_id": null, "group_name": null, "deleted": false,
                "access": "read", "created_by_id": u.ids["dana"], "created_by_name": "dana",
                "created_date": share["created_date"] })
    );
    assert_eq!(u.ok("dana", "GET", &format!("{acme_path}/shares"), None).await, json!({ "shares": [share] }));

    // Получатель видит запись везде, где действует доступ к записям; другие — нет.
    assert_eq!(
        u.ok("eve", "GET", &acme_path, None).await["_access"],
        json!({ "read": true, "edit": false, "delete": false, "share": false })
    );
    assert_eq!(u.listed("eve", "account").await, ["Acme"]);
    let body = u.ok("eve", "GET", "records/account?access=true", None).await;
    assert_eq!(body["records"][0]["_access"], json!({ "read": true, "edit": false, "delete": false, "share": false }));
    assert_eq!(u.ok("eve", "GET", "records/account?q=acm", None).await["total"], 1);
    let names = u.ok("eve", "POST", "names", Some(json!({ "ids": [acme] }))).await;
    assert_eq!(names["names"][&acme]["name"], "Acme");
    assert_eq!(found(&u, "eve", "acme").await, ["account (1): Acme"]);
    let history = u.ok("eve", "GET", &format!("{acme_path}/history"), None).await;
    assert_eq!(history["rows"][0]["event"], "changed", "{history}");
    let column = u.ok("eve", "GET", "records/contact?include=account_id.name", None).await;
    assert_eq!(column["records"][0]["account_id.name"], "Acme", "{column}");
    let by_master = filter_param(json!([{ "field": "account_id.name", "op": "eq", "value": "Acme" }]));
    assert_eq!(u.ok("eve", "GET", &format!("records/contact?{by_master}"), None).await["total"], 1);
    u.create("eve", "contact", json!({ "last_name": "Kim", "account_id": acme })).await;
    // Связанный список: дочерние записи другой записи.
    let parent = u.create("root", "account", json!({ "name": "Parent" })).await;
    u.ok("root", "PATCH", &acme_path, Some(json!({ "parent_id": parent }))).await;
    let children = filter_param(json!([{ "field": "parent_id", "op": "eq", "value": parent }]));
    assert_eq!(u.ok("eve", "GET", &format!("records/account?{children}"), None).await["total"], 1);
    for who in ["finn", "gus"] {
        assert_eq!(u.ok(who, "GET", &format!("records/account?{children}"), None).await["total"], 0);
        assert!(u.listed(who, "account").await.is_empty());
        assert!(found(&u, who, "acme").await.is_empty());
        let column = u.ok(who, "GET", &format!("records/contact?include=account_id.name&{by_master}"), None).await;
        assert_eq!(column["total"], 0, "{column}");
        u.refused(who, "POST", "records/contact", Some(json!({ "last_name": "X", "account_id": acme })), "invalid_reference")
            .await;
    }
    let lee_path = format!("records/contact/{lee}");
    assert_eq!(u.ok("eve", "GET", &lee_path, None).await["account_id"], acme.as_str());

    // Чтение не даёт правки и удаления.
    u.refused("eve", "PATCH", &acme_path, Some(json!({ "phone": "2" })), "forbidden").await;
    u.refused("eve", "DELETE", &acme_path, None, "forbidden").await;

    // Правка: меняет, но не удаляет; корзина получателю записи не показывает.
    let share = share_record(&u, "dana", "account", &acme, "eve", "edit").await;
    assert_eq!(share["access"], "edit");
    assert_eq!(shares_of(&u, "dana", "account", &acme).await, ["eve:edit"]);
    assert_eq!(
        u.ok("eve", "GET", &acme_path, None).await["_access"],
        json!({ "read": true, "edit": true, "delete": false, "share": false })
    );
    let saved = u.ok("eve", "PATCH", &acme_path, Some(json!({ "phone": "2" }))).await;
    assert_eq!(saved["_access"], json!({ "read": true, "edit": true, "delete": false, "share": false }));
    u.refused("eve", "DELETE", &acme_path, None, "forbidden").await;
    u.refused("finn", "PATCH", &acme_path, Some(json!({ "phone": "3" })), "not_found").await;
    u.ok("dana", "DELETE", &acme_path, None).await;
    assert!(binned(&u, "eve", "?object=account").await.is_empty());
    assert_eq!(binned(&u, "dana", "?object=account").await, ["Acme"]);
    // Запись в корзине, которую получатель не вправе удалить, для него — как несуществующая (MC-17).
    u.refused("eve", "POST", &format!("{acme_path}/undelete"), None, "not_found").await;
    u.refused("eve", "DELETE", &format!("{acme_path}?permanent=true"), None, "not_found").await;
    u.refused("eve", "GET", &acme_path, None, "not_found").await;
    // Вернулась из корзины — доступ на месте.
    u.ok("dana", "POST", &format!("{acme_path}/undelete"), None).await;
    u.ok("eve", "PATCH", &acme_path, Some(json!({ "phone": "4" }))).await;

    // Снятый доступ пропадает сразу; снять ещё раз — нечего.
    u.ok("dana", "DELETE", &format!("{acme_path}/shares/{}", u.ids["eve"]), None).await;
    u.refused("eve", "GET", &acme_path, None, "not_found").await;
    assert!(u.listed("eve", "account").await.is_empty());
    u.refused("dana", "DELETE", &format!("{acme_path}/shares/{}", u.ids["eve"]), None, "not_found").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn shared_records_follow_the_sharing_setting(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("account", "read").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");

    // «Только чтение»: все видят, правку даёт уровень edit; уровень read ничего не добавляет.
    share_record(&u, "dana", "account", &acme, "eve", "read").await;
    u.refused("eve", "PATCH", &acme_path, Some(json!({ "phone": "1" })), "forbidden").await;
    share_record(&u, "dana", "account", &acme, "eve", "edit").await;
    u.ok("eve", "PATCH", &acme_path, Some(json!({ "phone": "1" }))).await;
    u.refused("eve", "DELETE", &acme_path, None, "forbidden").await;

    // Открыта всем: делиться нечем, но перечень хранится и снова действует при `private`.
    u.share("account", "read_write").await;
    assert_eq!(u.ok("dana", "GET", &acme_path, None).await["_access"]["share"], false);
    u.refused("dana", "GET", &format!("{acme_path}/shares"), None, "forbidden").await;
    let to_eve = format!("{acme_path}/shares/{}", u.ids["eve"]);
    u.refused("dana", "PUT", &to_eve, Some(json!({ "access": "read" })), "forbidden").await;
    u.refused("dana", "DELETE", &to_eve, None, "forbidden").await;
    u.refused("root", "GET", &format!("{acme_path}/shares"), None, "forbidden").await;
    u.share("account", "private").await;
    assert_eq!(shares_of(&u, "dana", "account", &acme).await, ["eve:edit"]);
    u.ok("eve", "PATCH", &acme_path, Some(json!({ "phone": "2" }))).await;

    // Объект без владельца, дочерний и пользователи: перечня нет.
    let gadget = u.create("dana", "product", json!({ "name": "Gadget" })).await;
    let book = u.create("root", "pricebook", json!({ "name": "Retail" })).await;
    let entry = u
        .create("root", "pricebook_entry", json!({ "pricebook_id": book, "product_id": gadget, "unit_price": 10 }))
        .await;
    // Объект с владельцем, закрытый, а затем ставший дочерним, — всё равно дочерний.
    let body = json!({ "name": "part", "label": "Part", "owner": true });
    u.ok("root", "POST", "objects", Some(body)).await;
    u.share("part", "private").await;
    let master = json!({ "name": "account_id", "type": "masterdetail", "label": "Account", "references": "account" });
    u.ok("root", "POST", "objects/part/fields", Some(master)).await;
    assert_eq!(u.ok("root", "GET", "objects/part", None).await["sharing"], "master");
    let part = u.create("root", "part", json!({ "name": "Bolt", "account_id": acme, "owner_id": u.ids["dana"] })).await;
    let objects = ["account", "product", "pricebook", "pricebook_entry", "part"];
    u.give_role("dana", "Parts", Value::Object(objects.iter().map(|o| (o.to_string(), full())).collect())).await;
    for (object, id) in [("product", &gadget), ("pricebook_entry", &entry), ("app_user", &u.ids["dana"]), ("part", &part)] {
        for who in ["root", "dana"] {
            assert_eq!(u.ok(who, "GET", &format!("records/{object}/{id}"), None).await["_access"]["share"], false);
            u.refused(who, "GET", &format!("records/{object}/{id}/shares"), None, "forbidden").await;
            let path = format!("records/{object}/{id}/shares/{}", u.ids["eve"]);
            u.refused(who, "PUT", &path, Some(json!({ "access": "read" })), "forbidden").await;
        }
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn record_shares_are_managed_by_owners_managers_and_modify_all(db: PgPool) {
    let u = Users::new(&db, &["root", "boss", "dana", "eve", "mark", "finn", "gus"]).await;
    assert_eq!(set_manager(&u, "dana", Some("boss")).await.0, StatusCode::OK);
    u.share("account", "private").await;
    let all = json!({ "account": { "read": true, "create": true, "edit": true, "delete": true,
                                   "view_all": true, "modify_all": true } });
    u.give_role("mark", "Modify all", all).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    let shares = format!("{acme_path}/shares");
    share_record(&u, "dana", "account", &acme, "eve", "edit").await;

    // Владелец, его руководитель, Modify all и администратор ведут перечень.
    for (who, to, after) in [
        ("dana", "gus", vec!["eve:edit", "gus:read"]),
        ("boss", "gus", vec!["eve:edit", "gus:read"]),
        ("mark", "finn", vec!["eve:edit", "finn:read", "gus:read"]),
        ("root", "finn", vec!["eve:edit", "finn:read", "gus:read"]),
    ] {
        assert_eq!(u.ok(who, "GET", &acme_path, None).await["_access"]["share"], true, "{who}");
        share_record(&u, who, "account", &acme, to, "read").await;
        assert_eq!(shares_of(&u, who, "account", &acme).await, after, "{who}");
    }
    let removed = format!("{shares}/{}", u.ids["gus"]);
    u.ok("boss", "DELETE", &removed, None).await;
    share_record(&u, "dana", "account", &acme, "gus", "read").await;
    // Кто открыл, при смене уровня остаётся прежним.
    let share = share_record(&u, "mark", "account", &acme, "gus", "edit").await;
    assert_eq!((&share["created_by_name"], &share["access"]), (&json!("dana"), &json!("edit")));

    // Получатель, даже с правкой, перечня не видит и не ведёт; не видящему запись её нет.
    assert_eq!(u.ok("eve", "GET", &acme_path, None).await["_access"]["share"], false);
    u.refused("eve", "GET", &shares, None, "forbidden").await;
    let to_finn = format!("{shares}/{}", u.ids["finn"]);
    u.refused("eve", "PUT", &to_finn, Some(json!({ "access": "edit" })), "forbidden").await;
    u.refused("eve", "DELETE", &to_finn, None, "forbidden").await;
    u.ok("root", "DELETE", &to_finn, None).await;
    u.refused("finn", "GET", &shares, None, "not_found").await;
    u.refused("finn", "PUT", &to_finn, Some(json!({ "access": "read" })), "not_found").await;

    // Отказы по таблице контракта.
    let to_eve = format!("{shares}/{}", u.ids["eve"]);
    for access in [json!("full"), json!(null), json!(true), json!("READ")] {
        let field = u.refused("dana", "PUT", &to_eve, Some(json!({ "access": access })), "invalid_value").await;
        assert_eq!(field, "access");
    }
    assert_eq!(u.refused("dana", "PUT", &to_eve, Some(json!({})), "invalid_value").await, "access");
    let nobody = format!("{shares}/005zzzzzzzzzzzzAAA");
    assert_eq!(u.refused("dana", "PUT", &nobody, Some(json!({ "access": "read" })), "invalid_reference").await, "user_id");
    let finn_user = format!("records/app_user/{}", u.ids["finn"]);
    u.ok("root", "DELETE", &finn_user, None).await;
    assert_eq!(u.refused("dana", "PUT", &to_finn, Some(json!({ "access": "read" })), "invalid_reference").await, "user_id");
    let to_owner = format!("{shares}/{}", u.ids["dana"]);
    assert_eq!(u.refused("dana", "PUT", &to_owner, Some(json!({ "access": "read" })), "invalid_value").await, "user_id");
    let to_system = format!("{shares}/{}", system_user(&db).await);
    assert_eq!(u.refused("dana", "PUT", &to_system, Some(json!({ "access": "read" })), "invalid_value").await, "user_id");
    u.refused("dana", "DELETE", &to_finn, None, "not_found").await;
    for path in ["records/account/001zzzzzzzzzzzzAAA/shares".to_string(), format!("records/account/{}/shares", u.ids["eve"])] {
        u.refused("dana", "GET", &path, None, "not_found").await;
    }
    u.ok("dana", "DELETE", &acme_path, None).await;
    u.refused("dana", "GET", &shares, None, "not_found").await;
    u.refused("dana", "PUT", &to_eve, Some(json!({ "access": "read" })), "not_found").await;
    u.refused("dana", "DELETE", &to_eve, None, "not_found").await;
    u.ok("dana", "POST", &format!("{acme_path}/undelete"), None).await;
    assert_eq!(shares_of(&u, "dana", "account", &acme).await, ["eve:edit", "gus:edit"]);
    // Роль без прав на объект — отказ роли.
    u.give_role("dana", "Nothing", json!({})).await;
    u.refused("dana", "GET", &shares, None, "forbidden").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn new_owner_clears_the_shares(db: PgPool) {
    let u = Users::new(&db, &["root", "boss", "dana", "eve", "finn", "mark"]).await;
    assert_eq!(set_manager(&u, "dana", Some("boss")).await.0, StatusCode::OK);
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    share_record(&u, "dana", "account", &acme, "eve", "edit").await;
    share_record(&u, "dana", "account", &acme, "finn", "read").await;

    // Получатель с правкой владельца не меняет — ни формой, ни пакетом, ни импортом; тот
    // же владелец в теле — не смена.
    let give = |to: &str| Some(json!({ "owner_id": u.ids[to], "phone": "1" }));
    assert_eq!(u.refused("eve", "PATCH", &acme_path, give("eve"), "forbidden").await, "owner_id");
    let results = batch(&u, "eve", "account", false, json!([{ "id": acme, "owner_id": u.ids["eve"] }])).await;
    assert_eq!(row_error(&results[0]), ("forbidden", "owner_id"));
    let results = import(&u, "eve", "account", "upsert", json!([{ "id": acme, "owner_id": u.ids["eve"] }])).await;
    assert_eq!(row_error(&results[0]), ("forbidden", "owner_id"));
    assert_eq!(u.ok("eve", "PATCH", &acme_path, give("dana")).await["owner_id"], u.ids["dana"].as_str());
    assert_eq!(share_rows(&db, &acme).await, 2);

    // Новый владелец — перечень стирается: прежние получатели теряют доступ.
    let given = u.ok("dana", "PATCH", &acme_path, give("mark")).await;
    assert_eq!(given["_access"], json!({ "read": false, "edit": false, "delete": false, "share": false }));
    assert_eq!(share_rows(&db, &acme).await, 0);
    u.refused("eve", "GET", &acme_path, None, "not_found").await;
    u.refused("finn", "GET", &acme_path, None, "not_found").await;
    assert!(shares_of(&u, "mark", "account", &acme).await.is_empty());

    // Руководитель владельца и Modify all владельца меняют; перечень стирается и тогда.
    share_record(&u, "mark", "account", &acme, "eve", "edit").await;
    u.ok("mark", "PATCH", &acme_path, give("dana")).await;
    share_record(&u, "dana", "account", &acme, "eve", "edit").await;
    u.ok("boss", "PATCH", &acme_path, give("boss")).await;
    assert_eq!(share_rows(&db, &acme).await, 0);
    let all = json!({ "account": { "read": true, "create": true, "edit": true, "delete": true,
                                   "view_all": true, "modify_all": true } });
    u.give_role("finn", "Modify all", all).await;
    share_record(&u, "boss", "account", &acme, "eve", "edit").await;
    u.ok("finn", "PATCH", &acme_path, give("dana")).await;
    assert_eq!(share_rows(&db, &acme).await, 0);

    // Смену владельца триггером (системный доступ) ручной доступ не запрещает, а
    // перечень стирается так же.
    add_trigger(&u, "account", "Give away", "before update",
        &format!("if (record.phone === 'give') record.owner_id = '{}';", u.ids["mark"])).await;
    share_record(&u, "dana", "account", &acme, "eve", "edit").await;
    u.ok("eve", "PATCH", &acme_path, Some(json!({ "phone": "give" }))).await;
    assert_eq!(u.ok("root", "GET", &acme_path, None).await["owner_id"], u.ids["mark"].as_str());
    assert_eq!(share_rows(&db, &acme).await, 0);
    u.refused("eve", "GET", &acme_path, None, "not_found").await;

    // Объект, открытый всем: правящий меняет и владельца.
    u.share("account", "read_write").await;
    u.ok("eve", "PATCH", &acme_path, give("eve")).await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn managers_of_recipients_reach_shared_records(db: PgPool) {
    let u = Users::new(&db, &["root", "boss", "lead", "dana", "eve"]).await;
    // boss ← lead ← eve: руководители получателя на всех уровнях.
    for (who, manager) in [("lead", "boss"), ("eve", "lead")] {
        assert_eq!(set_manager(&u, who, Some(manager)).await.0, StatusCode::OK);
    }
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    share_record(&u, "dana", "account", &acme, "eve", "read").await;
    for who in ["lead", "boss"] {
        assert_eq!(u.listed(who, "account").await, ["Acme"], "{who}");
        assert_eq!(
            u.ok(who, "GET", &acme_path, None).await["_access"],
            json!({ "read": true, "edit": false, "delete": false, "share": false }),
            "{who}"
        );
        u.refused(who, "PATCH", &acme_path, Some(json!({ "phone": "1" })), "forbidden").await;
        u.refused(who, "GET", &format!("{acme_path}/shares"), None, "forbidden").await;
    }
    share_record(&u, "dana", "account", &acme, "eve", "edit").await;
    for who in ["lead", "boss"] {
        u.ok(who, "PATCH", &acme_path, Some(json!({ "phone": who }))).await;
        u.refused(who, "DELETE", &acme_path, None, "forbidden").await;
        assert_eq!(u.refused(who, "PATCH", &acme_path, Some(json!({ "owner_id": u.ids[who] })), "forbidden").await, "owner_id");
    }
    // Подчинённым получателя ничего не достаётся.
    assert_eq!(set_manager(&u, "lead", None).await.0, StatusCode::OK);
    assert!(u.listed("boss", "account").await.is_empty());
    assert_eq!(u.listed("lead", "account").await, ["Acme"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn shared_master_opens_its_details(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("opportunity", "private").await;
    let product = u.create("root", "product", json!({ "name": "Gadget" })).await;
    let book = u.create("root", "pricebook", json!({ "name": "Retail" })).await;
    let entry = u
        .create("root", "pricebook_entry", json!({ "pricebook_id": book, "product_id": product, "unit_price": 10 }))
        .await;
    let deal = u
        .create("dana", "opportunity", json!({ "name": "Deal", "stage": "Prospecting", "close_date": "2027-01-01" }))
        .await;
    let line = |quantity: i32| json!({ "opportunity_id": deal, "pricebook_entry_id": entry, "quantity": quantity });
    let first = u.create("dana", "opportunity_product", line(1)).await;
    let first_path = format!("records/opportunity_product/{first}");
    assert!(u.listed("eve", "opportunity_product").await.is_empty());

    // Главная на чтение — строки на чтение.
    share_record(&u, "dana", "opportunity", &deal, "eve", "read").await;
    assert_eq!(u.listed("eve", "opportunity_product").await.len(), 1);
    assert_eq!(
        u.ok("eve", "GET", &first_path, None).await["_access"],
        json!({ "read": true, "edit": false, "delete": false, "share": false })
    );
    u.refused("eve", "PATCH", &first_path, Some(json!({ "quantity": 5 })), "forbidden").await;
    assert_eq!(u.refused("eve", "POST", "records/opportunity_product", Some(line(2)), "forbidden").await, "opportunity_id");
    u.refused("eve", "DELETE", &first_path, None, "forbidden").await;

    // Главная на правку — строки меняются, создаются и удаляются, как у владельца главной.
    share_record(&u, "dana", "opportunity", &deal, "eve", "edit").await;
    u.ok("eve", "PATCH", &first_path, Some(json!({ "quantity": 5 }))).await;
    let second = u.create("eve", "opportunity_product", line(2)).await;
    u.ok("eve", "DELETE", &format!("records/opportunity_product/{second}"), None).await;
    assert_eq!(binned(&u, "eve", "?object=opportunity_product").await.len(), 1);
    // Саму строку открыть нельзя: у неё нет своего доступа.
    let path = format!("{first_path}/shares/{}", u.ids["eve"]);
    u.refused("dana", "PUT", &path, Some(json!({ "access": "read" })), "forbidden").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn role_still_decides_for_recipients(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme", "industry": "Banking" })).await;
    let acme_path = format!("records/account/{acme}");
    // Открыть можно и тому, чья роль объект не читает: доступ появится вместе с правом.
    let role = u.give_role("eve", "Leads", json!({ "lead": full() })).await;
    share_record(&u, "dana", "account", &acme, "eve", "edit").await;
    u.refused("eve", "GET", &acme_path, None, "forbidden").await;
    u.refused("eve", "GET", "records/account", None, "forbidden").await;
    let names = u.ok("eve", "POST", "names", Some(json!({ "ids": [acme] }))).await;
    assert_eq!(names["names"], json!({}));

    // Только чтение у роли: правки нет и с уровнем edit.
    set_rights(&u, &role, json!({ "account": { "read": true } })).await;
    u.open_fields(&role).await;
    assert_eq!(
        u.ok("eve", "GET", &acme_path, None).await["_access"],
        json!({ "read": true, "edit": false, "delete": false, "share": false })
    );
    u.refused("eve", "PATCH", &acme_path, Some(json!({ "phone": "1" })), "forbidden").await;

    // Права на поля — по роли получателя.
    let edit = json!({ "account": { "read": true, "edit": true } });
    u.ok("root", "PUT", &format!("roles/{role}/permissions"), Some(json!({ "permissions": edit }))).await;
    u.open_fields(&role).await;
    set_fields(&u, &role, "account", json!({ "industry": "none", "phone": "read" })).await;
    let record = u.ok("eve", "GET", &acme_path, None).await;
    assert!(record.get("industry").is_none(), "{record}");
    assert_eq!(record["_access"]["edit"], true);
    assert_eq!(u.refused("eve", "PATCH", &acme_path, Some(json!({ "phone": "1" })), "read_only_field").await, "phone");
    assert_eq!(u.refused("eve", "PATCH", &acme_path, Some(json!({ "industry": "x" })), "unknown_field").await, "industry");
    u.ok("eve", "PATCH", &acme_path, Some(json!({ "website": "acme.test" }))).await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_by_key_follows_shared_access(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    external_id(&u, "account", "account_number", true).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme", "account_number": "A-1" })).await;
    let rows = || json!([{ "account_number": "a-1", "name": "Acme!" }]);

    share_record(&u, "dana", "account", &acme, "eve", "read").await;
    let results = import_by_key(&u, "eve", "account", "account_number", rows()).await;
    assert_eq!(row_error(&results[0]), ("forbidden", "account_number"));
    share_record(&u, "dana", "account", &acme, "eve", "edit").await;
    let results = import_by_key(&u, "eve", "account", "account_number", rows()).await;
    assert_eq!(results[0], json!({ "id": acme, "action": "updated" }));
    assert_eq!(u.listed("root", "account").await, ["Acme!"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn purged_records_and_users_leave_no_shares(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "finn", "gus"]).await;
    u.share("account", "private").await;
    let all = json!({ "account": { "read": true, "create": true, "edit": true, "delete": true,
                                   "view_all": true, "modify_all": true } });
    u.give_role("gus", "Modify all", all).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let globex = u.create("dana", "account", json!({ "name": "Globex" })).await;
    let acme_path = format!("records/account/{acme}");
    share_record(&u, "dana", "account", &acme, "eve", "read").await;
    share_record(&u, "dana", "account", &globex, "eve", "read").await;
    share_record(&u, "gus", "account", &globex, "finn", "read").await;

    // Окончательно удалённая запись уносит свой перечень.
    u.ok("dana", "DELETE", &acme_path, None).await;
    assert_eq!(share_rows(&db, &acme).await, 1);
    u.ok("dana", "DELETE", &format!("{acme_path}?permanent=true"), None).await;
    assert_eq!(share_rows(&db, &acme).await, 0);

    // Получатель в корзине остаётся в перечне, удалённый насовсем — уходит.
    let eve_user = format!("records/app_user/{}", u.ids["eve"]);
    u.ok("root", "DELETE", &eve_user, None).await;
    assert_eq!(shares_of(&u, "dana", "account", &globex).await, ["eve:read", "finn:read"]);
    u.ok("root", "DELETE", &format!("{eve_user}?permanent=true"), None).await;
    assert_eq!(shares_of(&u, "dana", "account", &globex).await, ["finn:read"]);

    // Открывший доступ, удалённый насовсем, оставляет строку без автора.
    let gus_user = format!("records/app_user/{}", u.ids["gus"]);
    u.ok("root", "DELETE", &gus_user, None).await;
    u.ok("root", "DELETE", &format!("{gus_user}?permanent=true"), None).await;
    let answer = u.ok("dana", "GET", &format!("records/account/{globex}/shares"), None).await;
    let share = &answer["shares"][0];
    assert_eq!((&share["user_name"], &share["created_by_id"], &share["created_by_name"]), (&json!("finn"), &Value::Null, &Value::Null));
}

/// Выдача доступа и смена владельца одной записи идут по очереди: доступ, выданный
/// прежним владельцем во время передачи записи, её не переживает.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn sharing_waits_for_an_owner_change(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "finn"]).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;

    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await.unwrap();
    sqlx::query("UPDATE crm.account SET owner_id = $1 WHERE id = $2")
        .bind(&u.ids["finn"])
        .bind(&acme)
        .execute(&mut *tx)
        .await
        .unwrap();
    let put = tokio::spawn({
        let (app, cookie) = (u.app.clone(), u.cookies["dana"].clone());
        let path = format!("/api/records/account/{acme}/shares/{}", u.ids["eve"]);
        async move { call_with(&app, "PUT", &path, Some(json!({ "access": "edit" })), &[("cookie", &cookie)]).await }
    });
    // Ждём, пока выдача встанет на блокировку строки (или, без неё, пройдёт насквозь).
    let mut polls = 0;
    while !put.is_finished() {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                             WHERE datname = current_database() AND wait_event_type = 'Lock')",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        if waiting {
            break;
        }
        polls += 1;
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        assert!(polls < 2_000, "sharing neither waits nor finishes");
    }
    tx.commit().await.unwrap();
    let (status, _, answer) = put.await.unwrap();
    // Запись уже чужая и закрыта: прежний владелец её не видит.
    assert_eq!(status, StatusCode::NOT_FOUND, "{answer}");
    assert_eq!(share_rows(&db, &acme).await, 0);
    u.refused("eve", "GET", &format!("records/account/{acme}"), None, "not_found").await;
}

/// Ждёт, пока запрос `task` встанет на блокировку строки; падает, если он закончился
/// раньше: тест гонки тогда ничего не проверил бы.
async fn wait_for_lock<T>(db: &PgPool, task: &tokio::task::JoinHandle<T>) {
    let mut polls = 0;
    loop {
        assert!(!task.is_finished(), "the request finished without waiting for the row lock");
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                             WHERE datname = current_database() AND wait_event_type = 'Lock')",
        )
        .fetch_one(db)
        .await
        .unwrap();
        if waiting {
            return;
        }
        polls += 1;
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        assert!(polls < 2_000, "the request neither waits nor finishes");
    }
}

/// Транзакция «от имени» `who`, держащая блокировку строки записи `id`, как её держат
/// запросы к перечню и правка записи (`FOR NO KEY UPDATE`).
async fn lock_record<'a>(db: &'a PgPool, u: &Users, who: &str, object: &str, id: &str) -> sqlx::Transaction<'a, sqlx::Postgres> {
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT set_config('crm.user_id', $1, true)").bind(&u.ids[who]).execute(&mut *tx).await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!("SELECT 1 FROM crm.{object} WHERE id = $1 FOR NO KEY UPDATE")))
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

/// Обратная гонка (MC-15): выдача доступа держит строку записи и ещё не зафиксирована —
/// смена владельца ждёт её и после фиксации стирает и только что выданный доступ.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn an_owner_change_waits_for_sharing(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "finn"]).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;

    let mut tx = lock_record(&db, &u, "dana", "account", &acme).await;
    sqlx::query(
        "INSERT INTO crm.record_share (record_id, object_rel, user_id, can_edit, created_by_id)
         VALUES ($1, 'crm.account'::regclass, $2, true, $3)",
    )
    .bind(&acme)
    .bind(&u.ids["eve"])
    .bind(&u.ids["dana"])
    .execute(&mut *tx)
    .await
    .unwrap();
    let patch = tokio::spawn({
        let (app, cookie) = (u.app.clone(), u.cookies["dana"].clone());
        let path = format!("/api/records/account/{acme}");
        let body = json!({ "owner_id": u.ids["finn"] });
        async move { call_with(&app, "PATCH", &path, Some(body), &[("cookie", &cookie)]).await }
    });
    wait_for_lock(&db, &patch).await;
    tx.commit().await.unwrap();
    let (status, _, answer) = patch.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["owner_id"], u.ids["finn"].as_str());
    // Доступ, выданный до передачи записи, её не пережил.
    assert_eq!(share_rows(&db, &acme).await, 0);
    u.refused("eve", "GET", &format!("records/account/{acme}"), None, "not_found").await;
    u.refused("dana", "GET", &format!("records/account/{acme}"), None, "not_found").await;
}

/// Правило (решение пользователя 2026-12-17): права фиксируются на начало запроса.
/// Правка получателя, начатая до снятия доступа и дождавшаяся строки записи,
/// выполняется; следующий его запрос — уже без доступа.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn an_edit_started_before_unsharing_goes_through(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    share_record(&u, "dana", "account", &acme, "eve", "edit").await;

    let mut tx = lock_record(&db, &u, "dana", "account", &acme).await;
    sqlx::query("DELETE FROM crm.record_share WHERE record_id = $1 AND user_id = $2")
        .bind(&acme)
        .bind(&u.ids["eve"])
        .execute(&mut *tx)
        .await
        .unwrap();
    let patch = tokio::spawn({
        let (app, cookie) = (u.app.clone(), u.cookies["eve"].clone());
        let path = format!("/api/{acme_path}");
        async move { call_with(&app, "PATCH", &path, Some(json!({ "phone": "555" })), &[("cookie", &cookie)]).await }
    });
    wait_for_lock(&db, &patch).await;
    tx.commit().await.unwrap();
    let (status, _, answer) = patch.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["phone"], "555");
    // `_access` ответа — по состоянию на момент ответа: доступ уже снят, клиент уходит с карточки.
    assert_eq!(answer["_access"], json!({ "read": false, "edit": false, "delete": false, "share": false }));
    let phone: Option<String> =
        sqlx::query_scalar("SELECT phone FROM crm.account WHERE id = $1").bind(&acme).fetch_one(&db).await.unwrap();
    assert_eq!(phone.as_deref(), Some("555"));
    u.refused("eve", "GET", &acme_path, None, "not_found").await;
    u.refused("eve", "PATCH", &acme_path, Some(json!({ "phone": "556" })), "not_found").await;
}

/// Доступ сняли посреди импорта (MC-21): перечень читает каждый оператор, так что строка,
/// до которой импорт ещё не дошёл, уже отказана, а дождавшаяся своей записи — выполняется.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn unsharing_during_an_import_stops_the_rest_of_it(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("account", "private").await;
    let first = u.create("dana", "account", json!({ "name": "First" })).await;
    let second = u.create("dana", "account", json!({ "name": "Second" })).await;
    for id in [&first, &second] {
        share_record(&u, "dana", "account", id, "eve", "edit").await;
    }
    let tx = lock_record(&db, &u, "dana", "account", &first).await;
    let task = {
        let (app, cookie) = (u.app.clone(), u.cookies["eve"].clone());
        // Повтор Id режет импорт на подпачки: вторая запись — после того, как дождалась первая.
        let rows = json!([{ "id": first, "phone": "1" }, { "id": first, "phone": "2" }, { "id": second, "phone": "3" }]);
        let body = json!({ "mode": "upsert", "time_zone": "Europe/Moscow", "rows": rows });
        tokio::spawn(async move {
            call_with(&app, "POST", "/api/records/account/import", Some(body), &[("cookie", &cookie)]).await
        })
    };
    wait_for_lock(&db, &task).await;
    u.ok("dana", "DELETE", &format!("records/account/{second}/shares/{}", u.ids["eve"]), None).await;
    tx.commit().await.unwrap();
    let (status, _, answer) = task.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["results"][0]["action"], "updated", "{answer}");
    assert_eq!(answer["results"][1]["action"], "updated", "{answer}");
    assert_eq!(row_error(&answer["results"][2]).0, "not_found", "{answer}");
}

/// Уровень снизили с правки до чтения, пока правка получателя ждала строку записи:
/// правка выполняется (права на начало запроса), а `_access` ответа — уже по новому
/// уровню: запись видна, но не правится; следующая правка — отказ.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn an_edit_started_before_a_downgrade_answers_read_only(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    share_record(&u, "dana", "account", &acme, "eve", "edit").await;

    let mut tx = lock_record(&db, &u, "dana", "account", &acme).await;
    sqlx::query("UPDATE crm.record_share SET can_edit = false WHERE record_id = $1 AND user_id = $2")
        .bind(&acme)
        .bind(&u.ids["eve"])
        .execute(&mut *tx)
        .await
        .unwrap();
    let patch = tokio::spawn({
        let (app, cookie) = (u.app.clone(), u.cookies["eve"].clone());
        let path = format!("/api/{acme_path}");
        async move { call_with(&app, "PATCH", &path, Some(json!({ "phone": "555" })), &[("cookie", &cookie)]).await }
    });
    wait_for_lock(&db, &patch).await;
    tx.commit().await.unwrap();
    let (status, _, answer) = patch.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["phone"], "555");
    assert_eq!(answer["_access"], access(true, false));
    assert_eq!(access_of(&u, "eve", &acme_path).await, access(true, false));
    u.refused("eve", "PATCH", &acme_path, Some(json!({ "phone": "556" })), "forbidden").await;
}

/// Запись уходит из круга пользователя этим же запросом — ответ сохранения говорит
/// об этом сразу (`_access` на момент ответа), а не только следующий `GET` (`404`):
/// (а) владелец отдаёт запись, открытую его подчинённому (перечень на начало запроса
/// открывал её и самому владельцу); (б) владелец отдаёт запись, открытую его же роли;
/// (в) получатель с правкой правит запись, а триггер меняет ей владельца. Смена
/// владельца стирает перечень.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_save_that_loses_the_record_answers_without_access(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "mark"]).await;
    assert_eq!(set_manager(&u, "eve", Some("dana")).await.0, StatusCode::OK);
    u.share("account", "private").await;
    let none = json!({ "read": false, "edit": false, "delete": false, "share": false });

    // (а)
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    share_record(&u, "dana", "account", &acme, "eve", "edit").await;
    let given = u.ok("dana", "PATCH", &acme_path, Some(json!({ "owner_id": u.ids["mark"] }))).await;
    assert_eq!(given["owner_id"], u.ids["mark"].as_str());
    assert_eq!(given["_access"], none, "(а) {given}");
    u.refused("dana", "GET", &acme_path, None, "not_found").await;

    // (б)
    let standard = u.role_of("dana").await;
    let bolt = u.create("dana", "account", json!({ "name": "Bolt" })).await;
    let bolt_path = format!("records/account/{bolt}");
    share_with_role(&u, "dana", "account", &bolt, &standard, "read").await;
    let given = u.ok("dana", "PATCH", &bolt_path, Some(json!({ "owner_id": u.ids["root"] }))).await;
    assert_eq!(given["_access"], none, "(б) {given}");
    u.refused("dana", "GET", &bolt_path, None, "not_found").await;

    // (в)
    add_trigger(&u, "account", "Give away", "before update",
        &format!("if (record.phone === 'give') record.owner_id = '{}';", u.ids["root"])).await;
    let cyan = u.create("mark", "account", json!({ "name": "Cyan" })).await;
    let cyan_path = format!("records/account/{cyan}");
    share_record(&u, "mark", "account", &cyan, "eve", "edit").await;
    let saved = u.ok("eve", "PATCH", &cyan_path, Some(json!({ "phone": "give" }))).await;
    assert_eq!(saved["owner_id"], u.ids["root"].as_str());
    assert_eq!(saved["_access"], none, "(в) {saved}");
    u.refused("eve", "GET", &cyan_path, None, "not_found").await;
}

/// Дочерняя запись master-detail, открытая через главную: `_access` ответа сохранения
/// (создание, правка) тот же, что у карточки следующим запросом. Доступ к главной
/// сняли, пока правка дочерней ждала её строку: правка выполняется, ответ — без доступа,
/// карточка — `404`.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_saved_detail_answers_the_access_of_its_card(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("opportunity", "private").await;
    let product = u.create("root", "product", json!({ "name": "Gadget" })).await;
    let book = u.create("root", "pricebook", json!({ "name": "Retail" })).await;
    let entry = u
        .create("root", "pricebook_entry", json!({ "pricebook_id": book, "product_id": product, "unit_price": 10 }))
        .await;
    let deal = u
        .create("dana", "opportunity", json!({ "name": "Deal", "stage": "Prospecting", "close_date": "2027-01-01" }))
        .await;
    share_record(&u, "dana", "opportunity", &deal, "eve", "edit").await;

    let line = json!({ "opportunity_id": deal, "pricebook_entry_id": entry, "quantity": 1 });
    let created = u.ok("eve", "POST", "records/opportunity_product", Some(line)).await;
    let line_path = format!("records/opportunity_product/{}", created["id"].as_str().unwrap());
    let card = access_of(&u, "eve", &line_path).await;
    assert_eq!(card, json!({ "read": true, "edit": true, "delete": true, "share": false }));
    assert_eq!(created["_access"], card, "{created}");
    let changed = u.ok("eve", "PATCH", &line_path, Some(json!({ "quantity": 2 }))).await;
    assert_eq!(changed["_access"], card, "{changed}");

    let line_id = created["id"].as_str().unwrap().to_string();
    let mut tx = lock_record(&db, &u, "dana", "opportunity_product", &line_id).await;
    sqlx::query("DELETE FROM crm.record_share WHERE record_id = $1 AND user_id = $2")
        .bind(&deal)
        .bind(&u.ids["eve"])
        .execute(&mut *tx)
        .await
        .unwrap();
    let patch = tokio::spawn({
        let (app, cookie) = (u.app.clone(), u.cookies["eve"].clone());
        let path = format!("/api/{line_path}");
        async move { call_with(&app, "PATCH", &path, Some(json!({ "quantity": 3 })), &[("cookie", &cookie)]).await }
    });
    wait_for_lock(&db, &patch).await;
    tx.commit().await.unwrap();
    let (status, _, answer) = patch.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["quantity"], 3.0);
    assert_eq!(answer["_access"], json!({ "read": false, "edit": false, "delete": false, "share": false }));
    u.refused("eve", "GET", &line_path, None, "not_found").await;
}

/// Большой перечень (20 000 строк) доступа не меняет: открытое видно в списке и карточке,
/// `edit` правит, `read` — нет, чужое закрыто.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_large_number_of_shared_records_gives_the_same_access(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "finn"]).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let globex = u.create("dana", "account", json!({ "name": "Globex" })).await;
    let initech = u.create("dana", "account", json!({ "name": "Initech" })).await;
    let hooli = u.create("dana", "account", json!({ "name": "Hooli" })).await;
    // Одна запись открыта до массовой вставки, другая — после: ни порядок, ни объём не должны
    // отрезать ни ранние, ни поздние строки.
    share_record(&u, "dana", "account", &hooli, "eve", "edit").await;
    // Строки на записи, которых нет: внешнего ключа на запись у перечня нет.
    sqlx::query(
        "INSERT INTO crm.record_share (record_id, object_rel, user_id, can_edit)
         SELECT '001' || lpad(g::text, 15, '0'), 'crm.account'::regclass, $1, g % 2 = 0
           FROM generate_series(1, $2) g",
    )
    .bind(&u.ids["eve"])
    .bind(20_000i64)
    .execute(&db)
    .await
    .unwrap();
    share_record(&u, "dana", "account", &acme, "eve", "read").await;
    share_record(&u, "dana", "account", &globex, "eve", "edit").await;

    assert_eq!(u.listed("eve", "account").await, ["Acme", "Globex", "Hooli"]);
    assert!(u.listed("finn", "account").await.is_empty());
    let list = u.ok("eve", "GET", "records/account?access=true", None).await;
    let access: Vec<(&str, &Value)> =
        list["records"].as_array().unwrap().iter().map(|r| (r["name"].as_str().unwrap(), &r["_access"])).collect();
    let read = json!({ "read": true, "edit": false, "delete": false, "share": false });
    let edit = json!({ "read": true, "edit": true, "delete": false, "share": false });
    assert_eq!(access, [("Acme", &read), ("Globex", &edit), ("Hooli", &edit)]);
    assert_eq!(u.ok("eve", "GET", &format!("records/account/{hooli}"), None).await["_access"], edit);
    let early = u.ok("eve", "PATCH", &format!("records/account/{hooli}"), Some(json!({ "phone": "2" }))).await;
    assert_eq!(early["phone"], "2");
    assert_eq!(u.ok("eve", "GET", &format!("records/account/{acme}"), None).await["_access"], read);
    assert_eq!(u.ok("eve", "GET", &format!("records/account/{globex}"), None).await["_access"], edit);
    u.refused("eve", "GET", &format!("records/account/{initech}"), None, "not_found").await;

    let changed = u.ok("eve", "PATCH", &format!("records/account/{globex}"), Some(json!({ "phone": "1" }))).await;
    assert_eq!(changed["phone"], "1");
    u.refused("eve", "PATCH", &format!("records/account/{acme}"), Some(json!({ "phone": "1" })), "forbidden").await;
    u.refused("eve", "DELETE", &format!("records/account/{globex}"), None, "forbidden").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn records_without_an_owner_cannot_be_shared(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    // Свой объект с необязательным полем владельца: запись может остаться без владельца.
    u.ok("root", "POST", "objects", Some(json!({ "name": "memo", "label": "Memo" }))).await;
    let owner = json!({ "name": "owner_id", "type": "lookup", "label": "Owner", "references": "app_user" });
    u.ok("root", "POST", "objects/memo/fields", Some(owner)).await;
    u.share("memo", "read").await;
    u.give_role("dana", "Memos", json!({ "memo": full() })).await;
    let orphan = u.create("root", "memo", json!({ "name": "Orphan" })).await;
    let owned = u.create("root", "memo", json!({ "name": "Owned", "owner_id": u.ids["dana"] })).await;
    let orphan_path = format!("records/memo/{orphan}");
    let owned_path = format!("records/memo/{owned}");
    assert_eq!(u.ok("root", "GET", &orphan_path, None).await["owner_id"], Value::Null);

    // Обычный пользователь: четыре булевых, а не NULL; правка и перечень — отказ, не сбой.
    assert_eq!(
        u.ok("dana", "GET", &orphan_path, None).await["_access"],
        json!({ "read": true, "edit": false, "delete": false, "share": false })
    );
    let list = u.ok("dana", "GET", "records/memo?access=true", None).await;
    assert!(list["records"].as_array().unwrap().iter().any(|r| r["id"] == orphan.as_str()
        && r["_access"] == json!({ "read": true, "edit": false, "delete": false, "share": false })));
    u.refused("dana", "PATCH", &orphan_path, Some(json!({ "name": "x" })), "forbidden").await;
    u.refused("dana", "DELETE", &orphan_path, None, "forbidden").await;
    u.refused("dana", "GET", &format!("{orphan_path}/shares"), None, "forbidden").await;
    let to_eve = format!("{orphan_path}/shares/{}", u.ids["eve"]);
    u.refused("dana", "PUT", &to_eve, Some(json!({ "access": "read" })), "forbidden").await;

    // Администратор: делиться нечем, флаг и перечень согласны.
    assert_eq!(u.ok("root", "GET", &orphan_path, None).await["_access"]["share"], false);
    u.refused("root", "GET", &format!("{orphan_path}/shares"), None, "forbidden").await;
    u.refused("root", "PUT", &to_eve, Some(json!({ "access": "read" })), "forbidden").await;

    // Запись с владельцем — как прежде.
    assert_eq!(u.ok("root", "GET", &owned_path, None).await["_access"]["share"], true);
    assert_eq!(u.ok("dana", "GET", &owned_path, None).await["_access"]["share"], true);
    assert_eq!(shares_of(&u, "root", "memo", &owned).await, Vec::<String>::new());
    share_record(&u, "dana", "memo", &owned, "eve", "read").await;
    assert_eq!(shares_of(&u, "root", "memo", &owned).await, ["eve:read"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn shares_go_to_inactive_users_but_not_to_the_system_user(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let shares = format!("records/account/{acme}/shares");
    let system = format!("{shares}/{}", system_user(&db).await);
    assert_eq!(u.refused("dana", "PUT", &system, Some(json!({ "access": "read" })), "invalid_value").await, "user_id");
    assert_eq!(u.refused("root", "PUT", &system, Some(json!({ "access": "edit" })), "invalid_value").await, "user_id");
    assert_eq!(share_rows(&db, &acme).await, 0);

    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["eve"]), Some(json!({ "is_active": false }))).await;
    let share = share_record(&u, "dana", "account", &acme, "eve", "edit").await;
    assert_eq!(share["access"], "edit");
    assert_eq!(shares_of(&u, "dana", "account", &acme).await, ["eve:edit"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn owner_with_a_read_only_role_shares_the_record(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("account", "private").await;
    u.give_role("dana", "Readers", json!({ "account": { "read": true } })).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "owner_id": u.ids["dana"] })).await;
    let acme_path = format!("records/account/{acme}");
    u.refused("dana", "PATCH", &acme_path, Some(json!({ "phone": "1" })), "forbidden").await;
    let share = share_record(&u, "dana", "account", &acme, "eve", "read").await;
    assert_eq!(share["access"], "read");
    assert_eq!(shares_of(&u, "dana", "account", &acme).await, ["eve:read"]);
    assert_eq!(u.ok("eve", "GET", &acme_path, None).await["name"], "Acme");
    u.ok("dana", "DELETE", &format!("{acme_path}/shares/{}", u.ids["eve"]), None).await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn recipient_with_edit_converts_the_lead_for_its_owner(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    for object in ["lead", "account", "contact", "opportunity"] {
        u.share(object, "private").await;
    }
    let lead = u.create("dana", "lead", json!({ "last_name": "Lee", "company": "Globex" })).await;
    share_record(&u, "dana", "lead", &lead, "eve", "edit").await;
    let result = u.ok("eve", "POST", &format!("leads/{lead}/convert"), Some(json!({}))).await;
    for (object, key) in [("account", "account_id"), ("contact", "contact_id"), ("opportunity", "opportunity_id")] {
        let id = result[key].as_str().unwrap();
        let owner: String = sqlx::query_scalar(sqlx::AssertSqlSafe(format!("SELECT owner_id::text FROM crm.{object} WHERE id = $1")))
            .bind(id)
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(owner, u.ids["dana"], "{object} goes to the lead owner");
        u.refused("eve", "GET", &format!("records/{object}/{id}"), None, "not_found").await;
        u.ok("dana", "GET", &format!("records/{object}/{id}"), None).await;
    }
    assert_eq!(shares_of(&u, "dana", "lead", &lead).await, ["eve:edit"]);
    assert_eq!(u.ok("eve", "GET", &format!("records/lead/{lead}"), None).await["is_converted"], true);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn ownerless_master_and_imported_key_answer_forbidden(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "memo", "label": "Memo" }))).await;
    let owner = json!({ "name": "owner_id", "type": "lookup", "label": "Owner", "references": "app_user" });
    u.ok("root", "POST", "objects/memo/fields", Some(owner)).await;
    u.ok("root", "POST", "objects/memo/fields", Some(json!({ "name": "code", "type": "text", "label": "Code" }))).await;
    external_id(&u, "memo", "code", true).await;
    u.share("memo", "read").await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "note", "label": "Note" }))).await;
    let master = json!({ "name": "memo_id", "type": "masterdetail", "label": "Memo", "references": "memo" });
    u.ok("root", "POST", "objects/note/fields", Some(master)).await;
    u.give_role("dana", "Memos", json!({ "memo": full(), "note": full() })).await;
    let orphan = u.create("root", "memo", json!({ "name": "Orphan", "code": "K-1" })).await;

    // Главная запись без владельца видна, но не меняется: отказ, не сбой.
    let field = u.refused("dana", "POST", "records/note", Some(json!({ "name": "N", "memo_id": orphan })), "forbidden").await;
    assert_eq!(field, "memo_id");
    // Импорт по ключу, нашедший запись без владельца, — отказ строки.
    let body = json!({ "mode": "upsert", "key": "code", "time_zone": "UTC", "rows": [{ "code": "k-1", "name": "X" }] });
    let answer = u.ok("dana", "POST", "records/memo/import", Some(body)).await;
    assert_eq!(row_error(&answer["results"][0]), ("forbidden", "code"), "{answer}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn recipient_in_the_recycle_bin_keeps_a_changeable_level(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "finn"]).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    share_record(&u, "dana", "account", &acme, "eve", "read").await;
    u.ok("root", "DELETE", &format!("records/app_user/{}", u.ids["eve"]), None).await;
    u.ok("root", "DELETE", &format!("records/app_user/{}", u.ids["finn"]), None).await;

    // Уже в перечне — уровень меняется; нового получателя из корзины открыть нельзя.
    let share = share_record(&u, "dana", "account", &acme, "eve", "edit").await;
    assert_eq!(share["access"], "edit");
    assert_eq!(shares_of(&u, "dana", "account", &acme).await, ["eve:edit"]);
    let to_finn = format!("records/account/{acme}/shares/{}", u.ids["finn"]);
    let field = u.refused("dana", "PUT", &to_finn, Some(json!({ "access": "read" })), "invalid_reference").await;
    assert_eq!(field, "user_id");
}

// ---------------------------------------------------------------------------
// Доступ к записи на роль (MC-18, docs/record-sharing.md).
// ---------------------------------------------------------------------------

/// `PUT /api/records/{object}/{id}/shares/{role}` от имени `who`; ответ — элемент перечня.
async fn share_with_role(u: &Users, who: &str, object: &str, id: &str, role: &str, level: &str) -> Value {
    u.ok(who, "PUT", &format!("records/{object}/{id}/shares/{role}"), Some(json!({ "access": level }))).await
}

/// `_access` записи глазами `who`.
async fn access_of(u: &Users, who: &str, path: &str) -> Value {
    u.ok(who, "GET", path, None).await["_access"].clone()
}

fn access(read: bool, edit: bool) -> Value {
    json!({ "read": read, "edit": edit, "delete": false, "share": false })
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn role_shares_open_records_to_role_users_and_their_managers(db: PgPool) {
    let u = Users::new(&db, &["root", "boss", "lead", "dana", "eve", "finn", "gus"]).await;
    // boss ← lead ← eve: руководители пользователя роли на всех уровнях.
    for (who, manager) in [("lead", "boss"), ("eve", "lead")] {
        assert_eq!(set_manager(&u, who, Some(manager)).await.0, StatusCode::OK);
    }
    u.share("account", "private").await;
    // Sales — основная роль eve и дополнительная finn; остальные — «Standard User».
    let sales = u.give_role("eve", "Sales", json!({ "account": full() })).await;
    add_role(&u, "finn", &sales).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    let members = ["eve", "finn", "lead", "boss"];
    for who in members {
        u.refused(who, "GET", &acme_path, None, "not_found").await;
    }

    // Открыта роли на чтение: элемент называет роль, пользователя в нём нет.
    let share = share_with_role(&u, "dana", "account", &acme, &sales, "read").await;
    assert!(share["created_date"].is_string(), "{share}");
    assert_eq!(
        share,
        json!({ "user_id": null, "user_name": null, "role_id": sales, "role_name": "Sales", "group_id": null, "group_name": null, "deleted": false,
                "access": "read", "created_by_id": u.ids["dana"], "created_by_name": "dana",
                "created_date": share["created_date"] })
    );
    assert_eq!(u.ok("dana", "GET", &format!("{acme_path}/shares"), None).await, json!({ "shares": [share] }));

    // Видят те, у кого роль основная или дополнительная, и их руководители; править не могут.
    for who in members {
        assert_eq!(u.listed(who, "account").await, ["Acme"], "{who}");
        assert_eq!(access_of(&u, who, &acme_path).await, access(true, false), "{who}");
        u.refused(who, "PATCH", &acme_path, Some(json!({ "phone": "1" })), "forbidden").await;
        u.refused(who, "GET", &format!("{acme_path}/shares"), None, "forbidden").await;
    }
    assert!(u.listed("gus", "account").await.is_empty());
    u.refused("gus", "GET", &acme_path, None, "not_found").await;

    // Правка: уровень меняется, кто и когда открыл — прежние.
    let edit = share_with_role(&u, "root", "account", &acme, &sales, "edit").await;
    assert_eq!(edit["access"], "edit");
    assert_eq!(
        (&edit["created_by_id"], &edit["created_date"]),
        (&share["created_by_id"], &share["created_date"])
    );
    assert_eq!(shares_of(&u, "dana", "account", &acme).await, ["role Sales:edit"]);
    for who in members {
        assert_eq!(access_of(&u, who, &acme_path).await, access(true, true), "{who}");
        u.ok(who, "PATCH", &acme_path, Some(json!({ "phone": who }))).await;
        u.refused(who, "DELETE", &acme_path, None, "forbidden").await;
        // Владельца получатель по роли не меняет.
        let field = u.refused(who, "PATCH", &acme_path, Some(json!({ "owner_id": u.ids[who] })), "forbidden").await;
        assert_eq!(field, "owner_id", "{who}");
    }
    u.refused("gus", "PATCH", &acme_path, Some(json!({ "phone": "2" })), "not_found").await;

    // Снятый доступ пропадает сразу; снять ещё раз — нечего.
    let to_sales = format!("{acme_path}/shares/{sales}");
    u.ok("dana", "DELETE", &to_sales, None).await;
    for who in members {
        u.refused(who, "GET", &acme_path, None, "not_found").await;
    }
    u.refused("dana", "DELETE", &to_sales, None, "not_found").await;
    assert_eq!(share_rows(&db, &acme).await, 0);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn role_shares_follow_role_assignments_and_the_recycle_bin(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "finn"]).await;
    u.share("account", "private").await;
    // Base даёт eve право на объект и без Sales: пропажа доступа — not_found, а не отказ роли.
    let sales = u.give_role("eve", "Sales", json!({ "account": full() })).await;
    let base = role_with(&u, "Base", json!({ "account": full() })).await;
    add_role(&u, "eve", &base).await;
    add_role(&u, "finn", &sales).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    share_with_role(&u, "dana", "account", &acme, &sales, "read").await;
    assert_eq!(u.listed("finn", "account").await, ["Acme"]);

    // Роль сняли с пользователя — со следующего запроса доступа нет.
    remove_role(&u, "finn", &sales).await;
    u.refused("finn", "GET", &acme_path, None, "not_found").await;
    add_role(&u, "finn", &sales).await;
    u.ok("finn", "GET", &acme_path, None).await;
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["eve"]), Some(json!({ "role_id": base }))).await;
    u.refused("eve", "GET", &acme_path, None, "not_found").await;
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["eve"]), Some(json!({ "role_id": sales }))).await;
    add_role(&u, "eve", &base).await;
    assert_eq!(u.listed("eve", "account").await, ["Acme"]);

    // Роль в корзине доступа не даёт и остаётся в перечне; уровень её меняется, а новую
    // роль из корзины открыть нельзя. Роль у пользователей удалить нельзя: они уходят в
    // корзину на время её удаления.
    let gone = role_with(&u, "Gone", json!({})).await;
    for who in ["eve", "finn"] {
        u.ok("root", "DELETE", &format!("records/app_user/{}", u.ids[who]), None).await;
    }
    u.ok("root", "DELETE", &format!("records/role/{sales}"), None).await;
    u.ok("root", "DELETE", &format!("records/role/{gone}"), None).await;
    for who in ["eve", "finn"] {
        u.ok("root", "POST", &format!("records/app_user/{}/undelete", u.ids[who]), None).await;
    }
    for who in ["eve", "finn"] {
        u.refused(who, "GET", &acme_path, None, "not_found").await;
    }
    let share = share_with_role(&u, "dana", "account", &acme, &sales, "edit").await;
    assert_eq!((&share["role_name"], &share["deleted"], &share["access"]), (&json!("Sales"), &json!(true), &json!("edit")));
    let shares = u.ok("dana", "GET", &format!("{acme_path}/shares"), None).await;
    assert_eq!(shares["shares"][0]["deleted"], true, "{shares}");
    let to_gone = format!("{acme_path}/shares/{gone}");
    assert_eq!(u.refused("dana", "PUT", &to_gone, Some(json!({ "access": "read" })), "invalid_reference").await, "role_id");

    // Вернули из корзины — доступ на месте.
    u.ok("root", "POST", &format!("records/role/{sales}/undelete"), None).await;
    u.ok("eve", "PATCH", &acme_path, Some(json!({ "phone": "1" }))).await;
    u.ok("finn", "PATCH", &acme_path, Some(json!({ "phone": "2" }))).await;

    // Получатель-пользователь в корзине тоже отмечен.
    share_record(&u, "dana", "account", &acme, "finn", "read").await;
    u.ok("root", "DELETE", &format!("records/app_user/{}", u.ids["finn"]), None).await;
    let shares = u.ok("dana", "GET", &format!("{acme_path}/shares"), None).await;
    let flags: Vec<(&Value, &Value)> =
        shares["shares"].as_array().unwrap().iter().map(|s| (&s["user_name"], &s["deleted"])).collect();
    assert_eq!(flags, [(&json!("finn"), &json!(true)), (&Value::Null, &json!(false))]);

    // Роль, удалённая окончательно, уносит свои строки.
    u.ok("root", "DELETE", &format!("records/app_user/{}", u.ids["eve"]), None).await;
    u.ok("root", "DELETE", &format!("records/role/{sales}"), None).await;
    u.ok("root", "DELETE", &format!("records/role/{sales}?permanent=true"), None).await;
    assert_eq!(shares_of(&u, "dana", "account", &acme).await, ["finn:read"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn user_roles_still_decide_for_role_recipients(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "finn", "gus"]).await;
    u.share("account", "private").await;
    // Роль-получатель сама объект не читает: доступ даёт строка перечня, а право — сумма
    // ролей пользователя.
    let tag = role_with(&u, "Tag", json!({ "lead": { "read": true } })).await;
    // eve: «Standard User» (читает и меняет счета) + Tag; finn: только лиды + Tag;
    // gus: счета на чтение + Tag.
    u.give_role("finn", "Leads", json!({ "lead": full() })).await;
    u.give_role("gus", "Readers", json!({ "account": { "read": true } })).await;
    for who in ["eve", "finn", "gus"] {
        add_role(&u, who, &tag).await;
    }
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");
    share_with_role(&u, "dana", "account", &acme, &tag, "edit").await;

    assert_eq!(access_of(&u, "eve", &acme_path).await, access(true, true));
    u.ok("eve", "PATCH", &acme_path, Some(json!({ "phone": "1" }))).await;
    u.refused("finn", "GET", &acme_path, None, "forbidden").await;
    u.refused("finn", "GET", "records/account", None, "forbidden").await;
    assert_eq!(access_of(&u, "gus", &acme_path).await, access(true, false));
    u.refused("gus", "PATCH", &acme_path, Some(json!({ "phone": "2" })), "forbidden").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn user_and_role_shares_add_up(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "gus"]).await;
    u.share("account", "private").await;
    let fin = u.give_role("eve", "Fin", json!({ "account": full() })).await;
    let abc = role_with(&u, "abc", json!({})).await;
    // Роль с тем же названием, что у пользователя: после него (Id пользователя меньше).
    let namesake = role_with(&u, "EVE", json!({})).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let acme_path = format!("records/account/{acme}");

    // Пользователю — чтение, его роли — правка: действует правка; и наоборот.
    share_record(&u, "dana", "account", &acme, "eve", "read").await;
    share_with_role(&u, "dana", "account", &acme, &fin, "edit").await;
    assert_eq!(access_of(&u, "eve", &acme_path).await, access(true, true));
    u.ok("eve", "PATCH", &acme_path, Some(json!({ "phone": "1" }))).await;
    share_record(&u, "dana", "account", &acme, "eve", "edit").await;
    share_with_role(&u, "dana", "account", &acme, &fin, "read").await;
    assert_eq!(access_of(&u, "eve", &acme_path).await, access(true, true));
    share_record(&u, "dana", "account", &acme, "eve", "read").await;
    assert_eq!(access_of(&u, "eve", &acme_path).await, access(true, false));

    // Перечень — по названию получателя без учёта регистра, пользователи и роли вперемешку.
    share_record(&u, "dana", "account", &acme, "gus", "read").await;
    share_with_role(&u, "dana", "account", &acme, &abc, "read").await;
    share_with_role(&u, "dana", "account", &acme, &namesake, "edit").await;
    assert_eq!(
        shares_of(&u, "dana", "account", &acme).await,
        ["role abc:read", "eve:read", "role EVE:edit", "role Fin:read", "gus:read"]
    );
    assert_eq!(share_rows(&db, &acme).await, 5);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn role_recipients_have_their_own_refusals(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let shares = format!("records/account/{acme}/shares");
    let standard = u.role_of("dana").await;

    // Роль самого владельца — обычная получательница: проверки «владелец» у роли нет.
    assert_eq!(share_with_role(&u, "dana", "account", &acme, &standard, "read").await["role_name"], "Standard User");
    // Неверный уровень — как у пользователя.
    let to_standard = format!("{shares}/{standard}");
    assert_eq!(u.refused("dana", "PUT", &to_standard, Some(json!({ "access": "all" })), "invalid_value").await, "access");
    // Чужой получатель — снять нечего; пользователь, не стоящий в перечне, — тоже.
    let other = role_with(&u, "Other", json!({})).await;
    u.refused("dana", "DELETE", &format!("{shares}/{other}"), None, "not_found").await;
    u.refused("dana", "DELETE", &format!("{shares}/{}", u.ids["eve"]), None, "not_found").await;
    // Получатель вести перечень не может, даже по роли с правкой.
    share_with_role(&u, "dana", "account", &acme, &standard, "edit").await;
    u.refused("eve", "GET", &shares, None, "forbidden").await;
    u.refused("eve", "PUT", &format!("{shares}/{other}"), Some(json!({ "access": "read" })), "forbidden").await;
    u.refused("eve", "DELETE", &to_standard, None, "forbidden").await;
}

// ---------------------------------------------------------------------------
// Обзор ручного доступа для администратора (MC-18, docs/record-sharing.md).
// ---------------------------------------------------------------------------

/// Ставит строке перечня (запись, получатель) дату выдачи: порядок обзора при равных
/// датах иначе не проверить.
async fn set_share_date(db: &PgPool, record: &str, recipient: &str, date: &str) {
    let updated = sqlx::query(
        "UPDATE crm.record_share SET created_date = $3::timestamptz
          WHERE record_id = $1 AND coalesce(user_id, role_id, group_id) = $2",
    )
    .bind(record)
    .bind(recipient)
    .bind(date)
    .execute(db)
    .await
    .unwrap()
    .rows_affected();
    assert_eq!(updated, 1, "{record} {recipient}");
}

/// Обзор пользователя, роли или группы: `запись[ via роль или группа]:уровень` в порядке ответа.
fn user_overview(answer: &Value) -> Vec<String> {
    answer["shares"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            let via = s["role_name"].as_str().or(s["group_name"].as_str());
            let via = via.map(|name| format!(" via {name}")).unwrap_or_default();
            format!("{}{via}:{}", s["record_name"].as_str().unwrap(), s["access"].as_str().unwrap())
        })
        .collect()
}

/// Обзор объекта: `запись → получатель:уровень` в порядке ответа; `(bin)` — в корзине
/// запись или получатель.
fn object_overview(answer: &Value) -> Vec<String> {
    answer["shares"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| {
            let bin = |deleted: &Value| if deleted == true { " (bin)" } else { "" };
            let recipient = recipient(s);
            format!(
                "{}{} → {recipient}{}:{}",
                s["record_name"].as_str().unwrap(),
                bin(&s["record_deleted"]),
                bin(&s["deleted"]),
                s["access"].as_str().unwrap()
            )
        })
        .collect()
}

/// Две роли с одним названием: порядок добирается Id роли — в перечне записи и в обзоре
/// объекта; роль с меньшим Id открыта позже, чтобы порядок не совпал со вставкой.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn namesake_roles_are_ordered_by_id(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    u.share("account", "private").await;
    let first = role_with(&u, "Twin", json!({})).await;
    let second = role_with(&u, "Twin", json!({})).await;
    assert!(first < second, "{first} {second}");
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    share_with_role(&u, "dana", "account", &acme, &second, "edit").await;
    share_with_role(&u, "dana", "account", &acme, &first, "read").await;
    assert_eq!(shares_of(&u, "dana", "account", &acme).await, ["role Twin:read", "role Twin:edit"]);
    let answer = u.ok("root", "GET", "objects/account/shares", None).await;
    assert_eq!(object_overview(&answer), ["Acme → role Twin:read", "Acme → role Twin:edit"], "{answer}");
    assert_eq!(answer["shares"][0]["role_id"], first.as_str());
}

/// Одноимённые роли у двух записей, открытые в обоих порядках вставки: какой бы порядок
/// ни дал план при равных ключах (по вставке или обратный), одна из записей его выдаст —
/// обзор объекта добирает порядок Id получателя, и страницы по одной строке не
/// пересекаются и ничего не теряют.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn namesake_recipients_in_both_insert_orders(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    u.share("account", "private").await;
    let first = role_with(&u, "Twin", json!({})).await;
    let second = role_with(&u, "Twin", json!({})).await;
    assert!(first < second, "{first} {second}");
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let bolt = u.create("dana", "account", json!({ "name": "Bolt" })).await;
    // Acme: по возрастанию Id роли; Bolt: по убыванию.
    share_with_role(&u, "dana", "account", &acme, &first, "read").await;
    share_with_role(&u, "dana", "account", &acme, &second, "edit").await;
    share_with_role(&u, "dana", "account", &bolt, &second, "edit").await;
    share_with_role(&u, "dana", "account", &bolt, &first, "read").await;
    let answer = u.ok("root", "GET", "objects/account/shares", None).await;
    let all = ["Acme → role Twin:read", "Acme → role Twin:edit", "Bolt → role Twin:read", "Bolt → role Twin:edit"];
    assert_eq!(object_overview(&answer), all, "{answer}");
    let mut paged = Vec::new();
    for offset in 0..4 {
        let page = u.ok("root", "GET", &format!("objects/account/shares?limit=1&offset={offset}"), None).await;
        paged.extend(object_overview(&page));
    }
    assert_eq!(paged, all);
}

/// Обзор пользователя: две его роли открыты одной записи в один миг — порядок по Id роли.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn user_overview_orders_the_roles_of_one_record_by_id(db: PgPool) {
    let u = Users::new(&db, &["root", "eve"]).await;
    u.share("account", "private").await;
    // Названия против Id: по Id первой идёт «Zeta».
    let zeta = role_with(&u, "Zeta", json!({})).await;
    let alpha = role_with(&u, "Alpha", json!({})).await;
    assert!(zeta < alpha, "{zeta} {alpha}");
    add_role(&u, "eve", &zeta).await;
    add_role(&u, "eve", &alpha).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    share_with_role(&u, "root", "account", &acme, &alpha, "read").await;
    share_with_role(&u, "root", "account", &acme, &zeta, "edit").await;
    for role in [&zeta, &alpha] {
        set_share_date(&db, &acme, role, "2026-02-01T00:00:00Z").await;
    }
    let answer = u.ok("root", "GET", &format!("users/{}/shares", u.ids["eve"]), None).await;
    assert_eq!(user_overview(&answer), ["Acme via Zeta:edit", "Acme via Alpha:read"], "{answer}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn user_overview_lists_what_is_shared_with_the_user_and_the_user_roles(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "finn"]).await;
    // finn — подчинённый eve: открытое ему в обзор eve не входит.
    assert_eq!(set_manager(&u, "finn", Some("eve")).await.0, StatusCode::OK);
    u.share("account", "private").await;
    u.share("lead", "private").await;
    let standard = u.role_of("dana").await;
    // Sales — основная роль eve, Extra и Gone — дополнительные. Extra заведена раньше
    // Sales: при равных датах порядок решает Id записи, а не Id роли.
    let extra = role_with(&u, "Extra", json!({})).await;
    let sales = u.give_role("eve", "Sales", json!({})).await;
    let gone = role_with(&u, "Gone", json!({})).await;
    add_role(&u, "eve", &extra).await;
    add_role(&u, "eve", &gone).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    let globex = u.create("root", "account", json!({ "name": "Globex" })).await;
    let initech = u.create("root", "account", json!({ "name": "Initech" })).await;
    let zed = u.create("root", "lead", json!({ "last_name": "Zed", "company": "Zed Inc" })).await;

    share_record(&u, "root", "account", &acme, "eve", "read").await;
    share_with_role(&u, "root", "account", &acme, &sales, "edit").await;
    share_with_role(&u, "root", "account", &globex, &extra, "read").await;
    share_record(&u, "root", "lead", &zed, "eve", "edit").await;
    // Не её: роль, которая уйдёт в корзину, подчинённый, другой пользователь, чужая роль.
    share_with_role(&u, "root", "account", &initech, &gone, "read").await;
    share_record(&u, "root", "account", &initech, "finn", "read").await;
    share_record(&u, "root", "account", &initech, "dana", "edit").await;
    share_with_role(&u, "root", "account", &initech, &standard, "read").await;
    // Назначенную роль не удалить: eve уходит в корзину на время её удаления.
    let eve_path = format!("records/app_user/{}", u.ids["eve"]);
    u.ok("root", "DELETE", &eve_path, None).await;
    u.ok("root", "DELETE", &format!("records/role/{gone}"), None).await;
    u.ok("root", "POST", &format!("{eve_path}/undelete"), None).await;
    // Запись в корзине остаётся в обзоре со своим названием.
    u.ok("root", "DELETE", &format!("records/account/{globex}"), None).await;
    set_share_date(&db, &zed, &u.ids["eve"], "2026-03-01T00:00:00Z").await;
    for (record, recipient) in [(&acme, &u.ids["eve"]), (&acme, &sales), (&globex, &extra)] {
        set_share_date(&db, record, recipient, "2026-02-01T00:00:00Z").await;
    }

    // Новые сверху; при равных датах — по Id записи, строка без роли первой.
    let path = format!("users/{}/shares", u.ids["eve"]);
    let answer = u.ok("root", "GET", &path, None).await;
    assert_eq!(
        user_overview(&answer),
        ["Zed:edit", "Acme:read", "Acme via Sales:edit", "Globex via Extra:read"],
        "{answer}"
    );
    assert_eq!(answer["total"], 4);
    let shares = answer["shares"].as_array().unwrap();
    assert!(shares.iter().all(|s| s["created_date"].is_string()), "{answer}");
    assert_eq!(
        shares[2],
        json!({ "object": "account", "object_label": "Account", "record_id": acme, "record_name": "Acme",
                "record_deleted": false, "role_id": sales, "role_name": "Sales", "group_id": null, "group_name": null,
                "access": "edit",
                "created_by_id": u.ids["root"], "created_by_name": "root", "created_date": shares[2]["created_date"] })
    );
    // Несколько объектов на одной странице — у каждой строки свой объект и название.
    assert_eq!(
        (&shares[0]["object"], &shares[0]["object_label"], &shares[0]["record_id"], &shares[0]["role_id"]),
        (&json!("lead"), &json!("Lead"), &json!(zed), &Value::Null)
    );
    assert_eq!(
        (&shares[3]["record_id"], &shares[3]["record_deleted"], &shares[3]["role_id"]),
        (&json!(globex), &json!(true), &json!(extra))
    );
    assert_eq!(shares[1]["record_deleted"], false);

    // Страница: total — все строки, а не страница.
    let page = u.ok("root", "GET", &format!("{path}?limit=2&offset=1"), None).await;
    assert_eq!(user_overview(&page), ["Acme:read", "Acme via Sales:edit"], "{page}");
    assert_eq!(page["total"], 4);
    let past = u.ok("root", "GET", &format!("{path}?offset=4"), None).await;
    assert_eq!((&past["shares"], &past["total"]), (&json!([]), &json!(4)));

    // Набор ролей — текущий: сняли Extra — её строк нет; Gone вернули — её строки есть.
    remove_role(&u, "eve", &extra).await;
    u.ok("root", "POST", &format!("records/role/{gone}/undelete"), None).await;
    let answer = u.ok("root", "GET", &path, None).await;
    assert_eq!(user_overview(&answer), ["Initech via Gone:read", "Zed:edit", "Acme:read", "Acme via Sales:edit"]);
    assert_eq!(answer["total"], 4);
}

/// Сортировка по Id — в обе стороны (порядок без `NULLS LAST`, чтобы читался с индекса).
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn records_are_sorted_by_id_both_ways(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let first = u.create("root", "account", json!({ "name": "B" })).await;
    let second = u.create("root", "account", json!({ "name": "A" })).await;
    for (sort, expected) in [("id", [&first, &second]), ("-id", [&second, &first])] {
        let list = u.ok("root", "GET", &format!("records/account?sort={sort}"), None).await;
        assert_eq!([&list["records"][0]["id"], &list["records"][1]["id"]], expected, "{sort}");
    }
}

/// Обзор роли (MC-21): только её строки, тот же порядок и страницы, что у пользователя; роль
/// в корзине отвечает тем, что с ней пропадёт, а не-администратору и чужому Id — отказ.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn role_overview_lists_what_is_shared_with_the_role(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("account", "private").await;
    u.share("lead", "private").await;
    let sales = role_with(&u, "Sales", json!({})).await;
    let other = role_with(&u, "Other", json!({})).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    let globex = u.create("root", "account", json!({ "name": "Globex" })).await;
    let zed = u.create("root", "lead", json!({ "last_name": "Zed", "company": "Zed Inc" })).await;
    share_with_role(&u, "root", "account", &acme, &sales, "read").await;
    share_with_role(&u, "root", "account", &globex, &sales, "edit").await;
    share_with_role(&u, "root", "lead", &zed, &sales, "edit").await;
    // Не её: другая роль и пользователь, у которого эта роль есть.
    add_role(&u, "eve", &sales).await;
    share_with_role(&u, "root", "account", &acme, &other, "edit").await;
    share_record(&u, "root", "account", &acme, "eve", "edit").await;
    let hers = u.create("dana", "account", json!({ "name": "Hers" })).await;
    share_record(&u, "root", "account", &hers, "root", "edit").await;
    set_share_date(&db, &zed, &sales, "2026-03-01T00:00:00Z").await;
    for record in [&acme, &globex] {
        set_share_date(&db, record, &sales, "2026-02-01T00:00:00Z").await;
    }

    let path = format!("roles/{sales}/shares");
    let answer = u.ok("root", "GET", &path, None).await;
    let all = ["Zed via Sales:edit", "Acme via Sales:read", "Globex via Sales:edit"];
    assert_eq!((user_overview(&answer), &answer["total"]), (all.map(String::from).to_vec(), &json!(3)));
    assert_eq!((&answer["shares"][0]["object"], &answer["shares"][0]["role_id"]), (&json!("lead"), &json!(sales)));
    let page = u.ok("root", "GET", &format!("{path}?limit=1&offset=1"), None).await;
    assert_eq!((user_overview(&page), &page["total"]), (vec![all[1].to_string()], &json!(3)));

    remove_role(&u, "eve", &sales).await;
    u.ok("root", "DELETE", &format!("records/role/{sales}"), None).await;
    assert_eq!(u.ok("root", "GET", &path, None).await["total"], 3);
    u.refused("eve", "GET", &path, None, "forbidden").await;
    u.refused("root", "GET", &format!("roles/{}/shares", u.ids["eve"]), None, "not_found").await;
    u.refused("root", "GET", &format!("{path}?limit=201"), None, "invalid_parameter").await;
}

/// Роль уходит в корзину или удаляется насовсем, пока ей открывают запись (MC-21): запрос
/// дожидается и отвечает отказом о получателе, строки в перечне нет. Так же, если роль уже
/// была в перечне и ей меняли уровень.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn sharing_with_a_role_waits_for_its_deletion(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    for (name, purge, listed, field) in
        [("Binned", false, false, "role_id"), ("Purged", true, false, "user_id"), ("Listed", true, true, "user_id")]
    {
        let role = role_with(&u, name, json!({})).await;
        if listed {
            share_with_role(&u, "dana", "account", &acme, &role, "edit").await;
        }
        let mut tx = db.begin().await.unwrap();
        sqlx::query("SELECT set_config('crm.user_id', $1, true)").bind(&u.ids["root"]).execute(&mut *tx).await.unwrap();
        sqlx::query("SELECT crm.delete_record($1)").bind(&role).execute(&mut *tx).await.unwrap();
        if purge {
            sqlx::query("SELECT crm.purge_record($1)").bind(&role).execute(&mut *tx).await.unwrap();
        }
        let task = {
            let (app, cookie) = (u.app.clone(), u.cookies["dana"].clone());
            let uri = format!("/api/records/account/{acme}/shares/{role}");
            tokio::spawn(async move { call_with(&app, "PUT", &uri, Some(json!({ "access": "read" })), &[("cookie", &cookie)]).await })
        };
        wait_for_lock(&db, &task).await;
        tx.commit().await.unwrap();
        let (_, _, answer) = task.await.unwrap();
        assert_eq!((&answer["error"]["code"], &answer["error"]["field"]), (&json!("invalid_reference"), &json!(field)), "{answer}");
    }
    assert_eq!(shares_of(&u, "dana", "account", &acme).await, Vec::<String>::new());
}

/// Владелец сменился, пока правка прежнего владельца ждала строку записи: база перепроверяет
/// саму заблокированную строку, и правка чужой уже записи не проходит (MC-21: ради этого в
/// операторе с блокировкой стоит построчная форма условия). Перечень у пользователя есть.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn an_edit_waiting_for_an_owner_change_is_refused(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let other = u.create("eve", "account", json!({ "name": "Other" })).await;
    // Объект, где чужие записи видны, отказывает по признаку правки, а не по видимости.
    for (sharing, refusal) in [("private", StatusCode::NOT_FOUND), ("read", StatusCode::FORBIDDEN)] {
        u.share("account", sharing).await;
        share_record(&u, "eve", "account", &other, "dana", "edit").await;
        let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
        let mut tx = lock_record(&db, &u, "dana", "account", &acme).await;
        sqlx::query("UPDATE crm.account SET owner_id = $1 WHERE id = $2")
            .bind(&u.ids["eve"])
            .bind(&acme)
            .execute(&mut *tx)
            .await
            .unwrap();
        let task = {
            let (app, cookie) = (u.app.clone(), u.cookies["dana"].clone());
            let uri = format!("/api/records/account/{acme}");
            tokio::spawn(async move { call_with(&app, "PATCH", &uri, Some(json!({ "phone": "1" })), &[("cookie", &cookie)]).await })
        };
        wait_for_lock(&db, &task).await;
        tx.commit().await.unwrap();
        let (status, _, answer) = task.await.unwrap();
        assert_eq!(status, refusal, "{sharing}: {answer}");
    }
}

/// Связанный список (отбор по ссылке) проверяет доступ построчно, остальные — набором: видно
/// одно и то же, в том числе когда условие соединено через `or`.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_related_list_shows_the_same_shared_records(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("contact", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let mut ids = Vec::new();
    for (name, who, account) in
        [("Own", "eve", Some(&acme)), ("Shared", "dana", Some(&acme)), ("Closed", "dana", Some(&acme)), ("Loose", "dana", None)]
    {
        ids.push(u.create(who, "contact", json!({ "last_name": name, "account_id": account })).await);
    }
    share_record(&u, "dana", "contact", &ids[1], "eve", "read").await;
    share_record(&u, "dana", "contact", &ids[3], "eve", "read").await;
    let by_account = json!({ "field": "account_id", "op": "eq", "value": acme });
    let by_name = json!({ "field": "last_name", "op": "eq", "value": "Loose" });
    for (filter, expected) in [
        (json!({ "conditions": [by_account] }), vec!["Own", "Shared"]),
        (json!({ "conditions": [by_account, by_name] }), vec![]),
        (json!({ "logic": "or", "conditions": [by_account, by_name] }), vec!["Loose", "Own", "Shared"]),
        (json!({ "conditions": [] }), vec!["Loose", "Own", "Shared"]),
    ] {
        let path = format!("records/contact?filter={}", percent_encode(&filter.to_string()));
        let list = u.ok("eve", "GET", &path, None).await;
        let names: Vec<&str> =
            list["records"].as_array().unwrap().iter().map(|r| r["last_name"].as_str().unwrap()).collect();
        assert_eq!((names, &list["total"]), (expected.clone(), &json!(expected.len())), "{filter}");
    }
}

/// `_access` ответа — про самого пользователя: у другого получателя открыта другая запись, и
/// восстановление из корзины отвечает так же, как карточка.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn the_access_in_an_answer_is_that_of_the_user(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "finn"]).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let globex = u.create("dana", "account", json!({ "name": "Globex" })).await;
    share_record(&u, "dana", "account", &acme, "eve", "edit").await;
    share_record(&u, "dana", "account", &globex, "finn", "edit").await;
    let edit = json!({ "read": true, "edit": true, "delete": false, "share": false });
    for (who, id, other) in [("eve", &acme, &globex), ("finn", &globex, &acme)] {
        let saved = u.ok(who, "PATCH", &format!("records/account/{id}"), Some(json!({ "phone": "1" }))).await;
        assert_eq!(saved["_access"], edit, "{who}");
        u.refused(who, "PATCH", &format!("records/account/{other}"), Some(json!({ "phone": "1" })), "not_found").await;
    }
    let path = format!("records/account/{acme}");
    u.ok("dana", "DELETE", &path, None).await;
    let restored = u.ok("dana", "POST", &format!("{path}/undelete"), None).await;
    assert_eq!(restored["_access"], json!({ "read": true, "edit": true, "delete": true, "share": true }));
    assert_eq!(restored["_access"], u.ok("dana", "GET", &path, None).await["_access"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn object_overview_lists_every_share_of_the_object(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve", "finn"]).await;
    u.share("account", "private").await;
    u.share("lead", "private").await;
    let standard = u.role_of("dana").await;
    let abc = role_with(&u, "Abc", json!({})).await;
    // Заведены не по алфавиту: порядок — по названию записи, а не по Id.
    let cyan = u.create("dana", "account", json!({ "name": "Cyan" })).await;
    let acme = u.create("dana", "account", json!({ "name": "acme" })).await;
    let beta = u.create("dana", "account", json!({ "name": "Beta" })).await;
    let zed = u.create("dana", "lead", json!({ "last_name": "Zed", "company": "Zed Inc" })).await;
    share_record(&u, "dana", "account", &acme, "finn", "read").await;
    share_record(&u, "dana", "account", &acme, "eve", "read").await;
    share_with_role(&u, "dana", "account", &acme, &abc, "edit").await;
    share_record(&u, "dana", "account", &beta, "eve", "edit").await;
    share_with_role(&u, "dana", "account", &cyan, &standard, "read").await;
    // Перечень другого объекта в обзор счетов не попадает.
    share_record(&u, "dana", "lead", &zed, "eve", "read").await;
    // Получатель и запись в корзине остаются, с отметкой.
    u.ok("root", "DELETE", &format!("records/app_user/{}", u.ids["finn"]), None).await;
    u.ok("root", "DELETE", &format!("records/account/{beta}"), None).await;

    // По названию записи без учёта регистра, затем по получателю (пользователи и роли
    // вперемешку).
    let answer = u.ok("root", "GET", "objects/account/shares", None).await;
    let all = [
        "acme → role Abc:edit",
        "acme → eve:read",
        "acme → finn (bin):read",
        "Beta (bin) → eve:edit",
        "Cyan → role Standard User:read",
    ];
    assert_eq!(object_overview(&answer), all, "{answer}");
    assert_eq!(answer["total"], 5);
    let first = &answer["shares"][0];
    assert!(first["created_date"].is_string(), "{answer}");
    assert_eq!(
        first,
        &json!({ "record_id": acme, "record_name": "acme", "record_deleted": false,
                 "user_id": null, "user_name": null, "role_id": abc, "role_name": "Abc",
                 "group_id": null, "group_name": null, "deleted": false,
                 "access": "edit", "created_by_id": u.ids["dana"], "created_by_name": "dana",
                 "created_date": first["created_date"] })
    );
    assert_eq!(answer["shares"][1]["user_id"], u.ids["eve"].as_str());
    assert_eq!(answer["shares"][1]["role_id"], Value::Null);
    assert_eq!(answer["shares"][3]["record_id"], beta.as_str());

    // Страница: total — все строки объекта.
    let page = u.ok("root", "GET", "objects/account/shares?limit=2&offset=2", None).await;
    assert_eq!(object_overview(&page), &all[2..4], "{page}");
    assert_eq!(page["total"], 5);
    let lead = u.ok("root", "GET", "objects/lead/shares", None).await;
    assert_eq!((object_overview(&lead), &lead["total"]), (vec!["Zed → eve:read".to_string()], &json!(1)));

    // Отдельных отказов нет: при `read_write` перечни «спят», но лежат; у объекта без
    // владельца их нет.
    u.share("account", "read_write").await;
    let asleep = u.ok("root", "GET", "objects/account/shares", None).await;
    assert_eq!((object_overview(&asleep), &asleep["total"]), (all.map(String::from).to_vec(), &json!(5)));
    let roles = u.ok("root", "GET", "objects/role/shares", None).await;
    assert_eq!(roles, json!({ "shares": [], "total": 0 }));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn share_overviews_page_within_limits(db: PgPool) {
    let u = Users::new(&db, &["root", "eve"]).await;
    // 201 строка перечня счетов прямо в таблице, новые — с меньшим номером. Записей с
    // такими Id нет: название — null.
    sqlx::query(
        "INSERT INTO crm.record_share (record_id, object_rel, user_id, created_date)
         SELECT '001' || lpad(i::text, 15, '0'), 'crm.account'::regclass, $1, now() - i * interval '1 minute'
           FROM generate_series(1, 201) i",
    )
    .bind(&u.ids["eve"])
    .execute(&db)
    .await
    .unwrap();
    for path in [format!("users/{}/shares", u.ids["eve"]), "objects/account/shares".to_string()] {
        let page = u.ok("root", "GET", &path, None).await;
        let shares = page["shares"].as_array().unwrap();
        assert_eq!((shares.len(), &page["total"]), (50, &json!(201)), "{path}");
        assert_eq!(shares[0]["record_id"], "001000000000000001", "{path}");
        assert_eq!((&shares[0]["record_name"], &shares[0]["record_deleted"]), (&Value::Null, &json!(false)), "{path}");
        let page = u.ok("root", "GET", &format!("{path}?limit=200"), None).await;
        assert_eq!(page["shares"].as_array().unwrap().len(), 200, "{path}");
        let page = u.ok("root", "GET", &format!("{path}?limit=200&offset=200"), None).await;
        assert_eq!(page["shares"][0]["record_id"], "001000000000000201", "{path}");
        assert_eq!(page["shares"].as_array().unwrap().len(), 1, "{path}");
        for query in ["limit=201", "limit=0", "offset=-1"] {
            u.refused("root", "GET", &format!("{path}?{query}"), None, "invalid_parameter").await;
        }
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn share_overviews_are_for_administrators(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    share_record(&u, "dana", "account", &acme, "eve", "read").await;
    let eve = format!("users/{}/shares", u.ids["eve"]);
    let nobody = "users/005000000000000000/shares";

    // Не администратору — отказ, в том числе о себе, о том, кого нет, и о владельце перечня.
    for path in [eve.as_str(), &format!("users/{}/shares", u.ids["dana"]), nobody, "objects/account/shares"] {
        u.refused("dana", "GET", path, None, "forbidden").await;
        u.refused("eve", "GET", path, None, "forbidden").await;
    }
    u.refused("dana", "GET", "objects/nothing/shares", None, "forbidden").await;

    // Пользователя или объекта нет — not_found.
    u.refused("root", "GET", nobody, None, "not_found").await;
    u.refused("root", "GET", "users/nonsense/shares", None, "not_found").await;
    u.refused("root", "GET", "objects/nothing/shares", None, "not_found").await;

    // Пользователь в корзине отвечает: его строки по-прежнему открывают записи его
    // руководителям.
    u.ok("root", "DELETE", &format!("records/app_user/{}", u.ids["eve"]), None).await;
    assert_eq!(user_overview(&u.ok("root", "GET", &eve, None).await), ["Acme:read"]);
}

// ---------------------------------------------------------------------------
// Несколько ролей у пользователя (MC-16, docs/user-roles.md).
// ---------------------------------------------------------------------------

/// Роль с правами на объекты; все поля этих объектов, какие уже есть, она видит и
/// меняет (как у `give_role`). Никому не назначена.
async fn role_with(u: &Users, name: &str, permissions: Value) -> String {
    let role = u.create("root", "role", json!({ "name": name })).await;
    u.ok("root", "PUT", &format!("roles/{role}/permissions"), Some(json!({ "permissions": permissions }))).await;
    u.open_fields(&role).await;
    role
}

/// Назначает пользователю дополнительную роль; ответ — назначение.
async fn add_role(u: &Users, who: &str, role: &str) -> Value {
    u.ok("root", "PUT", &format!("users/{}/roles/{role}", u.ids[who]), None).await
}

async fn remove_role(u: &Users, who: &str, role: &str) {
    u.ok("root", "DELETE", &format!("users/{}/roles/{role}", u.ids[who]), None).await;
}

/// Названия дополнительных ролей пользователя в порядке ответа.
async fn extra_roles(u: &Users, who: &str) -> Vec<String> {
    let answer = u.ok("root", "GET", &format!("users/{}/roles", u.ids[who]), None).await;
    answer["roles"].as_array().unwrap().iter().map(|r| r["role_name"].as_str().unwrap().to_string()).collect()
}

/// Пользователи роли в порядке ответа: `имя:main` или `имя:extra`.
async fn role_users(u: &Users, role: &str) -> Vec<String> {
    let answer = u.ok("root", "GET", &format!("roles/{role}/users"), None).await;
    answer["users"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| format!("{}:{}", a["user_name"].as_str().unwrap(), if a["main"] == true { "main" } else { "extra" }))
        .collect()
}

/// Права пользователя на объект из его описания объекта.
async fn rights_of(u: &Users, who: &str, object: &str) -> Value {
    u.ok(who, "GET", &format!("objects/{object}"), None).await["permissions"].clone()
}

fn rights(names: &[&str]) -> Value {
    let all = ["read", "create", "edit", "delete", "view_all", "modify_all"];
    Value::Object(all.iter().map(|name| (name.to_string(), json!(names.contains(name)))).collect())
}

/// Уровни полей объекта для пользователя по его описанию объекта: `none`, `read`, `edit`,
/// `new` (задаётся только в новой записи), `existing` (правится только в существующей).
async fn levels_of(u: &Users, who: &str, object: &str, fields: &[&str]) -> Vec<&'static str> {
    let described = u.ok(who, "GET", &format!("objects/{object}"), None).await;
    let list = described["fields"].as_array().unwrap();
    fields
        .iter()
        .map(|name| match list.iter().find(|f| f["name"] == *name) {
            None => "none",
            Some(f) if f["read_only"] == true => "read",
            Some(f) => match f.get("read_only_on").map(|on| on.as_str().unwrap()) {
                None => "edit",
                Some("edit") => "new",
                Some("create") => "existing",
                Some(other) => panic!("{name}: read_only_on {other}"),
            },
        })
        .collect()
}

/// Строк `crm.user_role`, где пользователь или роль — `id`.
async fn assignment_rows(db: &PgPool, id: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM crm.user_role WHERE user_id = $1 OR role_id = $1")
        .bind(id)
        .fetch_one(db)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn object_rights_of_all_user_roles_add_up(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    u.share("account", "private").await;
    let eve_co = u.create("eve", "account", json!({ "name": "Eve Co" })).await;
    let eve_co_path = format!("records/account/{eve_co}");
    let reader = u.give_role("dana", "Reader", json!({ "account": { "read": true } })).await;
    assert_eq!(rights_of(&u, "dana", "account").await, rights(&["read"]));
    // Строка прав без единого права (её оставляет только SQL) права другой роли не отнимает.
    sqlx::query("INSERT INTO crm.object_permission (role_id, object_rel) VALUES ($1, 'crm.lead')")
        .bind(&reader)
        .execute(&db)
        .await
        .unwrap();
    u.refused("dana", "POST", "records/account", Some(json!({ "name": "X" })), "forbidden").await;
    u.refused("dana", "GET", "records/lead", None, "forbidden").await;

    // Read от основной и Edit от дополнительной: правка; объект другой роли тоже открыт.
    let writer = role_with(&u, "Writer", json!({ "account": { "read": true, "create": true, "edit": true },
                                                 "lead": { "read": true } })).await;
    add_role(&u, "dana", &writer).await;
    assert_eq!(rights_of(&u, "dana", "account").await, rights(&["read", "create", "edit"]));
    let dana_co = u.create("dana", "account", json!({ "name": "Dana Co" })).await;
    u.ok("dana", "PATCH", &format!("records/account/{dana_co}"), Some(json!({ "phone": "1" }))).await;
    u.ok("dana", "GET", "records/lead", None).await;
    assert_eq!(u.listed("dana", "account").await, ["Dana Co"]);
    u.refused("dana", "GET", &eve_co_path, None, "not_found").await;

    // View all от дополнительной: чужие записи видны, но не меняются.
    let auditor = role_with(&u, "Auditor", json!({ "account": { "read": true, "view_all": true } })).await;
    add_role(&u, "dana", &auditor).await;
    let mut names = u.listed("dana", "account").await;
    names.sort();
    assert_eq!(names, ["Dana Co", "Eve Co"]);
    u.refused("dana", "PATCH", &eve_co_path, Some(json!({ "phone": "2" })), "forbidden").await;

    // Modify all от дополнительной: чужие записи меняются и удаляются.
    let chief = role_with(&u, "Chief", json!({ "account": { "read": true, "edit": true, "delete": true,
                                                            "view_all": true, "modify_all": true } })).await;
    add_role(&u, "dana", &chief).await;
    assert_eq!(rights_of(&u, "dana", "account").await,
               rights(&["read", "create", "edit", "delete", "view_all", "modify_all"]));
    let card = u.ok("dana", "GET", &eve_co_path, None).await;
    assert_eq!(card["_access"], json!({ "read": true, "edit": true, "delete": true, "share": true }));
    u.ok("dana", "PATCH", &eve_co_path, Some(json!({ "phone": "3" }))).await;

    // Снятая роль не действует со следующего запроса.
    remove_role(&u, "dana", &chief).await;
    u.refused("dana", "PATCH", &eve_co_path, Some(json!({ "phone": "4" })), "forbidden").await;
    remove_role(&u, "dana", &auditor).await;
    u.refused("dana", "GET", &eve_co_path, None, "not_found").await;
    assert_eq!(rights_of(&u, "dana", "account").await, rights(&["read", "create", "edit"]));

    // Только дополнительная роль, без основной, — права те же.
    let dana = format!("records/app_user/{}", u.ids["dana"]);
    u.ok("root", "PATCH", &dana, Some(json!({ "role_id": null }))).await;
    assert_eq!(rights_of(&u, "dana", "account").await, rights(&["read", "create", "edit"]));
    assert_eq!(u.listed("dana", "account").await, ["Dana Co"]);
    u.ok("dana", "GET", "records/lead", None).await;
    remove_role(&u, "dana", &writer).await;
    u.refused("dana", "GET", "records/account", None, "forbidden").await;
    let objects = u.ok("dana", "GET", "objects", None).await;
    let names: Vec<&str> = objects["objects"].as_array().unwrap().iter().map(|o| o["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["user_group", "role", "app_user"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_rights_of_all_user_roles_add_up(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let fields = ["industry", "fax", "phone", "website"];
    let main = u.give_role("dana", "Main", json!({ "account": full() })).await;
    set_fields(&u, &main, "account", json!({ "industry": "none", "fax": "read", "phone": "read", "website": "none" }))
        .await;
    // Правку поля даёт только роль, которая пишет объект.
    let extra = role_with(&u, "Extra", json!({ "account": { "read": true, "edit": true } })).await;
    set_fields(&u, &extra, "account", json!({ "industry": "read", "fax": "edit", "phone": "none", "website": "none" }))
        .await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["none", "read", "read", "none"]);

    // Действует самое широкое право; поле, закрытое у обеих ролей, скрыто. Extra записей не
    // создаёт, и Fax от неё правится только в существующих.
    add_role(&u, "dana", &extra).await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["read", "existing", "read", "none"]);
    let acme = u.create("root", "account", json!({ "name": "Acme", "industry": "Banking", "website": "a.example" })).await;
    let acme_path = format!("records/account/{acme}");
    u.ok("dana", "PATCH", &acme_path, Some(json!({ "fax": "1" }))).await;
    let card = u.ok("dana", "GET", &acme_path, None).await;
    assert_eq!(card["industry"], "Banking");
    assert!(!has_key(&card, "website"));
    assert_eq!(u.refused("dana", "PATCH", &acme_path, Some(json!({ "industry": "Retail" })), "read_only_field").await,
               "industry");
    assert_eq!(u.refused("dana", "PATCH", &acme_path, Some(json!({ "website": "b" })), "unknown_field").await,
               "website");

    // Только дополнительная роль — только её поля.
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["dana"]), Some(json!({ "role_id": null }))).await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["read", "existing", "none", "none"]);
    remove_role(&u, "dana", &extra).await;
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["dana"]), Some(json!({ "role_id": main }))).await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["none", "read", "read", "none"]);
}

/// Строк прав роли на поля объекта.
async fn field_rows(db: &PgPool, role: &str, object: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM crm.field_permission WHERE role_id = $1 AND object_rel = $2::regclass")
        .bind(role)
        .bind(format!("crm.{object}"))
        .fetch_one(db)
        .await
        .unwrap()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_settings_of_a_role_that_does_not_read_the_object_do_not_add_up(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let fields = ["industry", "fax"];
    let main = u.give_role("dana", "Main", json!({ "account": full() })).await;
    set_fields(&u, &main, "account", json!({ "industry": "none", "fax": "read" })).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "industry": "Banking" })).await;
    let acme_path = format!("records/account/{acme}");
    let closed = || async {
        assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["none", "read"]);
        assert!(!has_key(&u.ok("dana", "GET", &acme_path, None).await, "industry"));
        assert_eq!(u.refused("dana", "PATCH", &acme_path, Some(json!({ "industry": "Retail" })), "unknown_field").await,
                   "industry");
        assert_eq!(u.refused("dana", "PATCH", &acme_path, Some(json!({ "fax": "1" })), "read_only_field").await, "fax");
    };
    closed().await;

    // Роль без чтения объекта (строка прав без единого права), но с настройками его
    // полей — так их оставляет SQL.
    let support = role_with(&u, "Support", json!({ "lead": { "read": true } })).await;
    sqlx::query("INSERT INTO crm.object_permission (role_id, object_rel) VALUES ($1, 'crm.account')")
        .bind(&support)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO crm.field_permission (role_id, object_rel, column_name, can_edit)
         SELECT $1, 'crm.account', column_name, true FROM unnest(ARRAY['industry', 'fax']) column_name",
    )
    .bind(&support)
    .execute(&db)
    .await
    .unwrap();
    add_role(&u, "dana", &support).await;
    closed().await;

    // Роль, у которой сняли чтение объекта: настройки полей хранятся, но не действуют.
    let former = role_with(&u, "Former", json!({ "account": { "read": true } })).await;
    set_rights(&u, &former, json!({ "lead": { "read": true } })).await;
    assert!(field_rows(&db, &former, "account").await > 0);
    add_role(&u, "dana", &former).await;
    closed().await;

    // Вернули чтение — настройки снова действуют, но роль, которая объект только
    // читает, полям правки не даёт; вернули и правку — даёт.
    let former_path = format!("roles/{former}/permissions");
    u.ok("root", "PUT", &former_path, Some(json!({ "permissions": { "account": { "read": true } } }))).await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["read", "read"]);
    assert_eq!(u.refused("dana", "PATCH", &acme_path, Some(json!({ "industry": "Retail" })), "read_only_field").await,
               "industry");
    u.ok("root", "PUT", &former_path, Some(json!({ "permissions": { "account": { "read": true, "edit": true } } }))).await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["existing", "existing"]);
    u.ok("dana", "PATCH", &acme_path, Some(json!({ "industry": "Retail" }))).await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_role_that_only_reads_the_object_gives_its_fields_no_edit(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let fields = ["industry", "fax"];
    let main = u.give_role("dana", "Main", json!({ "account": full() })).await;
    set_fields(&u, &main, "account", json!({ "industry": "none", "fax": "read" })).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "industry": "Banking" })).await;
    let acme_path = format!("records/account/{acme}");

    // Дополнительная роль читает объект, а поля у неё — `edit` (так у всех ролей с MC-14):
    // скрытое основной ролью поле становится читаемым, но не правится.
    let reader = role_with(&u, "Reader", json!({ "account": { "read": true } })).await;
    assert_eq!(field_level(&u, &reader, "account", "industry").await["access"], "edit");
    add_role(&u, "dana", &reader).await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["read", "read"]);
    assert_eq!(u.ok("dana", "GET", &acme_path, None).await["industry"], "Banking");
    for field in fields {
        let body = Some(json!({ field: "x" }));
        assert_eq!(u.refused("dana", "PATCH", &acme_path, body, "read_only_field").await, field);
    }

    // View all записи открывает, но правку полей не даёт: роль по-прежнему только читает.
    let auditor = role_with(&u, "Auditor", json!({ "account": { "read": true, "view_all": true } })).await;
    add_role(&u, "dana", &auditor).await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["read", "read"]);

    // Одна такая роль: объект читается, поля — только для чтения.
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["dana"]), Some(json!({ "role_id": null }))).await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["read", "read"]);

    // Роль, которая правит объект, правит и свои поля.
    let path = format!("roles/{reader}/permissions");
    u.ok("root", "PUT", &path, Some(json!({ "permissions": { "account": { "read": true, "edit": true } } }))).await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["existing", "existing"]);
    u.ok("dana", "PATCH", &acme_path, Some(json!({ "industry": "Retail", "fax": "1" }))).await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_role_that_creates_without_editing_writes_its_fields_on_insert(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let fields = ["industry", "fax"];
    let creator = u.give_role("dana", "Creator", json!({ "account": { "read": true, "create": true } })).await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["new", "new"]);
    let acme = u.create("dana", "account", json!({ "name": "Acme", "industry": "Banking", "fax": "1" })).await;
    let acme_path = format!("records/account/{acme}");
    let saved = u.ok("root", "GET", &acme_path, None).await;
    assert_eq!((saved["industry"].as_str(), saved["fax"].as_str()), (Some("Banking"), Some("1")));
    u.refused("dana", "PATCH", &acme_path, Some(json!({ "fax": "2" })), "forbidden").await;

    // Правку поля даёт роль с Create, правку записей — другая роль с Edit, у которой поле
    // только читается: поле задаётся в новой записи, а в существующей не правится (MC-19).
    set_fields(&u, &creator, "account", json!({ "fax": "read" })).await;
    let editor = role_with(&u, "Editor", json!({ "account": { "read": true, "edit": true } })).await;
    set_fields(&u, &editor, "account", json!({ "industry": "read", "fax": "read" })).await;
    add_role(&u, "dana", &editor).await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["new", "read"]);
    let text = refusal(&u, "dana", "PATCH", &acme_path, Some(json!({ "industry": "Retail" })), "read_only_field").await;
    assert_eq!(text, "field \"industry\" is read-only in existing records");
    let text = refusal(&u, "dana", "PATCH", &acme_path, Some(json!({ "fax": "2" })), "read_only_field").await;
    assert_eq!(text, "field \"fax\" is read-only");
    u.create("dana", "account", json!({ "name": "Globex", "industry": "Banking" })).await;
    // Пакет: у каждой записи своё право.
    let results = batch(&u, "dana", "account", false,
        json!([{ "name": "New", "industry": "Banking" }, { "id": acme, "industry": "Retail" }])).await;
    assert!(results[0]["id"].is_string(), "{results:?}");
    assert_eq!(row_error(&results[1]), ("read_only_field", "industry"));

    // Наоборот: поле правится в существующих записях, а в новой не задаётся.
    set_fields(&u, &creator, "account", json!({ "industry": "read" })).await;
    set_fields(&u, &editor, "account", json!({ "industry": "edit" })).await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["existing", "read"]);
    u.ok("dana", "PATCH", &acme_path, Some(json!({ "industry": "Retail" }))).await;
    let body = Some(json!({ "name": "X", "industry": "Banking" }));
    let text = refusal(&u, "dana", "POST", "records/account", body, "read_only_field").await;
    assert_eq!(text, "field \"industry\" is read-only in new records");

    // Оба права — от разных ролей: поле открыто при любом сохранении.
    set_fields(&u, &creator, "account", json!({ "industry": "edit" })).await;
    assert_eq!(levels_of(&u, "dana", "account", &fields).await, ["edit", "read"]);
    // У поля, которое по природе только для чтения, уточнения нет.
    let described = u.ok("dana", "GET", "objects/account", None).await;
    for field in described["fields"].as_array().unwrap() {
        assert!(field.get("read_only_on").is_none(), "{field}");
    }
}

/// Импорт при разных правах на поле в новых и существующих записях.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_follows_field_rights_of_new_and_existing_records(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    u.ok("root", "PATCH", "objects/account/fields/account_number", Some(json!({ "external_id": true }))).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "account_number": "A1", "fax": "0" })).await;
    let creator = u.give_role("dana", "Creator", json!({ "account": { "read": true, "create": true } })).await;
    let editor = role_with(&u, "Editor", json!({ "account": { "read": true, "edit": true } })).await;
    add_role(&u, "dana", &editor).await;

    // Fax — только в новых записях: строка правки отказана, строка создания проходит.
    set_fields(&u, &editor, "account", json!({ "fax": "read" })).await;
    let results = import(&u, "dana", "account", "upsert",
        json!([{ "id": acme, "fax": "1" }, { "name": "New", "fax": "2" }, { "id": acme, "phone": "3" }])).await;
    assert_eq!(row_error(&results[0]), ("read_only_field", "fax"));
    assert_eq!(results[1]["action"], "created", "{results:?}");
    assert_eq!(results[2]["action"], "updated", "{results:?}");
    let results = import(&u, "dana", "account", "insert", json!([{ "name": "New 2", "fax": "2" }])).await;
    assert_eq!(results[0]["action"], "created", "{results:?}");

    // Fax — только в существующих: режим создания отказывает колонке, upsert — строке.
    set_fields(&u, &editor, "account", json!({ "fax": "edit" })).await;
    set_fields(&u, &creator, "account", json!({ "fax": "read", "account_number": "read" })).await;
    let body = json!({ "mode": "insert", "rows": [{ "name": "X", "fax": "2" }] });
    assert_eq!(u.refused("dana", "POST", "records/account/import", Some(body), "read_only_field").await, "fax");
    let results = import(&u, "dana", "account", "upsert",
        json!([{ "id": acme, "fax": "1" }, { "name": "X", "fax": "2" }])).await;
    assert_eq!(results[0]["action"], "updated", "{results:?}");
    assert_eq!(row_error(&results[1]), ("read_only_field", "fax"));

    // Ключ, который новой записи не задать: найденная правится, ненайденная не создаётся.
    let body = json!({ "mode": "upsert", "key": "account_number",
                       "rows": [{ "account_number": "a1", "phone": "9" }, { "account_number": "zz", "name": "Z" }] });
    let answer = u.ok("dana", "POST", "records/account/import", Some(body)).await;
    assert_eq!(answer["results"][0]["id"], acme.as_str(), "{answer}");
    assert_eq!(row_error(&answer["results"][1]), ("read_only_field", "account_number"));
    assert!(answer["results"][1]["error"]["message"].as_str().unwrap().starts_with("no record that you can edit"));

    // Создавать не вправе вовсе: ненайденную строку останавливает право Create, а не ключ.
    set_rights(&u, &creator, json!({ "account": { "read": true } })).await;
    let body = json!({ "mode": "upsert", "key": "account_number", "rows": [{ "account_number": "zz", "name": "Z" }] });
    let answer = u.ok("dana", "POST", "records/account/import", Some(body)).await;
    assert_eq!(answer["results"][0]["error"]["code"], "forbidden", "{answer}");
}

/// Роль не даёт сохранять записи объекта: отказ — каждой строке, а не колонкам.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_without_object_rights_refuses_every_row(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    let role = u.give_role("dana", "Reader", json!({ "account": { "read": true } })).await;
    let refused = |message: &str| json!({ "error": { "code": "forbidden", "message": message, "field": null } });
    let neither = refused("your roles do not allow you to create or edit Account records");
    // Негодное значение и чужой Id ответа не меняют.
    let rows = json!([{ "id": acme, "fax": "1", "annual_revenue": "abc" }, { "name": "New", "fax": "2" }, { "id": "zzz" }]);
    let results = import(&u, "dana", "account", "upsert", rows).await;
    assert_eq!(results, vec![neither; 3]);
    let no_create = refused("your roles do not allow you to create Account records");
    let rows = json!([{ "name": "New", "fax": "2" }]);
    assert_eq!(import(&u, "dana", "account", "insert", rows.clone()).await, vec![no_create.clone()]);
    // С правом Edit создание по-прежнему отказано строкам, а не колонке Fax.
    let path = format!("roles/{role}/permissions");
    u.ok("root", "PUT", &path, Some(json!({ "permissions": { "account": { "read": true, "edit": true } } }))).await;
    assert_eq!(import(&u, "dana", "account", "insert", rows).await, vec![no_create]);
    set_rights(&u, &role, json!({ "account": { "read": true } })).await;

    // Колонки, негодные для всех, скрытые и неизвестные, — по-прежнему отказ запросу.
    set_fields(&u, &role, "account", json!({ "fax": "none" })).await;
    for (field, code) in [("created_date", "read_only_field"), ("fax", "unknown_field"), ("nope", "unknown_field")] {
        let body = json!({ "mode": "upsert", "rows": [{ field: "1" }] });
        assert_eq!(u.refused("dana", "POST", "records/account/import", Some(body), code).await, field);
    }
    let results = import(&u, "dana", "app_user", "upsert", json!([{ "id": u.ids["dana"], "email": "a@b.c" }])).await;
    assert_eq!(results, vec![refused("administrator rights are required")]);
}

/// Обзор прав по ролям сходится с тем, что пользователь получает на деле.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn rights_overview_agrees_with_what_the_user_gets(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let main = u.give_role("dana", "Zulu", json!({ "account": { "read": true, "create": true } })).await;
    let editor = role_with(&u, "editor", json!({ "account": { "read": true, "edit": true },
                                                "contact": { "read": true } })).await;
    let reader = role_with(&u, "Reader", json!({ "account": { "read": true, "view_all": true } })).await;
    let gone = role_with(&u, "Gone", json!({ "account": full(), "lead": full() })).await;
    set_fields(&u, &main, "account", json!({ "fax": "read", "phone": "none", "website": "none", "industry": "edit" })).await;
    set_fields(&u, &editor, "account", json!({ "fax": "edit", "phone": "none", "website": "none", "industry": "read" })).await;
    set_fields(&u, &reader, "account", json!({ "fax": "edit", "phone": "edit", "website": "none", "industry": "none" })).await;
    // «Спящая» настройка: роль объект не читает, поле не открывает.
    set_rights(&u, &gone, json!({ "lead": full() })).await;
    for role in [&editor, &reader, &gone] {
        add_role(&u, "dana", role).await;
    }
    let base = format!("users/{}/access", u.ids["dana"]);

    let rights = u.ok("root", "GET", &base, None).await;
    assert_eq!(rights["is_admin"], false);
    assert_eq!(rights["roles"], json!([{ "id": main, "name": "Zulu", "main": true }, { "id": editor, "name": "editor", "main": false },
                                       { "id": gone, "name": "Gone", "main": false }, { "id": reader, "name": "Reader", "main": false }]));
    assert_eq!(rights["objects"]["account"], json!({ "read": [main, editor, reader], "create": [main], "edit": [editor],
                                                     "delete": [], "view_all": [reader], "modify_all": [] }));
    let mut objects: Vec<&String> = rights["objects"].as_object().unwrap().keys().collect();
    objects.sort();
    assert_eq!(objects, ["account", "contact", "lead"]);

    let fields = u.ok("root", "GET", &format!("{base}/account"), None).await["fields"].clone();
    let field = |name: &str| fields.as_array().unwrap().iter().find(|f| f["name"] == name).unwrap().clone();
    let sorted = |ids: &[&String]| { let mut ids: Vec<&str> = ids.iter().map(|s| s.as_str()).collect(); ids.sort(); json!(ids) };
    assert_eq!(field("fax"), json!({ "name": "fax", "label": field("fax")["label"], "read_only": false,
                                     "read": sorted(&[&main, &editor, &reader]), "create": [], "edit": [editor] }));
    assert_eq!((&field("industry")["create"], &field("industry")["edit"]), (&json!([main]), &json!([])));
    assert_eq!((&field("phone")["read"], &field("phone")["edit"]), (&json!([reader]), &json!([])));
    assert_eq!(field("website")["read"], json!([]));

    // Сверка с описанием объектов глазами самого пользователя: права и каждое поле.
    for object in ["account", "contact", "lead", "opportunity"] {
        let (status, described) = u.call("dana", "GET", &format!("objects/{object}"), None).await;
        let Some(given) = rights["objects"].get(object) else {
            assert_eq!(status, StatusCode::FORBIDDEN, "{object}");
            continue;
        };
        for (right, roles) in given.as_object().unwrap() {
            assert_eq!(described["permissions"][right], !roles.as_array().unwrap().is_empty(), "{object} {right}");
        }
        let list = u.ok("root", "GET", &format!("{base}/{object}"), None).await["fields"].clone();
        assert!(!list.as_array().unwrap().is_empty());
        for f in list.as_array().unwrap() {
            let some = |key: &str| !f[key].as_array().unwrap().is_empty();
            let expected = match (some("read"), some("create"), some("edit")) {
                (false, _, _) => "none",
                (true, false, false) => "read",
                (true, true, false) => "new",
                (true, false, true) => "existing",
                (true, true, true) => "edit",
            };
            assert_eq!(levels_of(&u, "dana", object, &[f["name"].as_str().unwrap()]).await, [expected], "{object} {f}");
        }
    }

    // Роль в корзине из обзора уходит (пользователь побывал в корзине); администратору — признак.
    let dana = format!("records/app_user/{}", u.ids["dana"]);
    u.ok("root", "DELETE", &dana, None).await;
    u.refused("root", "GET", &base, None, "not_found").await;
    u.refused("root", "GET", &format!("{base}/account"), None, "not_found").await;
    u.ok("root", "DELETE", &format!("records/role/{gone}"), None).await;
    u.ok("root", "POST", &format!("{dana}/undelete"), None).await;
    let rights = u.ok("root", "GET", &base, None).await;
    assert_eq!(rights["roles"].as_array().unwrap().len(), 3);
    assert_eq!(rights["objects"].get("lead"), None);
    assert_eq!(u.ok("root", "GET", &format!("users/{}/access", u.ids["root"]), None).await["is_admin"], true);
    for path in [base.clone(), format!("{base}/account")] {
        u.refused("dana", "GET", &path, None, "forbidden").await;
    }
    u.refused("root", "GET", &format!("{base}/nope"), None, "not_found").await;
}

/// Перечень пользователей роли листается; порядок — без учёта регистра, побайтный, затем Id.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn role_users_come_in_pages(db: PgPool) {
    let u = Users::new(&db, &["root", "a", "b", "c", "d", "e"]).await;
    let sales = u.create("root", "role", json!({ "name": "Sales" })).await;
    // Одноимённые получают роль в обратном порядке Id; «_» стоит между регистрами букв.
    for (who, name) in [("a", "Same"), ("b", "same"), ("c", "Zed"), ("d", "_x"), ("e", "émile")] {
        u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids[who]), Some(json!({ "name": name }))).await;
    }
    for who in ["e", "c", "b", "a"] {
        add_role(&u, who, &sales).await;
    }
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["d"]), Some(json!({ "role_id": sales }))).await;
    let expected: Vec<Value> = ["d", "a", "b", "c", "e"].iter().map(|who| json!(u.ids[*who])).collect();
    let page = async |query: &str| u.ok("root", "GET", &format!("roles/{sales}/users{query}"), None).await;
    let ids = |answer: &Value| -> Vec<Value> {
        answer["users"].as_array().unwrap().iter().map(|a| a["user_id"].clone()).collect()
    };
    let all = page("").await;
    assert_eq!((ids(&all), &all["total"]), (expected.clone(), &json!(5)));
    for (offset, id) in expected.iter().enumerate() {
        let one = page(&format!("?limit=1&offset={offset}")).await;
        assert_eq!((ids(&one), &one["total"]), (vec![id.clone()], &json!(5)));
        assert_eq!(one["users"][0], all["users"][offset]);
    }
    assert_eq!(ids(&page("?offset=5").await), Vec::<Value>::new());
    for query in ["limit=0", "limit=201", "offset=-1"] {
        u.refused("root", "GET", &format!("roles/{sales}/users?{query}"), None, "invalid_parameter").await;
    }
}

/// Назначение дополнительной роли держит строку пользователя и строку роли.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn assigning_a_role_waits_for_the_user_and_for_the_role(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root", "dana"]).await);
    let sales = u.create("root", "role", json!({ "name": "Sales" })).await;
    let path = format!("users/{}/roles/{sales}", u.ids["dana"]);
    let assign = || {
        let (u, path) = (u.clone(), path.clone());
        tokio::spawn(async move { u.call("root", "PUT", &path, None).await })
    };

    // Основной ролью в это время становится та же роль: дополнительной ей уже не быть.
    let dana = u.ids["dana"].clone();
    let mut tx = lock_record(&db, &u, "root", "app_user", &dana).await;
    sqlx::query("UPDATE crm.app_user SET role_id = $1 WHERE id = $2").bind(&sales).bind(&dana).execute(&mut *tx).await.unwrap();
    let task = assign();
    wait_for_lock(&db, &task).await;
    tx.commit().await.unwrap();
    let (_, answer) = task.await.unwrap();
    assert_eq!((error_code(&answer), &answer["error"]["field"]), ("invalid_value", &json!("role_id")), "{answer}");
    u.ok("root", "PATCH", &format!("records/app_user/{dana}"), Some(json!({ "role_id": null }))).await;

    // Роль в это время уходит в корзину.
    let mut tx = lock_record(&db, &u, "root", "role", &sales).await;
    sqlx::query("SELECT crm.delete_record($1)").bind(&sales).execute(&mut *tx).await.unwrap();
    let task = assign();
    wait_for_lock(&db, &task).await;
    tx.commit().await.unwrap();
    let (_, answer) = task.await.unwrap();
    assert_eq!((error_code(&answer), &answer["error"]["field"]), ("invalid_reference", &json!("role_id")), "{answer}");
    assert_eq!(assignment_rows(&db, &sales).await, 0);
}

/// Смена основной роли и удаление этой роли в корзину идут по очереди.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_main_role_change_and_the_deletion_of_the_role_take_turns(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root", "dana"]).await);
    let sales = u.create("root", "role", json!({ "name": "Sales" })).await;
    let dana = u.ids["dana"].clone();
    let send = |method: &'static str, path: String, body: Option<Value>| {
        let u = u.clone();
        tokio::spawn(async move { u.call("root", method, &path, body).await })
    };

    // Смена роли не зафиксирована: удаление ждёт её и видит назначение.
    let mut tx = lock_record(&db, &u, "root", "app_user", &dana).await;
    sqlx::query("UPDATE crm.app_user SET role_id = $1 WHERE id = $2").bind(&sales).bind(&dana).execute(&mut *tx).await.unwrap();
    let task = send("DELETE", format!("records/role/{sales}"), None);
    wait_for_lock(&db, &task).await;
    tx.commit().await.unwrap();
    let (_, answer) = task.await.unwrap();
    assert_eq!(error_code(&answer), "record_in_use", "{answer}");
    u.ok("root", "PATCH", &format!("records/app_user/{dana}"), Some(json!({ "role_id": null }))).await;

    // Удаление не зафиксировано: смена роли ждёт его и отказывает с полем.
    let mut tx = lock_record(&db, &u, "root", "role", &sales).await;
    sqlx::query("SELECT crm.delete_record($1)").bind(&sales).execute(&mut *tx).await.unwrap();
    let task = send("PATCH", format!("records/app_user/{dana}"), Some(json!({ "role_id": sales })));
    wait_for_lock(&db, &task).await;
    tx.commit().await.unwrap();
    let (_, answer) = task.await.unwrap();
    assert_eq!((error_code(&answer), &answer["error"]["field"]), ("invalid_reference", &json!("role_id")), "{answer}");
    assert_eq!(u.ok("root", "GET", &format!("records/app_user/{dana}"), None).await["role_id"], Value::Null);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_user_without_roles_gets_nothing_from_the_roles_of_others(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let accounts = role_with(&u, "Accounts", json!({ "account": full() })).await;
    add_role(&u, "dana", &accounts).await;
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["eve"]), Some(json!({ "role_id": null }))).await;
    u.refused("eve", "GET", "records/account", None, "forbidden").await;
    let objects = u.ok("eve", "GET", "objects", None).await;
    let names: Vec<&str> = objects["objects"].as_array().unwrap().iter().map(|o| o["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["user_group", "role", "app_user"]);
    u.ok("dana", "GET", "records/account", None).await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn additional_roles_are_managed_by_administrators(db: PgPool) {
    let u = Users::new(&db, &["root", "boss", "dana", "eve", "finn", "ann"]).await;
    as_system(&db, "UPDATE crm.app_user SET is_admin = true WHERE id = $1", &u.ids["boss"]).await;
    let sales = u.create("root", "role", json!({ "name": "Sales" })).await;
    let standard = u.role_of("dana").await;
    let dana_roles = format!("users/{}/roles", u.ids["dana"]);
    let dana_sales = format!("{dana_roles}/{sales}");

    // Назначение: кто, какая роль, кто и когда назначил.
    let assignment = u.ok("root", "PUT", &dana_sales, None).await;
    assert_eq!(assignment["user_id"], u.ids["dana"].as_str());
    assert_eq!(assignment["user_name"], "dana");
    assert_eq!(assignment["role_id"], sales.as_str());
    assert_eq!(assignment["role_name"], "Sales");
    assert_eq!(assignment["main"], false);
    assert_eq!(assignment["created_by_id"], u.ids["root"].as_str());
    assert_eq!(assignment["created_by_name"], "root");
    assert!(assignment["created_date"].is_string(), "{assignment}");
    assert_eq!(u.ok("root", "GET", &dana_roles, None).await, json!({ "roles": [assignment] }));

    // Повтор — то же назначение: автор и дата прежние.
    assert_eq!(u.ok("boss", "PUT", &dana_sales, None).await, assignment);
    assert_eq!(u.ok("root", "GET", &dana_roles, None).await, json!({ "roles": [assignment] }));

    // Не администратор не видит и не меняет перечень, в том числе свой.
    for (method, path) in [("GET", dana_roles.clone()), ("GET", format!("users/{}/roles", u.ids["eve"])),
                           ("PUT", dana_sales.clone()), ("DELETE", dana_sales.clone()),
                           ("GET", format!("roles/{sales}/users")), ("GET", format!("roles/{standard}/users"))] {
        u.refused("eve", method, &path, None, "forbidden").await;
    }
    assert_eq!(extra_roles(&u, "dana").await, ["Sales"]);

    // Пользователя нет или он в корзине; роли нет или она в корзине.
    let binned_role = u.create("root", "role", json!({ "name": "Binned" })).await;
    u.ok("root", "DELETE", &format!("records/role/{binned_role}"), None).await;
    add_role(&u, "finn", &sales).await;
    u.ok("root", "DELETE", &format!("records/app_user/{}", u.ids["finn"]), None).await;
    for user in [sales.clone(), u.ids["finn"].clone()] {
        for (method, path) in [("GET", format!("users/{user}/roles")), ("PUT", format!("users/{user}/roles/{sales}")),
                               ("DELETE", format!("users/{user}/roles/{sales}"))] {
            u.refused("root", method, &path, None, "not_found").await;
        }
    }
    for role in [u.ids["dana"].clone(), binned_role.clone()] {
        u.refused("root", "GET", &format!("roles/{role}/users"), None, "not_found").await;
        let field = u.refused("root", "PUT", &format!("{dana_roles}/{role}"), None, "invalid_reference").await;
        assert_eq!(field, "role_id");
    }

    // Основную роль дополнительной не назначить; служебному пользователю — никакую.
    assert_eq!(u.refused("root", "PUT", &format!("{dana_roles}/{standard}"), None, "invalid_value").await, "role_id");
    let system = system_user(&db).await;
    assert_eq!(u.refused("root", "PUT", &format!("users/{system}/roles/{sales}"), None, "invalid_value").await, "user_id");

    // Снять можно только назначенную.
    u.refused("root", "DELETE", &format!("{dana_roles}/{standard}"), None, "not_found").await;
    assert_eq!(extra_roles(&u, "dana").await, ["Sales"]);

    // Пользователи роли: основная и дополнительная, по имени, без тех, кто в корзине.
    add_role(&u, "ann", &sales).await;
    let eve = json!({ "role_id": sales, "name": "Eve" });
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["eve"]), Some(eve)).await;
    assert_eq!(role_users(&u, &sales).await, ["ann:extra", "dana:extra", "Eve:main"]);
    let users = u.ok("root", "GET", &format!("roles/{sales}/users"), None).await;
    assert_eq!(users["users"][1], assignment);
    assert_eq!(users["users"][2], json!({ "user_id": u.ids["eve"], "user_name": "Eve", "role_id": sales,
        "role_name": "Sales", "role_deleted": false, "main": true, "created_by_id": null, "created_by_name": null, "created_date": null }));
    assert_eq!(role_users(&u, &standard).await, ["ann:main", "boss:main", "dana:main", "root:main"]);

    // Дополнительные роли пользователя — по названию; снятая уходит.
    let alpha = u.create("root", "role", json!({ "name": "alpha" })).await;
    let beta = u.create("root", "role", json!({ "name": "Beta" })).await;
    add_role(&u, "dana", &beta).await;
    add_role(&u, "dana", &alpha).await;
    assert_eq!(extra_roles(&u, "dana").await, ["alpha", "Beta", "Sales"]);
    remove_role(&u, "dana", &sales).await;
    assert_eq!(extra_roles(&u, "dana").await, ["alpha", "Beta"]);
    assert_eq!(role_users(&u, &sales).await, ["ann:extra", "Eve:main"]);
    u.refused("root", "DELETE", &dana_sales, None, "not_found").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_new_main_role_leaves_the_additional_roles(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let mut roles = std::collections::HashMap::new();
    for name in ["Alpha", "Beta", "Gamma", "Delta"] {
        let role = u.create("root", "role", json!({ "name": name })).await;
        add_role(&u, "dana", &role).await;
        roles.insert(name, role);
    }
    let dana = format!("records/app_user/{}", u.ids["dana"]);

    // Правка пользователя: новая основная роль уходит из дополнительных, прежняя туда не
    // попадает; правка без смены роли перечень не трогает.
    u.ok("root", "PATCH", &dana, Some(json!({ "role_id": roles["Alpha"] }))).await;
    assert_eq!(u.role_of("dana").await, roles["Alpha"]);
    assert_eq!(extra_roles(&u, "dana").await, ["Beta", "Delta", "Gamma"]);
    u.ok("root", "PATCH", &dana, Some(json!({ "role_id": roles["Alpha"], "email": "dana@example.com" }))).await;
    assert_eq!(extra_roles(&u, "dana").await, ["Beta", "Delta", "Gamma"]);

    // Импорт CSV и пакетный API — так же.
    let results = import(&u, "root", "app_user", "upsert", json!([{ "id": u.ids["dana"], "role_id": "Beta" }])).await;
    assert_eq!(results[0]["action"], "updated", "{:?}", results[0]);
    assert_eq!(extra_roles(&u, "dana").await, ["Delta", "Gamma"]);
    let results = batch(&u, "root", "app_user", true, json!([{ "id": u.ids["dana"], "role_id": roles["Gamma"] }])).await;
    assert_eq!(results[0]["action"], "updated", "{:?}", results[0]);
    assert_eq!(extra_roles(&u, "dana").await, ["Delta"]);

    // Скрипт триггера, меняющий роль пользователя.
    add_trigger(&u, "account", "Promote", "after insert",
        &format!("db.update('app_user', '{}', {{ role_id: '{}' }});", u.ids["dana"], roles["Delta"])).await;
    u.create("root", "account", json!({ "name": "Acme" })).await;
    assert_eq!(u.role_of("dana").await, roles["Delta"]);
    assert!(extra_roles(&u, "dana").await.is_empty());
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn roles_in_use_and_in_the_recycle_bin(db: PgPool) {
    let u = Users::new(&db, &["root", "boss", "dana", "eve"]).await;
    as_system(&db, "UPDATE crm.app_user SET is_admin = true WHERE id = $1", &u.ids["boss"]).await;
    let standard = u.role_of("dana").await;
    let accounts = role_with(&u, "Accounts", json!({ "account": full() })).await;
    let accounts_path = format!("records/role/{accounts}");
    let eve = format!("records/app_user/{}", u.ids["eve"]);
    let dana = format!("records/app_user/{}", u.ids["dana"]);
    u.ok("root", "PATCH", &eve, Some(json!({ "role_id": null }))).await;
    add_role(&u, "eve", &accounts).await;
    u.create("root", "account", json!({ "name": "Acme" })).await;
    assert_eq!(u.listed("eve", "account").await, ["Acme"]);

    // Назначенную роль — основной или дополнительной — не удалить; каждый пользователь
    // считается один раз.
    u.ok("root", "PATCH", &dana, Some(json!({ "role_id": accounts }))).await;
    let message = refusal(&u, "root", "DELETE", &accounts_path, None, "record_in_use").await;
    assert!(message.contains("(2)"), "{message}");
    u.ok("root", "PATCH", &dana, Some(json!({ "role_id": standard }))).await;
    let message = refusal(&u, "root", "DELETE", &accounts_path, None, "record_in_use").await;
    assert!(message.contains("(1)"), "{message}");

    // Назначение пользователя из корзины удалению роли не мешает. Вернувшийся пользователь
    // получает роль назад, но роль в корзине прав не даёт.
    u.ok("root", "DELETE", &eve, None).await;
    u.ok("root", "DELETE", &accounts_path, None).await;
    u.ok("root", "POST", &format!("{eve}/undelete"), None).await;
    assert_eq!(extra_roles(&u, "eve").await, ["Accounts"]);
    u.refused("eve", "GET", "records/account", None, "forbidden").await;
    assert_eq!(rights_of(&u, "dana", "account").await, rights(&["read", "create", "edit", "delete"]));
    u.ok("root", "POST", &format!("{accounts_path}/undelete"), None).await;
    assert_eq!(u.listed("eve", "account").await, ["Acme"]);

    // Окончательно удалённая роль уходит из перечня.
    u.ok("root", "DELETE", &eve, None).await;
    u.ok("root", "DELETE", &accounts_path, None).await;
    assert_eq!(assignment_rows(&db, &accounts).await, 1);
    u.ok("root", "DELETE", &format!("{accounts_path}?permanent=true"), None).await;
    assert_eq!(assignment_rows(&db, &accounts).await, 0);

    // Окончательно удалённый пользователь уносит свои назначения; назначивший — остаётся
    // назначение без автора.
    let sales = u.create("root", "role", json!({ "name": "Sales" })).await;
    u.ok("boss", "PUT", &format!("users/{}/roles/{sales}", u.ids["dana"]), None).await;
    u.ok("root", "POST", &format!("{eve}/undelete"), None).await;
    u.ok("root", "PUT", &format!("users/{}/roles/{sales}", u.ids["eve"]), None).await;
    u.ok("root", "DELETE", &eve, None).await;
    u.ok("root", "DELETE", &format!("{eve}?permanent=true"), None).await;
    assert_eq!(assignment_rows(&db, &u.ids["eve"]).await, 0);
    let boss = format!("records/app_user/{}", u.ids["boss"]);
    u.ok("root", "DELETE", &boss, None).await;
    u.ok("root", "DELETE", &format!("{boss}?permanent=true"), None).await;
    let roles = u.ok("root", "GET", &format!("users/{}/roles", u.ids["dana"]), None).await;
    assert_eq!(roles["roles"][0]["role_name"], "Sales");
    assert_eq!(roles["roles"][0]["created_by_id"], Value::Null);
    assert_eq!(roles["roles"][0]["created_by_name"], Value::Null);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn trigger_scripts_see_all_user_roles(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    add_trigger(&u, "account", "Roles", "before insert",
        "record.description = JSON.stringify({ role: user.role, roles: user.roles });").await;
    let beta = u.create("root", "role", json!({ "name": "Beta" })).await;
    let alpha = u.create("root", "role", json!({ "name": "alpha" })).await;
    let gone = u.create("root", "role", json!({ "name": "Gone" })).await;
    for role in [&beta, &alpha, &gone] {
        add_role(&u, "dana", role).await;
    }
    // Роль в корзине у пользователя остаётся, но в `roles` её нет.
    let dana = format!("records/app_user/{}", u.ids["dana"]);
    u.ok("root", "DELETE", &dana, None).await;
    u.ok("root", "DELETE", &format!("records/role/{gone}"), None).await;
    u.ok("root", "POST", &format!("{dana}/undelete"), None).await;

    // Основная первой, остальные по алфавиту без учёта регистра.
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    assert_eq!(description_of(&u, &acme).await,
               json!({ "role": "Standard User", "roles": ["Standard User", "alpha", "Beta"] }));

    // Назначенная роль из корзины в перечне помечена.
    let list = u.ok("root", "GET", &format!("users/{}/roles", u.ids["dana"]), None).await;
    let marks: Vec<_> = list["roles"].as_array().unwrap().iter().map(|r| (&r["role_name"], &r["role_deleted"])).collect();
    assert_eq!(marks, [(&json!("alpha"), &json!(false)), (&json!("Beta"), &json!(false)), (&json!("Gone"), &json!(true))]);

    // Основная роль в корзине: в `role` её нет, как и в `roles`.
    let main = u.create("root", "role", json!({ "name": "Main" })).await;
    u.ok("root", "PATCH", &dana, Some(json!({ "role_id": main }))).await;
    u.ok("root", "DELETE", &dana, None).await;
    u.ok("root", "DELETE", &format!("records/role/{main}"), None).await;
    u.ok("root", "POST", &format!("{dana}/undelete"), None).await;
    as_system(&db, "UPDATE crm.app_user SET is_admin = true WHERE id = $1", &u.ids["dana"]).await;
    let initech = u.create("dana", "account", json!({ "name": "Initech" })).await;
    assert_eq!(description_of(&u, &initech).await, json!({ "role": null, "roles": ["alpha", "Beta"] }));

    // Без ролей — пустой перечень.
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["root"]), Some(json!({ "role_id": null }))).await;
    let globex = u.create("root", "account", json!({ "name": "Globex" })).await;
    assert_eq!(description_of(&u, &globex).await, json!({ "role": null, "roles": [] }));
}

/// Описание счёта, записанное триггером как JSON.
async fn description_of(u: &Users, id: &str) -> Value {
    let record = u.ok("root", "GET", &format!("records/account/{id}"), None).await;
    serde_json::from_str(record["description"].as_str().unwrap()).unwrap()
}

/// Два администратора со старыми снимками меняют разные права на один объект (MC-20): обе
/// правки сохраняются, а отнятое право не возвращается.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn saving_a_role_changes_only_the_named_object_rights(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let role = role_with(&u, "Shared", json!({ "account": full(), "contact": full() })).await;
    let path = format!("roles/{role}/permissions");
    let put = |permissions: Value| Some(json!({ "permissions": permissions }));
    let mut expected = u.ok("root", "GET", &path, None).await;

    u.ok("root", "PUT", &path, put(json!({ "account": { "create": false }, "lead": { "read": true } }))).await;
    let answer = u.ok("root", "PUT", &path, put(json!({ "account": { "view_all": true } }))).await;
    expected["permissions"]["account"]["create"] = json!(false);
    expected["permissions"]["account"]["view_all"] = json!(true);
    expected["permissions"]["lead"]["read"] = json!(true);
    assert_eq!(answer, expected);

    // Пустые тела ничего не меняют; права на поля можно прислать и без прав на объекты.
    for body in [json!({}), json!({ "permissions": {} }), json!({ "permissions": { "account": {} } }), json!({ "fields": {} })] {
        assert_eq!(u.ok("root", "PUT", &path, Some(body)).await, expected);
    }

    // Правило проверяется на итоге: Delete без Edit, отнятого тем временем, — отказ с объектом.
    u.ok("root", "PUT", &path, put(json!({ "account": { "edit": false, "delete": false } }))).await;
    let before = u.ok("root", "GET", &path, None).await;
    let (_, answer) = u.call("root", "PUT", &path, put(json!({ "contact": { "create": false }, "account": { "delete": true } }))).await;
    let refused = |message: &str| json!({ "error": { "code": "validation_failed", "message": message, "field": "account" } });
    assert_eq!(answer, refused("account: \"delete\" needs \"edit\""));
    // Read не снять, пока от него зависит другое право.
    let (_, answer) = u.call("root", "PUT", &path, put(json!({ "account": { "read": false } }))).await;
    assert_eq!(answer, refused("account: \"view_all\" needs \"read\""));
    assert_eq!(u.ok("root", "GET", &path, None).await, before);
    // Объекты идут по имени: Account к отказу на Contact уже записан — и откатывается.
    let half = put(json!({ "account": { "view_all": false }, "contact": { "edit": false } }));
    assert_eq!(u.refused("root", "PUT", &path, half, "validation_failed").await, "contact");
    assert_eq!(u.ok("root", "GET", &path, None).await, before);
    u.refused("root", "PUT", &path, put(json!({ "account": { "nope": true } })), "invalid_body").await;

    // Сняты все права — строки нет.
    u.ok("root", "PUT", &path, put(json!({ "account": { "read": false, "view_all": false } }))).await;
    let rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM crm.object_permission WHERE role_id = $1 AND object_rel = 'crm.account'::regclass",
    )
    .bind(&role)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(rows, 0);

    // Удалённый объект не мешает сохранить остальное, а названный — отказ с его именем.
    u.ok("root", "POST", "objects", Some(json!({ "name": "gone", "label": "Gone" }))).await;
    u.ok("root", "PUT", &path, put(json!({ "gone": { "read": true } }))).await;
    u.ok("root", "DELETE", "objects/gone", None).await;
    u.ok("root", "PUT", &path, put(json!({ "contact": { "create": false } }))).await;
    assert_eq!(u.refused("root", "PUT", &path, put(json!({ "gone": { "read": false } })), "not_found").await, "gone");
    let fields = Some(json!({ "fields": { "gone": {} } }));
    assert_eq!(u.refused("root", "PUT", &path, fields, "not_found").await, "gone");
}

/// Поле или объект удаляют, пока сохраняют права роли на них (MC-20): сохранение ждёт и
/// отвечает понятным отказом с именем, а не ошибкой внешнего ключа.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn saving_a_role_waits_for_a_field_or_an_object_being_deleted(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    let role = u.create("root", "role", json!({ "name": "Racing" })).await;
    let path = format!("roles/{role}/permissions");
    for (drop, body, code, name) in [
        ("SELECT crm.drop_field('crm.gizmo', 'code')::text",
         json!({ "permissions": { "gizmo": { "read": true } }, "fields": { "gizmo": { "code": "read", "qty": "read" } } }),
         "unknown_field", "code"),
        // Удаление объекта на полпути: из реестра он убран, `DROP TABLE` впереди. Целиком
        // `crm.drop_object` здесь не годится: снося ссылку на `crm.app_user`, он блокирует и её,
        // и запрос ждал бы ещё на проверке сеанса.
        ("WITH r AS (DELETE FROM crm.relationship WHERE child_rel = 'crm.gizmo'::regclass),
               f AS (DELETE FROM crm.field WHERE object_rel = 'crm.gizmo'::regclass)
          DELETE FROM crm.object_type WHERE rel = 'crm.gizmo'::regclass",
         json!({ "permissions": { "gizmo": { "read": true } } }), "not_found", "gizmo"),
    ] {
        let mut tx = db.begin().await.unwrap();
        sqlx::query("SELECT set_config('crm.user_id', $1, true)").bind(&u.ids["root"]).execute(&mut *tx).await.unwrap();
        sqlx::query(drop).execute(&mut *tx).await.unwrap();
        let task = {
            let (app, uri) = (u.app.clone(), format!("/api/{path}"));
            let cookie = u.cookies["root"].clone();
            tokio::spawn(async move { call_with(&app, "PUT", &uri, Some(body), &[("cookie", &cookie)]).await })
        };
        wait_for_lock(&db, &task).await;
        tx.commit().await.unwrap();
        let (_, _, answer) = task.await.unwrap();
        assert_eq!((&answer["error"]["code"], &answer["error"]["field"]), (&json!(code), &json!(name)), "{answer}");
        // Вместе с отказом не сохранилось и остальное: право на объект к отказу по полю уже записано.
        let rows: i64 = sqlx::query_scalar(
            "SELECT (SELECT count(*) FROM crm.field_permission WHERE role_id = $1)
                  + (SELECT count(*) FROM crm.object_permission WHERE role_id = $1)",
        )
        .bind(&role)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(rows, 0);
    }
}

/// Удаление объекта и сохранение прав на его поля не блокируют друг друга намертво (0035):
/// удаление, остановленное на строке поля, уже держит строку объекта, и сохранение ждёт на ней.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn saving_field_rights_does_not_deadlock_with_deleting_the_object(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    let role = u.create("root", "role", json!({ "name": "Racing" })).await;
    let send = |method: &'static str, uri: String, body: Option<Value>| {
        let (app, cookie) = (u.app.clone(), u.cookies["root"].clone());
        tokio::spawn(async move { call_with(&app, method, &uri, body, &[("cookie", &cookie)]).await })
    };
    let waiting = |count: i64| {
        let db = &db;
        async move {
            for _ in 0..2_000 {
                let now: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
                )
                .fetch_one(db)
                .await
                .unwrap();
                if now >= count {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
            panic!("{count} requests do not wait for a lock");
        }
    };
    // Поле `code` создано последним: `qty` удаление к остановке уже удалило.
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crm.field WHERE object_rel = 'crm.gizmo'::regclass AND column_name = 'code' FOR KEY SHARE")
        .execute(&mut *tx)
        .await
        .unwrap();
    let deleted = send("DELETE", "/api/objects/gizmo".into(), None);
    waiting(1).await;
    let body = json!({ "permissions": { "gizmo": { "read": true } }, "fields": { "gizmo": { "qty": "read" } } });
    let saved = send("PUT", format!("/api/roles/{role}/permissions"), Some(body));
    waiting(2).await;
    tx.commit().await.unwrap();
    assert_eq!(deleted.await.unwrap().0, StatusCode::NO_CONTENT);
    let (status, _, answer) = saved.await.unwrap();
    assert_eq!((status, &answer["error"]["field"]), (StatusCode::NOT_FOUND, &json!("gizmo")), "{answer}");
}

/// Правки одной роли идут по очереди (MC-20): вторая накладывается на итог первой, а не на
/// права, прочитанные до него.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn saving_a_role_waits_for_another_save_of_it(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let role = role_with(&u, "Shared", json!({ "account": full() })).await;
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crm.role WHERE id = $1 FOR NO KEY UPDATE").bind(&role).execute(&mut *tx).await.unwrap();
    sqlx::query("UPDATE crm.object_permission SET can_create = false WHERE role_id = $1")
        .bind(&role)
        .execute(&mut *tx)
        .await
        .unwrap();
    let task = {
        let (app, cookie) = (u.app.clone(), u.cookies["root"].clone());
        let uri = format!("/api/roles/{role}/permissions");
        let body = json!({ "permissions": { "account": { "delete": false } } });
        tokio::spawn(async move { call_with(&app, "PUT", &uri, Some(body), &[("cookie", &cookie)]).await })
    };
    wait_for_lock(&db, &task).await;
    tx.commit().await.unwrap();
    let (_, _, answer) = task.await.unwrap();
    let account = &answer["permissions"]["account"];
    assert_eq!((&account["create"], &account["delete"], &account["edit"]), (&json!(false), &json!(false), &json!(true)), "{answer}");
}

/// Импорт по ключу записи, ушедшей в корзину вслед за главной (MC-20): в самой корзине её нет
/// и по отдельности не вернуть, поэтому ответ о корзине не говорит.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_by_key_does_not_name_the_bin_for_a_record_deleted_with_its_master(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "part", "label": "Part" }))).await;
    for field in [
        json!({ "name": "account_id", "type": "masterdetail", "label": "Account", "references": "account" }),
        json!({ "name": "code", "type": "text", "label": "Code", "length": 9 }),
    ] {
        u.ok("root", "POST", "objects/part/fields", Some(field)).await;
    }
    u.ok("root", "PATCH", "objects/part/fields/code", Some(json!({ "external_id": true }))).await;
    u.give_role("dana", "Parts", json!({ "part": full(), "account": { "read": true, "edit": true } })).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    for code in ["P-1", "P-2"] {
        u.create("root", "part", json!({ "name": code, "code": code, "account_id": acme })).await;
    }
    let rows = json!([{ "code": "P-1", "name": "x" }, { "code": "P-2", "name": "x" }]);
    // Удалена сама — в корзине видна.
    let alone: String = sqlx::query_scalar("SELECT id::text FROM crm.part WHERE code = 'P-1'").fetch_one(&db).await.unwrap();
    u.ok("root", "DELETE", &format!("records/part/{alone}"), None).await;
    u.ok("root", "DELETE", &format!("records/account/{acme}"), None).await;
    u.ok("root", "POST", &format!("records/account/{acme}/undelete"), None).await;
    let results = import_by_key(&u, "dana", "part", "code", rows.clone()).await;
    assert_eq!(row_error(&results[0]), ("deleted_record", "code"));
    assert_eq!(results[1]["action"], "updated", "{results:?}");
    // Ушла с главной — нет.
    u.ok("root", "DELETE", &format!("records/account/{acme}"), None).await;
    let results = import_by_key(&u, "dana", "part", "code", rows).await;
    assert_eq!(row_error(&results[1]), ("forbidden", "code"));
}

/// Импорт по ключу, который роль правит (MC-20): о корзине узнаёт только тот, кому запись в
/// ней видна; остальным удалённая и недоступная запись — один и тот же ответ.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn import_by_key_names_the_recycle_bin_only_to_those_who_see_it(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    u.ok("root", "PATCH", "objects/account/fields/account_number", Some(json!({ "external_id": true }))).await;
    u.ok("root", "PUT", "objects/account/sharing", Some(json!({ "sharing": "private" }))).await;
    let role = u.give_role("dana", "Owners", json!({ "account": full() })).await;
    for (who, live, binned) in [("root", "R-1", "R-2"), ("dana", "D-1", "D-2")] {
        u.create(who, "account", json!({ "name": live, "account_number": live })).await;
        let id = u.create(who, "account", json!({ "name": binned, "account_number": binned })).await;
        u.ok(who, "DELETE", &format!("records/account/{id}"), None).await;
    }
    let rows = json!([{ "account_number": "R-1", "fax": "1" }, { "account_number": "R-2", "fax": "1" },
                      { "account_number": "D-1", "fax": "1" }, { "account_number": "D-2", "fax": "1" }]);
    let forbidden = json!({ "error": { "code": "forbidden", "field": "account_number",
                                       "message": "a record with this Account Number exists, but you cannot edit it" } });
    let results = import_by_key(&u, "dana", "account", "account_number", rows.clone()).await;
    assert_eq!((&results[0], &results[1]), (&forbidden, &forbidden));
    assert_eq!(results[2]["action"], "updated", "{results:?}");
    assert_eq!(row_error(&results[3]), ("deleted_record", "account_number"));

    // Видна, но удалить (и вернуть) её роль не вправе: в корзине записи для пользователя нет.
    u.ok("root", "PUT", "objects/account/sharing", Some(json!({ "sharing": "read" }))).await;
    let results = import_by_key(&u, "dana", "account", "account_number", rows.clone()).await;
    assert_eq!((&results[0], &results[1]), (&forbidden, &forbidden));
    set_rights(&u, &role, json!({ "account": { "read": true, "create": true, "edit": true } })).await;
    let results = import_by_key(&u, "dana", "account", "account_number", rows.clone()).await;
    assert_eq!(results[3], forbidden);
    // Администратору видно всё.
    let results = import_by_key(&u, "root", "account", "account_number", rows).await;
    assert_eq!((row_error(&results[1]).0, row_error(&results[3]).0), ("deleted_record", "deleted_record"));
}

/// Умолчания цепочки зависимых пиклистов ставятся от управляющего к зависимым (MC-20): имена
/// полей подобраны так, что порядок по имени — обратный.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn defaults_follow_a_chain_of_dependent_picklists(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    u.ok("root", "POST", "objects", Some(json!({ "name": "chain", "label": "Chain" }))).await;
    for (name, value) in [("c_top", "t"), ("b_mid", "m"), ("a_low", "l")] {
        let field = json!({ "name": name, "type": "picklist", "label": name });
        u.ok("root", "POST", "objects/chain/fields", Some(field)).await;
        u.ok("root", "PUT", &format!("objects/chain/fields/{name}/picklist-values"),
             Some(json!([{ "value": value, "label": value, "default": true }]))).await;
    }
    let mut tx = db.begin().await.unwrap();
    sqlx::raw_sql(
        "SELECT set_config('crm.user_id', crm.system_user_id(), true);
         UPDATE crm.field SET controlling_field = CASE column_name WHEN 'b_mid' THEN 'c_top' ELSE 'b_mid' END
          WHERE object_rel = 'crm.chain'::regclass AND column_name IN ('a_low', 'b_mid');
         INSERT INTO crm.picklist_dependency VALUES ('crm.chain', 'b_mid', 't', 'm'), ('crm.chain', 'a_low', 'm', 'l');",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let role = u.give_role("dana", "Chains", json!({ "chain": full() })).await;
    let chosen = |id: Value| {
        let u = &u;
        async move {
            let r = u.ok("root", "GET", &format!("records/chain/{}", id.as_str().unwrap()), None).await;
            [r["c_top"].clone(), r["b_mid"].clone(), r["a_low"].clone()]
        }
    };
    let results = import(&u, "dana", "chain", "insert", json!([{ "name": "Imported" }])).await;
    assert_eq!(chosen(results[0]["id"].clone()).await, ["t", "m", "l"]);
    // Поля закрыты — умолчания ставит пачка.
    set_fields(&u, &role, "chain", json!({ "c_top": "none", "b_mid": "none", "a_low": "read" })).await;
    let created = u.ok("dana", "POST", "records/chain", Some(json!({ "name": "Closed" }))).await;
    assert_eq!(chosen(created["id"].clone()).await, ["t", "m", "l"]);
}

/// Подсказки считаются на все представления разом (MC-20): число запросов не зависит от того,
/// сколько в перечне общих представлений.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn view_warnings_take_the_same_number_of_queries(db: PgPool) {
    use tracing_subscriber::layer::{Context, Layer, SubscriberExt};

    thread_local!(static QUERIES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) });
    thread_local!(static SKIPPED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) });

    /// Считает запросы, о которых пишет в журнал sqlx, — каждому потоку свои: тест целиком идёт
    /// в одном (`sqlx::test`). Подписчик общий на процесс: действующий в одном потоке терял
    /// события, когда рядом шли другие тесты.
    struct Queries;
    impl<S: tracing::Subscriber> Layer<S> for Queries {
        fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
            if event.metadata().target() == "sqlx::query" {
                QUERIES.set(QUERIES.get() + 1);
            }
            if event.metadata().target() == "mycrm_server::source" {
                SKIPPED.set(SKIPPED.get() + 1);
            }
        }
    }
    tracing::subscriber::set_global_default(tracing_subscriber::registry().with(Queries)).unwrap();

    let u = Users::new(&db, &["root", "ann"]).await;
    u.give_role("ann", "Sales", json!({ "contact": { "read": true } })).await;
    let add = |label: String| {
        let u = &u;
        async move {
            let view = json!({ "label": label, "shared": true, "sort": "name",
                               "filter": { "conditions": [{ "field": "account_id.industry", "op": "not_empty" }] } });
            u.ok("root", "POST", "objects/contact/views", Some(view)).await;
        }
    };
    let queries = || {
        let u = &u;
        async move {
            QUERIES.set(0);
            let views = u.ok("root", "GET", "objects/contact/views", None).await["views"].clone();
            let warned = views.as_array().unwrap().iter().filter(|v| v["warnings"][0]["users"] == 1).count();
            (warned, QUERIES.get())
        }
    };
    add("One".into()).await;
    queries().await; // прогрев: кэш подготовленных операторов соединений
    let one = queries().await;
    for n in 2..=6 {
        add(format!("View {n}")).await;
    }
    let six = queries().await;
    assert_eq!((one.0, six.0), (1, 6));
    assert!(one.1 > 3, "queries are counted: {}", one.1);
    assert_eq!(one.1, six.1);

    // Путь, который больше не подключить, предупреждений не даёт, но остаётся в журнале:
    // условие, колонки (за пропавшей ссылкой и без неё) и сортировка — по записи на каждый.
    assert_eq!(SKIPPED.get(), 0);
    sqlx::query(
        r#"UPDATE crm.list_view SET sort = '-gone_id.name', columns = '{name,gone,account_id.gone}',
                  filter = '{"conditions": [{"field": "gone_id.name", "op": "not_empty"}]}' WHERE label = 'One'"#,
    )
    .execute(&db)
    .await
    .unwrap();
    queries().await;
    assert_eq!(SKIPPED.get(), 4);
}

/// Массовое назначение (`POST /api/role-assignments`) от root: исход каждой строки —
/// `result` либо код ошибки с полем, `invalid_reference:user`.
async fn bulk_roles(u: &Users, action: &str, pairs: &[(&str, &str)]) -> Vec<String> {
    let assignments: Vec<Value> = pairs.iter().map(|(user, role)| json!({ "user": user, "role": role })).collect();
    let body = json!({ "action": action, "assignments": assignments });
    let answer = u.ok("root", "POST", "role-assignments", Some(body)).await;
    answer["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| match r["result"].as_str() {
            Some(result) => result.to_string(),
            None => format!("{}:{}", r["error"]["code"].as_str().unwrap(), r["error"]["field"].as_str().unwrap()),
        })
        .collect()
}

/// События истории назначений, новые сверху: `+Роль`, `-Роль`, у основной — `+Роль*`;
/// перед ними пользователь, после — автор: `dana +Sales* by root`.
async fn role_events(u: &Users, query: &str) -> Vec<String> {
    let answer = u.ok("root", "GET", &format!("role-assignments/history{query}"), None).await;
    answer["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            let text = |key: &str| e[key].as_str().unwrap_or("?").to_string();
            let sign = match e["event"].as_str().unwrap() {
                "assigned" => '+',
                "unassigned" => '-',
                other => panic!("{other}"),
            };
            let main = if e["main"] == true { "*" } else { "" };
            format!("{} {sign}{}{main} by {}", text("username"), text("role_name"), text("created_by_name"))
        })
        .collect()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn roles_are_assigned_and_taken_away_in_bulk(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "lee", "kim"]).await;
    let sales = u.create("root", "role", json!({ "name": "Sales" })).await;
    let support = u.create("root", "role", json!({ "name": "Support" })).await;
    let main = u.create("root", "role", json!({ "name": "Main" })).await;
    let binned = u.create("root", "role", json!({ "name": "Binned" })).await;
    for _ in 0..2 {
        u.create("root", "role", json!({ "name": "Twin" })).await;
    }
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["kim"]), Some(json!({ "role_id": main }))).await;
    assert_eq!(bulk_roles(&u, "assign", &[("lee", &binned)]).await, ["assigned"]);
    as_system(&db, "UPDATE crm.role SET is_deleted = true WHERE id = $1", &binned).await;
    let system = system_user(&db).await;

    // Логин и Id, название и Id; негодные строки остальным не мешают, повтор строки — не ошибка.
    let dana = u.ids["dana"].clone();
    let rows = [
        (" DANA ", "sales"), (dana.as_str(), sales.as_str()), ("lee", support.as_str()), ("nobody", "Sales"), ("dana", "Nothing"),
        ("dana", "Twin"), ("dana", binned.as_str()), ("dana", "Binned"), ("kim", "Main"), (system.as_str(), "Sales"), ("", "Sales"),
    ];
    assert_eq!(
        bulk_roles(&u, "assign", &rows).await,
        [
            "assigned", "unchanged", "assigned", "invalid_reference:user", "invalid_reference:role",
            "ambiguous_reference:role", "invalid_reference:role", "invalid_reference:role", "unchanged",
            "invalid_value:user", "invalid_reference:user",
        ]
    );
    assert_eq!(extra_roles(&u, "dana").await, ["Sales"]);
    assert_eq!(extra_roles(&u, "lee").await, ["Binned", "Support"]);
    assert_eq!(extra_roles(&u, "kim").await, Vec::<String>::new());
    let answer = u.ok("root", "GET", &format!("users/{dana}/roles"), None).await;
    assert_eq!(answer["roles"][0]["created_by_id"], json!(u.ids["root"]));

    // Снять: роль из корзины — по Id; которой нет — без изменений; основную — нельзя.
    let rows = [("lee", binned.as_str()), ("lee", "Sales"), ("dana", "Sales"), ("dana", "Sales"), ("kim", "Main"), ("kim", "Twin")];
    assert_eq!(
        bulk_roles(&u, "unassign", &rows).await,
        ["unassigned", "unchanged", "unassigned", "unchanged", "invalid_value:role", "ambiguous_reference:role"]
    );
    assert_eq!(extra_roles(&u, "dana").await, Vec::<String>::new());
    assert_eq!(extra_roles(&u, "lee").await, ["Support"], "roles not named in the request stay");

    // Пользователь из корзины не находится ни по логину, ни по Id.
    u.ok("root", "DELETE", &format!("records/app_user/{dana}"), None).await;
    assert_eq!(bulk_roles(&u, "assign", &[("dana", "Sales"), (&dana, "Sales")]).await, ["invalid_reference:user"; 2]);

    // Запрос целиком.
    let one = json!({ "user": "lee", "role": "Sales" });
    let body = |count: usize| Some(json!({ "action": "assign", "assignments": vec![one.clone(); count] }));
    u.refused("root", "POST", "role-assignments", body(0), "invalid_body").await;
    u.refused("root", "POST", "role-assignments", body(201), "invalid_body").await;
    u.ok("root", "POST", "role-assignments", body(200)).await;
    u.refused("root", "POST", "role-assignments", Some(json!({ "action": "drop", "assignments": [one] })), "invalid_body").await;
    u.refused("kim", "POST", "role-assignments", body(1), "forbidden").await;
    u.refused("kim", "GET", "role-assignments", None, "forbidden").await;
    u.refused("kim", "GET", "role-assignments/history", None, "forbidden").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn role_assignments_are_exported_in_pages(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "lee"]).await;
    let sales = u.create("root", "role", json!({ "name": "Sales" })).await;
    let support = u.create("root", "role", json!({ "name": "Support" })).await;
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["dana"]), Some(json!({ "role_id": sales }))).await;
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["lee"]), Some(json!({ "role_id": null }))).await;
    bulk_roles(&u, "assign", &[("dana", "Support"), ("lee", "Support"), ("lee", "Sales")]).await;
    let text = |a: &Value| {
        format!("{}:{}{}", a["username"].as_str().unwrap(), a["role_name"].as_str().unwrap(), if a["main"] == true { "*" } else { "" })
    };
    // Страницы по одной строке складываются в тот же перечень, что один запрос.
    let page = async |query: &str| {
        let answer = u.ok("root", "GET", &format!("role-assignments?{query}"), None).await;
        let rows: Vec<Value> = answer["assignments"].as_array().unwrap().clone();
        (rows, answer["next"].clone())
    };
    let sorted = |rows: &[Value]| {
        let mut rows: Vec<String> = rows.iter().map(text).collect();
        rows.sort();
        rows
    };
    for (query, expected) in [
        ("role=sales", vec!["dana:Sales*", "lee:Sales"]),
        ("role=support", vec!["dana:Support", "lee:Support"]),
        ("user=DANA", vec!["dana:Sales*", "dana:Support"]),
        ("user=lee&role=Support", vec!["lee:Support"]),
    ] {
        let (rows, next) = page(query).await;
        assert_eq!((sorted(&rows), next), (expected.iter().map(|s| s.to_string()).collect(), Value::Null), "{query}");
    }
    let (all, _) = page("").await;
    let (mut paged, mut after) = (Vec::new(), String::new());
    loop {
        let (rows, next) = page(&format!("limit=1{after}")).await;
        assert_eq!(rows.len(), 1);
        paged.extend(rows);
        match next.as_str() {
            Some(next) => after = format!("&after={next}"),
            None => break,
        }
    }
    assert_eq!(paged, all);
    assert!(sorted(&all).contains(&"root:Standard User*".to_string()), "{:?}", sorted(&all));

    let (rows, _) = page("user=lee&role=Sales").await;
    assert_eq!(
        (&rows[0]["created_by_name"], &rows[0]["role_id"], &rows[0]["user_id"], &rows[0]["role_deleted"]),
        (&json!("root"), &json!(sales), &json!(u.ids["lee"]), &json!(false))
    );
    // Опечатка в отборе — отказ, а не пустой перечень.
    assert_eq!(u.refused("root", "GET", "role-assignments?user=nobody", None, "invalid_reference").await, "user");
    assert_eq!(u.refused("root", "GET", "role-assignments?role=Nothing", None, "invalid_reference").await, "role");
    assert_eq!(u.refused("root", "GET", "role-assignments?after=junk", None, "invalid_parameter").await, "after");
    u.refused("root", "GET", "role-assignments?limit=1001", None, "invalid_parameter").await;
    // Роль из корзины помечена, назначение остаётся.
    as_system(&db, "UPDATE crm.role SET is_deleted = true WHERE id = $1", &support).await;
    let (rows, _) = page(&format!("user=lee&role={support}")).await;
    assert_eq!((rows.len(), &rows[0]["role_deleted"]), (1, &json!(true)));
    // Пользователя из корзины в перечне нет.
    u.ok("root", "DELETE", &format!("records/app_user/{}", u.ids["lee"]), None).await;
    let (rows, _) = page(&format!("role={support}")).await;
    assert_eq!(sorted(&rows), ["dana:Support"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn role_history_tells_who_gave_and_took_every_role(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "lee"]).await;
    let sales = u.create("root", "role", json!({ "name": "Sales" })).await;
    let support = u.create("root", "role", json!({ "name": "Support" })).await;
    let set_main = async |role: Value| {
        u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["dana"]), Some(json!({ "role_id": role }))).await;
    };
    add_role(&u, "dana", &sales).await;
    add_role(&u, "dana", &sales).await;
    remove_role(&u, "dana", &sales).await;
    bulk_roles(&u, "assign", &[("dana", "Support"), ("lee", "Support"), ("lee", "Support")]).await;
    // Дополнительная роль стала основной: ушла из одного перечня, пришла в другой.
    set_main(json!(support)).await;
    set_main(json!(support)).await;
    set_main(Value::Null).await;
    // Правка других полей событий не даёт.
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["dana"]), Some(json!({ "email": "d@example.com" }))).await;

    let mut dana = role_events(&u, "?user=dana").await;
    // Порядок событий одного сохранения не обещан.
    dana[1..4].sort();
    assert_eq!(
        dana,
        [
            "dana -Support* by root",
            "dana +Support* by root", "dana -Standard User* by root", "dana -Support by root",
            "dana +Support by root", "dana -Sales by root", "dana +Sales by root",
            "dana +Standard User* by System",
        ]
    );
    assert_eq!(role_events(&u, "?role=Support&user=lee").await, ["lee +Support by root"]);
    assert_eq!(role_events(&u, "?role=Sales").await, ["dana -Sales by root", "dana +Sales by root"]);

    // Страницы и отказы.
    let first = u.ok("root", "GET", "role-assignments/history?role=Sales&limit=1", None).await;
    let next = first["next"].as_i64().unwrap();
    let second = u.ok("root", "GET", &format!("role-assignments/history?role=Sales&limit=1&before={next}"), None).await;
    assert_eq!((&second["events"][0]["event"], &second["next"]), (&json!("assigned"), &Value::Null));
    assert_eq!(u.refused("root", "GET", "role-assignments/history?user=nobody", None, "invalid_reference").await, "user");
    // История переживает корзину: спросить о таких — по Id.
    u.ok("root", "DELETE", &format!("records/role/{sales}"), None).await;
    assert_eq!(role_events(&u, &format!("?role={sales}")).await.len(), 2);
}

/// Массовый запрос ждёт строку пользователя и роль, а два встречных не ловят взаимоблокировку.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn bulk_role_changes_take_turns(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root", "dana", "lee"]).await);
    let sales = u.create("root", "role", json!({ "name": "Sales" })).await;
    let dana = u.ids["dana"].clone();
    let send = |users: [&'static str; 2]| {
        let u = u.clone();
        tokio::spawn(async move { bulk_roles(&u, "assign", &[(users[0], "Sales"), (users[1], "Sales")]).await })
    };
    // Пока запрос ждёт, роль становится основной.
    let mut tx = lock_record(&db, &u, "root", "app_user", &dana).await;
    sqlx::query("UPDATE crm.app_user SET role_id = $1 WHERE id = $2").bind(&sales).bind(&dana).execute(&mut *tx).await.unwrap();
    let task = send(["lee", "dana"]);
    wait_for_lock(&db, &task).await;
    tx.commit().await.unwrap();
    assert_eq!(task.await.unwrap(), ["assigned", "unchanged"]);
    assert_eq!(assignment_rows(&db, &dana).await, 0);
    u.ok("root", "PATCH", &format!("records/app_user/{dana}"), Some(json!({ "role_id": null }))).await;
    remove_role(&u, "lee", &sales).await;

    // Пока запрос ждёт, роль уходит в корзину.
    let mut tx = lock_record(&db, &u, "root", "role", &sales).await;
    sqlx::query("SELECT crm.delete_record($1)").bind(&sales).execute(&mut *tx).await.unwrap();
    let task = send(["dana", "lee"]);
    wait_for_lock(&db, &task).await;
    tx.commit().await.unwrap();
    assert_eq!(task.await.unwrap(), ["invalid_reference:role"; 2]);
    assert_eq!(assignment_rows(&db, &sales).await, 0);

    // Встречный порядок людей: запрос, ждущий первого по Id, второго ещё не держит.
    let (first, second) = if u.ids["dana"] < u.ids["lee"] { ("dana", "lee") } else { ("lee", "dana") };
    let first_id = u.ids[first].clone();
    let mut tx = lock_record(&db, &u, "root", "app_user", &first_id).await;
    let task = send([second, first]);
    wait_for_lock(&db, &task).await;
    sqlx::query("SELECT 1 FROM crm.app_user WHERE id = $1 FOR NO KEY UPDATE NOWAIT")
        .bind(&u.ids[second])
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    task.await.unwrap();
}

/// Снятие роли сначала берёт роль и лишь потом строку назначения: окончательное удаление
/// роли держит её и ждёт назначений, обратный порядок дал бы взаимоблокировку.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn unassigning_waits_for_the_role_before_touching_the_assignment(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root", "dana"]).await);
    let sales = u.create("root", "role", json!({ "name": "Sales" })).await;
    let single = format!("users/{}/roles/{sales}", u.ids["dana"]);
    let bulk = json!({ "action": "unassign", "assignments": [{ "user": "dana", "role": sales }] });
    for (method, path, body) in [("DELETE", single, None), ("POST", "role-assignments".to_string(), Some(bulk))] {
        add_role(&u, "dana", &sales).await;
        let mut tx = lock_record(&db, &u, "root", "role", &sales).await;
        sqlx::query("SELECT 1 FROM crm.role WHERE id = $1 FOR UPDATE").bind(&sales).execute(&mut *tx).await.unwrap();
        let (sender, body) = (u.clone(), body.clone());
        let task = tokio::spawn(async move { sender.call("root", method, &path, body).await });
        wait_for_lock(&db, &task).await;
        sqlx::query("SELECT 1 FROM crm.user_role WHERE role_id = $1 FOR UPDATE NOWAIT")
            .bind(&sales)
            .execute(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("{method}: the assignment is already held: {e}"));
        tx.commit().await.unwrap();
        assert!(task.await.unwrap().0.is_success(), "{method}");
        assert_eq!(assignment_rows(&db, &sales).await, 0, "{method}");
    }
}

/// Взаимоблокировка, жертвой которой стала пачка (MC-24): `tx` держит lee и просит dana, а
/// пачка — наоборот. Ждать дольше `tx` заставляет его срок проверки, так что разрывает круг
/// база за счёт пачки.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_batch_survives_a_deadlock(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root", "dana", "lee", "kim"]).await);
    let ids = ["dana", "lee", "kim"].map(|who| u.ids[who].clone());
    let send = |path: &'static str, body: Value| {
        let u = u.clone();
        tokio::spawn(async move { u.call("root", "POST", &format!("records/app_user/{path}"), Some(body)).await.1 })
    };
    let rows = |email: &str| ids.iter().map(|id| json!({ "id": id, "email": email })).collect::<Vec<_>>();
    let emails = async || {
        let sql = "SELECT string_agg(split_part(email, '@', 1), ' ' ORDER BY array_position($1, id::text)) FROM crm.app_user WHERE id = ANY ($1)";
        sqlx::query_scalar::<_, String>(sql).bind(&ids[..]).fetch_one(&db).await.unwrap()
    };
    let patient = "SET LOCAL deadlock_timeout = '20s'";
    let take_dana = "SELECT 1 FROM crm.app_user WHERE id = $1 FOR NO KEY UPDATE";

    // Круг разорван, `tx` закончил — пачка сохраняется целиком. Импорт блокирует строки ещё
    // при разборе, каждую в своей точке сохранения: отказ — только строке, на которой он стоял.
    for (path, body, expected) in [
        ("batch", json!({ "records": rows("one@example.com") }), ["updated"; 3]),
        ("import", json!({ "mode": "upsert", "rows": rows("two@example.com") }), ["updated", "conflict", "updated"]),
    ] {
        let mut tx = lock_record(&db, &u, "root", "app_user", &ids[1]).await;
        sqlx::query(patient).execute(&mut *tx).await.unwrap();
        let task = send(path, body);
        wait_for_lock(&db, &task).await;
        sqlx::query(take_dana).bind(&ids[0]).execute(&mut *tx).await.unwrap();
        tx.commit().await.unwrap();
        assert_eq!(outcomes(&task.await.unwrap()), expected, "{path}");
    }
    assert_eq!(emails().await, "two one two");

    // Второй круг подряд — отказ всего запроса, в обоих режимах.
    for all_or_none in [false, true] {
        let mut tx = lock_record(&db, &u, "root", "app_user", &ids[1]).await;
        sqlx::query(patient).execute(&mut *tx).await.unwrap();
        let task = send("batch", json!({ "all_or_none": all_or_none, "records": rows("three@example.com") }));
        wait_for_lock(&db, &task).await;
        sqlx::query("SAVEPOINT free").execute(&mut *tx).await.unwrap();
        sqlx::query(take_dana).bind(&ids[0]).execute(&mut *tx).await.unwrap();
        sqlx::query("ROLLBACK TO SAVEPOINT free").execute(&mut *tx).await.unwrap();
        // Пачка снова взяла dana и ждёт lee.
        let mut polls = 0;
        while sqlx::query("SELECT 1 FROM crm.app_user WHERE id = $1 FOR SHARE SKIP LOCKED")
            .bind(&ids[0])
            .fetch_optional(&db)
            .await
            .unwrap()
            .is_some()
        {
            polls += 1;
            assert!(polls < 1_000 && !task.is_finished(), "the batch did not take the first record again");
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        wait_for_lock(&db, &task).await;
        sqlx::query(take_dana).bind(&ids[0]).execute(&mut *tx).await.unwrap();
        tx.commit().await.unwrap();
        assert_eq!(error_code(&task.await.unwrap()), "conflict", "{all_or_none}");
    }
    assert_eq!(emails().await, "two one two");
}

/// Исходы записей пачки или импорта: действие либо код ошибки.
fn outcomes(answer: &Value) -> Vec<String> {
    let results = answer["results"].as_array().unwrap_or_else(|| panic!("{answer}"));
    results.iter().map(|r| r["action"].as_str().or(r["error"]["code"].as_str()).unwrap().to_string()).collect()
}

/// Встречные пачки с одними записями в обратном порядке сохраняются обе и целиком (MC-24).
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn opposite_batches_take_turns(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root"]).await);
    let new: Vec<Value> = (0..60).map(|n| json!({ "name": format!("A{n}") })).collect();
    let made = u.ok("root", "POST", "records/account/batch", Some(json!({ "records": new }))).await;
    let ids: Vec<Value> = made["results"].as_array().unwrap().iter().map(|r| r["id"].clone()).collect();
    for round in 0..3 {
        let send = |ids: Vec<Value>| {
            let records: Vec<Value> = ids.iter().map(|id| json!({ "id": id, "phone": format!("{round}") })).collect();
            let u = u.clone();
            tokio::spawn(async move { u.ok("root", "POST", "records/account/batch", Some(json!({ "records": records }))).await })
        };
        let (there, back) = (send(ids.clone()), send(ids.iter().rev().cloned().collect()));
        for task in [there, back] {
            assert_eq!(outcomes(&task.await.unwrap()), ["updated"; 60], "round {round}");
        }
    }
}

/// Удаление строк навстречу запросу, который держит их главную: вторая взаимоблокировка подряд — отказ
/// всей пачки, а не ожидание на каждой записи.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_deletion_gives_up_after_the_second_deadlock(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root"]).await);
    let (bill, lines) = bill_with_lines(&u, &["x", "y", "z"]).await;
    let mut tx = lock_record(&db, &u, "root", "bill", &bill).await;
    sqlx::query("SET LOCAL deadlock_timeout = '20s'").execute(&mut *tx).await.unwrap();
    let task = {
        let (u, ids) = (u.clone(), lines.clone());
        tokio::spawn(async move { u.call("root", "POST", "records/bill_line/batch-delete", Some(json!({ "ids": ids }))).await.1 })
    };
    wait_for_lock(&db, &task).await;
    // Строки освобождает только отказ всей пачки: их она держит с первого этапа.
    sqlx::query("SELECT 1 FROM crm.bill_line FOR NO KEY UPDATE").execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    assert_eq!(error_code(&task.await.unwrap()), "conflict");
    assert_eq!(u.listed("root", "bill_line").await.len(), 3);
}

/// Встречные удаления и правка одних записей идут по очереди: запись удаляет ровно одна пачка.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn opposite_deletions_take_turns(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root"]).await);
    for round in 0..3 {
        let new: Vec<Value> = (0..60).map(|n| json!({ "name": format!("A{n}") })).collect();
        let made = u.ok("root", "POST", "records/account/batch", Some(json!({ "records": new }))).await;
        let ids: Vec<Value> = made["results"].as_array().unwrap().iter().map(|r| r["id"].clone()).collect();
        let send = |path: &'static str, body: Value| {
            let u = u.clone();
            tokio::spawn(async move { outcomes(&u.ok("root", "POST", path, Some(body)).await) })
        };
        let back: Vec<Value> = ids.iter().rev().cloned().collect();
        let edits: Vec<Value> = back.iter().map(|id| json!({ "id": id, "phone": "1" })).collect();
        let edit = send("records/account/batch", json!({ "records": edits }));
        let first = send("records/account/batch-delete", json!({ "ids": ids }));
        let second = send("records/account/batch-delete", json!({ "ids": back }));
        let (edit, first, second) = (edit.await.unwrap(), first.await.unwrap(), second.await.unwrap());
        let mut both = [first, second];
        both.sort();
        assert_eq!(both, [vec!["deleted"; 60], vec!["not_found"; 60]], "round {round}");
        assert!(edit == ["updated"; 60] || edit == ["not_found"; 60], "round {round}: {edit:?}");
    }
}

/// Ошибка, которую дала база на одной записи, остальным не мешает; истёкшее время запроса
/// останавливает пачку на первой занятой записи (MC-24).
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn database_errors_while_a_batch_is_checked(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let mut ids = Vec::new();
    for name in ["A", "B", "C"] {
        ids.push(u.create("root", "account", json!({ "name": name })).await);
    }
    let records = json!([
        { "id": ids[0], "phone": "1" }, { "id": ids[1], "parent_id": "\u{0}" }, { "id": "\u{0}", "phone": "1" }, { "id": ids[2], "phone": "1" },
    ]);
    let answer = u.ok("root", "POST", "records/account/batch", Some(json!({ "records": records }))).await;
    assert_eq!(outcomes(&answer), ["updated", "invalid_value", "invalid_value", "updated"]);

    let hurried = sqlx::postgres::PgPoolOptions::new()
        .connect_with((*db.connect_options()).clone().options([("statement_timeout", "500ms")]))
        .await
        .unwrap();
    let app = anonymous_app(&hurried);
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crm.account FOR NO KEY UPDATE").execute(&mut *tx).await.unwrap();
    let records: Vec<Value> = ids.iter().map(|id| json!({ "id": id, "phone": "2" })).collect();
    let (_, _, answer) =
        call_with(&app, "POST", "/api/records/account/batch", Some(json!({ "records": records })), &[("cookie", &u.cookies["root"])]).await;
    assert_eq!(outcomes(&answer), ["trigger_limit"; 3]);
    tx.rollback().await.unwrap();
    hurried.close().await;
}

/// Пользователь, который записи только читает, пачкой их не держит и чужих блокировок не ждёт.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_batch_of_a_reader_waits_for_nobody(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    u.share("account", "read").await;
    u.give_role("dana", "Reader", json!({ "account": rights(&["read"]) })).await;
    let mut records = Vec::new();
    for name in ["A", "B"] {
        records.push(json!({ "id": u.create("root", "account", json!({ "name": name })).await, "phone": "1" }));
    }
    assert_eq!(u.listed("dana", "account").await.len(), 2, "the reader sees the records");
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crm.account FOR NO KEY UPDATE").execute(&mut *tx).await.unwrap();
    let request = u.ok("dana", "POST", "records/account/batch", Some(json!({ "records": records })));
    let answer = tokio::time::timeout(std::time::Duration::from_secs(20), request).await.expect("the batch waits");
    assert_eq!(outcomes(&answer), ["forbidden"; 2]);
    tx.rollback().await.unwrap();
}

// ---------------------------------------------------------------------------
// Группы пользователей (MC-23, docs/user-groups.md).
// ---------------------------------------------------------------------------

/// Группа с участниками: Id пользователей, ролей и групп.
async fn group_with(u: &Users, name: &str, members: &[&str]) -> String {
    let group = u.create("root", "user_group", json!({ "name": name })).await;
    for member in members {
        add_member(u, &group, member).await;
    }
    group
}

async fn add_member(u: &Users, group: &str, member: &str) -> Value {
    u.ok("root", "PUT", &format!("groups/{group}/members/{member}"), None).await
}

async fn remove_member(u: &Users, group: &str, member: &str) {
    u.ok("root", "DELETE", &format!("groups/{group}/members/{member}"), None).await;
}

/// Участники в порядке ответа: `имя`, `role имя`, `group имя`; ` (bin)` — в корзине.
fn members(answer: &Value) -> Vec<String> {
    answer["members"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| {
            let name = match (m["user_name"].as_str(), m["role_name"].as_str(), m["member_group_name"].as_str()) {
                (Some(user), None, None) => user.to_string(),
                (None, Some(role), None) => format!("role {role}"),
                (None, None, Some(group)) => format!("group {group}"),
                _ => panic!("exactly one member: {m}"),
            };
            if m["deleted"] == true { format!("{name} (bin)") } else { name }
        })
        .collect()
}

async fn members_of(u: &Users, group: &str) -> Vec<String> {
    members(&u.ok("root", "GET", &format!("groups/{group}/members"), None).await)
}

/// Логины тех, кто в группе на деле, по алфавиту.
async fn group_users(u: &Users, group: &str) -> Vec<String> {
    let answer = u.ok("root", "GET", &format!("group-members/users?group={group}"), None).await;
    let mut names: Vec<String> =
        answer["users"].as_array().unwrap().iter().map(|r| r["username"].as_str().unwrap().to_string()).collect();
    names.sort();
    names
}

/// Массовое изменение состава от root; строка — группа, вид участника и участник. Исход —
/// `result` либо код ошибки с полем.
async fn bulk_members(u: &Users, action: &str, rows: &[(&str, &str, &str)]) -> Vec<String> {
    let rows: Vec<Value> = rows.iter().map(|(group, kind, member)| json!({ "group": group, *kind: member })).collect();
    let answer = u.ok("root", "POST", "group-members", Some(json!({ "action": action, "members": rows }))).await;
    answer["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| match r["result"].as_str() {
            Some(result) => result.to_string(),
            None => format!("{}:{}", r["error"]["code"].as_str().unwrap(), r["error"]["field"].as_str().unwrap_or("-")),
        })
        .collect()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn group_shares_open_records_to_members_and_their_managers(db: PgPool) {
    let u = Users::new(&db, &["root", "boss", "dana", "ann", "main", "extra", "deep", "other"]).await;
    assert_eq!(set_manager(&u, "deep", Some("boss")).await.0, StatusCode::OK);
    u.share("account", "private").await;
    // ann — сама; main и extra — по роли, основной и дополнительной; deep — через вложенную
    // группу вложенной группы; boss — руководитель deep.
    let sales = u.give_role("main", "Sales", json!({ "account": full() })).await;
    add_role(&u, "extra", &sales).await;
    let inner = group_with(&u, "Inner", &[&u.ids["deep"]]).await;
    let middle = group_with(&u, "Middle", &[&inner]).await;
    let team = group_with(&u, "Team", &[&u.ids["ann"], &sales, &middle]).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let path = format!("records/account/{acme}");
    let reached = ["ann", "main", "extra", "deep", "boss"];

    // Группы видят все: владелец выбирает получателя сам.
    assert_eq!(u.listed("dana", "user_group").await.len(), 3);
    let share = share_with_role(&u, "dana", "account", &acme, &team, "read").await;
    assert_eq!(
        share,
        json!({ "user_id": null, "user_name": null, "role_id": null, "role_name": null, "group_id": team,
                "group_name": "Team", "deleted": false, "access": "read", "created_by_id": u.ids["dana"],
                "created_by_name": "dana", "created_date": share["created_date"] })
    );
    for who in reached {
        assert_eq!(u.listed(who, "account").await, ["Acme"], "{who}");
        assert_eq!(access_of(&u, who, &path).await, access(true, false), "{who}");
        u.refused(who, "PATCH", &path, Some(json!({ "phone": "1" })), "forbidden").await;
    }
    u.refused("other", "GET", &path, None, "not_found").await;

    // Правка даёт правку, но не удаление и не смену владельца.
    share_with_role(&u, "dana", "account", &acme, &team, "edit").await;
    assert_eq!(shares_of(&u, "dana", "account", &acme).await, ["group Team:edit"]);
    for who in reached {
        assert_eq!(access_of(&u, who, &path).await, access(true, true), "{who}");
        u.ok(who, "PATCH", &path, Some(json!({ "phone": who }))).await;
        u.refused(who, "DELETE", &path, None, "forbidden").await;
        assert_eq!(u.refused(who, "PATCH", &path, Some(json!({ "owner_id": u.ids[who] })), "forbidden").await, "owner_id");
    }

    // Доступ складывается с остальными строками: действует самый широкий.
    share_with_role(&u, "dana", "account", &acme, &team, "read").await;
    share_record(&u, "dana", "account", &acme, "ann", "edit").await;
    assert_eq!(access_of(&u, "ann", &path).await, access(true, true));
    assert_eq!(access_of(&u, "deep", &path).await, access(true, false));

    // Ушёл из группы, лишился роли, внутреннюю группу вынули — доступа нет со следующего запроса.
    remove_member(&u, &middle, &inner).await;
    remove_role(&u, "extra", &sales).await;
    for who in ["deep", "boss", "extra"] {
        u.refused(who, "GET", &path, None, "not_found").await;
    }
    u.ok("main", "GET", &path, None).await;
    remove_member(&u, &team, &sales).await;
    u.refused("main", "GET", &path, None, "not_found").await;
    // Сняли доступ группы — осталось открытое самому пользователю.
    u.ok("dana", "DELETE", &format!("{path}/shares/{team}"), None).await;
    u.refused("dana", "DELETE", &format!("{path}/shares/{team}"), None, "not_found").await;
    assert_eq!(u.listed("ann", "account").await, ["Acme"]);
}

/// Дочерние записи следуют за главной, открытой группе.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_master_shared_with_a_group_opens_its_details(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "ann", "other"]).await;
    u.share("opportunity", "private").await;
    let team = group_with(&u, "Team", &[&u.ids["ann"]]).await;
    let deal = u.create("dana", "opportunity", json!({ "name": "Deal", "stage": "Prospecting", "close_date": "2026-12-31" })).await;
    let product = u.create("root", "product", json!({ "name": "Bolt" })).await;
    let book = u.create("root", "pricebook", json!({ "name": "Retail" })).await;
    let entry = json!({ "pricebook_id": book, "product_id": product, "unit_price": 10 });
    let entry = u.create("root", "pricebook_entry", entry).await;
    let line = json!({ "opportunity_id": deal, "pricebook_entry_id": entry, "quantity": 1 });
    let line = u.create("dana", "opportunity_product", line).await;
    let path = format!("records/opportunity_product/{line}");
    share_with_role(&u, "dana", "opportunity", &deal, &team, "read").await;
    u.ok("ann", "GET", &path, None).await;
    assert_eq!(u.listed("ann", "opportunity_product").await.len(), 1);
    u.refused("ann", "PATCH", &path, Some(json!({ "quantity": 2 })), "forbidden").await;
    share_with_role(&u, "dana", "opportunity", &deal, &team, "edit").await;
    u.ok("ann", "PATCH", &path, Some(json!({ "quantity": 2 }))).await;
    u.refused("other", "GET", &path, None, "not_found").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_group_in_the_recycle_bin_gives_nothing(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "ann", "deep", "rob"]).await;
    u.share("account", "private").await;
    let sales = role_with(&u, "Sales", json!({})).await;
    let inner = group_with(&u, "Inner", &[&u.ids["deep"]]).await;
    let team = group_with(&u, "Team", &[&u.ids["ann"], &inner, &sales]).await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let path = format!("records/account/{acme}");
    share_with_role(&u, "dana", "account", &acme, &team, "read").await;
    let seen = async |who: &str| !u.listed(who, "account").await.is_empty();
    let bin = async |id: &str, back: bool| {
        let object = if id == sales { "role" } else { "user_group" };
        if back {
            u.ok("root", "POST", &format!("records/{object}/{id}/undelete"), None).await;
        } else {
            u.ok("root", "DELETE", &format!("records/{object}/{id}"), None).await;
        }
    };

    // Вложенная группа в корзине рвёт цепочку; остальные участники при своём.
    bin(&inner, false).await;
    assert_eq!((seen("ann").await, seen("deep").await), (true, false));
    assert_eq!(members_of(&u, &team).await, ["ann", "group Inner (bin)", "role Sales"]);
    assert_eq!(group_users(&u, &team).await, ["ann"]);
    bin(&inner, true).await;
    assert_eq!(group_users(&u, &team).await, ["ann", "deep"]);

    // Роль из корзины участников не даёт.
    bin(&sales, false).await;
    sqlx::query("INSERT INTO crm.user_role (user_id, role_id) VALUES ($1, $2)")
        .bind(&u.ids["rob"])
        .bind(&sales)
        .execute(&db)
        .await
        .unwrap();
    assert!(!seen("rob").await);
    assert_eq!(group_users(&u, &team).await, ["ann", "deep"]);
    bin(&sales, true).await;
    assert!(seen("rob").await);
    assert_eq!(group_users(&u, &team).await, ["ann", "deep", "rob"]);

    // Сама группа: в перечне остаётся, уровень меняется, новой её не открыть; состав недоступен.
    let of_sales = format!("group-members?role={sales}");
    assert_eq!(members(&u.ok("root", "GET", &of_sales, None).await), ["role Sales"]);
    bin(&team, false).await;
    assert!(members(&u.ok("root", "GET", &of_sales, None).await).is_empty());
    assert_eq!((seen("ann").await, seen("deep").await), (false, false));
    let share = share_with_role(&u, "dana", "account", &acme, &team, "edit").await;
    assert_eq!((&share["group_name"], &share["deleted"]), (&json!("Team"), &json!(true)));
    let globex = u.create("dana", "account", json!({ "name": "Globex" })).await;
    let to_team = format!("records/account/{globex}/shares/{team}");
    assert_eq!(u.refused("dana", "PUT", &to_team, Some(json!({ "access": "read" })), "invalid_reference").await, "group_id");
    u.refused("root", "GET", &format!("groups/{team}/members"), None, "not_found").await;
    u.refused("root", "PUT", &format!("groups/{team}/members/{}", u.ids["dana"]), None, "not_found").await;
    assert_eq!(bulk_members(&u, "add", &[(&team, "user", "dana")]).await, ["invalid_reference:group"]);
    bin(&team, true).await;
    u.ok("deep", "PATCH", &path, Some(json!({ "phone": "1" }))).await;

    // Участник в корзине остаётся в составе, но в числе людей группы его нет; новым его не добавить.
    u.ok("root", "DELETE", &format!("records/app_user/{}", u.ids["ann"]), None).await;
    assert!(members_of(&u, &team).await.contains(&"ann (bin)".to_string()));
    assert_eq!(group_users(&u, &team).await, ["deep", "rob"]);
    assert_eq!(bulk_members(&u, "add", &[(&inner, "user", &u.ids["ann"])]).await, ["invalid_reference:user"]);

    // Удалённая насовсем группа уносит строки перечней и состава.
    bin(&team, false).await;
    u.ok("root", "DELETE", &format!("records/user_group/{team}?permanent=true"), None).await;
    assert_eq!(share_rows(&db, &acme).await, 0);
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.user_group_member").fetch_one(&db).await.unwrap();
    assert_eq!(left, 1, "only deep in Inner");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn group_members_are_managed_by_administrators(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "Bob", "alice"]).await;
    let group = group_with(&u, "Team", &[]).await;
    let role = role_with(&u, "Beta", json!({})).await;
    let inner = group_with(&u, "Aces", &[]).await;
    let path = format!("groups/{group}/members");

    let member = add_member(&u, &group, &u.ids["Bob"]).await;
    assert_eq!(
        member,
        json!({ "group_id": group, "group_name": "Team", "user_id": u.ids["Bob"], "user_name": "Bob", "username": "Bob",
                "role_id": null, "role_name": null, "member_group_id": null, "member_group_name": null, "deleted": false,
                "created_by_id": u.ids["root"], "created_by_name": "root", "created_date": member["created_date"] })
    );
    // Повтор ничего не меняет, в том числе автора и дату.
    assert_eq!(add_member(&u, &group, &u.ids["Bob"]).await, member);
    for id in [&u.ids["alice"], &role, &inner] {
        add_member(&u, &group, id).await;
    }
    // Все виды вперемешку, без учёта регистра; страницы ничего не теряют.
    let all = ["group Aces", "alice", "role Beta", "Bob"];
    let answer = u.ok("root", "GET", &path, None).await;
    assert_eq!((members(&answer), &answer["total"]), (all.map(String::from).to_vec(), &json!(4)));
    let mut paged = Vec::new();
    for offset in 0..5 {
        paged.extend(members(&u.ok("root", "GET", &format!("{path}?limit=1&offset={offset}"), None).await));
    }
    assert_eq!(paged, all);
    u.refused("root", "GET", &format!("{path}?limit=201"), None, "invalid_parameter").await;

    // Состав — только администратору, хотя сами группы видят все; менять их — тоже ему.
    let bob = format!("{path}/{}", u.ids["Bob"]);
    let nobody = format!("{path}/005000000000000000");
    for (method, path, body) in [
        ("GET", path.as_str(), None),
        ("PUT", &bob, None),
        ("DELETE", &bob, None),
        ("GET", "group-members", None),
        ("GET", "group-members/users?group=Team", None),
        ("POST", "group-members", Some(json!({ "action": "add", "members": [{ "group": "Team", "user": "dana" }] }))),
        ("GET", &format!("groups/{group}/shares"), None),
        ("POST", "records/user_group", Some(json!({ "name": "Mine" }))),
        ("PATCH", &format!("records/user_group/{group}"), Some(json!({ "name": "Mine" }))),
        ("DELETE", &format!("records/user_group/{group}"), None),
    ] {
        u.refused("dana", method, path, body, "forbidden").await;
    }
    assert_eq!(u.ok("dana", "GET", &format!("records/user_group/{group}"), None).await["name"], "Team");
    // Права ролей на группы не настраиваются.
    let rights = u.ok("root", "GET", &format!("roles/{role}/permissions"), None).await;
    assert!(rights["permissions"].get("user_group").is_none() && rights["permissions"].get("account").is_some());

    // Кого добавить нельзя.
    let system = u.ok("root", "GET", "me", None).await["system_user_id"].as_str().unwrap().to_string();
    assert_eq!(u.refused("root", "PUT", &format!("{path}/{system}"), None, "invalid_value").await, "user");
    assert_eq!(u.refused("root", "PUT", &nobody, None, "invalid_reference").await, "member");
    u.refused("root", "PUT", &format!("groups/nonsense/members/{}", u.ids["dana"]), None, "not_found").await;
    // Снять того, кого в группе нет, — нечего.
    u.ok("root", "DELETE", &bob, None).await;
    u.refused("root", "DELETE", &bob, None, "not_found").await;
    u.refused("root", "DELETE", &nobody, None, "not_found").await;
    assert_eq!(members_of(&u, &group).await, ["group Aces", "alice", "role Beta"]);
}

/// Группа не входит в саму себя: напрямую, через одну и через две другие, в том числе когда
/// звено лежит в корзине.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn groups_do_not_contain_themselves(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let c = group_with(&u, "C", &[]).await;
    let b = group_with(&u, "B", &[&c]).await;
    let a = group_with(&u, "A", &[&b]).await;
    // Две дороги к одной группе — не круг, и человек в ней один.
    add_member(&u, &a, &c).await;
    add_member(&u, &c, &u.ids["dana"]).await;
    assert_eq!(group_users(&u, &a).await, ["dana"]);
    for (group, member) in [(&a, &a), (&b, &a), (&c, &a), (&c, &b)] {
        let path = format!("groups/{group}/members/{member}");
        assert_eq!(u.refused("root", "PUT", &path, None, "group_cycle").await, "member_group");
    }
    u.ok("root", "DELETE", &format!("records/user_group/{b}"), None).await;
    remove_member(&u, &a, &c).await;
    // Звено из корзины состав не показывает — его называет сам отказ.
    let (_, answer) = u.call("root", "PUT", &format!("groups/{c}/members/{a}"), None).await;
    assert_eq!(answer["error"]["code"], "group_cycle", "{answer}");
    let expected = "a group cannot contain itself, directly or through other groups (in the recycle bin: \"B\")";
    assert_eq!(answer["error"]["message"], expected);
    // Отказ одной строки массового запроса остальных не отменяет.
    let rows = [("C", "user", "root"), ("C", "member_group", a.as_str()), ("A", "member_group", "C"), ("C", "role", "Standard User")];
    assert_eq!(bulk_members(&u, "add", &rows).await, ["added", "group_cycle:member_group", "added", "added"]);
    assert_eq!(members_of(&u, &c).await, ["dana", "root", "role Standard User"]);
}

/// Встречные вложения идут по очереди: второе видит первое и получает отказ, а не круг.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn opposite_nestings_take_turns(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root"]).await);
    let a = group_with(&u, "A", &[]).await;
    let b = group_with(&u, "B", &[]).await;
    let mut tx = db.begin().await.unwrap();
    sqlx::query("INSERT INTO crm.user_group_member (group_id, member_group_id) VALUES ($1, $2)")
        .bind(&a)
        .bind(&b)
        .execute(&mut *tx)
        .await
        .unwrap();
    let task = {
        let (u, path) = (u.clone(), format!("groups/{b}/members/{a}"));
        tokio::spawn(async move { u.call("root", "PUT", &path, None).await })
    };
    wait_for_lock(&db, &task).await;
    // Ждущий запрос строк групп ещё не держит: иначе он и вложение стояли бы друг за другом.
    sqlx::query("SELECT 1 FROM crm.user_group FOR UPDATE NOWAIT").execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    let (_, answer) = task.await.unwrap();
    assert_eq!(answer["error"]["code"], "group_cycle", "{answer}");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn group_members_change_in_bulk(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "lee"]).await;
    let team = group_with(&u, "Team", &[]).await;
    let sales = role_with(&u, "Sales", json!({})).await;
    let inner = group_with(&u, "Inner", &[]).await;
    for name in ["Twin", "twin"] {
        group_with(&u, name, &[]).await;
    }

    // Логин, название без учёта регистра, Id; повтор внутри запроса и ошибки строк.
    let rows = [
        ("Team", "user", "dana"),
        (" team ", "user", u.ids["dana"].as_str()),
        ("Team", "role", "sales"),
        ("Team", "member_group", "Inner"),
        ("Nope", "user", "dana"),
        ("Team", "user", "nobody"),
        ("Team", "role", "Nope"),
        ("Team", "member_group", "Twin"),
        ("Twin", "user", "dana"),
        ("Team", "user", "lee"),
    ];
    let outcomes = bulk_members(&u, "add", &rows).await;
    assert_eq!(
        outcomes,
        [
            "added",
            "unchanged",
            "added",
            "added",
            "invalid_reference:group",
            "invalid_reference:user",
            "invalid_reference:role",
            "ambiguous_reference:member_group",
            "ambiguous_reference:group",
            "added"
        ]
    );
    assert_eq!(members_of(&u, &team).await, ["dana", "group Inner", "lee", "role Sales"]);
    let body = json!({ "action": "add", "members": [
        { "group": "Team" }, { "group": "Team", "user": "dana", "role": "Sales" }, { "group": "Inner", "user": "lee" }] });
    let answer = u.ok("root", "POST", "group-members", Some(body)).await;
    let codes: Vec<&Value> = answer["results"].as_array().unwrap().iter().map(|r| &r["error"]["code"]).collect();
    assert_eq!(codes, [&json!("invalid_value"), &json!("invalid_value"), &Value::Null]);
    assert_eq!(answer["results"][2], json!({ "group_id": inner, "member_id": u.ids["lee"], "result": "added" }));

    // Выгрузка: страницами и с отбором; порядок — по Id группы и участника.
    let export = async |query: &str| {
        let mut rows = Vec::new();
        let mut after = String::new();
        loop {
            let page = u.ok("root", "GET", &format!("group-members?limit=2{query}{after}"), None).await;
            rows.extend(page["members"].as_array().unwrap().iter().map(|m| {
                let member = [&m["user_name"], &m["role_name"], &m["member_group_name"]].into_iter().find_map(Value::as_str);
                format!("{}/{}", m["group_name"].as_str().unwrap(), member.unwrap())
            }));
            match page["next"].as_str() {
                Some(next) => after = format!("&after={next}"),
                None => return rows,
            }
        }
    };
    let mut ids = vec![(&u.ids["dana"], "Team/dana"), (&u.ids["lee"], "Team/lee"), (&sales, "Team/Sales"), (&inner, "Team/Inner")];
    ids.sort();
    let mut all: Vec<&str> = ids.into_iter().map(|(_, row)| row).collect();
    all.push("Inner/lee");
    assert!(team < inner);
    assert_eq!(export("").await, all);
    assert_eq!(export("&user=lee").await, ["Team/lee", "Inner/lee"]);
    assert_eq!(export("&role=Sales").await, ["Team/Sales"]);
    assert_eq!(export("&member_group=Inner").await, ["Team/Inner"]);
    assert_eq!(export("&group=Inner").await, ["Inner/lee"]);
    assert_eq!(u.refused("root", "GET", "group-members?group=Nope", None, "invalid_reference").await, "group");
    u.refused("root", "GET", "group-members?after=x", None, "invalid_parameter").await;

    // Кто в группе на деле: lee — и сам, и через Inner, — один раз; страницами.
    add_role(&u, "root", &sales).await;
    let first = u.ok("root", "GET", "group-members/users?group=team&limit=2", None).await;
    let next = first["next"].as_str().unwrap();
    let second = u.ok("root", "GET", &format!("group-members/users?group=team&limit=2&after={next}"), None).await;
    let mut seen: Vec<&str> = [&first, &second]
        .iter()
        .flat_map(|p| p["users"].as_array().unwrap())
        .map(|r| r["username"].as_str().unwrap())
        .collect();
    seen.sort();
    assert_eq!((seen, &second["next"]), (vec!["dana", "lee", "root"], &Value::Null));

    // Снятие: кого в группе нет — `unchanged`, опечатка — ошибка; из корзины снять можно.
    u.ok("root", "DELETE", &format!("records/user_group/{inner}"), None).await;
    let rows = [("Team", "member_group", inner.as_str()), ("Team", "user", "dana"), ("Team", "user", "dana"), ("Team", "user", "x")];
    assert_eq!(bulk_members(&u, "remove", &rows).await, ["removed", "removed", "unchanged", "invalid_reference:user"]);
    assert_eq!(members_of(&u, &team).await, ["lee", "role Sales"]);

    for size in [0, 201] {
        let rows = vec![json!({ "group": "Team", "user": "dana" }); size];
        u.refused("root", "POST", "group-members", Some(json!({ "action": "add", "members": rows })), "invalid_body").await;
    }
}

/// Группу или участника удаляют, пока запрос меняет состав: он дожидается и отвечает отказом
/// строки, а не ошибкой сервера.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn changing_members_waits_for_a_deletion(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root", "dana"]).await);
    for (object, purge, expected) in [
        ("user_group", false, "invalid_reference:group"),
        ("user_group", true, "invalid_reference:group"),
        ("role", false, "invalid_reference:role"),
        ("role", true, "invalid_reference:role"),
    ] {
        let team = group_with(&u, "Team", &[]).await;
        let role = role_with(&u, "Sales", json!({})).await;
        let gone = if object == "role" { &role } else { &team };
        let mut tx = lock_record(&db, &u, "root", object, gone).await;
        sqlx::query("SELECT crm.delete_record($1)").bind(gone).execute(&mut *tx).await.unwrap();
        if purge {
            sqlx::query("SELECT crm.purge_record($1)").bind(gone).execute(&mut *tx).await.unwrap();
        }
        let task = {
            let (u, team, role) = (u.clone(), team.clone(), role.clone());
            tokio::spawn(async move { bulk_members(&u, "add", &[(&team, "role", &role)]).await })
        };
        wait_for_lock(&db, &task).await;
        tx.commit().await.unwrap();
        assert_eq!(task.await.unwrap(), [expected], "{object} {purge}");
    }
}

/// Открыть запись группе, которую в это время удаляют, нельзя — как и роли.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn sharing_with_a_group_waits_for_its_deletion(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root", "dana"]).await);
    u.share("account", "private").await;
    let acme = u.create("dana", "account", json!({ "name": "Acme" })).await;
    let team = group_with(&u, "Team", &[]).await;
    let mut tx = lock_record(&db, &u, "root", "user_group", &team).await;
    sqlx::query("SELECT crm.delete_record($1)").bind(&team).execute(&mut *tx).await.unwrap();
    let task = {
        let (u, path) = (u.clone(), format!("records/account/{acme}/shares/{team}"));
        tokio::spawn(async move { u.call("dana", "PUT", &path, Some(json!({ "access": "read" }))).await })
    };
    wait_for_lock(&db, &task).await;
    tx.commit().await.unwrap();
    let (_, answer) = task.await.unwrap();
    assert_eq!((&answer["error"]["code"], &answer["error"]["field"]), (&json!("invalid_reference"), &json!("group_id")));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn overviews_show_what_groups_open(db: PgPool) {
    let u = Users::new(&db, &["root", "ann", "eve"]).await;
    u.share("account", "private").await;
    let inner = group_with(&u, "Inner", &[&u.ids["ann"]]).await;
    let outer = group_with(&u, "Outer", &[&inner]).await;
    let sales = role_with(&u, "Sales", json!({})).await;
    add_role(&u, "ann", &sales).await;
    let foreign = group_with(&u, "Foreign", &[&u.ids["eve"]]).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    let bolt = u.create("root", "account", json!({ "name": "Bolt" })).await;
    for (record, recipient, level) in
        [(&acme, &outer, "read"), (&acme, &inner, "edit"), (&acme, &sales, "read"), (&bolt, &outer, "edit"), (&bolt, &foreign, "read")]
    {
        share_with_role(&u, "root", "account", record, recipient, level).await;
        set_share_date(&db, record, recipient, "2026-02-01T00:00:00Z").await;
    }
    share_record(&u, "root", "account", &acme, "ann", "read").await;
    set_share_date(&db, &acme, &u.ids["ann"], "2026-02-01T00:00:00Z").await;

    // Пользователю — и через внешнюю группу; чужая группа не входит. Порядок равных дат — запись,
    // сначала открытое ему самому, затем по Id роли или группы.
    let answer = u.ok("root", "GET", &format!("users/{}/shares", u.ids["ann"]), None).await;
    let own = ["Acme:read", "Acme via Sales:read", "Acme via Inner:edit", "Acme via Outer:read", "Bolt via Outer:edit"];
    assert_eq!((user_overview(&answer), &answer["total"]), (own.map(String::from).to_vec(), &json!(5)), "{answer}");
    assert_eq!((&answer["shares"][2]["group_id"], &answer["shares"][2]["role_id"]), (&json!(inner), &Value::Null));

    // Группе — только её строки, открытое внешней не входит; в корзине отвечает.
    let path = |id: &str| format!("groups/{id}/shares");
    assert_eq!(user_overview(&u.ok("root", "GET", &path(&inner), None).await), ["Acme via Inner:edit"]);
    u.ok("root", "DELETE", &format!("records/user_group/{outer}"), None).await;
    let answer = u.ok("root", "GET", &path(&outer), None).await;
    assert_eq!(user_overview(&answer), ["Acme via Outer:read", "Bolt via Outer:edit"]);
    // Роль — не группа, и наоборот.
    u.refused("root", "GET", &path(&sales), None, "not_found").await;
    u.refused("root", "GET", &format!("roles/{inner}/shares"), None, "not_found").await;

    // Перечни объекта: группы вперемешку с остальными, по названию получателя.
    let answer = u.ok("root", "GET", "objects/account/shares", None).await;
    let all = ["Acme → ann:read", "Acme → group Inner:edit", "Acme → group Outer (bin):read", "Acme → role Sales:read",
               "Bolt → group Foreign:read", "Bolt → group Outer (bin):edit"];
    assert_eq!(object_overview(&answer), all, "{answer}");
}

// ---------------------------------------------------------------------------
// Мастер поля (MC-25, docs/field-wizard.md)
// ---------------------------------------------------------------------------

/// Права ролей на поле: «название:уровень» по порядку ответа; у роли, которая записей не меняет, — `*`.
fn role_levels(answer: &Value) -> Vec<String> {
    let line = |r: &Value| {
        let writes = if r["edit"] == true { "" } else { "*" };
        format!("{}{writes}:{}", r["name"].as_str().unwrap(), r["access"].as_str().unwrap())
    };
    answer["roles"].as_array().unwrap().iter().map(line).collect()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_field_is_created_with_everything_the_wizard_asks(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let writer = u.give_role("dana", "Writer", json!({ "account": full() })).await;
    let reader = role_with(&u, "reader", json!({ "account": { "read": true } })).await;
    role_with(&u, "Blind", json!({ "contact": { "read": true } })).await;
    let page = json!({ "template": "one_column", "regions": { "main": [
        { "type": "section", "label": "Main", "columns": 2, "visibility": null, "fields": [{ "field": "name", "visibility": null }] },
    ] } });
    u.ok("root", "PUT", "objects/account/layout", Some(json!({ "page": page }))).await;
    let placed = async |field: &str| {
        let layout = u.ok("root", "GET", "objects/account/layout", None).await;
        layout["layout"]["page"].to_string().contains(&format!("\"{field}\""))
    };

    // Роли, которым есть что открывать: читающие объект, не из корзины.
    let gone = role_with(&u, "Gone", json!({ "account": { "read": true } })).await;
    u.ok("root", "DELETE", &format!("records/role/{gone}"), None).await;
    let roles = u.ok("root", "GET", "objects/account/roles", None).await;
    let listed = role_levels(&roles);
    assert!(listed.contains(&"reader*:none".to_string()) && listed.contains(&"Writer:none".to_string()), "{listed:?}");
    assert!(!listed.iter().any(|r| r.starts_with("Blind") || r.starts_with("Gone")), "{listed:?}");

    let body = json!({
        "name": "tier", "type": "picklist", "label": "Tier", "track_history": true,
        "values": [{ "value": "Gold", "default": true }, { "value": "Silver" }],
        "access": { &writer: "edit", &reader: "read" },
    });
    let described = u.ok("root", "POST", "objects/account/fields", Some(body)).await;
    let tier = described["fields"].as_array().unwrap().iter().find(|f| f["name"] == "tier").unwrap();
    assert_eq!(tier["track_history"], true);
    let values: Vec<_> = tier["picklist_values"].as_array().unwrap().iter().map(|v| (&v["value"], &v["default"])).collect();
    assert_eq!(values, [(&json!("Gold"), &json!(true)), (&json!("Silver"), &json!(false))]);
    assert!(placed("tier").await);
    let access = u.ok("root", "GET", "objects/account/fields/tier/access", None).await;
    assert_eq!(access["open"], false);
    let levels = role_levels(&access);
    assert!(levels.contains(&"Writer:edit".to_string()) && levels.contains(&"reader*:read".to_string()), "{levels:?}");
    // Поле сразу работает у пользователя роли; не названная роль его не видит.
    let acme = u.create("dana", "account", json!({ "name": "Acme", "tier": "Silver" })).await;
    assert_eq!(u.ok("dana", "GET", &format!("records/account/{acme}"), None).await["tier"], "Silver");

    // Текст с поиском и ключом, мимо формы и без прав.
    let body = json!({ "name": "code", "type": "text", "label": "Code", "searchable": true, "external_id": true, "on_form": false });
    let described = u.ok("root", "POST", "objects/account/fields", Some(body)).await;
    let code = described["fields"].as_array().unwrap().iter().find(|f| f["name"] == "code").unwrap();
    assert_eq!((&code["searchable"], &code["external_id"]), (&json!(true), &json!(true)));
    assert!(!placed("code").await && placed("tier").await);
    let levels = role_levels(&u.ok("root", "GET", "objects/account/fields/code/access", None).await);
    assert!(levels.iter().all(|l| l.ends_with(":none")), "{levels:?}");
}

/// Отказ на любом шаге не оставляет ни поля, ни его прав.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_refused_field_leaves_nothing(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let role = u.give_role("dana", "Writer", json!({ "account": full() })).await;
    let before = field_names(&u.ok("root", "GET", "objects/account", None).await);
    for (extra, code, field) in [
        (json!({ "type": "date", "external_id": true }), "not_external_id", "external_id"),
        (json!({ "type": "date", "searchable": true }), "not_searchable", "searchable"),
        (json!({ "type": "date", "values": [{ "value": "a" }] }), "not_a_picklist", "extra"),
        (json!({ "type": "picklist", "values": [{ "value": "a" }, { "value": "a" }] }), "duplicate_value", ""),
        (json!({ "type": "date", "access": { "00e00000000000xAAA": "read" } }), "invalid_reference", "access"),
        // Обязательное поле открыто всегда: прав у него нет.
        (json!({ "type": "date", "required": true, "access": { &role: "read" } }), "validation_failed", "extra"),
    ] {
        let mut body = json!({ "name": "extra", "label": "Extra" });
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        let (status, answer) = u.call("root", "POST", "objects/account/fields", Some(body)).await;
        assert_eq!((status, &answer["error"]["code"]), (StatusCode::BAD_REQUEST, &json!(code)), "{extra}: {answer}");
        assert_eq!(answer["error"]["field"].as_str().unwrap_or(""), field, "{extra}: {answer}");
        assert_eq!(field_names(&u.ok("root", "GET", "objects/account", None).await), before, "{extra}");
    }
    u.create("root", "account", json!({ "name": "Acme" })).await;
    let body = json!({ "name": "extra", "label": "Extra", "type": "date", "required": true });
    let (_, answer) = u.call("root", "POST", "objects/account/fields", Some(body)).await;
    assert_eq!(answer["error"]["code"], "required_field", "{answer}");
    assert_eq!(answer["error"]["message"], "a required field cannot be added while account has records");
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_access_of_roles_is_changed_from_the_field(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let writer = u.give_role("dana", "Writer", json!({ "account": full() })).await;
    let other = role_with(&u, "Other", json!({ "account": full() })).await;
    let path = "objects/account/fields/industry/access";
    let of = async |role: &str| {
        let answer = u.ok("root", "GET", path, None).await;
        let row = answer["roles"].as_array().unwrap().iter().find(|r| r["id"] == role).cloned().unwrap();
        row["access"].as_str().unwrap().to_string()
    };
    assert_eq!((of(&writer).await, of(&other).await), ("edit".into(), "edit".into()));

    // Меняются только названные роли; то же видно на карточке роли.
    let answer = u.ok("root", "PUT", path, Some(json!({ "roles": { &writer: "none" } }))).await;
    assert!(role_levels(&answer).contains(&"Writer:none".to_string()), "{answer}");
    assert_eq!((of(&writer).await, of(&other).await), ("none".into(), "edit".into()));
    assert_eq!(field_level(&u, &writer, "account", "industry").await["access"], "none");
    let described = u.ok("dana", "GET", "objects/account", None).await;
    assert!(!field_names(&described).contains(&"industry".to_string()));

    // Всегда открытое поле и неизвестное.
    assert_eq!(u.ok("root", "GET", "objects/account/fields/name/access", None).await["open"], true);
    let to = |level: &str| Some(json!({ "roles": { &writer: level } }));
    assert_eq!(u.refused("root", "PUT", "objects/account/fields/name/access", to("read"), "validation_failed").await, "name");
    assert_eq!(u.refused("root", "PUT", "objects/account/fields/nope/access", to("read"), "unknown_field").await, "nope");
    u.refused("root", "GET", "objects/account/fields/nope/access", None, "not_found").await;

    for (method, path, body) in
        [("GET", path, None), ("PUT", path, to("edit")), ("GET", "objects/account/roles", None)]
    {
        u.refused("dana", method, path, body, "forbidden").await;
    }
    assert_eq!(of(&writer).await, "none");
}

/// Поле, которое ждёт таблицу объекта (в неё пишут), ролей не держит: иначе выдача доступа к записи
/// этой роли — взаимоблокировка, а назначение роли ждало бы конца чужого импорта.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_field_waiting_for_the_table_does_not_hold_the_roles(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let role = role_with(&u, "Reader", json!({ "account": { "read": true } })).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    let mut tx = lock_record(&db, &u, "root", "account", &acme).await;
    let body = json!({ "name": "due", "type": "date", "label": "Due", "access": { &role: "read" } });
    let u = std::sync::Arc::new(u);
    let task = {
        let u = u.clone();
        tokio::spawn(async move { u.call("root", "POST", "objects/account/fields", Some(body)).await })
    };
    wait_for_lock(&db, &task).await;
    // Так роль блокирует выдача доступа, уже держащая запись.
    sqlx::query("SELECT 1 FROM crm.role WHERE id = $1 FOR SHARE NOWAIT").bind(&role).execute(&mut *tx).await.unwrap();
    tx.commit().await.unwrap();
    let (status, answer) = task.await.unwrap();
    assert_eq!(status, StatusCode::CREATED, "{answer}");
    let access = u.ok("root", "GET", "objects/account/fields/due/access", None).await;
    assert!(role_levels(&access).contains(&"Reader*:read".to_string()), "{access}");
}

/// Роль только с правом создавать, вычисляемое поле и роль из корзины.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn field_access_of_unusual_roles_and_fields(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let creator = role_with(&u, "Creator", json!({ "account": { "read": true, "create": true } })).await;
    let gone = role_with(&u, "Gone", json!({ "account": { "read": true } })).await;
    u.ok("root", "DELETE", &format!("records/role/{gone}"), None).await;
    let rollup = json!({ "name": "contacts", "type": "rollup", "label": "Contacts", "access": { &creator: "edit" },
                         "rollup": { "object": "contact", "relationship": "account_id", "function": "count" } });
    u.ok("root", "POST", "objects/account/fields", Some(rollup)).await;
    let access = u.ok("root", "GET", "objects/account/fields/contacts/access", None).await;
    assert!(role_levels(&access).contains(&"Creator:read".to_string()), "{access}");
    let body = Some(json!({ "roles": { &gone: "read" } }));
    let field = u.refused("root", "PUT", "objects/account/fields/industry/access", body, "invalid_reference").await;
    assert_eq!(field, "access");
}

// ---------------------------------------------------------------------------
// Поля-формулы (MC-26, docs/formula-fields.md)
// ---------------------------------------------------------------------------

async fn add_formula(u: &Users, object: &str, name: &str, result: &str, expression: &str) {
    let body = json!({ "name": name, "type": "formula", "label": name, "formula": { "expression": expression, "result": result } });
    u.ok("root", "POST", &format!("objects/{object}/fields"), Some(body)).await;
}

async fn formula_refused(u: &Users, object: &str, result: &str, expression: &str) -> String {
    let body = json!({ "name": "bad", "type": "formula", "label": "Bad", "formula": { "expression": expression, "result": result } });
    let (status, answer) = u.call("root", "POST", &format!("objects/{object}/fields"), Some(body)).await;
    assert_eq!((status, &answer["error"]["code"]), (StatusCode::BAD_REQUEST, &json!("invalid_formula")), "{expression}: {answer}");
    assert_eq!(answer["error"]["field"], "formula");
    answer["error"]["message"].as_str().unwrap().to_string()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn formulas_calculate(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    let badges = json!({ "name": "badges", "type": "multipicklist", "label": "Badges",
                         "values": [{ "value": "gold", "label": "Gold" }, { "value": "old", "label": "Old" }] });
    u.ok("root", "POST", "objects/account/fields", Some(badges)).await;
    let acme = u
        .create("root", "account", json!({ "name": "Acme", "industry": "Banking", "annual_revenue": 500, "badges": ["gold"] }))
        .await;
    let full = u
        .create("root", "gizmo", json!({ "name": "Full", "qty": 7, "price": 2.5, "active": true, "made": "2024-02-29",
            "seen": "2024-02-29T22:30:00Z", "kind": "a", "tags": ["a", "b"], "account_id": acme, "code": "Ab-12" }))
        .await;
    // Всё пусто; умолчание tags снято.
    let blank = u.create("root", "gizmo", json!({ "name": "Blank", "tags": null })).await;
    let null = Value::Null;
    let cases: Vec<(&str, &str, Value, Value)> = vec![
        ("decimal", "qty * price + 1", json!(18.5), null.clone()),
        ("decimal", "qty / 0", null.clone(), null.clone()),
        ("decimal", "10 / 4 - -1", json!(3.5), json!(3.5)),
        ("decimal", "MOD(qty, 4) + ROUND(2.345, 2) + FLOOR(1.9) + CEILING(1.1) + ABS(-1)", json!(9.35), null.clone()),
        ("text", "FLOOR(-2.5) & CEILING(-2.5) & MFLOOR(-2.5) & MCEILING(-2.5) & CEILING(2)", json!("-2-3-3-22"), json!("-2-3-3-22")),
        ("decimal", "ROUND(5.5, qty - 7)", json!(6), null.clone()),
        ("decimal", "FIND(\"b\", \"abcb\") * 10 + FIND(\"b\", \"abcb\", 3)", json!(24), json!(24)),
        ("text", "CASE(made, NULL, \"none\", DATE(2024, 2, 29), \"leap\", \"some\")", json!("leap"), json!("none")),
        ("text", "CASE(qty, NULL, \"none\", 7.0, \"seven\", \"some\")", json!("seven"), json!("none")),
        ("text", "CASE(active, TRUE, \"yes\", \"no\")", json!("yes"), json!("no")),
        ("checkbox", "INCLUDES(account_id.badges, \"gold\") && NOT(ISBLANK(account_id.badges))", json!(true), json!(false)),
        ("decimal", "SQRT(9) + BLANKVALUE(SQRT(-1), 0)", json!(3), json!(3)),
        ("decimal", "MAX(qty, price, 3) - MIN(qty, price)", json!(4.5), null.clone()),
        ("decimal", "ROUND(12345, -2)", json!(12300), json!(12300)),
        ("decimal", "BLANKVALUE(qty, 0)", json!(7), json!(0)),
        ("decimal", "VALUE(MID(code, 4, 2)) + 1", json!(13), null.clone()),
        ("decimal", "VALUE(\"1e5\")", null.clone(), null.clone()),
        ("decimal", "LEN(code) * 10 + FIND(\"-\", code)", json!(53), json!(0)),
        ("checkbox", "ISNUMBER(\" 12.5 \") && NOT(ISNUMBER(code))", json!(true), json!(true)),
        ("text", "IF(qty > 5, \"Big\", \"Small\")", json!("Big"), json!("Small")),
        ("text", "IF(active, name & \" \" & qty & \"/\" & price, NULL)", json!("Full 7/2.5"), null.clone()),
        ("text", "CASE(kind, \"a\", \"Alpha\", \"b\", \"Beta\", \"None\")", json!("Alpha"), json!("None")),
        ("decimal", "CASE(qty, 7, 1, 8, 2, 0)", json!(1), json!(0)),
        ("text", "UPPER(LEFT(code, 2)) + LOWER(RIGHT(code, 4)) & TRIM(\"  x \")", json!("ABb-12x"), json!("x")),
        ("text", "LPAD(TEXT(qty), 3, \"0\") & RPAD(\"a\", 3) & \"|\"", json!("007a  |"), json!("a  |")),
        ("text", "SUBSTITUTE(code, \"-\", \"\")", json!("Ab12"), null.clone()),
        ("text", "LEFT(code, -1)", null.clone(), null.clone()),
        ("text", "TEXT(made) & \" \" & TEXT(seen)", json!("2024-02-29 2024-02-29 22:30:00Z"), json!(" ")),
        ("checkbox", "CONTAINS(code, \"b-\") && BEGINS(code, \"Ab\")", json!(true), json!(false)),
        ("checkbox", "ISPICKVAL(kind, \"a\") && INCLUDES(tags, \"b\")", json!(true), json!(false)),
        ("checkbox", "ISBLANK(code) && ISBLANK(qty) && ISBLANK(tags) && code = \"\" && qty = NULL", json!(false), json!(true)),
        ("checkbox", "qty <= 7 || qty > 7", json!(true), json!(false)),
        ("checkbox", "qty <> 7", json!(false), json!(true)),
        ("checkbox", "OR(active = FALSE, AND(made = DATE(2024, 2, 29), seen >= seen))", json!(true), json!(true)),
        ("date", "made + 1", json!("2024-03-01"), null.clone()),
        ("date", "ADDMONTHS(made, 12)", json!("2025-02-28"), null.clone()),
        ("date", "ADDMONTHS(DATE(2024, 4, 30), -2)", json!("2024-02-29"), json!("2024-02-29")),
        ("date", "ADDMONTHS(DATE(2024, 4, 30), 1)", json!("2024-05-31"), json!("2024-05-31")),
        ("date", "DATE(2023, 2, 29)", null.clone(), null.clone()),
        ("date", "made + 99999999999999", null.clone(), null.clone()),
        ("date", "DATEVALUE(\"2024-05-06\")", json!("2024-05-06"), json!("2024-05-06")),
        ("date", "DATEVALUE(\"yesterday\")", null.clone(), null.clone()),
        ("decimal", "made - DATE(2024, 1, 1)", json!(59), null.clone()),
        ("decimal", "YEAR(made) * 10000 + MONTH(made) * 100 + DAY(made)", json!(20240229), null.clone()),
        ("decimal", "WEEKDAY(DATE(2024, 3, 3))", json!(1), json!(1)),
        ("decimal", "(seen + 0.5 - seen) * 24", json!(12), null.clone()),
        ("text", "account_id.industry & \": \" & account_id.name", json!("Banking: Acme"), json!(": ")),
        ("decimal", "account_id.annual_revenue * qty", json!(3500), null.clone()),
        ("checkbox", "account_id = account_id.id", json!(true), json!(true)),
        ("text", "account_id.created_by_id.username", json!("root"), null.clone()),
        ("text", "NULL", null.clone(), null.clone()),
        ("decimal", "f0 * 2", json!(37), null.clone()),
    ];
    for (n, (result, expression, _, _)) in cases.iter().enumerate() {
        add_formula(&u, "gizmo", &format!("f{n}"), result, expression).await;
    }
    let full = u.ok("root", "GET", &format!("records/gizmo/{full}"), None).await;
    let blank = u.ok("root", "GET", &format!("records/gizmo/{blank}"), None).await;
    for (n, (_, expression, on_full, on_blank)) in cases.iter().enumerate() {
        for (record, expected) in [(&full, on_full), (&blank, on_blank)] {
            let value = &record[format!("f{n}")];
            let same = match (value.as_f64(), expected.as_f64()) {
                (Some(a), Some(b)) => a == b,
                _ => value == expected,
            };
            assert!(same, "{expression} of {}: {value}, not {expected}", record["name"]);
        }
    }
}

/// Значения, которые в SQL были бы ошибкой, список не ломают.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_formula_never_breaks_the_list(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    for body in [
        json!({ "name": "huge", "type": "decimal", "label": "Huge", "precision": 38, "scale": 0 }),
        json!({ "name": "long", "type": "textarea", "label": "Long" }),
    ] {
        u.ok("root", "POST", "objects/gizmo/fields", Some(body)).await;
    }
    let huge = "9".repeat(38);
    sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), false)").execute(&db).await.unwrap();
    let body = json!({ "name": "A", "huge": huge, "long": "x".repeat(200_000), "made": "infinity", "seen": "-infinity" });
    u.create("root", "gizmo", body).await;
    u.create("root", "gizmo", json!({ "name": "B", "made": "9999-12-31", "seen": "0001-01-01T00:00:00Z", "price": 0 })).await;
    // Дата, которую база хранит, а `timestamp` не вмещает.
    let far = u.create("root", "account", json!({ "name": "Far" })).await;
    u.ok("root", "POST", "objects/account/fields", Some(json!({ "name": "founded", "type": "date", "label": "Founded" }))).await;
    u.ok("root", "PATCH", &format!("records/account/{far}"), Some(json!({ "founded": "300000-01-01" }))).await;
    u.create("root", "gizmo", json!({ "name": "C", "made": "300000-01-01", "seen": "294276-12-31T23:59:59Z", "account_id": far })).await;
    let formulas = [
        ("decimal", vec!["huge"; 100].join("*")),
        ("decimal", "1 / price / price".into()),
        ("decimal", "VALUE(long)".into()),
        ("decimal", "made - TODAY() + (NOW() - seen) + YEAR(made)".into()),
        ("date", "made + huge".into()),
        ("date", "ADDMONTHS(made, huge)".into()),
        ("date", "made + 1".into()),
        ("date", "DATE(huge, huge, huge)".into()),
        ("datetime", "seen - 1".into()),
        ("datetime", "seen + huge".into()),
        ("text", "LPAD(long, huge) & LEFT(long, huge) & MID(long, huge, huge)".into()),
        ("text", format!("{}long{}", "SUBSTITUTE(".repeat(8), format!(", \"x\", \"{}\")", "x".repeat(50)).repeat(8))),
        ("decimal", "MOD(huge, 0.001) + ROUND(huge, huge)".into()),
        ("text", "TEXT(seen) & TEXT(made) & TEXT(huge * huge)".into()),
        ("text", "\"Since \" & account_id.founded & DATEVALUE(seen)".into()),
        ("date", "DATEVALUE(seen + 0.999999)".into()),
        ("text", vec!["long"; 145].join(" & ")),
        ("decimal", "FIND(\"y\", long, huge) + LEN(long)".into()),
        ("text", "CASE(huge, made - TODAY(), \"a\", huge, \"b\", \"c\")".into()),
    ];
    for (n, (result, expression)) in formulas.iter().enumerate() {
        add_formula(&u, "gizmo", &format!("f{n}"), result, expression).await;
        let answer = u.ok("root", "GET", &format!("records/gizmo?sort=f{n}"), None).await;
        assert_eq!(answer["total"], 3, "{expression}");
        // Пояс к востоку уводит последний день за 9999 год.
        let headers = [("cookie", u.cookies["root"].as_str()), ("x-time-zone", "Pacific/Kiritimati")];
        let uri = format!("/api/records/gizmo?sort=-f{n}");
        let (status, _, _) = call_with(&u.app, "GET", &uri, None, &headers).await;
        assert_eq!(status, StatusCode::OK, "{expression}");
    }
    // Склейка обрезается на каждом шаге, а не только в конце.
    add_formula(&u, "gizmo", "size", "decimal", "LEN(long & long) + LEN(long + long)").await;
    let list = u.ok("root", "GET", "records/gizmo?sort=name", None).await;
    assert_eq!(list["records"][0]["size"].as_f64(), Some(200_000.0));
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_formula_is_filtered_sorted_and_read_only(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    for (name, qty, price) in [("A", 1, 5), ("B", 10, 2), ("C", 3, 3)] {
        u.create("root", "gizmo", json!({ "name": name, "qty": qty, "price": price, "account_id": acme })).await;
    }
    add_formula(&u, "gizmo", "total", "decimal", "qty * price").await;
    add_formula(&u, "gizmo", "size", "text", "IF(total >= 9, \"Big\", \"small\")").await;
    add_formula(&u, "account", "shout", "text", "UPPER(name)").await;
    assert_eq!(listed(&u, "root", "gizmo", "sort=-total").await, "B,C,A");
    let filter = |field: &str, op: &str, value: Value| {
        let filter = json!({ "conditions": [{ "field": field, "op": op, "value": value }] }).to_string();
        format!("sort=name&filter={}", percent_encode(&filter))
    };
    assert_eq!(listed(&u, "root", "gizmo", &filter("total", "gt", json!("8.5"))).await, "B,C");
    assert_eq!(listed(&u, "root", "gizmo", &filter("size", "eq", json!("small"))).await, "A");
    // Формула связанного объекта — в условии и в колонке.
    assert_eq!(listed(&u, "root", "gizmo", &filter("account_id.shout", "eq", json!("ACME"))).await, "A,B,C");

    // Описание: только для чтения, текст виден администратору; значение не задать.
    let described = u.ok("root", "GET", "objects/gizmo", None).await;
    let total = described["fields"].as_array().unwrap().iter().find(|f| f["name"] == "total").unwrap().clone();
    assert_eq!((&total["formula"], &total["read_only"], &total["type"], &total["scale"]),
               (&json!("qty * price"), &json!(true), &json!("decimal"), &json!(2)));
    assert_eq!(u.refused("root", "POST", "records/gizmo", Some(json!({ "name": "D", "total": 1 })), "read_only_field").await, "total");

    // Правило проверки считает по уже записанным значениям, ответ сохранения — тоже.
    add_rule(&u, "gizmo", "Limit", json!([{ "field": "total", "op": "gt", "value": "100" }]), "Too much", Some("qty")).await;
    let (_, answer) = u.call("root", "POST", "records/gizmo", Some(json!({ "name": "D", "qty": 60, "price": 2 }))).await;
    assert_eq!(rule_errors(&answer), ["Too much @qty"]);
    let saved = u.ok("root", "POST", "records/gizmo", Some(json!({ "name": "D", "qty": 50, "price": 2 }))).await;
    assert_eq!((saved["total"].as_f64(), &saved["size"]), (Some(100.0), &json!("Big")));
    // Триггер после сохранения видит значение.
    add_trigger(&u, "gizmo", "Copy", "after insert", "db.insert('account', { name: 'After ' + record.total });").await;
    let id = saved["id"].as_str().unwrap();
    // Before-триггер видит формулу по новым значениям — при вставке и при правке.
    add_trigger(&u, "gizmo", "Stamp", "before insert,update", "record.code = 'B' + record.total + record.size![0];").await;
    let edited = u.ok("root", "PATCH", &format!("records/gizmo/{id}"), Some(json!({ "qty": 1 }))).await;
    assert_eq!(edited["code"], "B2s");
    let fresh = u.ok("root", "POST", "records/gizmo", Some(json!({ "name": "E", "qty": 5, "price": 2 }))).await;
    assert_eq!(fresh["code"], "B10B");
    assert!(u.listed("root", "account").await.contains(&"After 10".to_string()));

    // Чего с формулой нельзя.
    for (body, code) in [
        (json!({ "track_history": true }), "not_trackable"),
        (json!({ "searchable": true }), "not_searchable"),
        (json!({ "external_id": true }), "not_external_id"),
        (json!({ "required": true }), "rejected"),
        (json!({ "length": 10 }), "rejected"),
    ] {
        u.refused("root", "PATCH", "objects/gizmo/fields/size", Some(body), code).await;
    }
    let rollup = json!({ "name": "sum_total", "type": "rollup", "label": "Sum",
                         "rollup": { "object": "gizmo", "relationship": "account_id", "function": "sum", "field": "total" } });
    u.refused("root", "POST", "objects/account/fields", Some(rollup), "rejected").await;
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_formula_follows_the_fields_it_uses(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    for body in [
        json!({ "name": "rate", "type": "decimal", "label": "Rate", "precision": 6, "scale": 2 }),
        json!({ "name": "spare", "type": "date", "label": "Spare" }),
    ] {
        u.ok("root", "POST", "objects/account/fields", Some(body)).await;
    }
    let acme = u.create("root", "account", json!({ "name": "Acme", "rate": 1.5 })).await;
    let id = u.create("root", "gizmo", json!({ "name": "G", "qty": 4, "account_id": acme })).await;
    add_formula(&u, "account", "double_rate", "decimal", "rate * 2").await;
    add_formula(&u, "gizmo", "cost", "decimal", "qty * account_id.double_rate").await;
    add_formula(&u, "gizmo", "note", "text", "\"Cost \" & cost").await;
    let note = async || u.ok("root", "GET", &format!("records/gizmo/{id}"), None).await["note"].clone();
    assert_eq!(note().await, "Cost 12.00".trim_end_matches('0').trim_end_matches('.'));

    // Правка формулы доходит до тех, что её читают, — и в другом объекте.
    let expression = |text: &str| Some(json!({ "formula": text }));
    u.ok("root", "PATCH", "objects/account/fields/double_rate", expression("rate * 3")).await;
    assert_eq!(note().await, "Cost 18");
    u.ok("root", "PATCH", "objects/gizmo/fields/cost", Some(json!({ "formula": "account_id.double_rate / 8", "scale": 1, "label": "Price tag" }))).await;
    assert_eq!(note().await, "Cost 0.6");

    // Круг, прямой и через другой объект; тип меняется только вместе с полем.
    for (path, text, message) in [
        ("objects/gizmo/fields/cost", "cost + 1", "refers to itself"),
        ("objects/account/fields/double_rate", "LEN(name) + rate + double_rate", "refers to itself"),
        ("objects/gizmo/fields/cost", "LEN(note)", "itself uses this field"),
        ("objects/gizmo/fields/cost", "name", "gives text, but the field holds a number"),
    ] {
        let (status, answer) = u.call("root", "PATCH", path, expression(text)).await;
        assert_eq!((status, &answer["error"]["code"]), (StatusCode::BAD_REQUEST, &json!("invalid_formula")), "{text}: {answer}");
        assert!(answer["error"]["message"].as_str().unwrap().contains(message), "{answer}");
    }
    assert_eq!(note().await, "Cost 0.6");
    u.refused("root", "PATCH", "objects/gizmo/fields/qty", expression("1"), "validation_failed").await;

    // Поле из формулы не удалить, а разрядность — сменить, хотя её держит чужое представление.
    for (path, blocker) in [
        ("objects/account/fields/rate", "formula field \"double_rate\" of Account uses it"),
        ("objects/account/fields/double_rate", "formula field \"Price tag\" of Gizmo uses it"),
        ("objects/gizmo/fields/account_id", "formula field \"Price tag\" of Gizmo uses it"),
    ] {
        let usage = u.ok("root", "GET", &format!("{path}/usage"), None).await;
        assert!(usage["blockers"].as_array().unwrap().contains(&json!(blocker)), "{usage}");
        u.refused("root", "DELETE", path, None, "rejected").await;
    }
    u.ok("root", "PATCH", "objects/account/fields/rate", Some(json!({ "precision": 9, "scale": 3 }))).await;
    u.ok("root", "PATCH", &format!("records/account/{acme}"), Some(json!({ "rate": 2.668 }))).await;
    assert_eq!(note().await, "Cost 1");
    u.ok("root", "DELETE", "objects/account/fields/spare", None).await;

    // Запись за ссылкой в корзине — её полей нет.
    u.ok("root", "DELETE", &format!("records/account/{acme}"), None).await;
    assert_eq!(note().await, "Cost ");
    // Формулы удаляются с конца; данных в них нет.
    let usage = u.ok("root", "GET", "objects/gizmo/fields/note/usage", None).await;
    assert_eq!((&usage["records"], &usage["blockers"]), (&Value::Null, &json!([])));
    for path in ["objects/gizmo/fields/note", "objects/gizmo/fields/cost", "objects/account/fields/double_rate",
                 "objects/account/fields/rate", "objects/gizmo"] {
        u.ok("root", "DELETE", path, None).await;
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn access_to_a_formula_is_its_own(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    gizmo(&u).await;
    let full_gizmo = json!({ "gizmo": full(), "account": { "read": true } });
    let role = u.give_role("dana", "Seller", full_gizmo).await;
    let blind = role_with(&u, "Blind", json!({ "gizmo": { "read": true } })).await;
    u.share("account", "private").await;
    let secret = u.create("root", "account", json!({ "name": "Secret Co", "industry": "Banking" })).await;
    let id = u.create("root", "gizmo", json!({ "name": "G", "qty": 2, "account_id": secret })).await;
    set_fields(&u, &role, "gizmo", json!({ "qty": "none" })).await;
    set_fields(&u, &blind, "gizmo", json!({ "account_id": "none" })).await;
    let check = json!({ "expression": "account_id.industry & qty & name", "result": "text" });
    let checked = u.ok("root", "POST", "objects/gizmo/formula-check", Some(check.clone())).await;
    // name открыт всем; industry закрыт роли без чтения Account, ссылка и qty — ролям без права на поле.
    let reveals: Vec<_> = checked["reveals"].as_array().unwrap().iter()
        .map(|r| format!("{}.{} {}", r["object"].as_str().unwrap(), r["field"].as_str().unwrap(), r["roles"])).collect();
    assert_eq!(reveals, ["account.industry [\"Blind\"]", "gizmo.account_id [\"Blind\"]", "gizmo.qty [\"Seller\"]"]);
    for (scale, field, code) in [(19, Value::Null, "validation_failed"), (2, json!("nope"), "not_found")] {
        let body = json!({ "expression": "1", "result": "decimal", "scale": scale, "field": field });
        u.refused("root", "POST", "objects/gizmo/formula-check", Some(body), code).await;
    }
    // Правка видна и через формулу поверх этой: роли, которая Account не читает.
    add_formula(&u, "account", "deep", "text", "name").await;
    add_formula(&u, "gizmo", "via", "text", "account_id.deep").await;
    u.ok("root", "PUT", "objects/gizmo/fields/via/access", Some(json!({ "roles": { &blind: "read" } }))).await;
    let body = json!({ "expression": "name & industry", "result": "text", "field": "deep" });
    let checked = u.ok("root", "POST", "objects/account/formula-check", Some(body)).await;
    let blinded = |field: &str| {
        let found = checked["reveals"].as_array().unwrap().iter().find(|r| r["field"] == field);
        found.is_some_and(|r| r["roles"].as_array().unwrap().contains(&json!("Blind")))
    };
    assert!(blinded("name") && blinded("industry"), "{checked}");
    // Пользователей читают все роли, строк прав на них нет.
    let body = json!({ "expression": "manager_id.name & username", "result": "text" });
    let checked = u.ok("root", "POST", "objects/app_user/formula-check", Some(body)).await;
    assert_eq!(checked["reveals"], json!([]));
    u.refused("dana", "POST", "objects/gizmo/formula-check", Some(check), "forbidden").await;

    add_formula(&u, "gizmo", "mix", "text", "account_id.industry & qty").await;
    let read = async || u.ok("dana", "GET", &format!("records/gizmo/{id}"), None).await;
    let record = read().await;
    assert!(!has_key(&record, "mix") && !has_key(&record, "qty"), "{record}");
    // Открыли формулу — виден результат, хотя qty скрыто, а запись Account не видна.
    u.ok("root", "PUT", "objects/gizmo/fields/mix/access", Some(json!({ "roles": { &role: "edit", &blind: "read" } }))).await;
    let record = read().await;
    assert_eq!(record["mix"], "Banking2");
    assert!(!has_key(&record, "qty"), "{record}");
    assert_eq!(u.refused("dana", "PATCH", &format!("records/gizmo/{id}"), Some(json!({ "mix": "x" })), "read_only_field").await, "mix");
    let described = u.ok("dana", "GET", "objects/gizmo", None).await;
    let mix = described["fields"].as_array().unwrap().iter().find(|f| f["name"] == "mix").unwrap();
    assert_eq!((&mix["formula"], &mix["read_only"]), (&Value::Null, &json!(true)));
}

/// Две правки одной формулы: вторая, меняя только знаки после запятой, не возвращает старый текст.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn formula_edits_wait_for_each_other(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root"]).await);
    gizmo(&u).await;
    add_formula(&u, "gizmo", "total", "decimal", "qty * 2").await;
    let mut held = db.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('crm.formula'))").execute(&mut *held).await.unwrap();
    let patch = {
        let u = u.clone();
        tokio::spawn(async move { u.ok("root", "PATCH", "objects/gizmo/fields/total", Some(json!({ "scale": 4 }))).await })
    };
    wait_for_lock(&db, &patch).await;
    sqlx::query("UPDATE crm.formula SET expression = 'qty * 100' WHERE column_name = 'total'").execute(&mut *held).await.unwrap();
    held.commit().await.unwrap();
    let described = patch.await.unwrap();
    let total = described["fields"].as_array().unwrap().iter().find(|f| f["name"] == "total").unwrap();
    assert_eq!((&total["formula"], &total["scale"]), (&json!("qty * 100"), &json!(4)));

    // Удаление поля и объекта ждёт правку формул: она перебирает поля по реестру.
    for path in ["objects/gizmo/fields/total", "objects/gizmo"] {
        let mut held = db.begin().await.unwrap();
        sqlx::query("SELECT pg_advisory_xact_lock(hashtext('crm.formula'))").execute(&mut *held).await.unwrap();
        let delete = {
            let u = u.clone();
            tokio::spawn(async move { u.ok("root", "DELETE", path, None).await })
        };
        wait_for_lock(&db, &delete).await;
        held.commit().await.unwrap();
        delete.await.unwrap();
    }
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn refused_formulas_leave_nothing(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    for (result, expression, message) in [
        ("decimal", "qty +", "line 1, column 6: unexpected end of the formula: a value is expected"),
        ("text", "bad & \"x\"", "line 1, column 1: the formula refers to itself"),
        ("text", "last_viewed_date & \"\"", "line 1, column 1: gizmo has no field \"last_viewed_date\""),
        ("text", "account_id.nope", "line 1, column 1: account has no field \"nope\""),
        ("integer", "1", ""),
    ] {
        if result == "integer" {
            let body = json!({ "name": "bad", "type": "formula", "label": "Bad", "formula": { "expression": "1", "result": result } });
            u.refused("root", "POST", "objects/gizmo/fields", Some(body), "rejected").await;
        } else {
            assert_eq!(formula_refused(&u, "gizmo", result, expression).await, message);
        }
    }
    for extra in [json!({ "required": true }), json!({ "length": 5 }), json!({ "type": "text" }), json!({ "formula": null })] {
        let mut body = json!({ "name": "bad", "type": "formula", "label": "Bad", "formula": { "expression": "1", "result": "decimal" } });
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        u.refused("root", "POST", "objects/gizmo/fields", Some(body), "validation_failed").await;
    }
    assert!(!field_names(&u.ok("root", "GET", "objects/gizmo", None).await).contains(&"bad".to_string()));
}

/// TODAY() — день пользователя, приславшего запрос (пояса — как в тесте правил проверки).
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn formulas_count_days_in_the_client_time_zone(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    gizmo(&u).await;
    add_formula(&u, "gizmo", "today", "date", "TODAY()").await;
    add_formula(&u, "gizmo", "seen_day", "date", "DATEVALUE(seen)").await;
    let id = u.create("root", "gizmo", json!({ "name": "G", "seen": "2024-01-01T10:30:00Z" })).await;
    for (zone, known, seen_day) in [
        ("Pacific/Kiritimati", "Pacific/Kiritimati", "2024-01-02"),
        ("Pacific/Pago_Pago", "Pacific/Pago_Pago", "2023-12-31"),
        ("Mars/Base", "UTC", "2024-01-01"),
    ] {
        let expected: String = sqlx::query_scalar("SELECT (now() AT TIME ZONE $1)::date::text").bind(known).fetch_one(&db).await.unwrap();
        let headers = [("cookie", u.cookies["root"].as_str()), ("x-time-zone", zone)];
        let (_, _, record) = call_with(&u.app, "GET", &format!("/api/records/gizmo/{id}"), None, &headers).await;
        assert_eq!((&record["today"], &record["seen_day"]), (&json!(expected), &json!(seen_day)), "{zone}");
    }
}

// ---------------------------------------------------------------------------
// Квоты (MC-30, docs/quotes.md)
// ---------------------------------------------------------------------------

struct Shop {
    deal: String,
    /// Цены прайс-листа: 50 разово и 1000 за место в год.
    setup: String,
    seat: String,
}

async fn shop(u: &Users) -> Shop {
    let book = u.create("root", "pricebook", json!({ "name": "Retail", "currency": "EUR" })).await;
    let setup = u.create("root", "product", json!({ "name": "Setup" })).await;
    let seat = u.create("root", "product", json!({ "name": "Seat" })).await;
    let entry = json!({ "pricebook_id": book, "product_id": setup, "unit_price": 50 });
    let setup = u.create("root", "pricebook_entry", entry).await;
    let entry = json!({ "pricebook_id": book, "product_id": seat, "unit_price": 1000,
        "selling_model": "Term", "billing_period": "Year" });
    let seat = u.create("root", "pricebook_entry", entry).await;
    let deal = json!({ "name": "Deal", "close_date": "2027-01-31", "stage": "Prospecting", "pricebook_id": book });
    Shop { deal: u.create("root", "opportunity", deal).await, setup, seat }
}

/// Поля строки одной записью: «количество × чистая цена = сумма».
fn priced(line: &Value) -> String {
    format!("{} x {} = {}", line["quantity"], line["unit_price"], line["total_price"])
}

async fn new_quote(u: &Users, deal: &str, primary: bool) -> String {
    let quote = json!({ "opportunity_id": deal, "is_primary": primary });
    u.create("root", "quote", quote).await
}

async fn deal_amount(u: &Users, deal: &str) -> f64 {
    u.ok("root", "GET", &format!("records/opportunity/{deal}"), None).await["amount"].as_f64().unwrap()
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_quote_is_calculated_and_drives_its_deal(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, true).await;
    let path = format!("quotes/{quote}/calculate");
    let lines = json!([
        { "pricebook_entry_id": s.seat, "quantity": 5, "term": 3, "discount_percent": 12.5 },
        { "pricebook_entry_id": s.setup, "quantity": 2, "discount_amount": 0.55 },
    ]);
    // Предпросмотр считает то же, но ничего не оставляет.
    let shown = u.ok("root", "POST", &path, Some(json!({ "lines": lines, "preview": true }))).await;
    assert_eq!(shown["lines"].as_array().unwrap().iter().map(priced).collect::<Vec<_>>(),
        ["5.0 x 875.0 = 13125.0", "2.0 x 49.45 = 98.9"]);
    assert_eq!((&shown["quote"]["total"], &shown["quote"]["currency"]), (&json!(13223.9), &json!("EUR")));
    assert_eq!(u.listed("root", "quote_line").await.len(), 0);
    assert_eq!(deal_amount(&u, &s.deal).await, 0.0);

    let saved = u.ok("root", "POST", &path, Some(json!({ "lines": lines }))).await;
    assert_eq!(saved["quote"]["total"], shown["quote"]["total"]);
    let (seat, setup) = (saved["line_ids"][0].as_str().unwrap(), saved["line_ids"][1].as_str().unwrap());
    assert_eq!(saved["pricing"][seat], json!([
        { "label": "List price", "before": null, "after": "1000" },
        { "label": "Manual discount", "before": "1000", "after": "875" },
    ]));
    assert_eq!(saved["lines"][1]["term"], Value::Null, "периодов у разовой продажи нет");
    assert_eq!(deal_amount(&u, &s.deal).await, 13223.9);
    // Продукты такой сделки вручную не правятся.
    let own = json!({ "opportunity_id": s.deal, "pricebook_entry_id": s.setup, "quantity": 1 });
    u.refused("root", "POST", "records/opportunity_product", Some(own), "rejected").await;

    // Правка, удаление и шапка — одним запросом; ответ GET тот же.
    let change = json!({ "lines": [{ "id": seat, "quantity": 6 }], "delete": [setup], "quote": { "status": "Sent" } });
    let changed = u.ok("root", "POST", &path, Some(change)).await;
    assert_eq!((priced(&changed["lines"][0]), &changed["quote"]["status"]), ("6.0 x 875.0 = 15750.0".into(), &json!("Sent")));
    assert_eq!(deal_amount(&u, &s.deal).await, 15750.0);
    let read = u.ok("root", "GET", &format!("quotes/{quote}/lines"), None).await;
    assert_eq!((&read["lines"], &read["pricing"]), (&changed["lines"], &changed["pricing"]));
}

/// Срок датами: сумма — за долю периода; дату конца и число периодов сменяет то, что поменяли последним.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_line_may_run_between_dates(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, true).await;
    let line = json!({ "quote_id": quote, "pricebook_entry_id": s.seat, "quantity": 5, "discount_percent": 19,
        "start_date": "2027-01-01", "end_date": "2027-04-10" });
    let id = u.create("root", "quote_line", line.clone()).await;
    let path = format!("records/quote_line/{id}");
    let read = || async {
        let line = u.ok("root", "GET", &path, None).await;
        (priced(&line), line["term"].clone(), line["end_date"].clone())
    };
    // 5 × 810 × 100 / 365.
    assert_eq!(read().await, ("5.0 x 810.0 = 1109.59".into(), Value::Null, json!("2027-04-10")));
    assert_eq!(deal_amount(&u, &s.deal).await, 1109.59);
    let patch = |body: Value| { let (u, path) = (&u, &path); async move { u.ok("root", "PATCH", path, Some(body)).await; } };
    patch(json!({ "term": 2 })).await;
    assert_eq!(read().await, ("5.0 x 810.0 = 8100.0".into(), json!(2), Value::Null));
    patch(json!({ "end_date": "2027-12-31" })).await;
    assert_eq!(read().await, ("5.0 x 810.0 = 4050.0".into(), Value::Null, json!("2027-12-31")));
    // Прежние значения, присланные обратно, ничего не меняют.
    patch(json!({ "term": null, "end_date": "2027-12-31", "quantity": 5 })).await;
    assert_eq!(read().await, ("5.0 x 810.0 = 4050.0".into(), Value::Null, json!("2027-12-31")));
    patch(json!({ "end_date": null })).await;
    assert_eq!(read().await, ("5.0 x 810.0 = 4050.0".into(), json!(1), Value::Null));
    assert_eq!(u.refused("root", "PATCH", &path, Some(json!({ "end_date": "2026-12-31" })), "validation_failed").await, "end_date");
    let floating = json!({ "start_date": null, "end_date": "2027-12-31" });
    assert_eq!(u.refused("root", "PATCH", &path, Some(floating), "validation_failed").await, "start_date");
    // У разовой продажи срока нет.
    let setup = json!({ "quote_id": quote, "pricebook_entry_id": s.setup, "quantity": 1, "start_date": "2027-01-01", "end_date": "2027-02-01" });
    let setup = u.create("root", "quote_line", setup).await;
    let setup = u.ok("root", "GET", &format!("records/quote_line/{setup}"), None).await;
    assert_eq!((priced(&setup), &setup["end_date"]), ("1.0 x 50.0 = 50.0".into(), &Value::Null));

    // Порог по сроку видит долю: 100 дней — меньше четырёх месяцев; копия держит даты и цену.
    let months = json!({ "kind": "table", "measure": "months" });
    add_price_rule(&u, "Long", json!({ "value": months, "rows": [{ "from": 4, "value": 50 }] })).await;
    patch(json!({ "end_date": "2027-04-10" })).await;
    assert_eq!(read().await.0, "5.0 x 810.0 = 1109.59");
    patch(json!({ "end_date": "2027-05-10" })).await;
    assert_eq!(read().await.0, "5.0 x 405.0 = 721.23");
    let copy = u.ok("root", "POST", &format!("quotes/{quote}/copy"), None).await["id"].as_str().unwrap().to_string();
    let copied = u.ok("root", "GET", &format!("quotes/{copy}/lines"), None).await;
    assert_eq!((priced(&copied["lines"][0]), &copied["lines"][0]["end_date"]), ("5.0 x 405.0 = 721.23".into(), &json!("2027-05-10")));

    // Своя процедура считает неполный год целым.
    add_procedure(&u, "Whole", json!({ "steps": [{ "kind": "price", "from": ["list"] }, { "kind": "term", "whole_periods": true }] })).await;
    patch(json!({ "quantity": 1 })).await;
    assert_eq!(read().await.0, "1.0 x 1000.0 = 1000.0");
}

/// Заморозка — обычные правила: они держат любой путь к строке, а выключенные не держат ничего.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_sent_quote_is_frozen_by_rules(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let line = json!({ "quote_id": quote, "pricebook_entry_id": s.seat, "quantity": 1 });
    let id = u.create("root", "quote_line", line.clone()).await;
    let path = format!("records/quote_line/{id}");
    u.ok("root", "PATCH", &format!("records/quote/{quote}"), Some(json!({ "status": "Sent" }))).await;
    u.refused("root", "POST", "records/quote_line", Some(line), "validation_failed").await;
    u.refused("root", "PATCH", &path, Some(json!({ "quantity": 2 })), "validation_failed").await;
    u.refused("root", "DELETE", &path, None, "validation_failed").await;
    let reprice = Some(json!({ "reprice": true }));
    u.refused("root", "POST", &format!("quotes/{quote}/calculate"), reprice, "validation_failed").await;
    // Строку, удалённую в черновике, отправленной квоте уже не вернуть.
    u.ok("root", "PATCH", &format!("records/quote/{quote}"), Some(json!({ "status": "Draft" }))).await;
    u.ok("root", "DELETE", &path, None).await;
    u.ok("root", "PATCH", &format!("records/quote/{quote}"), Some(json!({ "status": "Sent" }))).await;
    let undelete = format!("{path}/undelete");
    u.refused("root", "POST", &undelete, None, "validation_failed").await;
    assert_eq!(u.listed("root", "quote_line").await.len(), 0);

    let rules = u.ok("root", "GET", "objects/quote_line/rules", None).await;
    let mut rule = rules["rules"][0].clone();
    let rule_path = format!("objects/quote_line/rules/{}", rule["id"].as_str().unwrap());
    let body = rule.as_object_mut().unwrap();
    for key in ["id", "last_modified_date", "last_modified_by"] {
        body.remove(key);
    }
    body.insert("active".into(), json!(false));
    u.ok("root", "PUT", &rule_path, Some(rule)).await;
    u.ok("root", "POST", &undelete, None).await;
    u.ok("root", "PATCH", &path, Some(json!({ "quantity": 2 }))).await;
    u.ok("root", "DELETE", &path, None).await;
}

/// Прайс меняет только строку, которую правят по существу, или пересчёт по просьбе.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn quote_prices_change_only_on_request(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let line = |quantity| json!({ "quote_id": quote, "pricebook_entry_id": s.seat, "quantity": quantity });
    let first = format!("records/quote_line/{}", u.create("root", "quote_line", line(1)).await);
    u.create("root", "quote_line", line(2)).await;
    u.ok("root", "PATCH", &format!("records/pricebook_entry/{}", s.seat), Some(json!({ "unit_price": 1100 }))).await;
    // Прежние значения рядом с правкой — как их присылает импорт — цену не меняют.
    let same = json!({ "description": "note", "quantity": 1, "term": null, "discount_percent": null, "pricebook_entry_id": s.seat });
    let noted = u.ok("root", "PATCH", &first, Some(same)).await;
    assert_eq!(noted["unit_price"], 1000.0);
    let grown = u.ok("root", "PATCH", &first, Some(json!({ "quantity": 3 }))).await;
    assert_eq!(priced(&grown), "3.0 x 1100.0 = 3300.0");
    let path = format!("quotes/{quote}/calculate");
    let answer = u.ok("root", "POST", &path, Some(json!({}))).await;
    assert_eq!(answer["quote"]["total"], 5300.0);
    let answer = u.ok("root", "POST", &path, Some(json!({ "reprice": true }))).await;
    assert_eq!((&answer["quote"]["total"], &answer["withdrawn"]), (&json!(5500.0), &json!([])));
    // Снятая с продажи цена остаётся прежней, и ответ называет её строки.
    let off = json!({ "unit_price": 9999, "is_active": false });
    u.ok("root", "PATCH", &format!("records/pricebook_entry/{}", s.seat), Some(off)).await;
    let answer = u.ok("root", "POST", &path, Some(json!({ "reprice": true }))).await;
    assert_eq!((&answer["quote"]["total"], answer["withdrawn"].as_array().unwrap().len()), (&json!(5500.0), 2));
    // И при правке строки: выключенная цена 9999 никому не предлагается.
    let more = json!({ "preview": true, "lines": [{ "id": answer["lines"][0]["id"], "quantity": 3 }] });
    let more = u.ok("root", "POST", &path, Some(more)).await;
    assert_eq!(more["lines"][0]["list_price"], answer["lines"][0]["list_price"]);
}

/// Скидку, которую поставил триггер, цена учитывает, а правило проверки видит готовую сумму.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn triggers_and_rules_work_with_quote_prices(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, false).await;
    add_trigger(&u, "quote_line", "Volume", "before insert", "if (record.quantity >= 10) record.discount_percent = 20;").await;
    add_rule(&u, "quote_line", "Small only", json!([{ "field": "total_price", "op": "gt", "value": 8000 }]), "too much", None).await;
    let line = |quantity| json!({ "quote_id": quote, "pricebook_entry_id": s.seat, "quantity": quantity });
    let id = u.create("root", "quote_line", line(json!(10))).await;
    assert_eq!(priced(&u.ok("root", "GET", &format!("records/quote_line/{id}"), None).await), "10.0 x 800.0 = 8000.0");
    let batch = json!({ "records": [line(json!(11)), line(json!("many")), line(json!(1))] });
    let results = u.ok("root", "POST", "records/quote_line/batch", Some(batch)).await["results"].clone();
    assert_eq!(rule_errors(&results[0]), ["too much"]);
    assert_eq!(results[1]["error"]["code"], "invalid_value", "{results}");
    assert_eq!(results[2]["action"], "created");
    let last = results[2]["id"].as_str().unwrap();
    assert_eq!(u.ok("root", "GET", &format!("records/quote_line/{last}"), None).await["total_price"], 1000.0);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_wrong_quote_line_is_named(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let other = new_quote(&u, &s.deal, false).await;
    let path = format!("quotes/{quote}/calculate");
    let good = json!({ "pricebook_entry_id": s.setup, "quantity": 1 });
    let bad = json!({ "pricebook_entry_id": s.setup, "quantity": 1, "discount_amount": 51 });
    let (status, answer) = u.call("root", "POST", &path, Some(json!({ "lines": [good, bad] }))).await;
    let error = &answer["error"];
    assert_eq!((status, &error["code"], &error["field"], &error["line"]),
        (StatusCode::BAD_REQUEST, &json!("negative_price"), &json!("discount_amount"), &json!(1)), "{answer}");
    assert_eq!(u.listed("root", "quote_line").await.len(), 0);
    let foreign = u.create("root", "quote_line", json!({ "quote_id": other, "pricebook_entry_id": s.setup, "quantity": 1 })).await;
    let edit = json!({ "lines": [{ "id": foreign, "quantity": 2 }] });
    u.refused("root", "POST", &path, Some(edit), "not_found").await;
    u.refused("root", "POST", &path, Some(json!({ "delete": [foreign] })), "not_found").await;
    let huge = json!({ "lines": [{ "pricebook_entry_id": s.seat, "quantity": 9999999999i64, "term": 1200 }] });
    u.refused("root", "POST", &path, Some(huge), "price_overflow").await;
    // Цена другого прайс-листа и прайс-лист при строках.
    let book = u.create("root", "pricebook", json!({ "name": "Other" })).await;
    let header = Some(json!({ "quote": { "pricebook_id": book } }));
    u.refused("root", "POST", &format!("quotes/{other}/calculate"), header.clone(), "rejected").await;
    u.ok("root", "POST", &path, header).await;
    u.refused("root", "POST", &path, Some(json!({ "lines": [{ "pricebook_entry_id": s.setup, "quantity": 1 }] })), "rejected").await;
}

/// Закрытые роли цены не видны ни в строках, ни в объяснении.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn quote_calculation_hides_closed_fields(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let all = json!({ "read": true, "create": true, "edit": true, "delete": true });
    let rights = json!({ "opportunity": all, "quote": all, "quote_line": all,
        "product": { "read": true }, "pricebook": { "read": true }, "pricebook_entry": { "read": true } });
    let role = u.give_role("dana", "Clerk", rights).await;
    let fields = json!({ "fields": { "quote_line": { "total_price": "read", "term": "edit", "discount_percent": "none",
        "list_price": "none", "unit_price": "none" } } });
    u.ok("root", "PUT", &format!("roles/{role}/permissions"), Some(fields)).await;
    let body = json!({ "lines": [{ "pricebook_entry_id": s.seat, "quantity": 2 }] });
    let answer = u.ok("dana", "POST", &format!("quotes/{quote}/calculate"), Some(body)).await;
    assert_eq!((&answer["lines"][0]["total_price"], &answer["pricing"]), (&json!(2000.0), &json!({})));
    assert!(answer["lines"][0].get("list_price").is_none(), "{answer}");
}

/// Копия — черновик с прежними ценами; свежий прайс берётся по просьбе.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_quote_copy_keeps_its_prices(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, true).await;
    let lines = json!([{ "pricebook_entry_id": s.setup, "quantity": 2, "discount_amount": 5 },
        { "pricebook_entry_id": s.seat, "quantity": 5, "term": 3, "discount_percent": 10, "description": "note" }]);
    let change = json!({ "lines": lines, "quote": { "status": "Sent" } });
    let sent = u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(change)).await;
    u.ok("root", "PATCH", &format!("records/pricebook_entry/{}", s.seat), Some(json!({ "unit_price": 1100 }))).await;
    let copy = u.ok("root", "POST", &format!("quotes/{quote}/copy"), None).await["id"].as_str().unwrap().to_string();
    let read = u.ok("root", "GET", &format!("quotes/{copy}/lines"), None).await;
    let list = |q: &Value| q["lines"].as_array().unwrap().iter().map(|l| (priced(l), l["description"].clone())).collect::<Vec<_>>();
    assert_eq!(list(&read), list(&sent));
    assert_eq!((&read["quote"]["status"], &read["quote"]["is_primary"]), (&json!("Draft"), &json!(false)));
    let steps = |q: &Value| q["lines"].as_array().unwrap().iter().map(|l| q["pricing"][l["id"].as_str().unwrap()].clone()).collect::<Vec<_>>();
    assert_eq!(steps(&read), steps(&sent));
    let fresh = u.ok("root", "POST", &format!("quotes/{copy}/calculate"), Some(json!({ "reprice": true }))).await;
    assert_eq!(priced(&fresh["lines"][1]), "5.0 x 990.0 = 14850.0");
    assert_eq!(deal_amount(&u, &s.deal).await, 13590.0, "основной осталась прежняя");
}

/// Продукт, который вводят, пока сделке назначают основную квоту, ждёт её и получает отказ.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_product_waits_for_the_primary_quote(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root"]).await);
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, false).await;
    u.create("root", "quote_line", json!({ "quote_id": quote, "pricebook_entry_id": s.seat, "quantity": 1 })).await;
    let mut tx = lock_record(&db, &u, "root", "quote", &quote).await;
    sqlx::query("UPDATE crm.quote SET is_primary = true WHERE id = $1").bind(&quote).execute(&mut *tx).await.unwrap();
    let task = {
        let (u, line) = (u.clone(), json!({ "opportunity_id": s.deal, "pricebook_entry_id": s.setup, "quantity": 1 }));
        tokio::spawn(async move { u.call("root", "POST", "records/opportunity_product", Some(line)).await.1 })
    };
    wait_for_lock(&db, &task).await;
    tx.commit().await.unwrap();
    assert_eq!(error_code(&task.await.unwrap()), "rejected");
    assert_eq!(deal_amount(&u, &s.deal).await, 1000.0);
}

/// Расчёт, правка строки и смена основной квоты одной сделки идут по очереди, без взаимоблокировок.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn quote_calculation_and_edits_take_turns(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root"]).await);
    let s = shop(&u).await;
    let quotes = [new_quote(&u, &s.deal, true).await, new_quote(&u, &s.deal, false).await];
    let mut lines = Vec::new();
    for quote in &quotes {
        lines.push(u.create("root", "quote_line", json!({ "quote_id": quote, "pricebook_entry_id": s.seat, "quantity": 1 })).await);
    }
    for round in 0..8 {
        let mut tasks = Vec::new();
        for n in 0..2 {
            let calculate = json!({ "lines": [{ "id": lines[n], "quantity": round + 2 }], "preview": round % 2 == 0 });
            for (method, path, body) in [
                ("POST", format!("quotes/{}/calculate", quotes[n]), calculate),
                ("PATCH", format!("records/quote_line/{}", lines[n]), json!({ "quantity": round + 3 })),
                ("PATCH", format!("records/quote/{}", quotes[n]), json!({ "is_primary": n == round % 2 })),
            ] {
                let u = u.clone();
                tasks.push(tokio::spawn(async move { u.call("root", method, &path, Some(body)).await }));
            }
        }
        for task in tasks {
            let (status, answer) = task.await.unwrap();
            assert_eq!(status, StatusCode::OK, "round {round}: {answer}");
        }
        let primary: Option<f64> =
            sqlx::query_scalar("SELECT total::float8 FROM crm.quote WHERE is_primary AND NOT is_deleted").fetch_optional(&db).await.unwrap();
        assert_eq!(deal_amount(&u, &s.deal).await, primary.unwrap_or(0.0), "round {round}");
    }
    let deadlocks: i64 = sqlx::query_scalar("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()").fetch_one(&db).await.unwrap();
    assert_eq!(deadlocks, 0);
}

/// Копия той же суммы у того, кому закрыты поля цены; чужих отметок и ключей она не берёт, а клиент,
/// которого пользователь не видит, копии не мешает.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_quote_copy_keeps_prices_the_user_cannot_edit(db: PgPool) {
    let u = Users::new(&db, &["root", "dana"]).await;
    let s = shop(&u).await;
    for (name, kind) in [("approved", "checkbox"), ("erp_key", "text")] {
        let mut field = json!({ "name": name, "label": name, "type": kind });
        if kind == "text" {
            field["length"] = json!(40);
            field["external_id"] = json!(true);
        }
        u.ok("root", "POST", "objects/quote/fields", Some(field)).await;
    }
    let partner = json!({ "name": "partner", "label": "Partner", "type": "lookup", "references": "account" });
    u.ok("root", "POST", "objects/quote/fields", Some(partner)).await;
    let account = u.create("root", "account", json!({ "name": "Hidden" })).await;
    let quote = json!({ "opportunity_id": s.deal, "account_id": account, "partner": account, "approved": true, "erp_key": "Q1" });
    let quote = u.create("root", "quote", quote).await;
    let line = json!({ "quote_id": quote, "pricebook_entry_id": s.seat, "quantity": 5, "term": 3, "discount_percent": 10 });
    u.create("root", "quote_line", line).await;
    let all = json!({ "read": true, "create": true, "edit": true, "delete": true });
    let role = u.give_role("dana", "Clerk", json!({ "opportunity": all, "quote": all, "quote_line": all })).await;
    let fields = json!({ "fields": { "quote": { "approved": "read", "account_id": "read", "partner": "edit" },
        "quote_line": { "term": "read", "discount_percent": "none", "discount_amount": "none", "list_price": "none" } } });
    u.ok("root", "PUT", &format!("roles/{role}/permissions"), Some(fields)).await;
    let copy = u.ok("dana", "POST", &format!("quotes/{quote}/copy"), None).await["id"].as_str().unwrap().to_string();
    let copy = u.ok("root", "GET", &format!("records/quote/{copy}"), None).await;
    assert_eq!((&copy["total"], &copy["account_id"]), (&json!(13500.0), &json!(account)));
    assert_eq!((&copy["approved"], &copy["erp_key"], &copy["partner"]), (&json!(false), &Value::Null, &Value::Null));

    // Удалённую цену отказ называет строкой квоты: продуктов эта роль не читает.
    u.ok("root", "DELETE", &format!("records/pricebook_entry/{}", s.seat), None).await;
    let refused = u.refused("dana", "POST", &format!("quotes/{quote}/copy"), None, "price_deleted").await;
    assert!(!refused.to_string().contains("Seat"), "{refused}");
}

/// Повтор запроса, ответ на который потерялся, не добавляет строки второй раз.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_repeated_calculation_does_not_add_lines_twice(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let path = format!("quotes/{quote}/calculate");
    let seen = |q: &Value| {
        let marks = q["lines"].as_array().unwrap().iter();
        Value::Object(marks.map(|l| (l["id"].as_str().unwrap().to_string(), l["last_modified_date"].clone())).collect())
    };
    let add = |seen: Value| Some(json!({ "lines": [{ "pricebook_entry_id": s.seat, "quantity": 1 }], "seen": seen }));
    let first = u.ok("root", "POST", &path, add(json!({}))).await;
    u.refused("root", "POST", &path, add(json!({})), "lines_changed").await;
    let second = u.ok("root", "POST", &path, add(seen(&first))).await;
    assert_eq!(second["lines"].as_array().unwrap().len(), 2);
    // Чужая правка строки тоже заметна.
    let line = format!("records/quote_line/{}", second["lines"][0]["id"].as_str().unwrap());
    u.ok("root", "PATCH", &line, Some(json!({ "quantity": 4 }))).await;
    u.refused("root", "POST", &path, add(seen(&second)), "lines_changed").await;
}

/// Валюту прайс-листа и модель цены меняют, пока строка с ними ещё не зафиксирована: ждут и получают отказ.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn price_settings_wait_for_a_new_quote_line(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root"]).await);
    let s = shop(&u).await;
    let book = u.ok("root", "GET", &format!("records/pricebook_entry/{}", s.seat), None).await["pricebook_id"].clone();
    let monthly = json!({ "selling_model": "Evergreen", "billing_period": "Month" });
    // Второй раз — другая цена: по ней строк ещё нет.
    for (entry, path, change) in [
        (&s.seat, format!("records/pricebook/{}", book.as_str().unwrap()), json!({ "currency": "USD" })),
        (&s.setup, format!("records/pricebook_entry/{}", s.setup), monthly),
    ] {
        let quote = new_quote(&u, &s.deal, false).await;
        let mut tx = lock_record(&db, &u, "root", "quote", &quote).await;
        // Как путь записи: цену держат с её чтения.
        sqlx::query("SELECT 1 FROM crm.pricebook_entry WHERE id = $1 FOR KEY SHARE").bind(entry).execute(&mut *tx).await.unwrap();
        let line = "INSERT INTO crm.quote_line (quote_id, pricebook_entry_id, quantity) VALUES ($1, $2, 1)";
        sqlx::query(line).bind(&quote).bind(entry).execute(&mut *tx).await.unwrap();
        let task = {
            let u = u.clone();
            tokio::spawn(async move { u.call("root", "PATCH", &path, Some(change)).await.1 })
        };
        wait_for_lock(&db, &task).await;
        tx.commit().await.unwrap();
        assert_eq!(error_code(&task.await.unwrap()), "rejected");
    }
}

/// Сводные поля цены и прайс-листа не сталкивают квоты разных сделок: их пересчёт ждёт очереди, а не
/// взаимоблокировки.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn quotes_of_different_deals_share_a_price(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root"]).await);
    let s = shop(&u).await;
    for (object, child) in [("pricebook_entry", "quote_line"), ("pricebook", "quote")] {
        let field = json!({ "name": "offers", "label": "Offers", "type": "rollup", "rollup": { "object": child, "function": "count" } });
        u.ok("root", "POST", &format!("objects/{object}/fields"), Some(field)).await;
    }
    let book = u.ok("root", "GET", &format!("records/pricebook_entry/{}", s.seat), None).await["pricebook_id"].clone();
    let mut deals = Vec::new();
    for n in 0..4 {
        let deal = json!({ "name": format!("Deal {n}"), "close_date": "2027-01-31", "stage": "Prospecting", "pricebook_id": book });
        deals.push(u.create("root", "opportunity", deal).await);
    }
    for round in 0..4 {
        let mut tasks = Vec::new();
        for deal in deals.clone() {
            let (u, seat) = (u.clone(), s.seat.clone());
            tasks.push(tokio::spawn(async move {
                let quote = u.call("root", "POST", "records/quote", Some(json!({ "opportunity_id": deal }))).await.1;
                let path = format!("quotes/{}/calculate", quote["id"].as_str().unwrap_or("none"));
                let lines = json!({ "lines": [{ "pricebook_entry_id": seat, "quantity": 1 }] });
                (quote, u.call("root", "POST", &path, Some(lines)).await)
            }));
        }
        for task in tasks {
            let (quote, (status, answer)) = task.await.unwrap();
            assert_eq!(status, StatusCode::OK, "round {round}: {quote} {answer}");
        }
    }
    let entry = u.ok("root", "GET", &format!("records/pricebook_entry/{}", s.seat), None).await;
    assert_eq!(entry["offers"], 16);
    let deadlocks: i64 = sqlx::query_scalar("SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()").fetch_one(&db).await.unwrap();
    assert_eq!(deadlocks, 0);
}

/// Квота, созданная, пока прайс-листу меняют валюту, ждёт и получает новую.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_new_quote_waits_for_the_new_currency(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root"]).await);
    let s = shop(&u).await;
    let book = u.ok("root", "GET", &format!("records/pricebook_entry/{}", s.seat), None).await["pricebook_id"].clone();
    let book = book.as_str().unwrap();
    let mut tx = lock_record(&db, &u, "root", "pricebook", book).await;
    sqlx::query("UPDATE crm.pricebook SET currency = 'USD' WHERE id = $1").bind(book).execute(&mut *tx).await.unwrap();
    let task = {
        let (u, deal) = (u.clone(), s.deal.clone());
        tokio::spawn(async move { new_quote(&u, &deal, false).await })
    };
    wait_for_lock(&db, &task).await;
    tx.commit().await.unwrap();
    let quote = task.await.unwrap();
    assert_eq!(u.ok("root", "GET", &format!("records/quote/{quote}"), None).await["currency"], "USD");
}

// ---------------------------------------------------------------------------
// Правила цены (MC-31, docs/price-rules.md)
// ---------------------------------------------------------------------------

/// Правило в запросе: скидка в процентах на все строки, поверх — `extra`.
fn price_rule(label: &str, extra: Value) -> Value {
    let mut rule = json!({ "label": label, "active": true, "effect": "discount_percent", "value": { "kind": "number", "value": 10 } });
    rule.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    rule
}

async fn add_price_rule(u: &Users, label: &str, extra: Value) -> String {
    let rule = u.ok("root", "POST", "price-rules", Some(price_rule(label, extra))).await;
    rule["id"].as_str().unwrap().to_string()
}

fn prices(answer: &Value) -> Vec<String> {
    answer["lines"].as_array().unwrap().iter().map(priced).collect()
}

fn step_labels(answer: &Value, line: usize) -> Vec<String> {
    let id = answer["lines"][line]["id"].as_str().unwrap();
    answer["pricing"][id].as_array().unwrap().iter().map(|s| s["label"].as_str().unwrap().to_string()).collect()
}

fn when(field: &str, value: &str) -> Value {
    json!({ "conditions": [{ "field": field, "op": "eq", "value": value }] })
}

/// Порог по количеству всех строк: правка, удаление и возврат одной меняют цену других — любым путём.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_price_rule_recalculates_the_whole_quote(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    add_price_rule(&u, "Volume", json!({
        "value": { "kind": "table", "scope": "matching" },
        "rows": [{ "from": 0, "value": 0 }, { "from": 10, "value": "20" }],
    })).await;
    let quote = new_quote(&u, &s.deal, true).await;
    let line = |entry: &str, quantity: i32| json!({ "quote_id": quote, "pricebook_entry_id": entry, "quantity": quantity });
    let first = u.create("root", "quote_line", line(&s.setup, 4)).await;
    let path = format!("quotes/{quote}/lines");
    let before = u.ok("root", "GET", &path, None).await;
    assert_eq!(prices(&before), ["4.0 x 50.0 = 200.0"]);

    let second = u.create("root", "quote_line", line(&s.seat, 6)).await;
    let grown = u.ok("root", "GET", &path, None).await;
    assert_eq!(prices(&grown), ["4.0 x 40.0 = 160.0", "6.0 x 800.0 = 4800.0"]);
    assert_eq!(step_labels(&grown, 0), ["List price", "Volume"]);
    assert_eq!(grown["lines"][0]["last_modified_date"], before["lines"][0]["last_modified_date"]);
    assert_eq!((grown["quote"]["total"].as_f64(), deal_amount(&u, &s.deal).await), (Some(4960.0), 4960.0));

    // Прайс нетронутой строки не освежается, а правило к ней применяется.
    u.ok("root", "PATCH", &format!("records/pricebook_entry/{}", s.setup), Some(json!({ "unit_price": 60 }))).await;
    u.ok("root", "PATCH", &format!("records/quote_line/{second}"), Some(json!({ "quantity": 5, "discount_percent": 50 }))).await;
    let shrunk = u.ok("root", "GET", &path, None).await;
    assert_eq!(prices(&shrunk), ["4.0 x 50.0 = 200.0", "5.0 x 500.0 = 2500.0"]);
    // Правка описания ничего не пересчитывает.
    u.ok("root", "PATCH", &format!("records/quote_line/{second}"), Some(json!({ "quantity": 6 }))).await;
    u.ok("root", "DELETE", &format!("records/quote_line/{second}"), None).await;
    assert_eq!(prices(&u.ok("root", "GET", &path, None).await), ["4.0 x 50.0 = 200.0"]);
    assert_eq!(deal_amount(&u, &s.deal).await, 200.0);
    u.ok("root", "POST", &format!("records/quote_line/{second}/undelete"), None).await;
    assert_eq!(prices(&u.ok("root", "GET", &path, None).await), ["4.0 x 40.0 = 160.0", "6.0 x 400.0 = 2400.0"]);
    assert_eq!(deal_amount(&u, &s.deal).await, 2560.0);

    // Расчёт квоты и предпросмотр — то же самое.
    let change = json!({ "lines": [{ "id": first, "quantity": 1 }], "preview": true });
    let shown = u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(change)).await;
    assert_eq!(prices(&shown), ["1.0 x 60.0 = 60.0", "6.0 x 500.0 = 3000.0"]);
    assert_eq!(deal_amount(&u, &s.deal).await, 2560.0);
}

/// Порядок правил, группа «лучшее из», остановка, сроки и выключенные правила; ручная скидка — последняя.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn price_rules_apply_in_order(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let markup = add_price_rule(&u, "Markup", json!({ "effect": "markup_amount", "value": { "kind": "number", "value": "100" } })).await;
    let small = add_price_rule(&u, "Small", json!({ "best_of": "Promo", "value": { "kind": "number", "value": 10 } })).await;
    let big = add_price_rule(&u, "Big", json!({ "best_of": "Promo", "last": true,
        "value": { "kind": "formula", "expression": "IF(term >= 3, 20, NULL)" } })).await;
    let after = add_price_rule(&u, "After", json!({ "value": { "kind": "number", "value": 50 } })).await;
    let off = add_price_rule(&u, "Off", json!({ "active": false })).await;
    let past = add_price_rule(&u, "Past", json!({ "valid_to": "2020-01-01" })).await;
    let future = add_price_rule(&u, "Future", json!({ "valid_from": "2999-01-01" })).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let path = format!("quotes/{quote}/calculate");
    let lines = json!([
        { "pricebook_entry_id": s.seat, "quantity": 1, "term": 3, "discount_amount": 80 },
        { "pricebook_entry_id": s.seat, "quantity": 1, "term": 1 },
    ]);
    let answer = u.ok("root", "POST", &path, Some(json!({ "lines": lines }))).await;
    assert_eq!(prices(&answer), ["1.0 x 800.0 = 2400.0", "1.0 x 495.0 = 495.0"]);
    assert_eq!(step_labels(&answer, 0), ["List price", "Markup", "Big", "Manual discount"]);
    assert_eq!(step_labels(&answer, 1), ["List price", "Markup", "Small", "After"]);

    // Другой порядок действует со следующей правки, а не сам по себе.
    let order = [&after, &small, &big, &markup, &off, &past, &future];
    let listed = u.ok("root", "PUT", "price-rules/order", Some(json!({ "ids": order }))).await;
    let labels: Vec<&str> = listed["rules"].as_array().unwrap().iter().map(|r| r["label"].as_str().unwrap()).collect();
    assert_eq!(labels, ["After", "Small", "Big", "Markup", "Off", "Past", "Future"]);
    u.refused("root", "PUT", "price-rules/order", Some(json!({ "ids": [after] })), "rules_changed").await;
    let line = answer["lines"][1]["id"].as_str().unwrap();
    let noted = u.ok("root", "POST", &path, Some(json!({ "lines": [{ "id": line, "description": "note" }] }))).await;
    assert_eq!(prices(&noted), prices(&answer));
    let edited = u.ok("root", "POST", &path, Some(json!({ "lines": [{ "id": line, "quantity": 2 }] }))).await;
    assert_eq!(prices(&edited), ["1.0 x 320.0 = 960.0", "2.0 x 550.0 = 1100.0"]);
    // Без правил остаётся прайсовая цена.
    for id in order {
        u.ok("root", "DELETE", &format!("price-rules/{id}"), None).await;
    }
    let plain = u.ok("root", "POST", &path, Some(json!({ "lines": [{ "id": line, "quantity": 3 }] }))).await;
    assert_eq!(prices(&plain), ["1.0 x 920.0 = 2760.0", "3.0 x 1000.0 = 3000.0"]);
}

/// Таблица: ключи по имени, «любое», поле через две ссылки; ошибки строк — с номерами.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_price_table_finds_records_by_name(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "industry": "Energy" })).await;
    let table = json!({ "kind": "table", "keys": ["product_id", "quote_id.account_id.industry"], "tiers": "steps" });
    let rows = json!([
        { "keys": ["seat", "energy"], "from": "1", "value": "10" },
        { "keys": ["Seat", "Energy"], "from": "5", "value": 20 },
        { "keys": [null, "Energy"], "value": 5 },
    ]);
    let id = add_price_rule(&u, "Table", json!({ "value": table, "rows": rows })).await;
    let stored = u.ok("root", "GET", &format!("price-rules/{id}/rows"), None).await;
    let seat = stored["rows"][1]["keys"][0].as_str().unwrap();
    assert_eq!(stored["names"], json!({ seat: "Seat" }));
    assert_eq!(stored["rows"], json!([
        { "keys": ["", "Energy"], "from": "0", "value": "5" },
        { "keys": [seat, "Energy"], "from": "1", "value": "10" },
        { "keys": [seat, "Energy"], "from": "5", "value": "20" },
    ]));
    let quote = u.create("root", "quote", json!({ "opportunity_id": s.deal, "account_id": acme })).await;
    let lines = json!([{ "pricebook_entry_id": s.seat, "quantity": 8 }, { "pricebook_entry_id": s.setup, "quantity": 1 }]);
    let answer = u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(json!({ "lines": lines }))).await;
    assert_eq!(prices(&answer), ["8.0 x 850.0 = 6800.0", "1.0 x 47.5 = 47.5"]);

    let bad = json!([
        { "keys": ["Nothing"], "value": 5 }, { "keys": ["Seat", "Enrgy"], "value": 5 }, { "keys": ["Seat"], "value": 101 },
        { "keys": ["Seat"], "from": 1.5, "value": 1 }, { "keys": ["Setup"], "value": 1 }, { "keys": ["setup"], "value": 2 },
        { "keys": ["Seat"], "from": -1, "value": 1 }, { "keys": ["Seat"], "value": "ten" }, { "keys": ["Seat", null, "x"], "from": 7, "value": 1 },
    ]);
    let rule = price_rule("Bad", json!({ "value": table, "rows": bad }));
    let (status, answer) = u.call("root", "POST", "price-rules", Some(rule)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let messages: Vec<&str> = answer["error"]["errors"].as_array().unwrap().iter().map(|e| e["message"].as_str().unwrap()).collect();
    assert_eq!(messages, [
        "row 1: \"Nothing\" is not a value of product_id",
        "row 2: \"Enrgy\" is not a value of quote_id.account_id.industry",
        "row 3: a discount cannot be more than 100%",
        "row 4: tiers that split the quantity start at whole numbers",
        "row 6: it repeats row 5",
        "row 7: \"from\" must be a number, zero or more",
        "row 8: the value must be a number",
        "row 9: the table has 2 key columns, the row has 3",
    ]);
    // Строки прежние, пока не присланы новые; другие ключи без строк — отказ.
    let kept = u.ok("root", "PUT", &format!("price-rules/{id}"), Some(price_rule("Table", json!({ "value": table })))).await;
    assert_eq!(kept["row_count"], 3);
    let other = json!({ "value": { "kind": "table", "keys": ["product_id"] } });
    assert_eq!(u.refused("root", "PUT", &format!("price-rules/{id}"), Some(price_rule("Table", other)), "validation_failed").await, "rows");
    // Продуктов с одним именем два — которого из них скидка, неизвестно.
    u.create("root", "product", json!({ "name": "Seat" })).await;
    let twice = price_rule("Twice", json!({ "value": table, "rows": [{ "keys": ["Seat"], "value": 5 }] }));
    u.refused("root", "POST", "price-rules", Some(twice), "validation_failed").await;
}

/// Негодное правило не сохраняется: иначе оно ломало бы каждую квоту.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_wrong_price_rule_is_refused(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    add_price_rule(&u, "Taken", json!({})).await;
    let number = |value: Value| json!({ "value": { "kind": "number", "value": value } });
    let formula = |text: &str| json!({ "value": { "kind": "formula", "expression": text } });
    let table = |extra: Value| {
        let mut value = json!({ "kind": "table" });
        value.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        json!({ "value": value })
    };
    let cases = [
        ("taken", json!({}), "duplicate_value"),
        (" ", json!({}), "validation_failed"),
        ("R", number(json!(101)), "validation_failed"),
        ("R", number(json!(-1)), "validation_failed"),
        ("R", number(json!("1e3x")), "validation_failed"),
        ("R", json!({ "valid_from": "2027-02-30" }), "validation_failed"),
        ("R", json!({ "valid_from": "2027-02-02", "valid_to": "2027-02-01" }), "validation_failed"),
        ("R", json!({ "condition": when("nope", "1") }), "unknown_field"),
        ("R", json!({ "condition": when("quote_id.nope", "1") }), "unknown_field"),
        ("R", json!({ "condition": when("quantity.id", "1") }), "unknown_field"),
        ("R", json!({ "condition": when("quantity", "many") }), "invalid_filter"),
        ("R", json!({ "condition": { "conditions": [{ "field": "$record", "op": "new" }] } }), "unknown_field"),
        ("R", formula("quantity +"), "invalid_formula"),
        ("R", formula("\"text\""), "invalid_formula"),
        // Цена не зависит от самой себя, даже через итог квоты или сумму сделки.
        ("R", json!({ "condition": when("unit_price", "1") }), "circular_rule"),
        ("R", formula("quote_id.total / 100"), "circular_rule"),
        ("R", json!({ "condition": when("quote_id.opportunity_id.amount", "1") }), "circular_rule"),
        ("R", table(json!({ "keys": ["product_id", "product_id"] })), "validation_failed"),
        ("R", table(json!({ "keys": ["product_id", "quantity", "term", "name", "id"] })), "validation_failed"),
        ("R", table(json!({ "keys": ["product_id.description"] })), "validation_failed"),
        ("R", table(json!({ "measure": "months", "scope": "product" })), "validation_failed"),
        ("R", table(json!({ "measure": "amount", "tiers": "steps" })), "validation_failed"),
        ("R", table(json!({ "measure": "weight" })), "invalid_body"),
        ("R", json!({ "rows": [{ "value": 1 }] }), "validation_failed"),
    ];
    for (label, extra, code) in cases {
        u.refused("root", "POST", "price-rules", Some(price_rule(label, extra)), code).await;
    }
    let rules = u.ok("root", "GET", "price-rules", None).await;
    assert_eq!(rules["rules"].as_array().unwrap().len(), 1);
}

/// Поле, которое читает правило, не удалить; правка такого поля строки меняет цену, а смена формулы — нет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn price_rules_hold_the_fields_they_read(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    for field in ["grade", "extra"] {
        let field = json!({ "name": field, "type": "text", "label": field, "length": 20 });
        u.ok("root", "POST", "objects/quote_line/fields", Some(field)).await;
    }
    let field = json!({ "name": "is_gold", "type": "formula", "label": "Gold", "formula": { "expression": "grade = \"Gold\"", "result": "checkbox" } });
    u.ok("root", "POST", "objects/quote_line/fields", Some(field)).await;
    let condition = json!({ "conditions": [{ "field": "is_gold", "op": "eq", "value": true }] });
    let id = add_price_rule(&u, "Gold", json!({ "condition": condition })).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let line = json!({ "quote_id": quote, "pricebook_entry_id": s.setup, "quantity": 1, "grade": "Gold" });
    let line = format!("records/quote_line/{}", u.create("root", "quote_line", line).await);
    assert_eq!(u.ok("root", "GET", &line, None).await["unit_price"], 45.0);
    let plain = u.ok("root", "PATCH", &line, Some(json!({ "grade": "Silver" }))).await;
    assert_eq!(plain["unit_price"], 50.0);
    // Прайсовую цену освежает правка количества, но не постороннего поля.
    u.ok("root", "PATCH", &format!("records/pricebook_entry/{}", s.setup), Some(json!({ "unit_price": 70 }))).await;
    assert_eq!(u.ok("root", "PATCH", &line, Some(json!({ "grade": "Gold" }))).await["unit_price"], 45.0);

    let usage = u.ok("root", "GET", "objects/quote_line/fields/is_gold/usage", None).await;
    assert!(usage["blockers"].to_string().contains("Gold"), "{usage}");
    let (status, _) = u.call("root", "DELETE", "objects/quote_line/fields/is_gold", None).await;
    assert!(status.is_client_error());
    u.ok("root", "DELETE", "objects/quote_line/fields/extra", None).await;
    u.ok("root", "DELETE", &format!("price-rules/{id}"), None).await;
    u.ok("root", "DELETE", "objects/quote_line/fields/is_gold", None).await;
}

/// Правило читает шапку: её правка пересчитывает черновик, а замороженной квоте цену не меняет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_header_change_reprices_only_a_draft(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let acme = u.create("root", "account", json!({ "name": "Acme", "industry": "Energy" })).await;
    let other = u.create("root", "account", json!({ "name": "Other", "industry": "Banking" })).await;
    add_price_rule(&u, "Energy", json!({ "condition": when("quote_id.account_id.industry", "Energy") })).await;
    let quote = new_quote(&u, &s.deal, true).await;
    u.create("root", "quote_line", json!({ "quote_id": quote, "pricebook_entry_id": s.setup, "quantity": 1 })).await;
    let path = format!("records/quote/{quote}");
    let total = |answer: Value| answer["total"].as_f64().unwrap();
    // Цена та же, а правило другое: у черновика объяснение меняется вместе с ним.
    let shop_rule = add_price_rule(&u, "Shops", json!({ "condition": when("quote_id.account_id.industry", "Retail") })).await;
    let store = u.create("root", "account", json!({ "name": "Store", "industry": "Retail" })).await;
    for (account, label) in [(&store, "Shops"), (&acme, "Energy")] {
        assert_eq!(total(u.ok("root", "PATCH", &path, Some(json!({ "account_id": account }))).await), 45.0);
        let now = u.ok("root", "GET", &format!("quotes/{quote}/lines"), None).await;
        assert_eq!(step_labels(&now, 0), ["List price", label]);
    }
    u.ok("root", "DELETE", &format!("price-rules/{shop_rule}"), None).await;
    assert_eq!(deal_amount(&u, &s.deal).await, 45.0);
    // Предпросмотр шапки показывает то же до сохранения.
    let shown = json!({ "quote": { "account_id": other }, "preview": true });
    let shown = u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(shown)).await;
    assert_eq!(prices(&shown), ["1.0 x 50.0 = 50.0"]);
    assert_eq!(total(u.ok("root", "PATCH", &path, Some(json!({ "status": "Sent" }))).await), 45.0);
    let (_, refusal) = u.call("root", "PATCH", &path, Some(json!({ "account_id": other }))).await;
    assert_eq!(error_code(&refusal), "validation_failed");
    assert!(refusal["error"]["message"].as_str().unwrap().contains("frozen"), "{refusal}");
    // Правило переименовали: цена та же — это не повод отказать.
    let rule = u.ok("root", "GET", "price-rules", None).await["rules"][0]["id"].as_str().unwrap().to_string();
    let renamed = price_rule("Renamed", json!({ "condition": when("quote_id.account_id.industry", "Energy") }));
    u.ok("root", "PUT", &format!("price-rules/{rule}"), Some(renamed)).await;
    let twin = u.create("root", "account", json!({ "name": "Twin", "industry": "Energy" })).await;
    assert_eq!(total(u.ok("root", "PATCH", &path, Some(json!({ "account_id": twin }))).await), 45.0);
    let now = u.ok("root", "GET", &format!("quotes/{quote}/lines"), None).await;
    assert_eq!(step_labels(&now, 0), ["List price", "Energy"]);
    // То, что цен не касается, у отправленной квоты меняется.
    assert_eq!(total(u.ok("root", "PATCH", &path, Some(json!({ "account_id": acme, "status": "Accepted" }))).await), 45.0);
}

/// Копия берёт цены как есть, хотя правила с тех пор другие; правка копии считает по нынешним.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_copy_keeps_prices_of_past_rules(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let id = add_price_rule(&u, "Ten off", json!({})).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let lines = json!([{ "pricebook_entry_id": s.setup, "quantity": 2, "discount_amount": 5 }, { "pricebook_entry_id": s.seat, "quantity": 1 }]);
    let sent = u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(json!({ "lines": lines }))).await;
    assert_eq!(prices(&sent), ["2.0 x 40.0 = 80.0", "1.0 x 900.0 = 900.0"]);
    u.ok("root", "PUT", &format!("price-rules/{id}"), Some(price_rule("Half", json!({ "value": { "kind": "number", "value": 50 } })))).await;
    let copy = u.ok("root", "POST", &format!("quotes/{quote}/copy"), None).await["id"].as_str().unwrap().to_string();
    let read = u.ok("root", "GET", &format!("quotes/{copy}/lines"), None).await;
    assert_eq!(prices(&read), prices(&sent));
    assert_eq!(step_labels(&read, 0), ["List price", "Ten off", "Manual discount"]);
    let edit = json!({ "lines": [{ "id": read["lines"][0]["id"], "quantity": 3 }] });
    let edited = u.ok("root", "POST", &format!("quotes/{copy}/calculate"), Some(edit)).await;
    assert_eq!(prices(&edited), ["3.0 x 20.0 = 60.0", "1.0 x 500.0 = 500.0"]);
}

/// Ошибка цены соседней строки не даёт сохранить правку и называет ту строку.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_spoiled_neighbour_is_named(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let line = |entry: &str, extra: Value| {
        let mut line = json!({ "quote_id": quote, "pricebook_entry_id": entry, "quantity": 1 });
        line.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        line
    };
    let setup = u.create("root", "quote_line", line(&s.setup, json!({ "discount_amount": 48 }))).await;
    let seat = u.create("root", "quote_line", line(&s.seat, json!({}))).await;
    let name = u.ok("root", "GET", &format!("records/quote_line/{setup}"), None).await["name"].as_str().unwrap().to_string();
    add_price_rule(&u, "Ten off", json!({})).await;
    let (_, refusal) = u.call("root", "PATCH", &format!("records/quote_line/{seat}"), Some(json!({ "quantity": 2 }))).await;
    assert_eq!(error_code(&refusal), "negative_price");
    assert_eq!(refusal["error"]["message"], format!("line {name}: the discount is larger than the price"));
    // Пачка: строка другой квоты сохраняется.
    let other = new_quote(&u, &s.deal, false).await;
    let batch = json!({ "records": [
        { "id": seat, "quantity": 2 },
        { "quote_id": other, "pricebook_entry_id": s.seat, "quantity": 1 },
    ] });
    let answer = u.ok("root", "POST", "records/quote_line/batch", Some(batch)).await;
    assert_eq!(answer["results"][0]["error"]["code"], "negative_price", "{answer}");
    assert_eq!(answer["results"][1]["action"], "created", "{answer}");
    let deleted = u.call("root", "DELETE", &format!("records/quote_line/{seat}"), None).await;
    assert_eq!(error_code(&deleted.1), "negative_price");
    assert_eq!(u.listed("root", "quote_line").await.len(), 3);
}

/// Правила ведёт и не администратор — с правом роли; скрытых полей он в правиле не назовёт и не увидит.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_role_may_manage_price_rules(db: PgPool) {
    let u = Users::new(&db, &["root", "dana", "eve"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, false).await;
    u.create("root", "quote_line", json!({ "quote_id": quote, "pricebook_entry_id": s.setup, "quantity": 1 })).await;
    let condition = json!({ "condition": when("product_id.family", "Hardware") });
    let secret = add_price_rule(&u, "Secret", condition.clone()).await;
    let trial = json!({ "rule": price_rule("Try", json!({})), "quotes": [quote] });
    for (method, path, body) in [
        ("GET", "price-rules".to_string(), None),
        ("POST", "price-rules".into(), Some(price_rule("Mine", json!({})))),
        ("PUT", format!("price-rules/{secret}"), Some(price_rule("Mine", json!({})))),
        ("DELETE", format!("price-rules/{secret}"), None),
        ("GET", format!("price-rules/{secret}/rows"), None),
        ("PUT", "price-rules/order".into(), Some(json!({ "ids": [secret] }))),
        ("POST", "price-rules/try".into(), Some(trial.clone())),
    ] {
        u.refused("eve", method, &path, body, "forbidden").await;
    }
    let role = role_with(&u, "Pricing", json!({ "quote": { "read": true }, "quote_line": { "read": true }, "product": { "read": true } })).await;
    let role_path = format!("records/role/{role}");
    u.ok("root", "PATCH", &role_path, Some(json!({ "manage_pricing": true }))).await;
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["eve"]), Some(json!({ "role_id": role }))).await;
    assert_eq!(u.ok("eve", "GET", "me", None).await["manages_pricing"], true);
    assert_eq!(u.ok("dana", "GET", "me", None).await["manages_pricing"], false);

    set_fields(&u, &role, "product", json!({ "family": "none" })).await;
    set_fields(&u, &role, "quote_line", json!({ "unit_price": "none" })).await;

    // Поле скрыто от роли: условие чужого правила закрыто, своё с таким полем не сохранить.
    let rules = u.ok("eve", "GET", "price-rules", None).await;
    assert_eq!((&rules["rules"][0]["locked"], &rules["rules"][0]["condition"]), (&json!(true), &Value::Null));
    u.refused("eve", "PUT", &format!("price-rules/{secret}"), Some(price_rule("Mine", json!({}))), "forbidden").await;
    u.refused("eve", "DELETE", &format!("price-rules/{secret}"), None, "forbidden").await;
    u.refused("eve", "POST", "price-rules", Some(price_rule("Mine", condition)), "unknown_field").await;
    let formula = json!({ "value": { "kind": "formula", "expression": "LEN(product_id.family)" } });
    u.refused("eve", "POST", "price-rules", Some(price_rule("Mine", formula)), "invalid_formula").await;
    let far = json!({ "condition": when("quote_id.opportunity_id.name", "Deal") });
    u.refused("eve", "POST", "price-rules", Some(price_rule("Mine", far)), "forbidden").await;
    u.refused("eve", "POST", "price-rules/try", Some(trial), "forbidden").await;
    let mine = u.ok("eve", "POST", "price-rules", Some(price_rule("Mine", json!({ "condition": when("product_id.name", "Setup") })))).await;
    assert_eq!((&mine["last_modified_by"], &mine["locked"]), (&json!("eve"), &json!(false)));
    // Право только на правила: прайс-листы остаются за правами на объекты.
    u.refused("eve", "PATCH", &format!("records/pricebook_entry/{}", s.setup), Some(json!({ "unit_price": 1 })), "forbidden").await;
}

// ---------------------------------------------------------------------------
// Процедуры расчёта (MC-32, docs/price-procedures.md)
// ---------------------------------------------------------------------------

/// Процедура в запросе: как стандартная, поверх — `extra`.
fn procedure(label: &str, extra: Value) -> Value {
    let mut body = json!({ "label": label, "active": true, "steps": [
        { "kind": "price", "from": ["list"] }, { "kind": "rules" }, { "kind": "manual_discount" }, { "kind": "term" }] });
    body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    body
}

async fn add_procedure(u: &Users, label: &str, extra: Value) -> String {
    let made = u.ok("root", "POST", "price-procedures", Some(procedure(label, extra))).await;
    made["id"].as_str().unwrap().to_string()
}

fn procedure_labels(answer: &Value) -> Vec<&str> {
    answer["procedures"].as_array().unwrap().iter().map(|p| p["label"].as_str().unwrap()).collect()
}

/// Порядок шагов, наборы правил, условие шага и условие на квоту; правка шапки меняет процедуру.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_procedure_sets_the_order_of_pricing(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    add_price_rule(&u, "Half", json!({ "value": { "kind": "number", "value": 50 } })).await;
    add_price_rule(&u, "Fee", json!({ "set": " Fees ", "effect": "markup_amount", "value": { "kind": "number", "value": 10 } })).await;
    let quote = new_quote(&u, &s.deal, true).await;
    let path = format!("quotes/{quote}/calculate");
    let lines = json!([
        { "pricebook_entry_id": s.setup, "quantity": 1, "discount_amount": 5 },
        { "pricebook_entry_id": s.seat, "quantity": 1, "term": 2 },
    ]);
    // Стандартная берёт все правила, и с набором, и без.
    let standard = u.ok("root", "POST", &path, Some(json!({ "lines": lines }))).await;
    assert_eq!(prices(&standard), ["1.0 x 30.0 = 30.0", "1.0 x 510.0 = 1020.0"]);
    assert_eq!(step_labels(&standard, 0), ["List price", "Half", "Fee", "Manual discount"]);

    let steps = json!([
        { "kind": "price", "from": ["list"] },
        { "kind": "rules", "set": "Fees" },
        { "kind": "manual_discount" },
        { "kind": "rules", "condition": when("product_id.name", "Seat") },
    ]);
    let own = add_procedure(&u, "Own", json!({ "condition": when("description", "own"), "steps": steps })).await;
    // Подходящая под условие квота считается по-своему: срок не умножается, шаг с условием — только у Seat.
    let own_prices = ["1.0 x 55.0 = 55.0", "1.0 x 505.0 = 505.0"];
    let change = json!({ "quote": { "description": "own" } });
    let answer = u.ok("root", "POST", &path, Some(change)).await;
    assert_eq!(prices(&answer), own_prices);
    assert_eq!(step_labels(&answer, 0), ["List price", "Fee", "Manual discount"]);
    assert_eq!(step_labels(&answer, 1), ["List price", "Fee", "Half"]);
    let first = |answer: &Value| answer["pricing"][answer["lines"][0]["id"].as_str().unwrap()][0]["procedure"].clone();
    assert_eq!((first(&answer), first(&standard)), (json!("Own"), Value::Null));
    assert_eq!(deal_amount(&u, &s.deal).await, 560.0);
    // Повтор ничего не меняет, правка строки идёт по той же процедуре.
    let again = u.ok("root", "POST", &path, Some(json!({ "reprice": true }))).await;
    assert_eq!((prices(&again), &again["pricing"]), (own_prices.map(String::from).to_vec(), &answer["pricing"]));
    // В одной пачке — строки квот с разными процедурами.
    let other = new_quote(&u, &s.deal, false).await;
    let line = |quote: &str| json!({ "quote_id": quote, "pricebook_entry_id": s.seat, "quantity": 1, "term": 2 });
    u.ok("root", "POST", "records/quote_line/batch", Some(json!({ "records": [line(&quote), line(&other)] }))).await;
    let read = u.ok("root", "GET", &format!("quotes/{other}/lines"), None).await;
    assert_eq!(prices(&read), ["1.0 x 510.0 = 1020.0"]);
    let read = u.ok("root", "GET", &format!("quotes/{quote}/lines"), None).await;
    assert_eq!(prices(&read)[2], "1.0 x 505.0 = 505.0");

    // Первая по порядку подошедшая; выключенная не действует.
    let list_only = json!({ "steps": [{ "kind": "price", "from": ["list"] }] });
    let all = add_procedure(&u, "Everyone", list_only.clone()).await;
    let edit = json!({ "lines": [{ "id": read["lines"][2]["id"], "quantity": 2 }], "preview": true });
    assert_eq!(prices(&u.ok("root", "POST", &path, Some(edit.clone())).await)[2], "2.0 x 505.0 = 1010.0");
    let listed = u.ok("root", "PUT", "price-procedures/order", Some(json!({ "ids": [all, own] }))).await;
    assert_eq!(procedure_labels(&listed), ["Everyone", "Own", "Standard"]);
    assert_eq!(prices(&u.ok("root", "POST", &path, Some(edit.clone())).await)[2], "2.0 x 1000.0 = 2000.0");
    let mut off = procedure("Everyone", list_only);
    off["active"] = json!(false);
    u.ok("root", "PUT", &format!("price-procedures/{all}"), Some(off)).await;
    u.ok("root", "DELETE", &format!("price-procedures/{own}"), None).await;
    assert_eq!(prices(&u.ok("root", "POST", &path, Some(edit)).await), ["1.0 x 30.0 = 30.0", "1.0 x 510.0 = 1020.0", "2.0 x 510.0 = 2040.0"]);
}

/// «Остановить» останавливает правила своего шага, а не следующих.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_last_rule_stops_only_its_step(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let off = |value: i32, extra: Value| {
        let mut rule = json!({ "effect": "discount_amount", "value": { "kind": "number", "value": value } });
        rule.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        rule
    };
    add_price_rule(&u, "One", off(1, json!({ "last": true }))).await;
    add_price_rule(&u, "Two", off(2, json!({}))).await;
    add_price_rule(&u, "Four", off(4, json!({ "set": "Late" }))).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let line = json!({ "quote_id": quote, "pricebook_entry_id": s.setup, "quantity": 1 });
    let id = u.create("root", "quote_line", line).await;
    let path = format!("quotes/{quote}/calculate");
    let edit = |quantity: i32| Some(json!({ "lines": [{ "id": id, "quantity": quantity }] }));
    assert_eq!(prices(&u.ok("root", "POST", &path, edit(2)).await), ["2.0 x 49.0 = 98.0"]);
    add_procedure(&u, "Two waves", json!({ "steps": [
        { "kind": "price", "from": ["list"] }, { "kind": "rules" }, { "kind": "rules", "set": "Late" }] })).await;
    assert_eq!(prices(&u.ok("root", "POST", &path, edit(1)).await), ["1.0 x 45.0 = 45.0"]);
}

#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_wrong_procedure_is_refused(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    add_procedure(&u, "Taken", json!({})).await;
    let price = json!({ "kind": "price", "from": ["list"] });
    let steps = |rest: Value| {
        let mut all = vec![price.clone()];
        all.extend(rest.as_array().unwrap().iter().cloned());
        json!({ "steps": all })
    };
    for (label, extra, code) in [
        ("", json!({}), "validation_failed"),
        ("taken", json!({}), "duplicate_value"),
        ("Bad", json!({ "steps": [] }), "validation_failed"),
        ("Bad", json!({ "steps": [{ "kind": "rules" }] }), "validation_failed"),
        ("Bad", json!({ "steps": [{ "kind": "price" }] }), "validation_failed"),
        ("Bad", json!({ "steps": [{ "kind": "price", "from": ["list", "list"] }] }), "validation_failed"),
        ("Bad", json!({ "steps": [{ "kind": "price", "from": ["list"], "condition": when("product_id.name", "Seat") }] }), "validation_failed"),
        ("Bad", json!({ "steps": [{ "kind": "price", "from": ["moon"] }] }), "invalid_body"),
        ("Bad", steps(json!([{ "kind": "magic" }])), "invalid_body"),
        ("Bad", steps(json!([{ "kind": "rules" }, { "kind": "rules", "set": " " }])), "validation_failed"),
        ("Bad", steps(json!([{ "kind": "rules", "from": ["list"] }])), "validation_failed"),
        ("Bad", steps(json!([{ "kind": "term", "set": "A" }])), "validation_failed"),
        ("Bad", steps(json!([{ "kind": "manual_discount" }, { "kind": "manual_discount" }])), "validation_failed"),
        ("Bad", steps(json!([{ "kind": "term" }, { "kind": "rules" }])), "validation_failed"),
        ("Bad", steps(json!([{ "kind": "rules", "condition": when("nope", "x") }])), "unknown_field"),
        ("Bad", steps(json!([{ "kind": "rules", "condition": { "conditions": [{ "field": "unit_price", "op": "gt", "value": 1 }] } }])), "circular_rule"),
        ("Bad", json!({ "condition": when("nope", "x") }), "unknown_field"),
        ("Bad", json!({ "condition": { "conditions": [{ "field": "total", "op": "gt", "value": 1 }] } }), "circular_rule"),
        ("Bad", json!({ "condition": { "conditions": [{ "field": "created_by_id", "op": "me" }] } }), "invalid_filter"),
    ] {
        u.refused("root", "POST", "price-procedures", Some(procedure(label, extra)), code).await;
    }
    let listed = u.ok("root", "GET", "price-procedures", None).await;
    assert_eq!(procedure_labels(&listed), ["Taken", "Standard"]);
    // Стандартную не правят, не удаляют и не двигают.
    let standard = listed["procedures"][1]["id"].as_str().unwrap();
    let path = format!("price-procedures/{standard}");
    u.refused("root", "PUT", &path, Some(procedure("Mine", json!({}))), "standard_procedure").await;
    u.refused("root", "DELETE", &path, None, "standard_procedure").await;
    u.refused("root", "PUT", "price-procedures/order", Some(json!({ "ids": [standard, listed["procedures"][0]["id"]] })), "procedures_changed").await;
}

/// Поле, названное процедурой, не удалить и не замкнуть на цену; ведёт её роль с правом на цены.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_procedure_holds_its_fields_and_rights(db: PgPool) {
    let u = Users::new(&db, &["root", "eve"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let field = json!({ "name": "big", "label": "Big", "type": "formula", "formula": { "expression": "description = \"big\"", "result": "checkbox" } });
    u.ok("root", "POST", "objects/quote/fields", Some(field)).await;
    let condition = json!({ "conditions": [{ "field": "big", "op": "eq", "value": true }] });
    let id = add_procedure(&u, "Big", json!({ "condition": condition, "steps": [{ "kind": "price", "from": ["list"] }] })).await;
    let (_, refusal) = u.call("root", "DELETE", "objects/quote/fields/big", None).await;
    assert!(refusal.to_string().contains("price procedure \\\"Big\\\""), "{refusal}");
    let circle = json!({ "formula": "total > 5" });
    let (_, refusal) = u.call("root", "PATCH", "objects/quote/fields/big", Some(circle)).await;
    assert!(refusal.to_string().contains("price procedure"), "{refusal}");
    // Процедура зависит от поля за формулой: его правка в шапке пересчитывает квоту.
    let line = json!({ "quote_id": quote, "pricebook_entry_id": s.seat, "quantity": 1, "term": 2, "discount_percent": 10 });
    u.create("root", "quote_line", line).await;
    let read = || async { prices(&u.ok("root", "GET", &format!("quotes/{quote}/lines"), None).await) };
    assert_eq!(read().await, ["1.0 x 900.0 = 1800.0"]);
    u.ok("root", "PATCH", &format!("records/quote/{quote}"), Some(json!({ "description": "big" }))).await;
    assert_eq!(read().await, ["1.0 x 1000.0 = 1000.0"]);

    let trial = json!({ "procedure": procedure("Try", json!({})), "quotes": [quote] });
    for (method, path, body) in [
        ("GET", "price-procedures".to_string(), None),
        ("POST", "price-procedures".into(), Some(procedure("Mine", json!({})))),
        ("PUT", format!("price-procedures/{id}"), Some(procedure("Mine", json!({})))),
        ("DELETE", format!("price-procedures/{id}"), None),
        ("PUT", "price-procedures/order".into(), Some(json!({ "ids": [id] }))),
        ("POST", "price-procedures/try".into(), Some(trial)),
    ] {
        u.refused("eve", method, &path, body, "forbidden").await;
    }
    let role = role_with(&u, "Pricing", json!({ "quote": { "read": true }, "quote_line": { "read": true } })).await;
    u.ok("root", "PATCH", &format!("records/role/{role}"), Some(json!({ "manage_pricing": true }))).await;
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["eve"]), Some(json!({ "role_id": role }))).await;
    u.ok("eve", "POST", "price-procedures", Some(procedure("Mine", json!({ "active": false })))).await;
    set_fields(&u, &role, "quote", json!({ "big": "none" })).await;
    let listed = u.ok("eve", "GET", "price-procedures", None).await;
    let big = &listed["procedures"][0];
    assert_eq!((&big["locked"], &big["condition"], &big["steps"]), (&json!(true), &Value::Null, &Value::Null));
    u.refused("eve", "DELETE", &format!("price-procedures/{id}"), None, "forbidden").await;
}

/// Цена клиента идёт раньше прайса, пока действует, — его клиенту, модели и валюте; смена клиента в шапке её меняет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_contracted_price_goes_before_the_price_book(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let acme = u.create("root", "account", json!({ "name": "Acme" })).await;
    let other = u.create("root", "account", json!({ "name": "Other" })).await;
    let product = u.ok("root", "GET", &format!("records/pricebook_entry/{}", s.seat), None).await["product_id"].clone();
    let contract = |extra: Value| {
        let mut body = json!({ "account_id": acme, "product_id": product, "selling_model": "Term", "billing_period": "Year",
            "currency": "EUR", "unit_price": 700 });
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        body
    };
    u.create("root", "contracted_price", contract(json!({ "valid_to": "2020-12-31", "unit_price": 1 }))).await;
    u.create("root", "contracted_price", contract(json!({ "billing_period": "Month", "unit_price": 2 }))).await;
    u.create("root", "contracted_price", contract(json!({ "currency": "USD", "unit_price": 3 }))).await;
    let price = u.create("root", "contracted_price", contract(json!({ "valid_from": "2021-01-01" }))).await;
    u.refused("root", "POST", "records/contracted_price", Some(contract(json!({ "unit_price": 4 }))), "validation_failed").await;
    let volume = json!({ "base": "list", "value": { "kind": "number", "value": 10 } });
    add_price_rule(&u, "Of list", volume).await;

    let quote = new_quote(&u, &s.deal, true).await;
    u.ok("root", "PATCH", &format!("records/quote/{quote}"), Some(json!({ "account_id": acme }))).await;
    let lines = json!([{ "pricebook_entry_id": s.seat, "quantity": 2 }, { "pricebook_entry_id": s.setup, "quantity": 1 }]);
    let path = format!("quotes/{quote}/calculate");
    let answer = u.ok("root", "POST", &path, Some(json!({ "lines": lines }))).await;
    assert_eq!(prices(&answer), ["2.0 x 600.0 = 1200.0", "1.0 x 45.0 = 45.0"]);
    assert_eq!(step_labels(&answer, 0), ["List price", "Contracted price", "Of list"]);
    assert_eq!(step_labels(&answer, 1), ["List price", "Of list"]);
    assert_eq!((&answer["lines"][0]["list_price"], &answer["lines"][0]["contracted_price"]), (&json!(1000.0), &json!(700.0)));
    // Новая договорённость сама квоту не меняет, а смена клиента — меняет.
    u.ok("root", "PATCH", &format!("records/contracted_price/{price}"), Some(json!({ "unit_price": 800 }))).await;
    let line = answer["lines"][1]["id"].as_str().unwrap();
    let edited = u.ok("root", "POST", &path, Some(json!({ "lines": [{ "id": line, "quantity": 2 }] }))).await;
    assert_eq!(prices(&edited), ["2.0 x 600.0 = 1200.0", "2.0 x 45.0 = 90.0"]);
    let copy = u.ok("root", "POST", &format!("quotes/{quote}/copy"), None).await["id"].as_str().unwrap().to_string();
    let copied = u.ok("root", "GET", &format!("quotes/{copy}/lines"), None).await;
    assert_eq!((prices(&copied), &copied["lines"][0]["contracted_price"]), (prices(&edited), &json!(700.0)));
    let moved = u.ok("root", "POST", &path, Some(json!({ "quote": { "account_id": other } }))).await;
    assert_eq!(prices(&moved), ["2.0 x 900.0 = 1800.0", "2.0 x 45.0 = 90.0"]);
    assert_eq!(moved["lines"][0]["contracted_price"], Value::Null);
    let back = u.ok("root", "POST", &path, Some(json!({ "quote": { "account_id": acme } }))).await;
    assert_eq!(prices(&back), ["2.0 x 700.0 = 1400.0", "2.0 x 45.0 = 90.0"]);
    u.ok("root", "PATCH", &format!("records/quote/{quote}"), Some(json!({ "status": "Sent" }))).await;
    // Отправленной квоте клиента, а с ним и цену, не сменить.
    let (_, refusal) = u.call("root", "PATCH", &format!("records/quote/{quote}"), Some(json!({ "account_id": other }))).await;
    assert_eq!(error_code(&refusal), "validation_failed", "{refusal}");
}

/// Примерка процедуры: цены квоты до и после, в базе — ничего.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_procedure_is_tried_on_quotes(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, true).await;
    let line = json!({ "quote_id": quote, "pricebook_entry_id": s.seat, "quantity": 1, "term": 3, "discount_percent": 10 });
    u.create("root", "quote_line", line).await;
    let steps = json!({ "active": false, "steps": [{ "kind": "price", "from": ["list"] }, { "kind": "term" }] });
    let trial = json!({ "procedure": procedure("No discounts", steps), "quotes": [quote] });
    let answer = u.ok("root", "POST", "price-procedures/try", Some(trial)).await;
    let tried = &answer["quotes"][0];
    assert_eq!((&tried["before"], &tried["after"]), (&json!("2700.00"), &json!("3000.00")));
    assert_eq!(tried["lines"][0]["after"]["steps"][0]["procedure"], "No discounts");
    assert_eq!(procedure_labels(&u.ok("root", "GET", "price-procedures", None).await), ["Standard"]);
    assert_eq!(deal_amount(&u, &s.deal).await, 2700.0);
}

// ---------------------------------------------------------------------------
// Подписки (MC-32, docs/subscriptions.md)
// ---------------------------------------------------------------------------

/// Клиент со сделкой; места продаются по 1000 за год: от 5 — скидка 10 %, от 10 — 20 %, от 20 — 30 %.
async fn subscriber(u: &Users) -> (Shop, String) {
    let s = shop(u).await;
    let account = u.create("root", "account", json!({ "name": "Acme" })).await;
    u.ok("root", "PATCH", &format!("records/opportunity/{}", s.deal), Some(json!({ "account_id": account }))).await;
    let rows = json!([{ "from": 5, "value": 10 }, { "from": 10, "value": 20 }, { "from": 20, "value": 30 }]);
    add_price_rule(u, "Volume", json!({ "condition": when("product_id.name", "Seat"), "value": { "kind": "table" }, "rows": rows })).await;
    (s, account)
}

/// Продаёт строку на год с 1 января 2027 и отдаёт подписку.
async fn sell(u: &Users, deal: &str, line: Value) -> String {
    let quote = new_quote(u, deal, true).await;
    accept_with(u, &quote, json!([line])).await;
    let line = u.ok("root", "GET", &format!("quotes/{quote}/lines"), None).await["lines"][0]["id"].clone();
    subscription_with(u, "quote_line_id", &line).await["id"].as_str().unwrap().to_string()
}

async fn subscription_with(u: &Users, field: &str, value: &Value) -> Value {
    let list = u.ok("root", "GET", "records/subscription", None).await;
    let found = list["records"].as_array().unwrap().iter().find(|s| s[field] == *value);
    found.unwrap_or_else(|| panic!("no subscription with {field} = {value}: {list}")).clone()
}

async fn accept_with(u: &Users, quote: &str, lines: Value) -> Value {
    let body = json!({ "lines": lines, "quote": { "status": "Accepted" } });
    u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(body)).await
}

fn year(entry: &str, quantity: i32) -> Value {
    json!({ "pricebook_entry_id": entry, "quantity": quantity, "start_date": "2027-01-01", "term": 1 })
}

/// Квота о подписке: Id квоты и её строка.
async fn about(u: &Users, subscription: &str, kind: &str, start: Value) -> (String, Value) {
    let body = json!({ "subscriptions": [subscription], "kind": kind, "start_date": start });
    let made = u.ok("root", "POST", "subscriptions/quote", Some(body)).await;
    let quote = made["id"].as_str().unwrap().to_string();
    u.ok("root", "PATCH", &format!("records/quote/{quote}"), Some(json!({ "is_primary": true }))).await;
    let read = u.ok("root", "GET", &format!("quotes/{quote}/lines"), None).await;
    (quote, read["lines"][0].clone())
}

/// Что строка делает с подпиской: «вид: цена = сумма».
fn change(line: &Value) -> String {
    format!("{}: {} x {} = {}", line["change_type"].as_str().unwrap(), line["quantity"], line["unit_price"], line["total_price"])
}

async fn state(u: &Users, subscription: &str) -> String {
    let s = u.ok("root", "GET", &format!("records/subscription/{subscription}"), None).await;
    format!("{} {} x {} v{}", s["status"].as_str().unwrap(), s["quantity"], s["unit_price"], s["version"])
}

/// Купленное отменяется по цене подписки, новое количество считается по нынешнему прайсу; отмена возвращает
/// ровно неиспользованное.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_subscription_is_changed_and_cancelled(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (s, account) = subscriber(&u).await;
    let id = sell(&u, &s.deal, year(&s.seat, 9)).await;
    let bought = u.ok("root", "GET", &format!("records/subscription/{id}"), None).await;
    assert_eq!(state(&u, &id).await, "Active 9.0 x 900.0 v1");
    assert_eq!(
        [&bought["account_id"], &bought["start_date"], &bought["end_date"], &bought["list_price"], &bought["period_total"], &bought["currency"]],
        [&json!(account), &json!("2027-01-01"), &json!("2027-12-31"), &json!(1000.0), &json!(8100.0), &json!("EUR")]
    );
    assert_eq!(deal_amount(&u, &s.deal).await, 8100.0);

    // До конца 146 дней. По прежнему прайсу десятое место дало бы −40, по нынешнему — доплату.
    let (quote, line) = about(&u, &id, "change", json!("2027-08-08")).await;
    assert_eq!(change(&line), "No change: 9.0 x 900.0 = 0.0");
    assert_eq!((&line["end_date"], &line["term"]), (&json!("2027-12-31"), &Value::Null));
    let path = format!("quotes/{quote}/calculate");
    let ten = |preview: bool| Some(json!({ "lines": [{ "id": line["id"], "quantity": 10 }], "preview": preview }));
    let shown = u.ok("root", "POST", &path, ten(true)).await;
    assert_eq!(change(&shown["lines"][0]), "Increase: 10.0 x 800.0 = -40.0");
    u.ok("root", "PATCH", &format!("records/pricebook_entry/{}", s.seat), Some(json!({ "unit_price": 1100 }))).await;
    let grown = u.ok("root", "POST", &path, ten(false)).await;
    assert_eq!(change(&grown["lines"][0]), "Increase: 10.0 x 880.0 = 280.0");
    assert_eq!((&grown["lines"][0]["prior_quantity"], &grown["lines"][0]["prior_price"]), (&json!(9.0), &json!(900.0)));
    // Вернули количество — вернулась и прежняя цена; повтор ничего не меняет.
    let back = u.ok("root", "POST", &path, Some(json!({ "lines": [{ "id": line["id"], "quantity": 9 }], "preview": true }))).await;
    assert_eq!(change(&back["lines"][0]), "No change: 9.0 x 900.0 = 0.0");
    let again = u.ok("root", "POST", &path, Some(json!({ "reprice": true }))).await;
    assert_eq!((&again["lines"][0]["total_price"], &again["pricing"]), (&json!(280.0), &grown["pricing"]));

    // Вторая квота на ту же подписку, сделанная раньше, чем приняли первую.
    let (late, _) = about(&u, &id, "cancel", json!("2027-10-20")).await;
    accept_with(&u, &quote, json!([])).await;
    assert_eq!(state(&u, &id).await, "Active 10.0 x 880.0 v2");
    let accept = Some(json!({ "quote": { "status": "Accepted" } }));
    u.refused("root", "POST", &format!("quotes/{late}/calculate"), accept.clone(), "subscription_changed").await;
    assert_eq!(state(&u, &id).await, "Active 10.0 x 880.0 v2");

    // Возврат места через порог: 73 дня, 9 × 990 − 10 × 880.
    let (fewer, line) = about(&u, &id, "change", json!("2027-10-20")).await;
    let less = accept_with(&u, &fewer, json!([{ "id": line["id"], "quantity": 9 }])).await;
    assert_eq!(change(&less["lines"][0]), "Decrease: 9.0 x 990.0 = 22.0");
    // Обновлённая квота отмены: 9 × 990 × 73 / 365.
    let fresh = u.ok("root", "POST", &format!("quotes/{late}/calculate"), Some(json!({ "reprice": true }))).await;
    assert_eq!(change(&fresh["lines"][0]), "Cancellation: 0.0 x 990.0 = -1782.0");
    u.ok("root", "POST", &format!("quotes/{late}/calculate"), accept).await;
    assert_eq!(state(&u, &id).await, "Cancelled 0.0 x 990.0 v4");
    let deal = u.ok("root", "GET", &format!("records/quote/{late}"), None).await["opportunity_id"].as_str().unwrap().to_string();
    assert_eq!(deal_amount(&u, &deal).await, -1782.0);
    let changes = u.ok("root", "GET", &format!("subscriptions/{id}/changes"), None).await;
    let amounts: Vec<&str> = changes["changes"].as_array().unwrap().iter().map(|c| c["amount"].as_str().unwrap()).collect();
    assert_eq!(amounts, ["-1782.00", "22.00", "280.00", "8100.00"]);
    // Отменённую не меняют и не продлевают.
    for kind in ["change", "cancel", "renew"] {
        u.refused("root", "POST", "subscriptions/quote", Some(json!({ "subscriptions": [id], "kind": kind })), "validation_failed").await;
    }
}

/// Суммы неполного срока: возврат сходится с продажей до копейки, доплата — по разнице полных сумм.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn part_of_a_term_is_refunded_exactly(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (s, _) = subscriber(&u).await;
    let days = |quantity: i32, end: &str, discount: Value| {
        json!({ "pricebook_entry_id": s.seat, "quantity": quantity, "start_date": "2027-01-01", "end_date": end, "discount_percent": discount })
    };
    // 3 × 1000 × 122 / 365 = 1002,74.
    let id = sell(&u, &s.deal, days(3, "2027-05-02", Value::Null)).await;
    let (_, whole) = about(&u, &id, "cancel", json!("2027-01-01")).await;
    assert_eq!(whole["total_price"], -1002.74);
    let (_, half) = about(&u, &id, "cancel", json!("2027-03-03")).await;
    assert_eq!(half["total_price"], -501.37);
    // 5 → 7 мест по 810 на 100 дней: (5670 − 4050) × 100 / 365.
    let id = sell(&u, &s.deal, days(5, "2027-04-10", json!(10))).await;
    let (quote, line) = about(&u, &id, "change", json!("2027-01-01")).await;
    assert_eq!((change(&line), &line["discount_percent"]), ("No change: 5.0 x 810.0 = 0.0".into(), &json!(10.0)));
    let edit = |values: Value| {
        let mut line = json!({ "id": line["id"] });
        line.as_object_mut().unwrap().extend(values.as_object().unwrap().clone());
        Some(json!({ "lines": [line], "preview": true }))
    };
    let path = format!("quotes/{quote}/calculate");
    let more = u.ok("root", "POST", &path, edit(json!({ "quantity": 7 }))).await;
    assert_eq!(change(&more["lines"][0]), "Increase: 7.0 x 810.0 = 443.84");
    // Только скидка: 5 × (900 − 810) × 100 / 365.
    let terms = u.ok("root", "POST", &path, edit(json!({ "discount_percent": null }))).await;
    assert_eq!(change(&terms["lines"][0]), "New terms: 5.0 x 900.0 = 123.29");
}

/// Продление — новая подписка по нынешнему прайсу или цене клиента; продлить дважды нельзя.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_subscription_is_renewed(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (s, account) = subscriber(&u).await;
    let id = sell(&u, &s.deal, year(&s.seat, 12)).await;
    let part = json!({ "pricebook_entry_id": s.seat, "quantity": 1, "start_date": "2027-01-01", "end_date": "2027-04-10" });
    let short = sell(&u, &s.deal, part).await;
    u.ok("root", "PATCH", &format!("records/pricebook_entry/{}", s.seat), Some(json!({ "unit_price": 1100 }))).await;
    let both = json!({ "subscriptions": [id, short], "kind": "renew", "opportunity_id": s.deal });
    let quote = u.ok("root", "POST", "subscriptions/quote", Some(both)).await;
    assert_eq!(quote["opportunity_id"], json!(s.deal));
    let quote = quote["id"].as_str().unwrap();
    let read = u.ok("root", "GET", &format!("quotes/{quote}/lines"), None).await;
    assert_eq!(read["lines"].as_array().unwrap().iter().map(change).collect::<Vec<_>>(),
        ["Renewal: 12.0 x 880.0 = 10560.0", "Renewal: 1.0 x 1100.0 = 300.55"], "100 / 366: в этом году есть 29 февраля");
    let dates = |n: usize| (read["lines"][n]["start_date"].clone(), read["lines"][n]["end_date"].clone(), read["lines"][n]["term"].clone());
    assert_eq!(dates(0), (json!("2028-01-01"), Value::Null, json!(1)));
    assert_eq!(dates(1), (json!("2027-04-11"), json!("2027-07-19"), Value::Null));
    u.ok("root", "PATCH", &format!("records/quote/{quote}"), Some(json!({ "is_primary": true }))).await;
    accept_with(&u, quote, json!([{ "id": read["lines"][0]["id"], "quantity": 20 }])).await;
    let renewed = subscription_with(&u, "renewed_from_id", &json!(id)).await;
    assert_eq!([&renewed["quantity"], &renewed["unit_price"], &renewed["end_date"], &renewed["version"]],
        [&json!(20.0), &json!(770.0), &json!("2028-12-31"), &json!(1)]);
    // Старая живёт до своего конца и ещё меняется.
    assert_eq!(state(&u, &id).await, "Active 12.0 x 800.0 v1");

    // Цена клиента раньше прайса.
    let product = renewed["product_id"].clone();
    let contract = json!({ "account_id": account, "product_id": product, "selling_model": "Term", "billing_period": "Year",
        "currency": "EUR", "unit_price": 500 });
    u.create("root", "contracted_price", contract).await;
    let (again, line) = about(&u, &id, "renew", Value::Null).await;
    assert_eq!(change(&line), "Renewal: 12.0 x 400.0 = 4800.0");
    let accept = Some(json!({ "quote": { "status": "Accepted" } }));
    u.refused("root", "POST", &format!("quotes/{again}/calculate"), accept, "subscription_changed").await;
    let early = json!({ "subscriptions": [id], "kind": "renew", "start_date": "2027-06-01" });
    u.refused("root", "POST", "subscriptions/quote", Some(early), "validation_failed").await;
}

/// Нестандартная логика — процедурой и правилом: новая цена только добавленным местам, продление — от прежней цены.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_procedure_changes_the_subscription_logic(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (s, _) = subscriber(&u).await;
    let id = sell(&u, &s.deal, year(&s.seat, 9)).await;
    u.ok("root", "PATCH", &format!("records/pricebook_entry/{}", s.seat), Some(json!({ "unit_price": 1100 }))).await;
    let renewal = json!({ "conditions": [{ "field": "change_type", "op": "in", "value": ["Renewal", "Changed renewal"] }] });
    let steps = json!([
        { "kind": "price", "from": ["list"] },
        { "kind": "price", "from": ["subscription"], "condition": renewal },
        { "kind": "rules", "set": "Indexation" },
        { "kind": "amendment", "mode": "added_only" },
        { "kind": "term" },
    ]);
    add_procedure(&u, "Own", json!({ "steps": steps })).await;
    add_price_rule(&u, "Plus 4%", json!({ "set": "Indexation", "condition": renewal, "effect": "markup_percent",
        "value": { "kind": "number", "value": 4 } })).await;
    // 9 мест остаются по 900, десятое — по 1100: (9 × 900 + 1100) / 10.
    let (quote, line) = about(&u, &id, "change", json!("2027-01-01")).await;
    let more = accept_with(&u, &quote, json!([{ "id": line["id"], "quantity": 10 }])).await;
    assert_eq!(change(&more["lines"][0]), "Increase: 10.0 x 920.0 = 1100.0");
    assert_eq!(step_labels(&more, 0), ["List price", "Added units only"]);
    // Возврат — по цене подписки, без доплаты.
    let (quote, line) = about(&u, &id, "change", json!("2027-08-08")).await;
    let body = json!({ "lines": [{ "id": line["id"], "quantity": 9 }] });
    let less = u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(body)).await;
    assert_eq!(change(&less["lines"][0]), "Decrease: 9.0 x 920.0 = -368.0");
    let (_, line) = about(&u, &id, "renew", Value::Null).await;
    assert_eq!(change(&line), "Renewal: 10.0 x 956.8 = 9568.0");
}

/// Бессрочная: изменение считается за один период, продлевать её незачем.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn an_evergreen_subscription_changes_by_the_period(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (s, _) = subscriber(&u).await;
    let seat = u.ok("root", "GET", &format!("records/pricebook_entry/{}", s.seat), None).await;
    let entry = json!({ "pricebook_id": seat["pricebook_id"], "product_id": seat["product_id"], "unit_price": 100,
        "selling_model": "Evergreen", "billing_period": "Month" });
    let entry = u.create("root", "pricebook_entry", entry).await;
    let id = sell(&u, &s.deal, json!({ "pricebook_entry_id": entry, "quantity": 5, "start_date": "2027-01-01" })).await;
    let bought = u.ok("root", "GET", &format!("records/subscription/{id}"), None).await;
    assert_eq!((&bought["end_date"], &bought["period_total"]), (&Value::Null, &json!(450.0)));
    let (quote, line) = about(&u, &id, "change", json!("2027-03-15")).await;
    let more = accept_with(&u, &quote, json!([{ "id": line["id"], "quantity": 10 }])).await;
    assert_eq!(change(&more["lines"][0]), "Increase: 10.0 x 80.0 = 350.0");
    let (_, line) = about(&u, &id, "cancel", json!("2027-05-01")).await;
    assert_eq!(change(&line), "Cancellation: 0.0 x 80.0 = -800.0");
    u.refused("root", "POST", "subscriptions/quote", Some(json!({ "subscriptions": [id], "kind": "renew" })), "validation_failed").await;
}

/// Подписки создаёт только основная квота в «принятом» статусе — один раз; дальше она закрыта.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn an_accepted_quote_makes_subscriptions_once(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (s, account) = subscriber(&u).await;
    let count = || async { u.listed("root", "subscription").await.len() };
    let quote = new_quote(&u, &s.deal, false).await;
    let path = format!("records/quote/{quote}");
    let lines = json!([year(&s.seat, 1), { "pricebook_entry_id": s.setup, "quantity": 1 }]);
    let answer = accept_with(&u, &quote, lines).await;
    assert_eq!((count().await, &answer["quote"]["accepted_date"]), (0, &Value::Null));
    // Стала основной — принята; разовая продажа подпиской не становится.
    u.ok("root", "PATCH", &path, Some(json!({ "is_primary": true }))).await;
    assert_eq!(count().await, 1);
    assert_ne!(u.ok("root", "GET", &path, None).await["accepted_date"], Value::Null);
    u.ok("root", "PATCH", &path, Some(json!({ "description": "x" }))).await;
    assert_eq!(count().await, 1);
    for change in [json!({ "status": "Draft" }), json!({ "account_id": null })] {
        u.refused("root", "PATCH", &path, Some(change), "quote_accepted").await;
    }
    // Строки держит база, даже если правила проверки выключены.
    sqlx::query("UPDATE crm.validation_rule SET is_active = false").execute(&db).await.unwrap();
    let line = answer["lines"][0]["id"].as_str().unwrap();
    u.refused("root", "PATCH", &format!("records/quote_line/{line}"), Some(json!({ "quantity": 2 })), "quote_accepted").await;
    u.refused("root", "DELETE", &format!("records/quote_line/{line}"), None, "quote_accepted").await;
    let more = json!({ "quote_id": quote, "pricebook_entry_id": s.setup, "quantity": 1 });
    u.refused("root", "POST", "records/quote_line", Some(more), "quote_accepted").await;
    u.ok("root", "PATCH", &format!("records/quote_line/{line}"), Some(json!({ "description": "note" }))).await;
    // Саму квоту удалить и вернуть можно: подписка остаётся.
    u.ok("root", "DELETE", &path, None).await;
    u.ok("root", "POST", &format!("{path}/undelete"), None).await;
    assert_eq!(u.ok("root", "GET", &format!("quotes/{quote}/lines"), None).await["lines"].as_array().unwrap().len(), 2);
    assert_eq!(count().await, 1);

    // Своего статуса достаточно отметить; прежний без отметки ничего не значит.
    let statuses = u.ok("root", "GET", "objects/quote", None).await;
    let status = statuses["fields"].as_array().unwrap().iter().find(|f| f["name"] == "status").unwrap();
    let mut values = status["picklist_values"].clone();
    assert_eq!(values[2], json!({ "value": "Accepted", "label": "Accepted", "active": true, "default": false, "accepted": true }));
    values[2]["accepted"] = json!(false);
    values.as_array_mut().unwrap().push(json!({ "value": "Signed", "accepted": true }));
    let path = "objects/quote/fields/status/picklist-values";
    u.ok("root", "PUT", path, Some(values.clone())).await;
    // Редактор, который об отметке не знает, её не снимает.
    values.as_array_mut().unwrap().iter_mut().for_each(|v| { v.as_object_mut().unwrap().remove("accepted"); });
    u.ok("root", "PUT", path, Some(values)).await;
    let other = new_quote(&u, &s.deal, true).await;
    accept_with(&u, &other, json!([year(&s.seat, 1)])).await;
    assert_eq!(count().await, 1);
    u.ok("root", "PATCH", &format!("records/quote/{other}"), Some(json!({ "status": "Signed" }))).await;
    assert_eq!(count().await, 2);
    let wrong = json!([{ "value": "Hot", "accepted": true }]);
    u.refused("root", "PUT", "objects/lead/fields/rating/picklist-values", Some(wrong), "validation_failed").await;

    // Без клиента подписывать некого.
    let nobody = u.create("root", "opportunity", json!({ "name": "Nobody", "close_date": "2027-01-31", "stage": "Prospecting",
        "pricebook_id": u.ok("root", "GET", &format!("records/opportunity/{}", s.deal), None).await["pricebook_id"] })).await;
    let quote = new_quote(&u, &nobody, true).await;
    let body = json!({ "lines": [year(&s.seat, 1)], "quote": { "status": "Signed" } });
    u.refused("root", "POST", &format!("quotes/{quote}/calculate"), Some(body), "validation_failed").await;
    u.refused("root", "POST", "records/subscription", Some(json!({ "account_id": account })), "rejected").await;
}

/// Строку о подписке не приписать чужому клиенту, другому продукту, дважды или не в те дни.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_wrong_subscription_line_is_refused(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (s, _) = subscriber(&u).await;
    let id = sell(&u, &s.deal, year(&s.seat, 5)).await;
    let (quote, line) = about(&u, &id, "change", json!("2027-03-01")).await;
    let body = |quote: &str, extra: Value| {
        let mut body = json!({ "quote_id": quote, "subscription_id": id, "pricebook_entry_id": s.seat, "quantity": 6, "start_date": "2027-03-01" });
        body.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        Some(body)
    };
    let refused = |quote: String, extra: Value| {
        let (u, body) = (&u, body(&quote, extra));
        async move { u.refused("root", "POST", "records/quote_line", body, "validation_failed").await }
    };
    assert_eq!(refused(quote.clone(), json!({})).await, "subscription_id");
    let other = u.create("root", "account", json!({ "name": "Other" })).await;
    let foreign = new_quote(&u, &s.deal, false).await;
    let empty = new_quote(&u, &s.deal, false).await;
    u.ok("root", "PATCH", &format!("records/quote/{foreign}"), Some(json!({ "account_id": other }))).await;
    assert_eq!(refused(foreign, json!({})).await, "subscription_id");
    for (extra, field) in [
        (json!({ "pricebook_entry_id": s.setup }), "pricebook_entry_id"),
        (json!({ "start_date": "2026-12-31" }), "start_date"),
        (json!({ "start_date": "2028-01-01" }), "start_date"),
        (json!({ "is_renewal": true }), "start_date"),
        (json!({ "is_renewal": true, "start_date": null, "quantity": 0 }), "quantity"),
        (json!({ "subscription_id": null, "quantity": 0 }), "quantity"),
    ] {
        assert_eq!(refused(empty.clone(), extra.clone()).await, field, "{extra}");
    }
    let path = format!("records/quote_line/{}", line["id"].as_str().unwrap());
    u.refused("root", "PATCH", &path, Some(json!({ "subscription_id": null })), "validation_failed").await;
    // Конец — всегда конец подписки, клиент — всегда её.
    u.ok("root", "PATCH", &path, Some(json!({ "end_date": "2030-01-01", "term": 5 }))).await;
    assert_eq!(u.ok("root", "GET", &path, None).await["end_date"], "2027-12-31");
    u.refused("root", "PATCH", &format!("records/quote/{quote}"), Some(json!({ "account_id": other })), "validation_failed").await;
    // Копия квоты держит связь с подпиской и цену.
    u.ok("root", "PATCH", &path, Some(json!({ "quantity": 10 }))).await;
    let copy = u.ok("root", "POST", &format!("quotes/{quote}/copy"), None).await["id"].as_str().unwrap().to_string();
    let copied = u.ok("root", "GET", &format!("quotes/{copy}/lines"), None).await["lines"][0].clone();
    let source = u.ok("root", "GET", &path, None).await;
    assert_eq!((change(&copied), &copied["subscription_id"], &copied["prior_version"]), (change(&source), &json!(id), &json!(1)));
}

/// Изменение задним числом: квота, сделанная раньше, не вернёт клиенту больше, чем он заплатил, как её ни обновляй.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_change_before_the_last_one_is_refused(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (s, _) = subscriber(&u).await;
    let id = sell(&u, &s.deal, year(&s.seat, 9)).await;
    let (later, line) = about(&u, &id, "change", json!("2027-08-08")).await;
    let (early, early_line) = about(&u, &id, "cancel", json!("2027-03-01")).await;
    accept_with(&u, &later, json!([{ "id": line["id"], "quantity": 10 }])).await;
    let path = format!("quotes/{early}/calculate");
    let accept = json!({ "status": "Accepted" });
    let reprice = Some(json!({ "reprice": true }));
    assert_eq!(u.refused("root", "POST", &path, reprice.clone(), "validation_failed").await, "start_date");
    u.refused("root", "POST", &path, Some(json!({ "quote": accept })), "subscription_changed").await;
    // Другую строку править можно, но принять такую квоту — нельзя.
    let added = json!({ "lines": [{ "pricebook_entry_id": s.setup, "quantity": 1 }] });
    u.ok("root", "POST", &path, Some(added.clone())).await;
    let both = json!({ "lines": added["lines"], "quote": accept });
    u.refused("root", "POST", &path, Some(both), "subscription_changed").await;
    assert_eq!(state(&u, &id).await, "Active 10.0 x 800.0 v2");
    // С верного дня — ровно остаток: 8000 × 146 / 365.
    let moved = json!({ "lines": [{ "id": early_line["id"], "start_date": "2027-08-08" }], "quote": accept });
    let done = u.ok("root", "POST", &path, Some(moved)).await;
    assert_eq!(done["lines"][0]["total_price"], -3200.0);
    // Черновик об отменённой: пересчёт называет причину, строку можно убрать.
    let other = sell(&u, &s.deal, year(&s.seat, 5)).await;
    let (draft, line) = about(&u, &other, "change", json!("2027-02-01")).await;
    let (cancel, _) = about(&u, &other, "cancel", json!("2027-02-01")).await;
    accept_with(&u, &cancel, json!([])).await;
    let path = format!("quotes/{draft}/calculate");
    assert_eq!(u.refused("root", "POST", &path, reprice, "validation_failed").await, "subscription_id");
    u.ok("root", "POST", &path, Some(json!({ "delete": [line["id"]] }))).await;
}

/// Возврат — от того, что клиент заплатил на деле, а не от точных долей: процедура могла взять один период за весь срок
/// или неполный как целый.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_refund_follows_what_was_charged(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (s, _) = subscriber(&u).await;
    let own = |steps: Value| json!({ "steps": steps });
    let id = add_procedure(&u, "One period", own(json!([{ "kind": "price", "from": ["list"] }]))).await;
    let three = json!({ "pricebook_entry_id": s.seat, "quantity": 1, "start_date": "2027-01-01", "term": 3 });
    let subscription = sell(&u, &s.deal, three).await;
    for (start, refund) in [("2027-01-01", -1000.0), ("2029-01-01", -333.33)] {
        let (_, line) = about(&u, &subscription, "cancel", json!(start)).await;
        assert_eq!(line["total_price"], refund, "{start}");
    }
    u.ok("root", "DELETE", &format!("price-procedures/{id}"), None).await;
    let whole = json!([{ "kind": "price", "from": ["list"] }, { "kind": "term", "whole_periods": true }]);
    add_procedure(&u, "Whole", own(whole)).await;
    let days = json!({ "pricebook_entry_id": s.seat, "quantity": 1, "start_date": "2027-01-01", "end_date": "2027-04-10" });
    let subscription = sell(&u, &s.deal, days).await;
    for (start, refund) in [("2027-01-01", -1000.0), ("2027-02-20", -500.0), ("2027-04-10", -10.0)] {
        let (_, line) = about(&u, &subscription, "cancel", json!(start)).await;
        assert_eq!(line["total_price"], refund, "{start}");
    }
}

/// Изменение платит ту же долю, что возвращает отмена: оставшуюся часть взятого за весь срок.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_change_is_a_share_of_what_was_charged(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (s, _) = subscriber(&u).await;
    let one = json!([{ "kind": "price", "from": ["list"] }]);
    let whole = json!([{ "kind": "price", "from": ["list"] }, { "kind": "term", "whole_periods": true }]);
    let three = json!({ "pricebook_entry_id": s.seat, "quantity": 2, "start_date": "2027-01-01", "term": 3 });
    let days = json!({ "pricebook_entry_id": s.seat, "quantity": 2, "start_date": "2027-01-01", "end_date": "2027-04-10" });
    for (label, steps, sold, start, less, rest) in [
        ("One", one, three, "2029-01-01", -333.33, -333.34),
        ("Whole", whole, days, "2027-02-20", -500.0, -500.0),
    ] {
        let procedure = add_procedure(&u, label, json!({ "steps": steps })).await;
        let id = sell(&u, &s.deal, sold).await;
        let (quote, line) = about(&u, &id, "change", json!(start)).await;
        let done = accept_with(&u, &quote, json!([{ "id": line["id"], "quantity": 1 }])).await;
        assert_eq!(done["lines"][0]["total_price"], less, "{label}");
        // Вместе с отменой остатка — столько же, сколько вернула бы отмена сразу.
        let (_, line) = about(&u, &id, "cancel", json!(start)).await;
        assert_eq!(line["total_price"], rest, "{label}");
        u.ok("root", "DELETE", &format!("price-procedures/{procedure}"), None).await;
    }
}

/// Порог по сумме у изменения — за весь срок подписки: скидка за объём не пропадает к его концу.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn an_amount_tier_counts_the_whole_subscription(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let account = u.create("root", "account", json!({ "name": "Acme" })).await;
    u.ok("root", "PATCH", &format!("records/opportunity/{}", s.deal), Some(json!({ "account_id": account }))).await;
    let table = json!({ "kind": "table", "keys": [], "measure": "amount" });
    add_price_rule(&u, "Big", json!({ "value": table, "rows": [{ "keys": [], "from": 5000, "value": 10 }] })).await;
    let id = sell(&u, &s.deal, year(&s.seat, 5)).await;
    let (quote, line) = about(&u, &id, "change", json!("2027-12-02")).await;
    let body = json!({ "lines": [{ "id": line["id"], "quantity": 6 }] });
    let more = u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(body)).await;
    assert_eq!(change(&more["lines"][0]), "Increase: 6.0 x 900.0 = 73.97");
}

/// Принимают сменой статуса, а не любой правкой квоты, которая в нём уже стоит.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_quote_is_accepted_by_a_change_of_status(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (s, _) = subscriber(&u).await;
    let quote = new_quote(&u, &s.deal, true).await;
    let path = format!("records/quote/{quote}");
    let body = json!({ "lines": [year(&s.seat, 1)], "quote": { "status": "Sent" } });
    u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(body)).await;
    let marked = json!([{ "value": "Draft" }, { "value": "Sent", "accepted": true }, { "value": "Accepted" }]);
    u.ok("root", "PUT", "objects/quote/fields/status/picklist-values", Some(marked)).await;
    u.ok("root", "PATCH", &path, Some(json!({ "description": "x", "status": "Sent" }))).await;
    assert!(u.listed("root", "subscription").await.is_empty());
    u.ok("root", "PATCH", &path, Some(json!({ "status": "Accepted" }))).await;
    assert_eq!(u.listed("root", "subscription").await.len(), 1);
}

/// Корзина не меняет принятую квоту, но возвращает её и тогда, когда подписка с тех пор изменилась.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn the_recycle_bin_keeps_an_accepted_quote(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (s, account) = subscriber(&u).await;
    sqlx::query("UPDATE crm.validation_rule SET is_active = false").execute(&db).await.unwrap();
    let id = sell(&u, &s.deal, year(&s.seat, 9)).await;
    let (quote, line) = about(&u, &id, "change", json!("2027-03-01")).await;
    let spare = json!([{ "id": line["id"], "quantity": 10 }, { "pricebook_entry_id": s.setup, "quantity": 1 }]);
    let two = u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(json!({ "lines": spare }))).await;
    let spare = format!("records/quote_line/{}", two["lines"][1]["id"].as_str().unwrap());
    u.ok("root", "DELETE", &spare, None).await;
    let total = accept_with(&u, &quote, json!([])).await["quote"]["total"].clone();
    let (cancel, _) = about(&u, &id, "cancel", json!("2027-06-01")).await;
    accept_with(&u, &cancel, json!([])).await;
    u.refused("root", "POST", &format!("{spare}/undelete"), None, "quote_accepted").await;

    let path = format!("records/quote/{quote}");
    u.ok("root", "DELETE", &path, None).await;
    let own = format!("records/quote_line/{}?permanent=true", line["id"].as_str().unwrap());
    u.refused("root", "DELETE", &own, None, "quote_accepted").await;
    u.ok("root", "POST", &format!("{path}/undelete"), None).await;
    let back = u.ok("root", "GET", &format!("quotes/{quote}/lines"), None).await;
    assert_eq!((back["lines"].as_array().unwrap().len(), &back["quote"]["total"]), (1, &total));
    // Правило, которое читает шапку, принятую квоту не пересчитывает.
    add_price_rule(&u, "Note", json!({ "condition": when("quote_id.description", "x"), "value": { "kind": "number", "value": 5 } })).await;
    u.ok("root", "PATCH", &path, Some(json!({ "description": "x" }))).await;
    assert_eq!(u.ok("root", "GET", &format!("quotes/{quote}/lines"), None).await["quote"]["total"], total);
    add_price_rule(&u, "Line", json!({ "condition": when("description", "note"), "value": { "kind": "number", "value": 7 } })).await;
    u.ok("root", "PATCH", &format!("records/quote_line/{}", line["id"].as_str().unwrap()), Some(json!({ "description": "note" }))).await;
    assert_eq!(u.ok("root", "GET", &format!("quotes/{quote}/lines"), None).await["quote"]["total"], total);
    // И примерка про её изменение цен не выдумывает.
    let rule = json!({ "label": "T", "active": false, "condition": { "conditions": [] }, "effect": "discount_percent",
        "base": "current", "value": { "kind": "number", "value": 5 } });
    let tried = u.ok("root", "POST", "price-rules/try", Some(json!({ "rule": rule, "quotes": [quote] }))).await;
    assert!(tried["quotes"][0]["lines"][0]["after"]["error"].as_str().unwrap().contains("accepted"), "{tried}");

    // Окончательно удалить можно и подписку, и клиента: ссылки на них очищает база.
    let (draft, _) = about(&u, &sell(&u, &s.deal, year(&s.seat, 5)).await, "cancel", json!("2027-02-01")).await;
    for record in [format!("records/subscription/{id}"), format!("records/account/{account}")] {
        u.ok("root", "DELETE", &record, None).await;
        u.ok("root", "DELETE", &format!("{record}?permanent=true"), None).await;
    }
    assert_eq!(u.ok("root", "GET", &path, None).await["account_id"], Value::Null);
    // Черновик об удалённой не становится новой продажей ни от пересчёта, ни в копии; строку можно убрать.
    let path = format!("quotes/{draft}/calculate");
    let accept = json!({ "status": "Accepted" });
    let more = json!([{ "pricebook_entry_id": s.setup, "quantity": 1 }]);
    u.refused("root", "POST", &path, Some(json!({ "lines": more, "quote": accept })), "subscription_changed").await;
    let after = u.ok("root", "POST", &path, Some(json!({ "lines": more }))).await;
    assert_eq!(after["lines"][0]["change_type"], "Cancellation");
    u.refused("root", "POST", &path, Some(json!({ "reprice": true })), "validation_failed").await;
    u.refused("root", "POST", &format!("quotes/{draft}/copy"), None, "validation_failed").await;
    u.ok("root", "POST", &path, Some(json!({ "delete": [after["lines"][0]["id"]] }))).await;
    // Принятую отмену по-прежнему правят, удаляют и возвращают.
    let read = u.ok("root", "GET", &format!("quotes/{cancel}/lines"), None).await;
    let line = format!("records/quote_line/{}", read["lines"][0]["id"].as_str().unwrap());
    u.ok("root", "PATCH", &line, Some(json!({ "description": "x" }))).await;
    u.ok("root", "DELETE", &format!("records/quote/{cancel}"), None).await;
    u.ok("root", "POST", &format!("records/quote/{cancel}/undelete"), None).await;
    let back = u.ok("root", "GET", &format!("quotes/{cancel}/lines"), None).await;
    for name in ["id", "quantity", "unit_price", "total_price", "change_type", "prior_version", "term", "start_date", "end_date"] {
        assert_eq!(back["lines"][0][name], read["lines"][0][name], "{name}");
    }
    assert_eq!(back["quote"]["total"], read["quote"]["total"]);
}

/// Смена одной скидки, от которой цена не зависит, при `added_only` не стоит ничего и на миллионе мест.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn added_units_leave_the_bought_ones_alone(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let (s, _) = subscriber(&u).await;
    let steps = json!([{ "kind": "price", "from": ["list"] }, { "kind": "manual_discount" }, { "kind": "amendment", "mode": "added_only" }, { "kind": "term" }]);
    add_procedure(&u, "Own", json!({ "steps": steps })).await;
    let id = sell(&u, &s.deal, year(&s.seat, 700_000)).await;
    u.ok("root", "PATCH", &format!("records/pricebook_entry/{}", s.seat), Some(json!({ "unit_price": 1100.01 }))).await;
    let (quote, line) = about(&u, &id, "change", json!("2027-01-01")).await;
    accept_with(&u, &quote, json!([{ "id": line["id"], "quantity": 1_100_000 }])).await;
    let (quote, line) = about(&u, &id, "change", json!("2027-01-01")).await;
    let body = json!({ "lines": [{ "id": line["id"], "discount_percent": 5 }] });
    let same = u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(body)).await;
    assert_eq!((&same["lines"][0]["change_type"], &same["lines"][0]["total_price"]), (&json!("New terms"), &json!(0.0)));
}

/// Подписки и квоты по ним — по правам: чужого клиента и закрытых цен не видно.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn subscriptions_respect_rights(db: PgPool) {
    let u = Users::new(&db, &["root", "eve"]).await;
    let (s, _) = subscriber(&u).await;
    let id = sell(&u, &s.deal, year(&s.seat, 5)).await;
    let all = json!({ "read": true, "create": true, "edit": true });
    let role = role_with(&u, "Sales", json!({ "account": all, "opportunity": all, "quote": all, "quote_line": all,
        "pricebook": { "read": true }, "pricebook_entry": { "read": true }, "product": { "read": true } })).await;
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["eve"]), Some(json!({ "role_id": role }))).await;
    let ask = Some(json!({ "subscriptions": [id], "kind": "change", "start_date": "2027-02-01" }));
    u.refused("eve", "POST", "subscriptions/quote", ask.clone(), "forbidden").await;
    u.refused("eve", "GET", &format!("subscriptions/{id}/changes"), None, "forbidden").await;
    let mut objects = json!({ "account": all, "opportunity": all, "quote": all, "quote_line": all,
        "pricebook": { "read": true }, "pricebook_entry": { "read": true }, "product": { "read": true } });
    objects["subscription"] = json!({ "read": true });
    u.ok("root", "PUT", &format!("roles/{role}/permissions"), Some(json!({ "permissions": objects }))).await;
    u.open_fields(&role).await;
    set_fields(&u, &role, "subscription", json!({ "unit_price": "none", "period_total": "none" })).await;
    set_fields(&u, &role, "quote_line", json!({ "discount_percent": "none", "subscription_id": "read" })).await;
    let made = u.ok("eve", "POST", "subscriptions/quote", ask).await;
    let read = u.ok("root", "GET", &format!("quotes/{}/lines", made["id"].as_str().unwrap()), None).await;
    assert_eq!(change(&read["lines"][0]), "No change: 5.0 x 900.0 = 0.0");
    let changes = u.ok("eve", "GET", &format!("subscriptions/{id}/changes"), None).await;
    assert_eq!((&changes["changes"][0]["quantity"], &changes["changes"][0]["unit_price"], &changes["changes"][0]["amount"]),
        (&json!("5.00"), &Value::Null, &Value::Null));
    // Объяснение не называет цену, поле которой закрыто: ни в квоте, ни в примерке.
    let steps = json!([{ "kind": "price", "from": ["first_purchase", "list"] }, { "kind": "amendment" }, { "kind": "term" }]);
    add_procedure(&u, "First", json!({ "steps": steps })).await;
    let quote = made["id"].as_str().unwrap();
    let body = json!({ "lines": [{ "id": read["lines"][0]["id"], "quantity": 6 }] });
    let priced = u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(body)).await;
    assert_eq!(step_labels(&priced, 0), ["List price", "First purchase price"]);
    let explained = |answer: &Value| answer["pricing"].as_object().unwrap().len();
    let path = format!("quotes/{quote}/lines");
    set_fields(&u, &role, "quote_line", json!({ "discount_percent": "read", "prior_price": "none" })).await;
    assert_eq!(explained(&u.ok("eve", "GET", &path, None).await), 1);
    set_fields(&u, &role, "subscription", json!({ "list_price": "none" })).await;
    assert_eq!(explained(&u.ok("eve", "GET", &path, None).await), 0);
    u.ok("root", "PUT", "objects/account/sharing", Some(json!({ "sharing": "private" }))).await;
    let ask = Some(json!({ "subscriptions": [id], "kind": "cancel" }));
    u.refused("eve", "POST", "subscriptions/quote", ask, "not_found").await;
    u.refused("eve", "GET", &format!("subscriptions/{id}/changes"), None, "not_found").await;
}

/// Примерка показывает разницу от одного правила и ничего не оставляет.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_price_rule_is_tried_on_quotes(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, true).await;
    let lines = json!([{ "pricebook_entry_id": s.setup, "quantity": 2 }, { "pricebook_entry_id": s.seat, "quantity": 1 }]);
    u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(json!({ "lines": lines, "quote": { "status": "Sent" } }))).await;
    // Действует с тех пор, как квоту посчитали: в «было» уже входит.
    let known = add_price_rule(&u, "Ten off", json!({})).await;
    let setup = json!({ "active": false, "valid_from": "2999-01-01", "condition": when("product_id.name", "Setup"),
        "effect": "price", "value": { "kind": "table" }, "rows": [{ "from": 1, "value": 30 }] });
    let trial = json!({ "rule": price_rule("Fixed", setup), "quotes": [quote, quote] });
    let answer = u.ok("root", "POST", "price-rules/try", Some(trial.clone())).await;
    let tried = &answer["quotes"][0];
    assert_eq!(answer["quotes"].as_array().unwrap().len(), 1);
    assert_eq!((&tried["before"], &tried["after"], &tried["status"]), (&json!("990.00"), &json!("960.00"), &json!("Sent")));
    let setup = tried["lines"].as_array().unwrap().iter().find(|l| l["product"] == "Setup").unwrap();
    assert_eq!((&setup["before"]["total_price"], &setup["after"]["total_price"]), (&json!("90.00"), &json!("60.00")));
    assert_eq!(setup["after"]["steps"][2]["label"], "Fixed");
    // Правка действующего правила; ошибка цены видна у строки.
    let harsh = price_rule("Ten off", json!({ "effect": "discount_amount", "value": { "kind": "number", "value": 60 } }));
    let answer = u.ok("root", "POST", "price-rules/try", Some(json!({ "id": known, "rule": harsh, "quotes": [quote] }))).await;
    assert_eq!((&answer["quotes"][0]["before"], &answer["quotes"][0]["after"]), (&json!("990.00"), &Value::Null));
    assert!(answer["quotes"][0]["lines"].to_string().contains("below zero"), "{answer}");
    u.refused("root", "POST", "price-rules/try", Some(json!({ "rule": trial["rule"], "quotes": [] })), "validation_failed").await;

    let rules = u.ok("root", "GET", "price-rules", None).await;
    assert_eq!(rules["rules"].as_array().unwrap().iter().map(|r| &r["label"]).collect::<Vec<_>>(), ["Ten off"]);
    assert_eq!(deal_amount(&u, &s.deal).await, 1100.0);
}

/// Срок цены: сроки одной модели не пересекаются, а «Update prices» сменяет истёкшую действующей.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn an_expired_price_is_replaced_on_request(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let lines = json!([{ "pricebook_entry_id": s.seat, "quantity": 1 }]);
    let path = format!("quotes/{quote}/calculate");
    u.ok("root", "POST", &path, Some(json!({ "lines": lines }))).await;
    let entry = u.ok("root", "GET", &format!("records/pricebook_entry/{}", s.seat), None).await;
    let next = |from: Option<&str>| json!({ "pricebook_id": entry["pricebook_id"], "product_id": entry["product_id"], "unit_price": 1200,
        "selling_model": "Term", "billing_period": "Year", "valid_from": from });
    u.refused("root", "POST", "records/pricebook_entry", Some(next(None)), "duplicate_value").await;
    assert_eq!(u.refused("root", "POST", "records/pricebook_entry", Some(next(Some("2020-01-01"))), "validation_failed").await, "valid_from");
    let old = format!("records/pricebook_entry/{}", s.seat);
    let ended = u.ok("root", "PATCH", &old, Some(json!({ "valid_to": "2019-12-31" }))).await;
    assert_eq!(ended["on_sale"], false);
    let answer = u.ok("root", "POST", &path, Some(json!({ "reprice": true }))).await;
    assert_eq!((prices(&answer), answer["withdrawn"].as_array().unwrap().len()), (vec!["1.0 x 1000.0 = 1000.0".to_string()], 1));
    let fresh = u.ok("root", "POST", "records/pricebook_entry", Some(next(Some("2020-01-01")))).await;
    assert_eq!((&fresh["name"], &fresh["on_sale"]), (&json!("Seat (Retail, Term, Year, from 2020-01-01)"), &json!(true)));
    let answer = u.ok("root", "POST", &path, Some(json!({}))).await;
    assert_eq!(prices(&answer), ["1.0 x 1000.0 = 1000.0"], "сама собой цена не меняется");
    let answer = u.ok("root", "POST", &path, Some(json!({ "reprice": true }))).await;
    assert_eq!((prices(&answer), &answer["withdrawn"]), (vec!["1.0 x 1200.0 = 1200.0".to_string()], &json!([])));
    assert_eq!(answer["lines"][0]["pricebook_entry_id"], fresh["id"]);
    u.refused("root", "PATCH", &old, Some(json!({ "valid_to": "2020-01-01" })), "validation_failed").await;
}

/// Пачка принята не вся: сосед отвергнутой строки не остаётся с ценой, посчитанной вместе с ней.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_refused_line_leaves_no_trace_in_prices(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    add_price_rule(&u, "Volume", json!({ "value": { "kind": "table", "scope": "matching" }, "rows": [{ "from": 10, "value": 50 }] })).await;
    let limit = json!({ "label": "Limit", "message": "too many", "condition": { "conditions": [{ "field": "quantity", "op": "gt", "value": 50 }] } });
    u.ok("root", "POST", "objects/quote_line/rules", Some(limit)).await;
    let quote = new_quote(&u, &s.deal, true).await;
    let mut ids = Vec::new();
    for quantity in [1, 2] {
        ids.push(u.create("root", "quote_line", json!({ "quote_id": quote, "pricebook_entry_id": s.setup, "quantity": quantity })).await);
    }
    let rows = |many: Value| json!([{ "id": ids[0], "quantity": many }, { "id": ids[1], "description": "same" }]);
    let import = json!({ "mode": "upsert", "rows": rows(json!("100")) });
    for (path, body) in [("batch", json!({ "records": rows(json!(100)) })), ("import", import)] {
        let answer = u.ok("root", "POST", &format!("records/quote_line/{path}"), Some(body)).await;
        assert_eq!(outcomes(&answer), ["validation_failed", "updated"], "{path}");
        let now = u.ok("root", "GET", &format!("quotes/{quote}/lines"), None).await;
        assert_eq!(prices(&now), ["1.0 x 50.0 = 50.0", "2.0 x 50.0 = 100.0"], "{path}");
        assert_eq!(step_labels(&now, 1), ["List price"], "{path}");
        assert_eq!(deal_amount(&u, &s.deal).await, 150.0, "{path}");
    }
}

/// Сводное поле шапки становится известно только после записи строки: объяснение — той же цены, что сохранена.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn price_steps_follow_a_rollup_of_the_quote(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let units = json!({ "name": "units", "label": "Units", "type": "rollup",
        "rollup": { "object": "quote_line", "relationship": "quote_id", "function": "sum", "field": "quantity" } });
    u.ok("root", "POST", "objects/quote/fields", Some(units)).await;
    let many = json!({ "conditions": [{ "field": "quote_id.units", "op": "gte", "value": 10 }] });
    add_price_rule(&u, "Many", json!({ "condition": many })).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let line = u.create("root", "quote_line", json!({ "quote_id": quote, "pricebook_entry_id": s.setup, "quantity": 12 })).await;
    let path = format!("quotes/{quote}/lines");
    let now = u.ok("root", "GET", &path, None).await;
    assert_eq!((prices(&now), step_labels(&now, 0)), (vec!["12.0 x 45.0 = 540.0".into()], vec!["List price".into(), "Many".into()]));
    u.ok("root", "PATCH", &format!("records/quote_line/{line}"), Some(json!({ "quantity": 5 }))).await;
    let now = u.ok("root", "GET", &path, None).await;
    assert_eq!((prices(&now), step_labels(&now, 0)), (vec!["5.0 x 50.0 = 250.0".into()], vec!["List price".into()]));
}

/// Правило меняют, пока по нему считают: цена — по старому или по новому, но не по смеси двух.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_price_rule_waits_for_calculations(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root"]).await);
    let s = shop(&u).await;
    let table = |effect: &str, value: i32| {
        price_rule("Table", json!({ "effect": effect, "value": { "kind": "table" }, "rows": [{ "value": value }] }))
    };
    let rule = u.ok("root", "POST", "price-rules", Some(table("discount_percent", 10))).await["id"].as_str().unwrap().to_string();
    let quote = new_quote(&u, &s.deal, false).await;
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM crm.pricebook_entry WHERE id = $1 FOR UPDATE").bind(&s.setup).execute(&mut *tx).await.unwrap();
    let send = |method: &'static str, path: String, body: Value| {
        let u = u.clone();
        tokio::spawn(async move { u.ok("root", method, &path, Some(body)).await })
    };
    let line = json!({ "quote_id": quote, "pricebook_entry_id": s.setup, "quantity": 1 });
    let saving = send("POST", "records/quote_line".into(), line);
    wait_for_lock(&db, &saving).await;
    let changing = send("PUT", format!("price-rules/{rule}"), table("price", 42));
    let mut polls = 0;
    while !sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory')",
    )
    .fetch_one(&db)
    .await
    .unwrap()
    {
        polls += 1;
        assert!(polls < 500 && !changing.is_finished(), "the rule has changed under the calculation");
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    tx.commit().await.unwrap();
    assert_eq!(saving.await.unwrap()["unit_price"].as_f64(), Some(45.0));
    changing.await.unwrap();
    let again = u.ok("root", "POST", &format!("quotes/{quote}/calculate"), Some(json!({ "reprice": true }))).await;
    assert_eq!(prices(&again), ["1.0 x 42.0 = 42.0"]);
}

/// То, что сделало бы цену плавающей, не проходит и окольным путём: через формулу, «это я» или знак скидки.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_price_rule_stays_stable(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    let base = json!({ "name": "base", "label": "Base", "type": "formula", "formula": { "expression": "list_price", "result": "decimal" } });
    u.ok("root", "POST", "objects/quote_line/fields", Some(base)).await;
    let value = json!({ "effect": "price", "value": { "kind": "formula", "expression": "base * 0.9" } });
    let rule = add_price_rule(&u, "Base", value).await;
    let path = "objects/quote_line/fields/base";
    let circle = json!({ "formula": "BLANKVALUE(unit_price, list_price)" });
    let (status, answer) = u.call("root", "PATCH", path, Some(circle.clone())).await;
    assert_eq!((status, error_code(&answer)), (StatusCode::BAD_REQUEST, "invalid_formula"));
    assert!(answer["error"]["message"].as_str().unwrap().contains("price rule \"Base\""), "{answer}");
    // Идущих расчётов правка формулы не ждёт: ждала бы — встречное сохранение квоты замкнуло бы круг.
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock_shared(hashtext('crm.price_rule'))").execute(&mut *tx).await.unwrap();
    let change = u.ok("root", "PATCH", path, Some(json!({ "formula": "list_price * 1" })));
    tokio::time::timeout(std::time::Duration::from_secs(20), change).await.expect("the formula waits for calculations");
    tx.commit().await.unwrap();

    let mine = json!({ "condition": { "conditions": [{ "field": "quote_id.opportunity_id.owner_id", "op": "me" }] } });
    u.refused("root", "POST", "price-rules", Some(price_rule("Mine", mine)), "invalid_filter").await;

    // И «когда смотрели»: у каждого пользователя своё.
    let seen = json!({ "condition": { "conditions": [{ "field": "quote_id.last_viewed_date", "op": "not_empty" }] } });
    u.refused("root", "POST", "price-rules", Some(price_rule("Seen", seen)), "unknown_field").await;

    let negative = json!({ "value": { "kind": "formula", "expression": "0 - quantity" } });
    u.ok("root", "PUT", &format!("price-rules/{rule}"), Some(price_rule("Base", negative))).await;
    let quote = new_quote(&u, &s.deal, false).await;
    let line = json!({ "quote_id": quote, "pricebook_entry_id": s.setup, "quantity": 1 });
    u.refused("root", "POST", "records/quote_line", Some(line), "invalid_rule").await;
    u.ok("root", "DELETE", &format!("price-rules/{rule}"), None).await;
    u.ok("root", "PATCH", path, Some(circle)).await;
}

/// Запись из таблицы удалили или закрыли — правило всё равно можно выключить; выгрузка называет её по Id.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_price_table_outlives_its_records(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let ids = [u.create("root", "product", json!({ "name": "Old" })).await, u.create("root", "product", json!({ "name": "Twin" })).await];
    let table = json!({ "kind": "table", "keys": ["product_id"] });
    let rows = json!([{ "keys": [ids[0]], "value": 5 }, { "keys": [ids[1]], "value": 6 }]);
    let id = add_price_rule(&u, "Table", json!({ "value": table, "rows": rows })).await;
    u.create("root", "product", json!({ "name": "twin" })).await;
    let path = format!("price-rules/{id}/rows");
    assert_eq!(u.ok("root", "GET", &path, None).await["by_id"], json!([ids[1]]));
    u.ok("root", "DELETE", &format!("records/product/{}", ids[0]), None).await;
    let mut both = ids.clone();
    both.sort();
    assert_eq!(u.ok("root", "GET", &path, None).await["by_id"], json!(both));
    let off = price_rule("Table", json!({ "active": false, "value": table, "rows": rows }));
    assert_eq!(u.ok("root", "PUT", &format!("price-rules/{id}"), Some(off)).await["row_count"], 2);
    // Новому правилу удалённая запись не годится.
    u.refused("root", "POST", "price-rules", Some(price_rule("New", json!({ "value": table, "rows": rows }))), "validation_failed").await;
}

/// Примерка не показывает того, что скрыто от роли в самих записях.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_trial_hides_what_the_role_cannot_see(db: PgPool) {
    let u = Users::new(&db, &["root", "eve"]).await;
    let s = shop(&u).await;
    let quote = new_quote(&u, &s.deal, false).await;
    u.create("root", "quote_line", json!({ "quote_id": quote, "pricebook_entry_id": s.seat, "quantity": 1 })).await;
    let role = role_with(&u, "Pricing", json!({ "opportunity": { "read": true }, "quote": { "read": true }, "quote_line": { "read": true } })).await;
    u.ok("root", "PATCH", &format!("records/role/{role}"), Some(json!({ "manage_pricing": true }))).await;
    set_fields(&u, &role, "quote_line", json!({ "term": "none" })).await;
    set_fields(&u, &role, "quote", json!({ "currency": "none" })).await;
    u.ok("root", "PATCH", &format!("records/app_user/{}", u.ids["eve"]), Some(json!({ "role_id": role }))).await;
    let trial = json!({ "rule": price_rule("Try", json!({})), "quotes": [quote] });
    let tried = u.ok("eve", "POST", "price-rules/try", Some(trial)).await["quotes"][0].clone();
    assert_eq!((&tried["currency"], &tried["status"]), (&Value::Null, &json!("Draft")));
    let line = &tried["lines"][0];
    assert_eq!((&line["product"], &line["term"], &line["quantity"]), (&Value::Null, &Value::Null, &json!("1.00")));
    assert_eq!(line["after"]["unit_price"], "900.00");
}

/// Две цены одного продукта заводят одновременно: пересечься сроками они не могут и так.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn overlapping_prices_wait_for_each_other(db: PgPool) {
    let u = std::sync::Arc::new(Users::new(&db, &["root"]).await);
    let s = shop(&u).await;
    let old = u.ok("root", "GET", &format!("records/pricebook_entry/{}", s.setup), None).await;
    u.ok("root", "DELETE", &format!("records/pricebook_entry/{}", s.setup), None).await;
    let mut tx = db.begin().await.unwrap();
    sqlx::query("SELECT set_config('crm.user_id', $1, true)").bind(&u.ids["root"]).execute(&mut *tx).await.unwrap();
    sqlx::query("INSERT INTO crm.pricebook_entry (pricebook_id, product_id, unit_price, valid_from) VALUES ($1, $2, 1, '2021-01-01')")
        .bind(old["pricebook_id"].as_str())
        .bind(old["product_id"].as_str())
        .execute(&mut *tx)
        .await
        .unwrap();
    let entry = json!({ "pricebook_id": old["pricebook_id"], "product_id": old["product_id"], "unit_price": 2, "valid_from": "2022-01-01" });
    let sender = u.clone();
    let task = tokio::spawn(async move { sender.call("root", "POST", "records/pricebook_entry", Some(entry)).await });
    wait_for_lock(&db, &task).await;
    tx.commit().await.unwrap();
    let (status, answer) = task.await.unwrap();
    assert!(status.is_client_error() && answer.to_string().contains("overlap"), "{answer}");
}

/// Самая большая таблица больше обычного предела тела запроса.
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_full_price_table_is_saved(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let rows = |count: usize| -> Vec<Value> {
        (0..count).map(|n| json!({ "keys": [format!("{n:0>120}")], "from": 0, "value": 1 })).collect()
    };
    let rule = |count| price_rule("Big", json!({ "value": { "kind": "table", "keys": ["quote_id.name"] }, "rows": rows(count) }));
    let saved = u.ok("root", "POST", "price-rules", Some(rule(20_000))).await;
    assert_eq!(saved["row_count"], 20_000);
    let (status, body) = u.call("root", "POST", "price-rules", Some(rule(20_001))).await;
    assert_eq!((status, &body["error"]["field"]), (StatusCode::BAD_REQUEST, &json!("rows")));
}

/// Замер, не проверка: правка одной строки из тысячи при ста правилах.
#[ignore = "a measurement"]
#[sqlx::test(migrator = "mycrm_server::MIGRATOR")]
async fn a_large_quote_is_repriced_fast(db: PgPool) {
    let u = Users::new(&db, &["root"]).await;
    let s = shop(&u).await;
    for n in 0..100 {
        let extra = match n % 4 {
            0 => json!({ "value": { "kind": "table", "scope": "matching", "keys": ["product_id"] }, "rows": [{ "from": 1, "value": 0.1 }] }),
            1 => json!({ "condition": when("quote_id.account_id.industry", "Energy") }),
            2 => json!({ "value": { "kind": "formula", "expression": "IF(quantity > 5, 0.1, NULL)" } }),
            _ => json!({ "value": { "kind": "number", "value": 0.1 } }),
        };
        add_price_rule(&u, &format!("R{n}"), extra).await;
    }
    let quote = new_quote(&u, &s.deal, true).await;
    let path = format!("quotes/{quote}/calculate");
    let lines: Vec<Value> = (0..1000).map(|n| json!({ "pricebook_entry_id": s.seat, "quantity": n % 9 + 1 })).collect();
    let start = std::time::Instant::now();
    let answer = u.ok("root", "POST", &path, Some(json!({ "lines": lines }))).await;
    println!("create 1000: {:?}", start.elapsed());
    for (what, body) in [
        ("one line", json!({ "lines": [{ "id": answer["lines"][0]["id"], "quantity": 50 }] })),
        ("preview", json!({ "lines": [{ "id": answer["lines"][0]["id"], "quantity": 60 }], "preview": true })),
        ("reprice", json!({ "reprice": true })),
    ] {
        let start = std::time::Instant::now();
        u.ok("root", "POST", &path, Some(body)).await;
        println!("{what}: {:?}", start.elapsed());
    }
}
