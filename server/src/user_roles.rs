//! Дополнительные роли пользователя (MC-16, `docs/user-roles.md`). Основная роль —
//! поле `role_id` пользователя, дополнительные — перечень `crm.user_role` (миграция
//! 0031); права всех ролей складываются в [`Access::load`](crate::access::Access::load).
//! Смотрит и ведёт перечень только администратор. Роль, ставшая основной, уходит из
//! перечня сама (триггер базы), удалённые насовсем пользователь и роль уносят свои
//! строки каскадом.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{GROUP_OBJECT, ROLE_OBJECT, USER_OBJECT, user_field_rights};
use crate::auth::CurrentUser;
use crate::error::ApiError;
use crate::meta::load_object;
use crate::records::page_bounds_within;
use crate::{AppState, begin_as};

/// Дополнительное назначение в ответе: `{"user_id", "user_name", "role_id",
/// "role_name", "role_deleted", "main": false, "created_by_id", "created_by_name",
/// "created_date"}` (`role_deleted` — роль в корзине: прав она не даёт) над строкой `ur`, пользователем `u`, ролью `r` и назначившим `c` (`LEFT JOIN`).
const ASSIGNMENT_JSON: &str = "jsonb_build_object(
        'user_id', u.id, 'user_name', u.name, 'role_id', r.id, 'role_name', r.name,
        'role_deleted', r.is_deleted, 'main', false,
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

/// `GET /api/users/{id}/roles` — `{"roles": [...]}`, дополнительные роли по названию. Сравнение
/// побайтное, как у пользователей роли ([`list_users`]): тем же порядком клиент ставит
/// новую строку (`compareRows`), а правила сортировки базы ему неизвестны.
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
                    coalesce(jsonb_agg({ASSIGNMENT_JSON} ORDER BY lower(r.name) COLLATE \"C\", r.id), '[]'::jsonb))
           FROM crm.user_role ur {ASSIGNMENT_JOINS}
          WHERE ur.user_id = $1"
    );
    let roles: Value = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(&id).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(roles))
}

/// Страница пользователей роли: по умолчанию и не больше.
const USERS_DEFAULT_LIMIT: i64 = 50;
const USERS_MAX_LIMIT: i64 = 200;

#[derive(Deserialize)]
pub struct UsersParams {
    limit: Option<i64>,
    offset: Option<i64>,
}

/// `GET /api/roles/{id}/users?limit=&offset=` — `{"users": [...], "total"}`: пользователи
/// не из корзины, у которых роль основная (`main: true`, без автора и даты) или
/// дополнительная, по имени.
pub async fn list_users(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    Query(params): Query<UsersParams>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let (limit, offset) = page_bounds_within(params.limit, params.offset, USERS_DEFAULT_LIMIT, USERS_MAX_LIMIT)?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let found: Option<bool> = sqlx::query_scalar("SELECT true FROM crm.role WHERE id = $1 AND NOT is_deleted")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?;
    if found.is_none() {
        return Err(ApiError::not_found(format!("role \"{id}\" not found")));
    }
    // Роль у пользователя либо основная, либо дополнительная, так что пользователь в
    // перечне один раз и Id завершает порядок. JSON строится только для строк страницы.
    let sql = format!(
        "WITH members AS (
             SELECT u.id, lower(u.name) COLLATE \"C\" AS name_key, true AS main
               FROM crm.app_user u WHERE u.role_id = $1 AND NOT u.is_deleted
             UNION ALL
             SELECT u.id, lower(u.name) COLLATE \"C\", false
               FROM crm.user_role ur JOIN crm.app_user u ON u.id = ur.user_id
              WHERE ur.role_id = $1 AND NOT u.is_deleted)
         SELECT jsonb_build_object(
                    'total', (SELECT count(*) FROM members),
                    'users', (SELECT coalesce(jsonb_agg(
                                         CASE WHEN p.main
                                              THEN jsonb_build_object('user_id', u.id, 'user_name', u.name,
                                                       'role_id', r.id, 'role_name', r.name,
                                                       'role_deleted', r.is_deleted, 'main', true,
                                                       'created_by_id', NULL, 'created_by_name', NULL,
                                                       'created_date', NULL)
                                              ELSE {ASSIGNMENT_JSON} END
                                         ORDER BY p.name_key, p.id), '[]'::jsonb)
                                FROM (SELECT * FROM members ORDER BY name_key, id LIMIT $2 OFFSET $3) p
                                JOIN crm.app_user u ON u.id = p.id
                                JOIN crm.role r ON r.id = $1
                                LEFT JOIN crm.user_role ur ON ur.user_id = p.id AND ur.role_id = $1 AND NOT p.main
                                LEFT JOIN crm.app_user c ON c.id = ur.created_by_id))"
    );
    let users: Value = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&id)
        .bind(limit)
        .bind(offset)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(users))
}

/// `GET /api/users/{id}/access` — откуда у пользователя права на объекты, только
/// администратору: `{"is_admin", "roles": [{"id", "name", "main"}], "objects": {объект:
/// {"read", "create", "edit", "delete", "view_all", "modify_all": [Id роли, …]}}}`.
/// `roles` — действующие роли (не из корзины): основная первой, остальные по названию;
/// в `objects` — объекты, на которые хоть одна роль что-то даёт. Пользователей, ролей и групп
/// среди них нет: права ролей на них не действуют. Администратору (`is_admin`)
/// доступно всё, что бы ни давали роли.
pub async fn object_rights(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_user(&mut tx, &id, false).await?;
    let rights: Value = sqlx::query_scalar(
        "WITH mine AS (SELECT r.id, r.name, r.id IS NOT DISTINCT FROM u.role_id AS main,
                              row_number() OVER (ORDER BY r.id IS DISTINCT FROM u.role_id,
                                                          lower(r.name) COLLATE \"C\", r.id) AS n
                         FROM crm.app_user u
                         JOIN crm.role r ON r.id IN (SELECT crm.user_role_ids($1))
                        WHERE u.id = $1)
         SELECT jsonb_build_object(
                    'is_admin', (SELECT is_admin FROM crm.app_user WHERE id = $1),
                    'roles', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'name', name, 'main', main)
                                              ORDER BY n), '[]'::jsonb)
                                FROM mine),
                    'objects', (SELECT coalesce(jsonb_object_agg(g.object, g.rights), '{}'::jsonb)
                                  FROM (SELECT c.relname AS object,
                                               jsonb_build_object(
                                                   'read', coalesce(jsonb_agg(mine.id ORDER BY mine.n) FILTER (WHERE op.can_read), '[]'),
                                                   'create', coalesce(jsonb_agg(mine.id ORDER BY mine.n) FILTER (WHERE op.can_create), '[]'),
                                                   'edit', coalesce(jsonb_agg(mine.id ORDER BY mine.n) FILTER (WHERE op.can_edit), '[]'),
                                                   'delete', coalesce(jsonb_agg(mine.id ORDER BY mine.n) FILTER (WHERE op.can_delete), '[]'),
                                                   'view_all', coalesce(jsonb_agg(mine.id ORDER BY mine.n) FILTER (WHERE op.view_all), '[]'),
                                                   'modify_all', coalesce(jsonb_agg(mine.id ORDER BY mine.n) FILTER (WHERE op.modify_all), '[]')) AS rights
                                          FROM crm.object_permission op
                                          JOIN mine ON mine.id = op.role_id
                                          JOIN pg_class c ON c.oid = op.object_rel
                                         WHERE op.can_read AND c.relname <> ALL ($2)
                                         GROUP BY c.relname) g))",
    )
    .bind(&id)
    .bind([USER_OBJECT, ROLE_OBJECT, GROUP_OBJECT])
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(rights))
}

/// `GET /api/users/{id}/access/{object}` — откуда у пользователя права на поля объекта,
/// только администратору: `{"fields": [{"name", "label", "read_only", "read", "create",
/// "edit": [Id роли, …]}]}`. Поля — настраиваемые, в порядке описания объекта; `create`
/// и `edit` — роли, дающие задать поле в новой записи и в существующей (у поля, которое
/// по природе только для чтения, пусты).
pub async fn field_rights(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((id, object)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_user(&mut tx, &id, false).await?;
    let obj = load_object(&mut tx, &object).await?;
    let fields = user_field_rights(&mut tx, &id, &obj.table()).await?;
    tx.commit().await?;
    Ok(Json(serde_json::json!({ "fields": fields })))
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
    // Роль — до строки назначения: на неё сошлётся событие истории (миграция 0037), а её
    // окончательное удаление держит роль и ждёт назначений.
    sqlx::query("SELECT 1 FROM crm.role WHERE id = $1 FOR KEY SHARE").bind(&role_id).execute(&mut *tx).await?;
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
