//! Вход для программ (MC-69, контракт — `docs/program-access.md`): токен пользователя в `Authorization: Bearer mcrm_…`.
//!
//! Токен действует от имени своего пользователя и с его правами, но только на маршрутах из [`FOR_PROGRAMS`]: на прочие он не
//! пускает и администратора. В базе — только SHA-256 токена; ни в журнал, ни в ошибку он не попадает.

use axum::Json;
use axum::extract::{FromRequestParts, MatchedPath, Path, Request, State};
use axum::http::header::AUTHORIZATION;
use axum::http::request::Parts;
use axum::http::{HeaderMap, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection, PgPool};

use crate::auth::{CurrentUser, random_token, token_hash};
use crate::error::{ApiError, ApiJson};
use crate::{AppState, begin_as, request_log};

const PREFIX: &str = "mcrm_";
const MAX_TOKENS: i64 = 20;
const MAX_DAYS: i32 = 3650;

/// Что доступно по токену: записи и описания объектов, а ещё сообщение о конце запуска флоу. Кнопок флоу здесь нет: флоу
/// запускали бы друг друга по кругу. Маршрута нет в списке — токен на него не пускает, поэтому новый
/// маршрут для программ закрыт, пока его не впишут сюда.
const FOR_PROGRAMS: &[(&str, &[Method])] = &[
    ("/api/me", &[Method::GET]),
    ("/api/names", &[Method::POST]),
    ("/api/search", &[Method::GET]),
    ("/api/phone-matches", &[Method::GET]),
    ("/api/objects", &[Method::GET]),
    ("/api/objects/{object}", &[Method::GET]),
    ("/api/records/{object}", &[Method::GET, Method::POST]),
    ("/api/records/{object}/columns", &[Method::GET]),
    ("/api/records/{object}/import", &[Method::POST]),
    ("/api/records/{object}/batch", &[Method::POST]),
    ("/api/records/{object}/batch-delete", &[Method::POST]),
    ("/api/records/{object}/by/{field}/{value}", &[Method::PUT]),
    ("/api/records/{object}/by/{field}/", &[Method::PUT]),
    ("/api/records/{object}/{id}", &[Method::GET, Method::PATCH, Method::DELETE]),
    ("/api/records/{object}/{id}/undelete", &[Method::POST]),
    ("/api/records/{object}/{id}/history", &[Method::GET]),
    ("/api/records/{object}/{id}/timeline", &[Method::GET]),
    ("/api/records/{object}/{id}/shares", &[Method::GET]),
    ("/api/records/{object}/{id}/shares/{recipient_id}", &[Method::PUT, Method::DELETE]),
    ("/api/records/{object}/{id}/approval", &[Method::GET, Method::POST]),
    ("/api/records/{object}/{id}/action-plans", &[Method::GET, Method::POST]),
    ("/api/records/{object}/{id}/action-plans/preview", &[Method::GET]),
    ("/api/flow-runs/{call}", &[Method::POST]),
];

/// Пользователь, от имени которого пришла программа; кладут в запрос только [`admit`] и шаг встроенного флоу
/// ([`crate::embedded_flows`]).
#[derive(Clone)]
pub struct Program {
    pub user: CurrentUser,
    /// Id токена.
    pub token: String,
}

/// Для маршрутов, где человеку делать нечего.
impl FromRequestParts<AppState> for Program {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
        if let Some(program) = parts.extensions.get::<Program>() {
            return Ok(program.clone());
        }
        CurrentUser::from_request_parts(parts, state).await?;
        Err(ApiError::new(StatusCode::FORBIDDEN, "only_for_programs", "only a program with an API token can do this"))
    }
}

/// Токен из заголовка `Authorization: Bearer`; негодный заголовок — пустой токен. `None` — заголовка нет, и решает сессия.
pub fn bearer(headers: &HeaderMap) -> Option<&str> {
    let mut sent = headers.get_all(AUTHORIZATION).iter().filter_map(|value| {
        let value = value.as_bytes().trim_ascii();
        let (scheme, token) = value.split_at(value.iter().position(u8::is_ascii_whitespace).unwrap_or(value.len()));
        scheme.eq_ignore_ascii_case(b"bearer").then(|| std::str::from_utf8(token).unwrap_or_default().trim())
    });
    let token = sent.next()?;
    Some(if sent.next().is_none() { token } else { "" })
}

/// Один ответ на любой негодный токен: почему он не подошёл, знать тому, кто его прислал, незачем.
pub fn refused() -> ApiError {
    ApiError::unauthorized("this API token is not accepted: ask an administrator for a new one")
}

fn is_for_programs(request: &Request) -> bool {
    let method = if request.method() == Method::HEAD { &Method::GET } else { request.method() };
    let path = request.extensions().get::<MatchedPath>().map(MatchedPath::as_str);
    FOR_PROGRAMS.iter().any(|(allowed, methods)| path == Some(*allowed) && methods.contains(method))
}

/// Пропускает запрос с токеном на маршруты для программ и отклоняет на остальных. Стоит перед всеми маршрутами, поэтому
/// закрывает и те, которые пользователя не спрашивают (вход, выход). Запрос без токена не меняет.
pub async fn admit(State(db): State<PgPool>, mut request: Request, next: Next) -> Response {
    let program = match (request.extensions().get::<Program>(), bearer(request.headers())) {
        (Some(program), _) => program.clone(),
        (None, None) => return next.run(request).await,
        (None, Some(token)) => match owner(&db, token).await {
            Ok(program) => program,
            Err(error) => return error.into_response(),
        },
    };
    request_log::by_user(&program.user.id);
    if !is_for_programs(&request) {
        let message = "an API token works only with records and descriptions of objects: sign in to the CRM to do this";
        return ApiError::new(StatusCode::FORBIDDEN, "not_for_programs", message).into_response();
    }
    request.extensions_mut().insert(program);
    next.run(request).await
}

/// Чей токен в запросе; для адресов вне этого API ([`crate::embedded_flows`]).
pub(crate) async fn by_token(db: &PgPool, headers: &HeaderMap) -> Result<CurrentUser, ApiError> {
    let program = owner(db, bearer(headers).ok_or_else(refused)?).await?;
    request_log::by_user(&program.user.id);
    Ok(program.user)
}

/// Чей токен. Читается из базы на каждый запрос: отзыв, срок и выключение пользователя действуют сразу.
async fn owner(db: &PgPool, token: &str) -> Result<Program, ApiError> {
    let secret = token.strip_prefix(PREFIX).unwrap_or_default();
    if secret.len() != 64 || !secret.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(refused());
    }
    // Время использования — не чаще раза в пять минут, как у сессии.
    let found: Option<(String, String, bool)> = sqlx::query_as(
        "WITH k AS (
             SELECT t.id, t.user_id, t.last_used_at, u.is_admin
               FROM crm.api_token t
               JOIN crm.app_user u ON u.id = t.user_id
              WHERE t.token_hash = $1
                AND (t.expires_at IS NULL OR t.expires_at > now())
                AND u.is_active AND NOT u.is_deleted
         ), touch AS (
             UPDATE crm.api_token t SET last_used_at = now()
               FROM k
              WHERE t.id = k.id
                AND (k.last_used_at IS NULL OR k.last_used_at < now() - interval '5 minutes')
         )
         SELECT id::text, user_id::text, is_admin FROM k",
    )
    .bind(token_hash(token))
    .fetch_optional(db)
    .await?;
    let (token, id, is_admin) = found.ok_or_else(refused)?;
    Ok(Program { user: CurrentUser { id, is_admin }, token })
}

// ---------------------------------------------------------------------------
// Токены пользователя: ведёт их администратор, и только из сессии
// ---------------------------------------------------------------------------

/// Токен в ответе: сам он виден лишь при создании.
const TOKEN_JSON: &str = "jsonb_build_object(
    'id', t.id, 'name', t.name, 'hint', t.hint, 'expires_at', t.expires_at, 'last_used_at', t.last_used_at, 'created_at', t.created_at,
    'created_by', (SELECT jsonb_build_object('id', c.id, 'name', c.name) FROM crm.app_user c WHERE c.id = t.created_by_id))";

/// Пользователь не из корзины. Его строка блокируется: токены считаются и создаются по очереди. Отдаёт `is_active` и
/// служебный ли он.
async fn lock_user(conn: &mut PgConnection, id: &str) -> Result<(bool, bool), ApiError> {
    sqlx::query_as("SELECT is_active, id = crm.system_user_id() FROM crm.app_user WHERE id = $1 AND NOT is_deleted FOR NO KEY UPDATE")
        .bind(id)
        .fetch_optional(conn)
        .await?
        .ok_or_else(|| ApiError::not_found(format!("user \"{id}\" not found")))
}

/// `GET /api/users/{id}/tokens` — `{"tokens": [{"id", "name", "hint", "expires_at", "last_used_at", "created_at", "created_by"}]}`,
/// новые сверху, и просроченные.
pub async fn list(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let tokens: Option<Value> = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT (SELECT coalesce(jsonb_agg({TOKEN_JSON} ORDER BY t.created_at DESC, t.id), '[]') FROM crm.api_token t WHERE t.user_id = u.id)
           FROM crm.app_user u WHERE u.id = $1 AND NOT u.is_deleted"
    )))
    .bind(&id)
    .fetch_optional(&state.db)
    .await?;
    let tokens = tokens.ok_or_else(|| ApiError::not_found(format!("user \"{id}\" not found")))?;
    Ok(Json(json!({ "tokens": tokens })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewToken {
    name: String,
    /// `null` — бессрочный. Пропущенный ключ — ошибка: бессрочным токен по забывчивости не станет.
    #[serde(deserialize_with = "Option::deserialize")]
    expires_in_days: Option<i32>,
}

/// `POST /api/users/{id}/tokens` — новый токен; только в этом ответе есть он сам (`token`).
pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<NewToken>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_admin()?;
    let invalid = |message: String, field: &str| ApiError::bad_request("validation_failed", message).with_field(field);
    let name = body.name.trim();
    if name.is_empty() || name.chars().count() > 80 {
        return Err(invalid("the name must have 1 to 80 characters".into(), "name"));
    }
    if body.expires_in_days.is_some_and(|days| !(1..=MAX_DAYS).contains(&days)) {
        return Err(invalid(format!("a token lives from 1 to {MAX_DAYS} days, or without an end"), "expires_in_days"));
    }

    let mut tx = begin_as(&state.db, &user.id).await?;
    let (is_active, is_system) = lock_user(&mut tx, &id).await?;
    if is_system {
        return Err(ApiError::bad_request("invalid_value", "the system user cannot have API tokens"));
    }
    if !is_active {
        return Err(ApiError::conflict("user_inactive", "this user is not active: a token would not work"));
    }
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.api_token WHERE user_id = $1").bind(&id).fetch_one(&mut *tx).await?;
    if count >= MAX_TOKENS {
        return Err(ApiError::bad_request("too_many_tokens", format!("a user can have at most {MAX_TOKENS} API tokens: revoke one first")));
    }
    let token = format!("{PREFIX}{}", random_token()?);
    let mut made: Value = sqlx::query_scalar(AssertSqlSafe(format!(
        "WITH t AS (INSERT INTO crm.api_token (user_id, name, token_hash, hint, expires_at, created_by_id)
                    VALUES ($1, $2, $3, $4, now() + make_interval(days => $5), $6) RETURNING *)
         SELECT {TOKEN_JSON} FROM t"
    )))
    .bind(&id)
    .bind(name)
    .bind(token_hash(&token))
    .bind(&token[token.len() - 4..])
    .bind(body.expires_in_days)
    .bind(&user.id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    made["token"] = token.into();
    Ok((StatusCode::CREATED, Json(made)))
}

/// `DELETE /api/users/{id}/tokens/{token_id}` — отзыв: следующий запрос с этим токеном получит 401.
pub async fn revoke(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((id, token_id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let revoked = sqlx::query("DELETE FROM crm.api_token WHERE user_id = $1 AND id::text = $2")
        .bind(&id)
        .bind(&token_id)
        .execute(&state.db)
        .await?
        .rows_affected();
    if revoked == 0 {
        return Err(ApiError::not_found("this API token does not exist: it may be revoked already"));
    }
    Ok(StatusCode::NO_CONTENT)
}
