//! Вход по имени пользователя и паролю, сессии в cookie.
//!
//! Пароль хранится как хэш argon2id (`crm.user_password`). После входа браузер
//! получает случайный токен в cookie `HttpOnly; SameSite=Strict`; в базе лежит
//! только SHA-256 токена (`crm.session`). Свой пароль меняет сам пользователь,
//! чужой задаёт администратор либо командная строка сервера (`set-password`).

use std::sync::OnceLock;

use argon2::Argon2;
use argon2::password_hash::{PasswordHasher, PasswordVerifier};
use axum::Json;
use axum::extract::{FromRequestParts, Path, Request, State};
use axum::http::header::{COOKIE, SET_COOKIE};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::PgPool;

use crate::AppState;
use crate::error::{ApiError, ApiJson};

pub const SESSION_COOKIE: &str = "mycrm_session";

/// Сессия живёт не дольше 30 дней и закрывается после 7 дней без запросов.
const SESSION_MAX_AGE_SECS: i64 = 30 * 24 * 3600;
const SESSION_IDLE_SECS: i64 = 7 * 24 * 3600;

pub const MIN_PASSWORD_CHARS: usize = 8;
/// Верхняя граница не даёт занять сервер хэшированием огромной строки.
pub const MAX_PASSWORD_BYTES: usize = 1024;

/// Пользователь (`crm.app_user`), от имени которого выполняется запрос.
/// Берётся из сессии; без действующей сессии API отвечает 401.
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
        let token = session_token(&parts.headers)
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
        .fetch_optional(&state.db)
        .await?;
        let (id, is_admin) =
            user.ok_or_else(|| ApiError::unauthorized("the session has ended, sign in again"))?;
        Ok(CurrentUser { id, is_admin })
    }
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

fn token_hash(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}

fn session_cookie(token: &str, max_age: i64, secure: bool) -> HeaderValue {
    let secure = if secure { "; Secure" } else { "" };
    let cookie =
        format!("{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={max_age}{secure}");
    HeaderValue::from_str(&cookie).expect("cookie is ASCII")
}

/// Открывает сессию пользователя и возвращает её токен — значение cookie.
pub async fn create_session(db: &PgPool, user_id: &str) -> Result<String, ApiError> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| internal("random generator", e))?;
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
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

fn internal(what: &str, err: impl std::fmt::Display) -> ApiError {
    tracing::error!(error = %err, "{what} failed");
    ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "internal server error")
}

/// Хэширование намеренно дорогое (десятки миллисекунд и 19 МБ памяти),
/// поэтому идёт в потоке для блокирующих задач.
async fn hash_password(password: String) -> Result<String, ApiError> {
    tokio::task::spawn_blocking(move || {
        Argon2::default().hash_password(password.as_bytes()).map(|hash| hash.to_string())
    })
    .await
    .map_err(|e| internal("password hashing", e))?
    .map_err(|e| internal("password hashing", e))
}

async fn verify_password(password: String, hash: String) -> Result<bool, ApiError> {
    tokio::task::spawn_blocking(move || {
        Argon2::default().verify_password(password.as_bytes(), hash.as_str()).is_ok()
    })
    .await
    .map_err(|e| internal("password check", e))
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
            SET password_hash = EXCLUDED.password_hash, changed_at = now(),
                failed_attempts = 0, locked_until = NULL",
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

enum Who<'a> {
    Username(&'a str),
    Id(&'a str),
}

enum PasswordCheck {
    /// Пароль верен; внутри — id пользователя.
    Ok(String),
    Wrong,
    /// Слишком много неудачных попыток: до конца паузы не подходит и верный пароль.
    Locked,
}

const WHO: &str = "u.id = p.user_id AND u.is_active AND NOT u.is_deleted
                   AND ($1::text IS NULL OR lower(u.username) = lower($1))
                   AND ($2::text IS NULL OR u.id = $2)";

/// Проверяет пароль активного пользователя.
///
/// Попытка сначала записывается в счётчик и только потом проверяется, так что
/// параллельные запросы не обходят паузу: между паузами не больше пяти попыток.
async fn check_password(db: &PgPool, who: Who<'_>, password: String) -> Result<PasswordCheck, ApiError> {
    let (username, id) = match who {
        Who::Username(username) => (Some(username), None),
        Who::Id(id) => (None, Some(id)),
    };
    let too_long = password.len() > MAX_PASSWORD_BYTES;
    let reserved: Option<(String, String)> = if too_long {
        None
    } else {
        sqlx::query_as(sqlx::AssertSqlSafe(format!(
            "UPDATE crm.user_password p
                SET failed_attempts = p.failed_attempts + 1,
                    locked_until = CASE WHEN (p.failed_attempts + 1) % 5 = 0
                                        THEN now() + interval '5 minutes' END
               FROM crm.app_user u
              WHERE {WHO} AND (p.locked_until IS NULL OR p.locked_until <= now())
          RETURNING p.user_id::text, p.password_hash"
        )))
        .bind(username)
        .bind(id)
        .fetch_optional(db)
        .await?
    };

    let Some((user_id, hash)) = reserved else {
        let locked: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT EXISTS (SELECT 1 FROM crm.user_password p, crm.app_user u
                             WHERE {WHO} AND p.locked_until > now())"
        )))
        .bind(username)
        .bind(id)
        .fetch_one(db)
        .await?;
        if locked {
            return Ok(PasswordCheck::Locked);
        }
        // Нет пользователя или пароля: считаем хэш всё равно, чтобы по времени
        // ответа нельзя было узнать, существует ли такое имя.
        if !too_long {
            verify_password(password, dummy_hash().await?).await?;
        }
        return Ok(PasswordCheck::Wrong);
    };

    if !verify_password(password, hash).await? {
        return Ok(PasswordCheck::Wrong);
    }
    sqlx::query("UPDATE crm.user_password SET failed_attempts = 0, locked_until = NULL WHERE user_id = $1")
        .bind(&user_id)
        .execute(db)
        .await?;
    Ok(PasswordCheck::Ok(user_id))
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

async fn user_json(db: &PgPool, user_id: &str) -> Result<Value, ApiError> {
    let user: Option<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('id', id, 'name', name, 'username', username, 'is_admin', is_admin,
                                  'system_user_id', crm.system_user_id(),
                                  'manages_pricing', crm.manages_pricing(id))
           FROM crm.app_user WHERE id = $1",
    )
    .bind(user_id)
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
    ApiJson(body): ApiJson<Login>,
) -> Result<Response, ApiError> {
    let user_id = match check_password(&state.db, Who::Username(body.username.trim()), body.password).await? {
        PasswordCheck::Ok(user_id) => user_id,
        PasswordCheck::Locked => return Err(too_many_attempts()),
        PasswordCheck::Wrong => {
            return Err(ApiError::new(
                StatusCode::UNAUTHORIZED,
                "invalid_credentials",
                "wrong username or password",
            ));
        }
    };

    // Заодно убираем сессии, которые уже никому не подойдут.
    sqlx::query(
        "DELETE FROM crm.session
          WHERE expires_at <= now() OR last_seen_at <= now() - make_interval(secs => $1)",
    )
    .bind(SESSION_IDLE_SECS as f64)
    .execute(&state.db)
    .await?;

    let token = create_session(&state.db, &user_id).await?;
    let user = user_json(&state.db, &user_id).await?;
    let cookie = session_cookie(&token, SESSION_MAX_AGE_SECS, state.secure_cookies);
    Ok(([(SET_COOKIE, cookie)], Json(user)).into_response())
}

/// `POST /api/auth/logout` — закрывает сессию из cookie, если она есть.
pub async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Result<Response, ApiError> {
    if let Some(token) = session_token(&headers) {
        sqlx::query("DELETE FROM crm.session WHERE token_hash = $1")
            .bind(token_hash(token))
            .execute(&state.db)
            .await?;
    }
    let cookie = session_cookie("", 0, state.secure_cookies);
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
    user: CurrentUser,
    headers: HeaderMap,
    ApiJson(body): ApiJson<ChangePassword>,
) -> Result<StatusCode, ApiError> {
    validate_new_password(&body.new_password).map_err(|e| e.with_field("new_password"))?;
    match check_password(&state.db, Who::Id(&user.id), body.current_password).await? {
        PasswordCheck::Ok(_) => {}
        PasswordCheck::Locked => return Err(too_many_attempts()),
        PasswordCheck::Wrong => {
            return Err(ApiError::bad_request("wrong_password", "the current password is wrong")
                .with_field("current_password"));
        }
    }
    set_password(&state.db, &user.id, &body.new_password, session_token(&headers)).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub struct SetPassword {
    password: String,
}

/// `PUT /api/users/{id}/password` — администратор задаёт пароль пользователю.
/// Сессии этого пользователя закрываются, блокировка после неудачных входов снимается.
pub async fn set_user_password(
    State(state): State<AppState>,
    user: CurrentUser,
    headers: HeaderMap,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<SetPassword>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    validate_new_password(&body.password).map_err(|e| e.with_field("password"))?;
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM crm.app_user WHERE id = $1 AND NOT is_deleted)")
            .bind(&id)
            .fetch_one(&state.db)
            .await?;
    if !exists {
        return Err(ApiError::not_found(format!("user \"{id}\" not found")));
    }
    // Сессия администратора остаётся, даже если пароль он задаёт самому себе.
    set_password(&state.db, &id, &body.password, session_token(&headers)).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `GET /api/me` — кто вошёл: `{"id", "name", "username", "is_admin", "system_user_id"}`;
/// `system_user_id` — Id служебного пользователя (`crm.system_user_id()`).
pub async fn me(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    user_json(&state.db, &user.id).await.map(Json)
}

/// Отклоняет изменяющие запросы, которые браузер отправил с чужого сайта.
///
/// Cookie сессии и так `SameSite=Strict`; это вторая линия защиты от CSRF,
/// закрывающая и соседние поддомены. Заголовок `Sec-Fetch-Site` ставит сам
/// браузер, страница подделать его не может; у клиентов вне браузера его нет.
pub async fn reject_cross_site(request: Request, next: Next) -> Response {
    let safe = matches!(*request.method(), Method::GET | Method::HEAD | Method::OPTIONS);
    let site = request.headers().get("sec-fetch-site").and_then(|v| v.to_str().ok());
    if !safe && !matches!(site, None | Some("same-origin") | Some("none")) {
        let body = json!({ "error": {
            "code": "cross_site_request",
            "message": "requests from other sites are not allowed",
            "field": null,
        }});
        return (StatusCode::FORBIDDEN, Json(body)).into_response();
    }
    next.run(request).await
}
