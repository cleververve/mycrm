//! Дополнительные роли пользователя (MC-16, `docs/user-roles.md`). Основная роль —
//! поле `role_id` пользователя, дополнительные — перечень `crm.user_role` (миграция
//! 0031); права всех ролей складываются в [`Access::load`](crate::access::Access::load).
//! Смотрит и ведёт перечень только администратор. Роль, ставшая основной, уходит из
//! перечня сама (триггер базы), удалённые насовсем пользователь и роль уносят свои
//! строки каскадом.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgConnection};

use crate::auth::CurrentUser;
use crate::error::ApiError;
use crate::{AppState, begin_as};

/// Дополнительное назначение в ответе: `{"user_id", "user_name", "role_id",
/// "role_name", "main": false, "created_by_id", "created_by_name", "created_date"}` над
/// строкой `ur`, пользователем `u`, ролью `r` и назначившим `c` (`LEFT JOIN`).
const ASSIGNMENT_JSON: &str = "jsonb_build_object(
        'user_id', u.id, 'user_name', u.name, 'role_id', r.id, 'role_name', r.name, 'main', false,
        'created_by_id', c.id, 'created_by_name', c.name, 'created_date', ur.created_date)";

/// Пользователь, роль и назначивший к строке `ur` для [`ASSIGNMENT_JSON`].
const ASSIGNMENT_JOINS: &str = "JOIN crm.app_user u ON u.id = ur.user_id
          JOIN crm.role r ON r.id = ur.role_id
          LEFT JOIN crm.app_user c ON c.id = ur.created_by_id";

fn user_not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("user \"{id}\" not found"))
}

/// Пользователь не из корзины: его основная роль и служебный ли он. С `lock` строка
/// пользователя блокируется до конца транзакции: назначение, снятие и смена основной
/// роли (правка тоже блокирует строку) идут по очереди, и роль не окажется у него
/// разом основной и дополнительной.
async fn require_user(conn: &mut PgConnection, id: &str, lock: bool) -> Result<(Option<String>, bool), ApiError> {
    let sql = format!(
        "SELECT role_id::text, id = crm.system_user_id() FROM crm.app_user WHERE id = $1 AND NOT is_deleted{}",
        if lock { " FOR NO KEY UPDATE" } else { "" }
    );
    let found: Option<(Option<String>, bool)> =
        sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(id).fetch_optional(conn).await?;
    found.ok_or_else(|| user_not_found(id))
}

/// `GET /api/users/{id}/roles` — `{"roles": [...]}`, дополнительные роли по названию.
pub async fn list_roles(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_user(&mut tx, &id, false).await?;
    let sql = format!(
        "SELECT jsonb_build_object('roles',
                    coalesce(jsonb_agg({ASSIGNMENT_JSON} ORDER BY lower(r.name), r.id), '[]'::jsonb))
           FROM crm.user_role ur {ASSIGNMENT_JOINS}
          WHERE ur.user_id = $1"
    );
    let roles: Value = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(&id).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(roles))
}

/// `GET /api/roles/{id}/users` — `{"users": [...]}`: пользователи не из корзины, у
/// которых роль основная (`main: true`, без автора и даты) или дополнительная, по имени.
pub async fn list_users(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let found: Option<bool> = sqlx::query_scalar("SELECT true FROM crm.role WHERE id = $1 AND NOT is_deleted")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?;
    if found.is_none() {
        return Err(ApiError::not_found(format!("role \"{id}\" not found")));
    }
    let sql = format!(
        "SELECT jsonb_build_object('users', coalesce(jsonb_agg(a.item ORDER BY lower(a.name), a.id, a.main DESC), '[]'::jsonb))
           FROM (SELECT u.id, u.name, true AS main,
                        jsonb_build_object('user_id', u.id, 'user_name', u.name, 'role_id', r.id,
                                           'role_name', r.name, 'main', true, 'created_by_id', NULL,
                                           'created_by_name', NULL, 'created_date', NULL) AS item
                   FROM crm.app_user u JOIN crm.role r ON r.id = u.role_id
                  WHERE u.role_id = $1 AND NOT u.is_deleted
                 UNION ALL
                 SELECT u.id, u.name, false, {ASSIGNMENT_JSON}
                   FROM crm.user_role ur {ASSIGNMENT_JOINS}
                  WHERE ur.role_id = $1 AND NOT u.is_deleted) a"
    );
    let users: Value = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(&id).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(users))
}

/// `PUT /api/users/{id}/roles/{role_id}` — назначает роль дополнительной; ответ —
/// назначение. Уже назначенная остаётся как была (автор и дата прежние).
pub async fn put(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((id, role_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    // Строка пользователя под блокировкой: основная роль прочитана свежей и до конца
    // транзакции не сменится.
    let (main_role, is_system) = require_user(&mut tx, &id, true).await?;
    // Роль под разделяемой блокировкой: удаление роли в корзину блокирует её строку
    // раньше, чем считает назначения (`check_role_unused`), поэтому либо оно увидит это
    // назначение, либо назначение увидит роль в корзине. Параллельные назначения одной
    // роли друг друга не ждут.
    let role: Option<bool> = sqlx::query_scalar("SELECT true FROM crm.role WHERE id = $1 AND NOT is_deleted FOR SHARE")
        .bind(&role_id)
        .fetch_optional(&mut *tx)
        .await?;
    if role.is_none() {
        return Err(ApiError::bad_request("invalid_reference", format!("role \"{role_id}\" not found"))
            .with_field("role_id"));
    }
    if main_role.as_deref() == Some(role_id.as_str()) {
        return Err(ApiError::bad_request("invalid_value", "this is already the user's main role")
            .with_field("role_id"));
    }
    if is_system {
        return Err(ApiError::bad_request("invalid_value", "the system user cannot be given roles")
            .with_field("user_id"));
    }
    // Повтор назначения ничего не меняет. Назначения и снятия ролей пользователя идут
    // по очереди под блокировкой его строки, поэтому строка после вставки на месте.
    sqlx::query(
        "INSERT INTO crm.user_role (user_id, role_id, created_by_id) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, role_id) DO NOTHING",
    )
    .bind(&id)
    .bind(&role_id)
    .bind(&user.id)
    .execute(&mut *tx)
    .await?;
    let sql = format!(
        "SELECT {ASSIGNMENT_JSON} FROM crm.user_role ur {ASSIGNMENT_JOINS} WHERE ur.user_id = $1 AND ur.role_id = $2"
    );
    let assignment: Value = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&id)
        .bind(&role_id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(assignment))
}

/// `DELETE /api/users/{id}/roles/{role_id}` — снимает дополнительную роль. Строка
/// пользователя блокируется, как в [`put`]: повтор назначения не потеряет строку
/// между вставкой и чтением.
pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((id, role_id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_user(&mut tx, &id, true).await?;
    let removed = sqlx::query("DELETE FROM crm.user_role WHERE user_id = $1 AND role_id = $2")
        .bind(&id)
        .bind(&role_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if removed == 0 {
        return Err(ApiError::not_found(format!("role \"{role_id}\" is not an additional role of the user")));
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
