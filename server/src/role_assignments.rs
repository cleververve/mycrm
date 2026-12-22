//! Назначения ролей всех пользователей разом (MC-22, `docs/user-roles.md`): массовое
//! назначение и снятие дополнительной роли, выгрузка перечня и история. Экранов у них
//! нет: ими пользуются CLI (`docs/cli.md`) и агент. Всё — только администратору. Роли
//! одного пользователя ведёт [`crate::user_roles`]; история пишется триггерами базы
//! (миграция 0037).

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::extract::{Query, State};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::ROLE_OBJECT;
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::records::page_bounds_within;
use crate::{AppState, begin_as};

/// Сколько назначений принимает один запрос.
const MAX_ASSIGNMENTS: usize = 200;
/// Страница перечня и истории: по умолчанию и не больше.
const DEFAULT_LIMIT: i64 = 200;
const MAX_LIMIT: i64 = 1000;

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
enum BulkAction {
    Assign,
    Unassign,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pair {
    /// Id или логин.
    user: String,
    /// Id или название.
    role: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BulkRequest {
    action: BulkAction,
    assignments: Vec<Pair>,
}

/// Id по тому, как его назвали: найденный либо ошибка строки.
pub(crate) type Found = HashMap<String, Result<String, ApiError>>;

/// `kind` — `user`, `role`, `group` или `member_group`; оно же поле ошибки.
pub(crate) fn unknown(kind: &'static str, text: &str) -> ApiError {
    let what = kind.trim_start_matches("member_");
    ApiError::bad_request("invalid_reference", format!("{what} \"{text}\" not found")).with_field(kind)
}

/// Пользователи по Id (и из корзины: что с такими делать, решает вызвавший) или логину.
pub(crate) async fn find_users(conn: &mut PgConnection, refs: &[&str]) -> Result<Found, ApiError> {
    let rows: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT r.ref, coalesce((SELECT u.id::text FROM crm.app_user u WHERE u.id = r.ref),
                                (SELECT u.id::text FROM crm.app_user u
                                  WHERE lower(u.username) = lower(r.ref) AND NOT u.is_deleted))
           FROM unnest($1::text[]) AS r (ref)",
    )
    .bind(refs)
    .fetch_all(conn)
    .await?;
    Ok(rows.into_iter().map(|(text, id)| { let id = id.ok_or_else(|| unknown("user", &text)); (text, id) }).collect())
}

/// Роли или группы (`object`) по Id (и из корзины) или названию без учёта регистра. Названия
/// могут повторяться: такое название — ошибка, а не первая попавшаяся запись. `kind` — как
/// их называет запрос ([`unknown`]).
pub(crate) async fn find_named(
    conn: &mut PgConnection,
    object: &'static str,
    kind: &'static str,
    refs: &[&str],
) -> Result<Found, ApiError> {
    let rows: Vec<(String, Option<String>, Vec<String>)> = sqlx::query_as(AssertSqlSafe(format!(
        "SELECT r.ref, (SELECT x.id::text FROM crm.{object} x WHERE x.id = r.ref),
                ARRAY(SELECT x.id::text FROM crm.{object} x
                       WHERE lower(btrim(x.name)) = lower(r.ref) AND NOT x.is_deleted LIMIT 2)
           FROM unnest($1::text[]) AS r (ref)",
    )))
    .bind(refs)
    .fetch_all(conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(text, id, mut named)| {
            let found = match (id, named.len()) {
                (Some(id), _) => Ok(id),
                (None, 1) => Ok(named.remove(0)),
                (None, 0) => Err(unknown(kind, &text)),
                (None, _) => Err(ApiError::bad_request(
                    "ambiguous_reference",
                    format!("several {}s are named \"{text}\"; use the Id", kind.trim_start_matches("member_")),
                )
                .with_field(kind)),
            };
            (text, found)
        })
        .collect())
}

pub(crate) fn distinct<'a>(items: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    items.collect::<HashSet<_>>().into_iter().collect()
}

/// `POST /api/role-assignments` — `{"action": "assign" | "unassign", "assignments":
/// [{"user", "role"}, …]}`, от 1 до 200. Ответ — `{"results": [...]}` в порядке запроса:
/// `{"user_id", "role_id", "result": "assigned" | "unassigned" | "unchanged"}` либо
/// `{"error"}`. Негодная строка остальным не мешает, повтор запроса ничего не меняет.
pub async fn change(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<BulkRequest>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    if body.assignments.is_empty() || body.assignments.len() > MAX_ASSIGNMENTS {
        return Err(ApiError::bad_request("invalid_body", format!("send from 1 to {MAX_ASSIGNMENTS} assignments")));
    }
    let assign = body.action == BulkAction::Assign;
    let pairs: Vec<(&str, &str)> = body.assignments.iter().map(|p| (p.user.trim(), p.role.trim())).collect();

    let mut tx = begin_as(&state.db, &user.id).await?;
    let users = find_users(&mut tx, &distinct(pairs.iter().map(|p| p.0))).await?;
    let roles = find_named(&mut tx, ROLE_OBJECT, "role", &distinct(pairs.iter().map(|p| p.1))).await?;
    let user_ids: Vec<&String> = users.values().flatten().collect();
    let role_ids: Vec<&String> = roles.values().flatten().collect();

    // Блокировки те же и в том же порядке, что у назначения одной роли (`user_roles::put`):
    // пользователи, затем роли. Внутри — по Id: два массовых запроса с общими людьми
    // идут по очереди, а не во взаимоблокировку.
    let locked: Vec<(String, Option<String>, bool)> = sqlx::query_as(
        "SELECT id::text, role_id::text, id = crm.system_user_id() FROM crm.app_user
          WHERE id = ANY ($1) AND NOT is_deleted ORDER BY id FOR NO KEY UPDATE",
    )
    .bind(&user_ids)
    .fetch_all(&mut *tx)
    .await?;
    let locked: HashMap<String, (Option<String>, bool)> =
        locked.into_iter().map(|(id, main, system)| (id, (main, system))).collect();
    // Снять можно и роль из корзины, назначить — нет. Снятие тоже берёт роль заранее: событие
    // истории сошлётся на неё, а окончательное удаление роли держит её и ждёт строк назначений.
    let lock_roles = if assign {
        "SELECT id::text FROM crm.role WHERE id = ANY ($1) AND NOT is_deleted ORDER BY id FOR SHARE"
    } else {
        "SELECT id::text FROM crm.role WHERE id = ANY ($1) ORDER BY id FOR KEY SHARE"
    };
    let live_roles: Vec<String> = sqlx::query_scalar(lock_roles).bind(&role_ids).fetch_all(&mut *tx).await?;
    let live_roles: HashSet<String> = live_roles.into_iter().collect();
    let current: Vec<(String, String)> = sqlx::query_as(
        "SELECT user_id::text, role_id::text FROM crm.user_role WHERE user_id = ANY ($1) AND role_id = ANY ($2)",
    )
    .bind(&user_ids)
    .bind(&role_ids)
    .fetch_all(&mut *tx)
    .await?;
    let mut current: HashSet<(String, String)> = current.into_iter().collect();

    let mut changed: (Vec<String>, Vec<String>) = Default::default();
    let mut outcome = |user_ref: &str, role_ref: &str| -> Result<Value, ApiError> {
        let user_id = users[user_ref].clone()?;
        let role_id = roles[role_ref].clone()?;
        let (main, is_system) = locked.get(&user_id).ok_or_else(|| unknown("user", user_ref))?;
        if !live_roles.contains(&role_id) {
            return Err(unknown("role", role_ref));
        }
        if assign && *is_system {
            return Err(ApiError::bad_request("invalid_value", "the system user cannot be given roles").with_field("user"));
        }
        let is_main = main.as_ref() == Some(&role_id);
        if is_main && !assign {
            return Err(ApiError::bad_request("invalid_value", "this is the user's main role; change it by editing the user")
                .with_field("role"));
        }
        let pair = (user_id, role_id);
        // Роль у пользователя уже есть, в том числе основной, — делать нечего.
        let differs = if assign { !is_main && current.insert(pair.clone()) } else { current.remove(&pair) };
        let result = match (differs, assign) {
            (false, _) => "unchanged",
            (true, true) => "assigned",
            (true, false) => "unassigned",
        };
        let (user_id, role_id) = pair;
        let answer = json!({ "user_id": user_id, "role_id": role_id, "result": result });
        if differs {
            changed.0.push(user_id);
            changed.1.push(role_id);
        }
        Ok(answer)
    };
    let results: Vec<Value> = pairs
        .iter()
        .map(|(user_ref, role_ref)| outcome(user_ref, role_ref).unwrap_or_else(|e| json!({ "error": e.body() })))
        .collect();

    if !changed.0.is_empty() {
        if assign {
            sqlx::query(
                "INSERT INTO crm.user_role (user_id, role_id, created_by_id)
                 SELECT p.user_id, p.role_id, $3 FROM unnest($1::text[], $2::text[]) AS p (user_id, role_id)",
            )
            .bind(&changed.0)
            .bind(&changed.1)
            .bind(&user.id)
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query(
                "DELETE FROM crm.user_role ur USING unnest($1::text[], $2::text[]) AS p (user_id, role_id)
                  WHERE ur.user_id = p.user_id AND ur.role_id = p.role_id",
            )
            .bind(&changed.0)
            .bind(&changed.1)
            .execute(&mut *tx)
            .await?;
        }
    }
    tx.commit().await?;
    Ok(Json(json!({ "results": results })))
}

#[derive(Deserialize)]
pub struct ListParams {
    user: Option<String>,
    role: Option<String>,
    limit: Option<i64>,
    /// `next` прежней страницы.
    after: Option<String>,
}

/// Отбор по пользователю и роли: их Id. Не нашлись — `400 invalid_reference`, а не
/// пустой перечень: опечатка не должна выглядеть как «ролей нет».
async fn narrowing(
    conn: &mut PgConnection,
    user: Option<&str>,
    role: Option<&str>,
) -> Result<(Option<String>, Option<String>), ApiError> {
    let user = match user.map(str::trim) {
        Some(text) => Some(find_users(conn, &[text]).await?.remove(text).expect("asked for it")?),
        None => None,
    };
    let role = match role.map(str::trim) {
        Some(text) => Some(find_named(conn, ROLE_OBJECT, "role", &[text]).await?.remove(text).expect("asked for it")?),
        None => None,
    };
    Ok((user, role))
}

pub(crate) fn bad_cursor(parameter: &'static str) -> ApiError {
    ApiError::bad_request("invalid_parameter", format!("\"{parameter}\" must be the \"next\" of the previous page"))
        .with_field(parameter)
}

/// `GET /api/role-assignments?user=&role=&limit=&after=` — `{"assignments": [...],
/// "next"}`: действующие назначения, основные и дополнительные, пользователей не из
/// корзины. Порядок — по Id пользователя и роли: страницы не сбиваются, когда между
/// ними перечень меняют.
pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(params): Query<ListParams>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let (limit, _) = page_bounds_within(params.limit, None, DEFAULT_LIMIT, MAX_LIMIT)?;
    let after = match params.after.as_deref() {
        None => None,
        Some(text) => Some(text.split_once('-').ok_or_else(|| bad_cursor("after"))?),
    };
    let mut tx = begin_as(&state.db, &user.id).await?;
    let (user_id, role_id) = narrowing(&mut tx, params.user.as_deref(), params.role.as_deref()).await?;
    // Не подготовленный: после пяти страниц на соединении база взяла бы общий план, а он на
    // десятках тысяч пользователей перебирает всех на каждое назначение (20 с вместо 0,1 с).
    let mut rows: Vec<Value> = sqlx::query_scalar(
        "WITH page AS (
             SELECT * FROM (
                 SELECT u.id AS user_id, u.role_id, true AS main, NULL::text AS created_by_id, NULL::timestamptz AS created_date
                   FROM crm.app_user u WHERE u.role_id IS NOT NULL
                 UNION ALL
                 SELECT ur.user_id, ur.role_id, false, ur.created_by_id, ur.created_date FROM crm.user_role ur) a
              WHERE ($1::text IS NULL OR a.user_id = $1) AND ($2::text IS NULL OR a.role_id = $2)
                AND ($3::text IS NULL OR (a.user_id, a.role_id) > ($3, $4))
                AND EXISTS (SELECT 1 FROM crm.app_user x WHERE x.id = a.user_id AND NOT x.is_deleted)
              ORDER BY a.user_id, a.role_id LIMIT $5)
         SELECT jsonb_build_object(
                    'user_id', u.id, 'user_name', u.name, 'username', u.username, 'role_id', r.id, 'role_name', r.name,
                    'role_deleted', r.is_deleted, 'main', p.main,
                    'created_by_id', c.id, 'created_by_name', c.name, 'created_date', p.created_date)
           FROM page p
           JOIN crm.app_user u ON u.id = p.user_id
           JOIN crm.role r ON r.id = p.role_id
           LEFT JOIN crm.app_user c ON c.id = p.created_by_id
          ORDER BY p.user_id, p.role_id",
    )
    .persistent(false)
    .bind(&user_id)
    .bind(&role_id)
    .bind(after.map(|a| a.0))
    .bind(after.map(|a| a.1))
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let next = next_page(&mut rows, limit).map(|last| {
        let id = |key: &str| last[key].as_str().unwrap_or_default().to_string();
        format!("{}-{}", id("user_id"), id("role_id"))
    });
    Ok(Json(json!({ "assignments": rows, "next": next })))
}

/// Строка сверх страницы отбрасывается и значит, что дальше ещё есть; ответ — последняя
/// строка страницы, с которой продолжать.
pub(crate) fn next_page(rows: &mut Vec<Value>, limit: i64) -> Option<&Value> {
    if rows.len() as i64 <= limit {
        return None;
    }
    rows.pop();
    rows.last()
}

#[derive(Deserialize)]
pub struct HistoryParams {
    user: Option<String>,
    role: Option<String>,
    limit: Option<i64>,
    /// `next` прежней страницы.
    before: Option<i64>,
}

/// `GET /api/role-assignments/history?user=&role=&limit=&before=` — `{"events": [...],
/// "next"}`: кто, когда и кому дал или снял роль, новые сверху. Пользователи и роли из
/// корзины в истории остаются.
pub async fn history(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(params): Query<HistoryParams>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let (limit, _) = page_bounds_within(params.limit, None, DEFAULT_LIMIT, MAX_LIMIT)?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let (user_id, role_id) = narrowing(&mut tx, params.user.as_deref(), params.role.as_deref()).await?;
    let mut rows: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object(
                    'id', h.id, 'event', h.event, 'main', h.is_main,
                    'user_id', u.id, 'user_name', u.name, 'username', u.username, 'role_id', r.id, 'role_name', r.name,
                    'created_by_id', c.id, 'created_by_name', c.name, 'created_date', h.created_date)
           FROM (SELECT * FROM crm.role_assignment_history
                  WHERE ($1::text IS NULL OR user_id = $1) AND ($2::text IS NULL OR role_id = $2)
                    AND ($3::bigint IS NULL OR id < $3)
                  ORDER BY id DESC LIMIT $4) h
           JOIN crm.app_user u ON u.id = h.user_id
           JOIN crm.role r ON r.id = h.role_id
           LEFT JOIN crm.app_user c ON c.id = h.created_by_id
          ORDER BY h.id DESC",
    )
    .persistent(false)
    .bind(&user_id)
    .bind(&role_id)
    .bind(params.before)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let next = next_page(&mut rows, limit).map(|last| last["id"].clone());
    Ok(Json(json!({ "events": rows, "next": next })))
}
