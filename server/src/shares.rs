//! Ручной доступ к записи (MC-15, `docs/record-sharing.md`): перечень пользователей,
//! которым запись открыта на чтение (`read`) или на чтение и правку (`edit`).
//! Хранит его `crm.record_share` (миграция 0030), доступ по нему даёт
//! [`Access::condition`], вести его вправе те, кого пускает
//! [`Access::share_condition`]. Перечень стирает база: при смене владельца, при
//! окончательном удалении записи или получателя.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action, USER_OBJECT};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::meta::{ObjectMeta, load_object};
use crate::records::{check_reference, record_not_found};
use crate::{AppState, begin_as};

/// Элемент перечня в ответе: `{"user_id", "user_name", "access", "created_by_id",
/// "created_by_name", "created_date"}` над строкой `s` и пользователями `u` (кому) и
/// `c` (кто открыл, `LEFT JOIN`).
const SHARE_JSON: &str = "jsonb_build_object(
        'user_id', s.user_id, 'user_name', u.name,
        'access', CASE WHEN s.can_edit THEN 'edit' ELSE 'read' END,
        'created_by_id', c.id, 'created_by_name', c.name, 'created_date', s.created_date)";

/// Пользователи к строке перечня `s` для [`SHARE_JSON`].
const SHARE_USERS: &str = "JOIN crm.app_user u ON u.id = s.user_id
          LEFT JOIN crm.app_user c ON c.id = s.created_by_id";

/// Проверяет, что пользователь видит запись не из корзины и вправе вести её перечень;
/// возвращает владельца записи. С `lock` строка записи блокируется до конца
/// транзакции: правка перечня и смена владельца (тоже под блокировкой строки) идут
/// по очереди, и доступ, выданный прежним владельцем, не переживёт передачу записи.
async fn require_sharing(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
    lock: bool,
) -> Result<String, ApiError> {
    access.require(&obj.name, Action::Read)?;
    let share = access.share_condition(&obj.name);
    let share_flag = if share == "false" { share.clone() } else { Access::flag(&share) };
    // Без права вести перечень владелец не нужен, а у объекта без владельца нет и колонки.
    let owner = if share == "false" { "NULL" } else { "t.owner_id::text" };
    let sql = format!(
        "SELECT {share_flag}, {owner} FROM {} t WHERE t.id = $1 AND NOT t.is_deleted AND {}{}",
        obj.table(),
        access.condition(&obj.name, Action::Read),
        if lock { " FOR NO KEY UPDATE OF t" } else { "" }
    );
    let found: Option<(bool, Option<String>)> =
        sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(id).fetch_optional(conn).await?;
    match found {
        Some((true, Some(owner))) => Ok(owner),
        Some(_) => Err(ApiError::forbidden("you cannot share this record")),
        None => Err(record_not_found(id)),
    }
}

/// `GET /api/records/{object}/{id}/shares` — `{"shares": [...]}`, по имени получателя.
pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    require_sharing(&mut tx, &access, &obj, &id, false).await?;
    let sql = format!(
        "SELECT jsonb_build_object('shares',
                    coalesce(jsonb_agg({SHARE_JSON} ORDER BY lower(u.name), u.id), '[]'::jsonb))
           FROM crm.record_share s {SHARE_USERS}
          WHERE s.record_id = $1"
    );
    let shares: Value = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(&id).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(shares))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ShareBody {
    /// `read` или `edit`; другое значение — ошибка `invalid_value`.
    #[serde(default)]
    access: Value,
}

/// `PUT /api/records/{object}/{id}/shares/{user_id}`, тело `{"access": "read" | "edit"}` —
/// открывает запись пользователю или меняет уровень. Ответ — элемент перечня. Кто и
/// когда открыл, при смене уровня остаётся прежним.
pub async fn put(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id, user_id)): Path<(String, String, String)>,
    ApiJson(body): ApiJson<ShareBody>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    let owner = require_sharing(&mut tx, &access, &obj, &id, true).await?;
    let can_edit = match body.access.as_str() {
        Some("read") => false,
        Some("edit") => true,
        _ => {
            return Err(ApiError::bad_request("invalid_value", "access must be \"read\" or \"edit\"")
                .with_field("access"));
        }
    };
    // Получатель, уже стоящий в перечне (в том числе в корзине), только меняет уровень.
    // Перечень записи держится под её блокировкой (`require_sharing`), поэтому строка
    // не появится и не исчезнет между проверкой и записью.
    let listed: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM crm.record_share WHERE record_id = $1 AND user_id = $2)")
        .persistent(false)
        .bind(&id)
        .bind(&user_id)
        .fetch_one(&mut *tx)
        .await?;
    if !listed {
        // Пользователи открыты всем на чтение: проверка ссылки отличает только тех, кого
        // нет, и тех, кто в корзине.
        check_reference(&mut tx, &access, USER_OBJECT, &user_id, Action::Read, "user_id").await?;
        if user_id == owner {
            return Err(ApiError::bad_request("invalid_value", "the owner already has access to this record")
                .with_field("user_id"));
        }
        let is_system: bool =
            sqlx::query_scalar("SELECT $1 = crm.system_user_id()").persistent(false).bind(&user_id).fetch_one(&mut *tx).await?;
        if is_system {
            return Err(ApiError::bad_request("invalid_value", "the system user cannot be given access to a record")
                .with_field("user_id"));
        }
    }
    let sql = format!(
        "WITH s AS (
             INSERT INTO crm.record_share (record_id, object_rel, user_id, can_edit, created_by_id)
             VALUES ($1, $2::regclass, $3, $4, $5)
             ON CONFLICT (record_id, user_id) DO UPDATE SET can_edit = EXCLUDED.can_edit
             RETURNING *)
         SELECT {SHARE_JSON} FROM s {SHARE_USERS}"
    );
    let share: Value = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&id)
        .bind(obj.table())
        .bind(&user_id)
        .bind(can_edit)
        .bind(&user.id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(share))
}

/// `DELETE /api/records/{object}/{id}/shares/{user_id}` — снимает доступ пользователя.
pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id, user_id)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    require_sharing(&mut tx, &access, &obj, &id, true).await?;
    let removed = sqlx::query("DELETE FROM crm.record_share WHERE record_id = $1 AND user_id = $2")
        .bind(&id)
        .bind(&user_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if removed == 0 {
        return Err(ApiError::not_found(format!("the record is not shared with user \"{user_id}\"")));
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
