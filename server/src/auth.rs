//! Вход по имени пользователя и паролю, сессии в cookie.
//!
//! Пароль хранится как хэш argon2id (`crm.user_password`). После входа браузер
//! получает случайный токен в cookie `HttpOnly; SameSite=Strict`; в базе лежит
//! только SHA-256 токена (`crm.session`). Свой пароль меняет сам пользователь,
//! чужой задаёт администратор либо командная строка сервера (`set-password`). Программы входят
//! по токену — [`crate::tokens`].

use std::sync::OnceLock;
use std::time::Duration;

use argon2::Argon2;
use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use axum::{Extension, Json};
use axum::extract::{FromRequestParts, Path, Request, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_SECURITY_POLICY, COOKIE, SET_COOKIE, X_CONTENT_TYPE_OPTIONS};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgExecutor, PgPool};
use tokio::sync::Semaphore;

use crate::AppState;
use crate::attempts::{Address, Attempts, Key};
use crate::error::{ApiError, ApiJson, internal};
use crate::request_log;
use crate::tokens::{self, Program};
use crate::web::Encrypted;

pub const SESSION_COOKIE: &str = "mycrm_session";

/// Сессия живёт не дольше 30 дней и закрывается после 7 дней без запросов.
const SESSION_MAX_AGE_SECS: i64 = 30 * 24 * 3600;
const SESSION_IDLE_SECS: i64 = 7 * 24 * 3600;

pub const MIN_PASSWORD_CHARS: usize = 8;
/// Верхняя граница не даёт занять сервер хэшированием огромной строки.
pub const MAX_PASSWORD_BYTES: usize = 1024;

/// Пользователь (`crm.app_user`), от имени которого выполняется запрос.
/// Берётся из сессии либо из токена программы ([`crate::tokens`]); без них API отвечает 401.
#[derive(Clone)]
pub struct CurrentUser {
    pub id: String,
    /// Признак читается из базы на каждый запрос: выдача и отзыв прав
    /// действуют сразу, без повторного входа.
    pub is_admin: bool,
}

impl CurrentUser {
    /// Для действий, доступных только администратору; остальным — 403.
    pub fn require_admin(&self) -> Result<(), ApiError> {
        if self.is_admin {
            Ok(())
        } else {
            Err(ApiError::forbidden("administrator rights are required"))
        }
    }
}

impl FromRequestParts<AppState> for CurrentUser {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        if let Some(Program { user, .. }) = parts.extensions.get() {
            return Ok(user.clone());
        }
        by_session(&state.db, &parts.headers).await
    }
}

/// Чья это сессия.
pub(crate) async fn by_session(db: &PgPool, headers: &HeaderMap) -> Result<CurrentUser, ApiError> {
    // Токен, которого никто не проверил, сессией не подменяют.
    if tokens::bearer(headers).is_some() {
        return Err(tokens::refused());
    }
    let token = session_token(headers)
        .ok_or_else(|| ApiError::unauthorized("sign in to continue"))?;
    // Время последнего запроса обновляется не чаще раза в пять минут,
    // чтобы чтение не превращалось в запись на каждый запрос.
    let user: Option<(String, bool)> = sqlx::query_as(
        "WITH s AS (
             SELECT s.token_hash, s.user_id, s.last_seen_at, u.is_admin
               FROM crm.session s
               JOIN crm.app_user u ON u.id = s.user_id
              WHERE s.token_hash = $1
                AND s.expires_at > now()
                AND s.last_seen_at > now() - make_interval(secs => $2)
                AND u.is_active AND NOT u.is_deleted
         ), touch AS (
             UPDATE crm.session t SET last_seen_at = now()
               FROM s
              WHERE t.token_hash = s.token_hash
                AND s.last_seen_at < now() - interval '5 minutes'
         )
         SELECT user_id::text, is_admin FROM s",
    )
    .bind(token_hash(token))
    .bind(SESSION_IDLE_SECS as f64)
    .fetch_optional(db)
    .await?;
    let (id, is_admin) =
        user.ok_or_else(|| ApiError::unauthorized("the session has ended, sign in again"))?;
    request_log::by_user(&id);
    Ok(CurrentUser { id, is_admin })
}

/// Токен сессии из заголовка `Cookie`, если он похож на выданный сервером.
fn session_token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().strip_prefix(SESSION_COOKIE)?.strip_prefix('='))
        .find(|token| token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub(crate) fn token_hash(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}

fn session_cookie(token: &str, max_age: i64, secure: bool) -> HeaderValue {
    let secure = if secure { "; Secure" } else { "" };
    let cookie =
        format!("{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age}{secure}");
    HeaderValue::from_str(&cookie).expect("cookie is ASCII")
}

/// 64 случайных шестнадцатеричных знака.
pub(crate) fn random_token() -> Result<String, ApiError> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| internal("random generator", e))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Открывает сессию пользователя и возвращает её токен — значение cookie.
pub async fn create_session(db: &PgPool, user_id: &str) -> Result<String, ApiError> {
    let token = random_token()?;
    sqlx::query(
        "INSERT INTO crm.session (token_hash, user_id, expires_at)
         VALUES ($1, $2, now() + make_interval(secs => $3))",
    )
    .bind(token_hash(&token))
    .bind(user_id)
    .bind(SESSION_MAX_AGE_SECS as f64)
    .execute(db)
    .await?;
    Ok(token)
}

/// Сколько паролей хэшировать сразу. Хэширование намеренно дорогое (десятки миллисекунд и 19 МБ памяти): без предела
/// поток входов занял бы память и потоки, в которых работают и триггеры.
const HASHING: usize = 4;
static HASHERS: Semaphore = Semaphore::const_new(HASHING);
const QUEUE_LIMIT: Duration = Duration::from_secs(20);

/// Выполняет `work` в потоке для блокирующих задач, когда подойдёт очередь.
async fn hashing<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, ApiError> {
    let Ok(turn) = tokio::time::timeout(QUEUE_LIMIT, HASHERS.acquire()).await else {
        return Err(ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "busy", "too many people are signing in: try again in a minute"));
    };
    let turn = turn.map_err(|e| internal("password hashing", e))?;
    tokio::task::spawn_blocking(move || {
        // Место занято, пока идёт работа, а не пока её ждут: браузер мог и отключиться.
        let _turn = turn;
        work()
    })
    .await
    .map_err(|e| internal("password hashing", e))
}

async fn hash_password(password: String) -> Result<String, ApiError> {
    hashing(move || Argon2::default().hash_password(password.as_bytes()).map(|hash| hash.to_string()))
        .await?
        .map_err(|e| internal("password hashing", e))
}

async fn verify_password(password: String, hash: String) -> Result<bool, ApiError> {
    hashing(move || Argon2::default().verify_password(password.as_bytes(), hash.as_str()).is_ok()).await
}

pub fn validate_new_password(password: &str) -> Result<(), ApiError> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        return Err(ApiError::bad_request(
            "weak_password",
            format!("the password must be at least {MIN_PASSWORD_CHARS} characters long"),
        ));
    }
    if password.len() > MAX_PASSWORD_BYTES {
        return Err(ApiError::bad_request("weak_password", "the password is too long"));
    }
    Ok(())
}

/// Задаёт пароль пользователя и закрывает его сессии, кроме `keep_session`.
pub async fn set_password(
    db: &PgPool,
    user_id: &str,
    password: &str,
    keep_session: Option<&str>,
) -> Result<(), ApiError> {
    validate_new_password(password)?;
    let hash = hash_password(password.to_string()).await?;
    let mut tx = db.begin().await?;
    sqlx::query(
        "INSERT INTO crm.user_password (user_id, password_hash) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE
            SET password_hash = EXCLUDED.password_hash, changed_at = now()",
    )
    .bind(user_id)
    .bind(hash)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM crm.session WHERE user_id = $1 AND token_hash IS DISTINCT FROM $2")
        .bind(user_id)
        .bind(keep_session.map(token_hash))
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(())
}

/// Проверяет пароль активного пользователя и возвращает его id; `None` — не подошёл. Во время паузы ([`Attempts`]) не
/// подходит и верный пароль. Ни ответ, ни его время не говорят, есть ли пользователь с таким именем.
async fn check_password(db: &PgPool, attempts: &Attempts, key: &Key, who: Who<'_>, password: String) -> Result<Option<String>, ApiError> {
    if !attempts.begin(key) {
        return Err(too_many_attempts());
    }
    if password.len() > MAX_PASSWORD_BYTES {
        return Ok(None);
    }
    let checked = async {
        let (username, id) = match who {
            Who::Username(username) => (Some(username), None),
            Who::Id(id) => (None, Some(id)),
        };
        let known: Option<(String, String)> = sqlx::query_as(
            "SELECT u.id::text, p.password_hash FROM crm.app_user u JOIN crm.user_password p ON p.user_id = u.id
              WHERE u.is_active AND NOT u.is_deleted
                AND ($1::text IS NULL OR lower(u.username) = lower($1)) AND ($2::text IS NULL OR u.id = $2)",
        )
        .bind(username)
        .bind(id)
        .fetch_optional(db)
        .await?;
        // Нет такого пользователя или пароля: хэш всё равно считается.
        let (id, hash) = match known {
            Some((id, hash)) => (Some(id), hash),
            None => (None, dummy_hash().await?),
        };
        Ok::<_, ApiError>(verify_password(password, hash).await?.then_some(id).flatten())
    };
    match checked.await {
        Ok(Some(id)) => {
            attempts.succeeded(key);
            Ok(Some(id))
        }
        Ok(None) => Ok(None),
        Err(e) => {
            attempts.undo(key);
            Err(e)
        }
    }
}

enum Who<'a> {
    Username(&'a str),
    Id(&'a str),
}

/// Имя для счёта попыток: регистр при входе не важен. Приводит его база, как и при поиске пользователя: у других правил
/// (`İ`) одно имя имело бы несколько счётчиков.
async fn name_key(db: &PgPool, username: &str) -> Result<[u8; 32], ApiError> {
    let name: String = sqlx::query_scalar("SELECT lower($1)").bind(username).fetch_one(db).await?;
    Ok(Sha256::digest(name.as_bytes()).into())
}

/// Готовит вход к работе: первый ответ о неизвестном имени не должен быть дольше остальных.
pub async fn prepare() -> Result<(), ApiError> {
    dummy_hash().await.map(drop)
}

async fn dummy_hash() -> Result<String, ApiError> {
    static DUMMY: OnceLock<String> = OnceLock::new();
    if let Some(hash) = DUMMY.get() {
        return Ok(hash.clone());
    }
    let hash = hash_password("no such user".to_string()).await?;
    Ok(DUMMY.get_or_init(|| hash).clone())
}

fn too_many_attempts() -> ApiError {
    ApiError::new(
        StatusCode::TOO_MANY_REQUESTS,
        "too_many_attempts",
        "too many failed attempts, try again in a few minutes",
    )
}

/// `flows` — работают ли встроенные флоу (`Health::flows`).
pub(crate) async fn user_json(db: impl PgExecutor<'_>, user_id: &str, flows: Option<bool>) -> Result<Value, ApiError> {
    let user: Option<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id', id, 'name', name, 'username', username, 'is_admin', is_admin,
                                  'system_user_id', crm.system_user_id(), 'currency', currency,
                                  'company_currency', (SELECT company_currency FROM crm.currency_settings),
                                  'manages_pricing', crm.manages_pricing(id), 'exports_accounting', crm.exports_accounting(id),
                                  'flows', $2::boolean)
           FROM crm.app_user WHERE id = $1",
    )
    .bind(user_id)
    .bind(flows)
    .fetch_optional(db)
    .await?;
    user.ok_or_else(|| ApiError::unauthorized("the user no longer exists"))
}

#[derive(Deserialize)]
pub struct Login {
    username: String,
    password: String,
}

/// `POST /api/auth/login` — открывает сессию и ставит её cookie.
pub async fn login(
    State(state): State<AppState>,
    Extension(attempts): Extension<Attempts>,
    Address(address): Address,
    encrypted: Option<Extension<Encrypted>>,
    ApiJson(body): ApiJson<Login>,
) -> Result<Response, ApiError> {
    let username = body.username.trim();
    let key = Key::SignIn(address, name_key(&state.db, username).await?);
    let Some(user_id) = check_password(&state.db, &attempts, &key, Who::Username(username), body.password).await? else {
        return Err(ApiError::new(StatusCode::UNAUTHORIZED, "invalid_credentials", "wrong username or password"));
    };

    // Заодно убираем сессии, которые уже никому не подойдут.
    sqlx::query(
        "DELETE FROM crm.session
          WHERE expires_at <= now() OR last_seen_at <= now() - make_interval(secs => $1)",
    )
    .bind(SESSION_IDLE_SECS as f64)
    .execute(&state.db)
    .await?;

    let user = user_json(&state.db, &user_id, state.health.flows()).await?;
    let token = create_session(&state.db, &user_id).await?;
    let cookie = session_cookie(&token, SESSION_MAX_AGE_SECS, state.secure_cookies || encrypted.is_some());
    Ok(([(SET_COOKIE, cookie)], Json(user)).into_response())
}

/// `POST /api/auth/logout` — закрывает сессию из cookie, если она есть.
pub async fn logout(
    State(state): State<AppState>,
    encrypted: Option<Extension<Encrypted>>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    if let Some(token) = session_token(&headers) {
        sqlx::query("DELETE FROM crm.session WHERE token_hash = $1")
            .bind(token_hash(token))
            .execute(&state.db)
            .await?;
    }
    let cookie = session_cookie("", 0, state.secure_cookies || encrypted.is_some());
    Ok((StatusCode::NO_CONTENT, [(SET_COOKIE, cookie)]).into_response())
}

#[derive(Deserialize)]
pub struct ChangePassword {
    current_password: String,
    new_password: String,
}

/// `POST /api/auth/password` — смена своего пароля. Остальные сессии
/// пользователя закрываются, текущая остаётся.
pub async fn change_password(
    State(state): State<AppState>,
    Extension(attempts): Extension<Attempts>,
    user: CurrentUser,
    headers: HeaderMap,
    ApiJson(body): ApiJson<ChangePassword>,
) -> Result<StatusCode, ApiError> {
    validate_new_password(&body.new_password).map_err(|e| e.with_field("new_password"))?;
    let key = Key::Change(user.id.clone());
    if check_password(&state.db, &attempts, &key, Who::Id(&user.id), body.current_password).await?.is_none() {
        return Err(ApiError::bad_request("wrong_password", "the current password is wrong").with_field("current_password"));
    }
    set_password(&state.db, &user.id, &body.new_password, session_token(&headers)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct SetPassword {
    password: String,
}

/// `PUT /api/users/{id}/password` — администратор задаёт пароль пользователю.
/// Сессии этого пользователя закрываются, пауза после неудачных входов снимается.
pub async fn set_user_password(
    State(state): State<AppState>,
    Extension(attempts): Extension<Attempts>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<SetPassword>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    validate_new_password(&body.password).map_err(|e| e.with_field("password"))?;
    let username: Option<Option<String>> = sqlx::query_scalar("SELECT username FROM crm.app_user WHERE id = $1 AND NOT is_deleted")
        .bind(&id)
        .fetch_optional(&state.db)
        .await?;
    let Some(username) = username else {
        return Err(ApiError::not_found(format!("user \"{id}\" not found")));
    };
    // До смены: не ответит база здесь — ничего не изменилось.
    let name = match username {
        Some(username) => Some(name_key(&state.db, &username).await?),
        None => None,
    };
    // Сессия администратора остаётся, даже если пароль он задаёт самому себе.
    set_password(&state.db, &id, &body.password, session_token(&headers)).await?;
    attempts.forget(&id, name);
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /api/me` — кто вошёл: `{"id", "name", "username", "is_admin", "system_user_id"}`;
/// `system_user_id` — Id служебного пользователя (`crm.system_user_id()`); `currency` — в чём он видит итоги, `null` — в
/// `company_currency`; `flows` — работают ли встроенные флоу, `null` — они выключены.
pub async fn me(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    user_json(&state.db, &user.id, state.health.flows()).await.map(Json)
}

/// Отклоняет изменяющие запросы, которые браузер отправил с чужого сайта.
///
/// Cookie сессии и так `SameSite=Strict`; это вторая линия защиты от CSRF,
/// закрывающая и соседние поддомены. Заголовок `Sec-Fetch-Site` ставит сам
/// браузер, страница подделать его не может; у клиентов вне браузера его нет.
pub async fn reject_cross_site(request: Request, next: Next) -> Response {
    if is_cross_site(request.method(), request.headers()) {
        let body = json!({ "error": {
            "code": "cross_site_request",
            "message": "requests from other sites are not allowed",
            "field": null,
        }});
        return (StatusCode::FORBIDDEN, Json(body)).into_response();
    }
    next.run(request).await
}

/// Изменение, которое браузер отправил с чужого сайта.
pub(crate) fn is_cross_site(method: &Method, headers: &HeaderMap) -> bool {
    let safe = matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS);
    let site = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok());
    !safe && !matches!(site, None | Some("same-origin") | Some("none"))
}

/// Заголовки безопасности каждого ответа API: данные клиентов не остаются в кэше браузера, а ответ не откроют страницей или во
/// фрейме чужого сайта.
pub async fn security_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static("default-src 'none'; frame-ancestors 'none'"));
    response
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    #[tokio::test(flavor = "multi_thread")]
    async fn passwords_are_hashed_a_few_at_a_time() {
        let (now, most) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let mut all = tokio::task::JoinSet::new();
        for _ in 0..5 * HASHING {
            let (now, most) = (now.clone(), most.clone());
            all.spawn(hashing(move || {
                most.fetch_max(now.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(20));
                now.fetch_sub(1, Ordering::SeqCst);
            }));
        }
        assert!(all.join_all().await.iter().all(Result::is_ok));
        let most = most.load(Ordering::SeqCst);
        assert!((2..=HASHING).contains(&most), "{most}");
    }
}
