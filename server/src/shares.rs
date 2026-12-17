//! Ручной доступ к записи (MC-15, MC-18, `docs/record-sharing.md`): перечень
//! пользователей и ролей, которым запись открыта на чтение (`read`) или на чтение и
//! правку (`edit`). Хранит его `crm.record_share` (миграции 0030, 0033), кому что
//! открыто — `crm.shared_records`, доступ по нему даёт [`Access::condition`], вести его
//! вправе те, кого пускает [`Access::share_condition`]. Перечень стирает база: при
//! смене владельца, при окончательном удалении записи или получателя.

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

/// Элемент перечня в ответе: `{"user_id", "user_name", "role_id", "role_name",
/// "deleted", "access", "created_by_id", "created_by_name", "created_date"}` над строкой
/// `s`, получателем — пользователем `u` или ролью `r` (ровно один из них есть) — и `c`
/// (кто открыл); всё — `LEFT JOIN`. `deleted` — получатель в корзине.
const SHARE_JSON: &str = "jsonb_build_object(
        'user_id', u.id, 'user_name', u.name, 'role_id', r.id, 'role_name', r.name,
        'deleted', coalesce(u.is_deleted, r.is_deleted),
        'access', CASE WHEN s.can_edit THEN 'edit' ELSE 'read' END,
        'created_by_id', c.id, 'created_by_name', c.name, 'created_date', s.created_date)";

/// Получатель и открывший к строке перечня `s` для [`SHARE_JSON`].
const SHARE_JOINS: &str = "LEFT JOIN crm.app_user u ON u.id = s.user_id
          LEFT JOIN crm.role r ON r.id = s.role_id
          LEFT JOIN crm.app_user c ON c.id = s.created_by_id";

/// Получатель строки перечня `s` — Id пользователя или роли. Этим же выражением
/// задана уникальность пары (запись, получатель) — `record_share_recipient_idx`.
const RECIPIENT: &str = "coalesce(s.user_id, s.role_id)";

/// Есть ли роль с таким Id (в том числе в корзине) и в корзине ли она: Id получателя
/// в пути — Id пользователя или роли, вид определяет база.
async fn find_role(conn: &mut PgConnection, id: &str) -> Result<Option<bool>, ApiError> {
    Ok(sqlx::query_scalar("SELECT is_deleted FROM crm.role WHERE id = $1").bind(id).fetch_optional(conn).await?)
}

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

/// `GET /api/records/{object}/{id}/shares` — `{"shares": [...]}`, по названию получателя
/// (пользователи и роли вперемешку), затем по его Id.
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
                    coalesce(jsonb_agg({SHARE_JSON} ORDER BY lower(coalesce(u.name, r.name)), {RECIPIENT}),
                             '[]'::jsonb))
           FROM crm.record_share s {SHARE_JOINS}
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

/// `PUT /api/records/{object}/{id}/shares/{recipient_id}`, тело `{"access": "read" |
/// "edit"}` — открывает запись пользователю или роли либо меняет уровень. Ответ —
/// элемент перечня. Кто и когда открыл, при смене уровня остаётся прежним.
pub async fn put(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id, recipient_id)): Path<(String, String, String)>,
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
    let listed: bool = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT EXISTS (SELECT 1 FROM crm.record_share s WHERE s.record_id = $1 AND {RECIPIENT} = $2)"
    )))
    .persistent(false)
    .bind(&id)
    .bind(&recipient_id)
    .fetch_one(&mut *tx)
    .await?;
    let role = find_role(&mut tx, &recipient_id).await?;
    if let (false, Some(true)) = (listed, role) {
        // Роль из корзины доступа не даёт — новой в перечне ей не место. Владельца и
        // служебного пользователя у роли нет: проверять нечего.
        return Err(ApiError::bad_request("invalid_reference", format!("role \"{recipient_id}\" not found"))
            .with_field("role_id"));
    }
    let user_id = role.is_none().then_some(recipient_id.as_str());
    if let (false, Some(user_id)) = (listed, user_id) {
        // Пользователи открыты всем на чтение: проверка ссылки отличает только тех, кого
        // нет, и тех, кто в корзине.
        check_reference(&mut tx, &access, USER_OBJECT, user_id, Action::Read, "user_id").await?;
        if user_id == owner {
            return Err(ApiError::bad_request("invalid_value", "the owner already has access to this record")
                .with_field("user_id"));
        }
        let is_system: bool =
            sqlx::query_scalar("SELECT $1 = crm.system_user_id()").persistent(false).bind(user_id).fetch_one(&mut *tx).await?;
        if is_system {
            return Err(ApiError::bad_request("invalid_value", "the system user cannot be given access to a record")
                .with_field("user_id"));
        }
    }
    let sql = format!(
        "WITH s AS (
             INSERT INTO crm.record_share (record_id, object_rel, user_id, role_id, can_edit, created_by_id)
             VALUES ($1, $2::regclass, $3, $4, $5, $6)
             ON CONFLICT (record_id, (coalesce(user_id, role_id))) DO UPDATE SET can_edit = EXCLUDED.can_edit
             RETURNING *)
         SELECT {SHARE_JSON} FROM s {SHARE_JOINS}"
    );
    let share: Value = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&id)
        .bind(obj.table())
        .bind(user_id)
        .bind(role.is_some().then_some(recipient_id.as_str()))
        .bind(can_edit)
        .bind(&user.id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(share))
}

/// `DELETE /api/records/{object}/{id}/shares/{recipient_id}` — снимает доступ
/// пользователя или роли.
pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id, recipient_id)): Path<(String, String, String)>,
) -> Result<StatusCode, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    require_sharing(&mut tx, &access, &obj, &id, true).await?;
    let removed = sqlx::query(AssertSqlSafe(format!(
        "DELETE FROM crm.record_share s WHERE s.record_id = $1 AND {RECIPIENT} = $2"
    )))
    .bind(&id)
    .bind(&recipient_id)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if removed == 0 {
        let kind = if find_role(&mut tx, &recipient_id).await?.is_some() { "role" } else { "user" };
        return Err(ApiError::not_found(format!("the record is not shared with {kind} \"{recipient_id}\"")));
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
