//! Ручной доступ к записи (MC-15, MC-18, `docs/record-sharing.md`): перечень
//! пользователей, ролей и групп (MC-23), которым запись открыта на чтение (`read`) или на чтение и
//! правку (`edit`). Хранит его `crm.record_share` (миграции 0030, 0033, 0038), кому что
//! открыто — `crm.share_recipients` (0038), доступ по нему даёт [`Access::condition`], вести его
//! вправе те, кого пускает [`Access::share_condition`]. Перечень стирает база: при
//! смене владельца, при окончательном удалении записи или получателя. Администратору —
//! обзор только для чтения: что открыто пользователю ([`of_user`]), роли ([`of_role`]),
//! группе ([`of_group`]) и все перечни объекта ([`of_object`]).

use std::collections::BTreeMap;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::Value;
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action, GROUP_OBJECT, ROLE_OBJECT, USER_OBJECT};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::meta::{ObjectMeta, load_object, quote_ident};
use crate::records::{check_reference, page_bounds_within, record_not_found};
use crate::{AppState, begin_as};

/// Ключи получателя в элементе ответа (пары для `jsonb_build_object`): `"user_id",
/// "user_name", "role_id", "role_name", "group_id", "group_name", "deleted"` над
/// пользователем `u`, ролью `r` или группой `g` (ровно одно из них есть, все — `LEFT JOIN`). `deleted` — получатель в корзине.
const RECIPIENT_KEYS: &str = "'user_id', u.id, 'user_name', u.name, 'role_id', r.id, 'role_name', r.name,
        'group_id', g.id, 'group_name', g.name,
        'deleted', coalesce(u.is_deleted, r.is_deleted, g.is_deleted)";

/// Ключи выдачи в элементе ответа (пары для `jsonb_build_object`): `"access",
/// "created_by_id", "created_by_name", "created_date"` над строкой перечня `s` и
/// открывшим `c` (`LEFT JOIN`). Общие у перечня записи и обзоров.
const GRANT_KEYS: &str = "'access', CASE WHEN s.can_edit THEN 'edit' ELSE 'read' END,
        'created_by_id', c.id, 'created_by_name', c.name, 'created_date', s.created_date";

/// Элемент перечня записи: `{"user_id", "user_name", "role_id", "role_name",
/// "group_id", "group_name", "deleted", "access", "created_by_id", "created_by_name", "created_date"}` над строкой
/// `s` и [`SHARE_JOINS`].
fn share_json() -> String {
    format!("jsonb_build_object({RECIPIENT_KEYS}, {GRANT_KEYS})")
}

/// Получатель и открывший к строке перечня `s` для [`share_json`].
const SHARE_JOINS: &str = "LEFT JOIN crm.app_user u ON u.id = s.user_id
          LEFT JOIN crm.role r ON r.id = s.role_id
          LEFT JOIN crm.user_group g ON g.id = s.group_id
          LEFT JOIN crm.app_user c ON c.id = s.created_by_id";

/// Получатель строки перечня `s` — Id пользователя, роли или группы. Этим же выражением
/// задана уникальность пары (запись, получатель) — `record_share_recipient_idx`.
const RECIPIENT: &str = "coalesce(s.user_id, s.role_id, s.group_id)";

/// Порядок получателей: по названию без учёта регистра (все виды
/// вперемешку), затем по Id — у перечня записи и в обзоре объекта. Сравнение побайтное
/// (`COLLATE "C"`): тем же порядком клиент ставит новую строку (`compareRows`), а
/// правила сортировки базы ему неизвестны.
const RECIPIENT_ORDER: &str =
    "lower(coalesce(u.name, r.name, g.name)) COLLATE \"C\", coalesce(s.user_id, s.role_id, s.group_id)";

/// Роль или группа с таким Id (в том числе в корзине): вид — `role` либо `group` — и в
/// корзине ли она. Id получателя в пути — Id пользователя, роли или группы, вид определяет
/// база. С `lock` строка берётся под разделяемую блокировку: уходящую в корзину или
/// удаляемую насовсем запрос дожидается и видит уже такой, а не упирается во внешний ключ.
async fn find_set(conn: &mut PgConnection, id: &str, lock: bool) -> Result<Option<(&'static str, bool)>, ApiError> {
    for (kind, object) in [("role", ROLE_OBJECT), ("group", GROUP_OBJECT)] {
        let sql = format!(
            "SELECT is_deleted FROM crm.{object} WHERE id = $1{}",
            if lock { " FOR SHARE" } else { "" }
        );
        let deleted: Option<bool> = sqlx::query_scalar(AssertSqlSafe(sql)).bind(id).fetch_optional(&mut *conn).await?;
        if let Some(deleted) = deleted {
            return Ok(Some((kind, deleted)));
        }
    }
    Ok(None)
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
        access.row_condition(&obj.name, Action::Read),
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
/// (все виды вперемешку), затем по его Id.
pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    require_sharing(&mut tx, &access, &obj, &id, false).await?;
    let share_json = share_json();
    let sql = format!(
        "SELECT jsonb_build_object('shares',
                    coalesce(jsonb_agg({share_json} ORDER BY {RECIPIENT_ORDER}),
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
/// "edit"}` — открывает запись пользователю, роли или группе либо меняет уровень. Ответ —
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
    // Роль или группа — под блокировкой раньше чтения перечня: её окончательное удаление
    // стирает и её строку в нём.
    let set = find_set(&mut tx, &recipient_id, true).await?;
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
    if let (false, Some((kind, true))) = (listed, set) {
        // Роль и группа из корзины доступа не дают — новой в перечне ей не место. Владельца и
        // служебного пользователя у них нет: проверять нечего.
        return Err(ApiError::bad_request("invalid_reference", format!("{kind} \"{recipient_id}\" not found"))
            .with_field(format!("{kind}_id")));
    }
    let id_of = |kind: &str| set.is_some_and(|s| s.0 == kind).then_some(recipient_id.as_str());
    let user_id = set.is_none().then_some(recipient_id.as_str());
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
    // Кто открыл, остаётся прежним; сменившего уровень помнит `level_by_id`: закрытие записи снимает
    // доступ, нынешний уровень которого дал не владелец (0060).
    let share_json = share_json();
    let sql = format!(
        "WITH s AS (
             INSERT INTO crm.record_share (record_id, object_rel, user_id, role_id, group_id, can_edit, created_by_id)
             VALUES ($1, $2::regclass, $3, $4, $5, $6, $7)
             ON CONFLICT (record_id, (coalesce(user_id, role_id, group_id))) DO UPDATE
                SET can_edit = EXCLUDED.can_edit,
                    level_by_id = CASE WHEN record_share.can_edit = EXCLUDED.can_edit
                                       THEN record_share.level_by_id ELSE EXCLUDED.created_by_id END
             RETURNING *)
         SELECT {share_json} FROM s {SHARE_JOINS}"
    );
    let share: Value = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&id)
        .bind(obj.table())
        .bind(user_id)
        .bind(id_of("role"))
        .bind(id_of("group"))
        .bind(can_edit)
        .bind(&user.id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(share))
}

/// `DELETE /api/records/{object}/{id}/shares/{recipient_id}` — снимает доступ
/// пользователя, роли или группы.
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
        let kind = find_set(&mut tx, &recipient_id, false).await?.map_or("user", |(kind, _)| kind);
        return Err(ApiError::not_found(format!("the record is not shared with {kind} \"{recipient_id}\"")));
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Страница обзора: по умолчанию и не больше.
const OVERVIEW_DEFAULT_LIMIT: i64 = 50;
const OVERVIEW_MAX_LIMIT: i64 = 200;

#[derive(Deserialize)]
pub struct OverviewParams {
    limit: Option<i64>,
    offset: Option<i64>,
}

/// Строки перечней, где получатель — пользователь `$1` (у обзора роли и группы — `NULL`), одна
/// из ролей `$4` или групп `$5` (`crm.groups_of`, и внешние): у пользователя — его роли не из корзины (`crm.user_role_ids`, основная и
/// дополнительные; читаются отдельным запросом: массив из подзапроса планировщик не знает и читает всю таблицу
/// двумя Seq Scan, а с параметром берёт `record_share_user_idx` и `record_share_role_idx`).
/// Открытое его подчинённым сюда не входит: обзор показывает прямые строки, а не весь
/// круг доступа.
const RECIPIENT_SHARES: &str =
    "(s.user_id = $1 OR s.role_id = ANY ($4::text[]) OR s.group_id = ANY ($5::text[]))";

/// Порядок обзора пользователя, роли и группы: новые сверху, затем по Id записи, открытое ему
/// самому первым, затем по Id роли или группы. Соединения с таблицами объектов не требует.
const RECIPIENT_SHARES_ORDER: &str =
    "s.created_date DESC, s.record_id, coalesce(s.role_id, s.group_id) NULLS FIRST";

/// `GET /api/users/{id}/shares?limit=&offset=` — что открыто пользователю, только
/// администратору: `{"shares": [{"object", "object_label", "record_id", "record_name",
/// "record_deleted", "role_id", "role_name", "group_id", "group_name", "access",
/// "created_by_id", "created_by_name", "created_date"}], "total"}`; `role_*` и `group_*` —
/// роль или группа, через которую открыто (все `null` — открыто ему самому). Порядок —
/// [`RECIPIENT_SHARES_ORDER`]. Пользователь в корзине тоже отвечает: его строки по-прежнему
/// открывают записи его руководителям.
pub async fn of_user(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    Query(params): Query<OverviewParams>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let (limit, offset) =
        page_bounds_within(params.limit, params.offset, OVERVIEW_DEFAULT_LIMIT, OVERVIEW_MAX_LIMIT)?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let found: Option<bool> =
        sqlx::query_scalar("SELECT true FROM crm.app_user WHERE id = $1").bind(&id).fetch_optional(&mut *tx).await?;
    if found.is_none() {
        return Err(ApiError::not_found(format!("user \"{id}\" not found")));
    }
    let roles: Vec<String> =
        sqlx::query_scalar("SELECT coalesce(array_agg(r), '{}') FROM crm.user_role_ids($1) r")
            .bind(&id)
            .fetch_one(&mut *tx)
            .await?;
    let groups: Vec<String> = sqlx::query_scalar("SELECT coalesce(array_agg(g), '{}') FROM crm.groups_of(ARRAY[$1], $2) g")
        .bind(&id)
        .bind(&roles)
        .fetch_one(&mut *tx)
        .await?;
    let answer = recipient_shares(&mut tx, Some(&id), &roles, &groups, limit, offset).await?;
    tx.commit().await?;
    Ok(Json(answer))
}

/// `GET /api/roles/{id}/shares?limit=&offset=` — что открыто роли, только администратору:
/// тот же ответ и порядок, что у [`of_user`], `role_*` — она сама. Роль в корзине тоже
/// отвечает: доступа она не даёт, но её строки на месте, и окончательное удаление их сотрёт.
pub async fn of_role(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    Query(params): Query<OverviewParams>,
) -> Result<Json<Value>, ApiError> {
    of_set(&state, &user, "role", &id, params).await
}

/// `GET /api/groups/{id}/shares?limit=&offset=` — что открыто группе, по тем же правилам, что у
/// [`of_role`]. Открытое внешним группам, в которые она входит, сюда не входит.
pub async fn of_group(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    Query(params): Query<OverviewParams>,
) -> Result<Json<Value>, ApiError> {
    of_set(&state, &user, "group", &id, params).await
}

/// Обзор роли или группы (`kind`).
async fn of_set(
    state: &AppState,
    user: &CurrentUser,
    kind: &str,
    id: &str,
    params: OverviewParams,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let (limit, offset) =
        page_bounds_within(params.limit, params.offset, OVERVIEW_DEFAULT_LIMIT, OVERVIEW_MAX_LIMIT)?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    if find_set(&mut tx, id, false).await?.is_none_or(|(found, _)| found != kind) {
        return Err(ApiError::not_found(format!("{kind} \"{id}\" not found")));
    }
    let own = [id.to_string()];
    let (roles, groups): (&[String], &[String]) = if kind == "role" { (&own, &[]) } else { (&[], &own) };
    let answer = recipient_shares(&mut tx, None, roles, groups, limit, offset).await?;
    tx.commit().await?;
    Ok(Json(answer))
}

/// Страница обзора получателей: пользователя `user_id`, ролей `roles` и групп `groups`.
async fn recipient_shares(
    conn: &mut PgConnection,
    user_id: Option<&str>,
    roles: &[String],
    groups: &[String],
    limit: i64,
    offset: i64,
) -> Result<Value, ApiError> {
    // Страница берётся из одного перечня: порядок соединения с таблицами объектов не
    // требует. Название записи дописывается ниже, по запросу на объект страницы.
    let sql = format!(
        "SELECT jsonb_build_object(
                    'total', (SELECT count(*) FROM crm.record_share s WHERE {RECIPIENT_SHARES}),
                    'shares', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                          'object', o.relname, 'object_label', ot.label,
                                          'record_id', s.record_id, 'record_name', NULL, 'record_deleted', false,
                                          'role_id', r.id, 'role_name', r.name,
                                          'group_id', g.id, 'group_name', g.name, {GRANT_KEYS})
                                          ORDER BY {RECIPIENT_SHARES_ORDER}),
                                      '[]'::jsonb)
                                 FROM (SELECT * FROM crm.record_share s
                                        WHERE {RECIPIENT_SHARES}
                                        ORDER BY {RECIPIENT_SHARES_ORDER}
                                        LIMIT $2 OFFSET $3) s
                                 JOIN pg_class o ON o.oid = s.object_rel
                                 JOIN crm.object_type ot ON ot.rel = s.object_rel
                                 LEFT JOIN crm.role r ON r.id = s.role_id
                                 LEFT JOIN crm.user_group g ON g.id = s.group_id
                                 LEFT JOIN crm.app_user c ON c.id = s.created_by_id))"
    );
    let mut answer: Value = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(user_id)
        .bind(limit)
        .bind(offset)
        .bind(roles)
        .bind(groups)
        .fetch_one(&mut *conn)
        .await?;
    // Записи страницы по объектам; объектов на странице единицы.
    let mut by_object: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for share in answer["shares"].as_array().into_iter().flatten() {
        let (Some(object), Some(record)) = (share["object"].as_str(), share["record_id"].as_str()) else {
            continue;
        };
        by_object.entry(object.to_string()).or_default().push(record.to_string());
    }
    let mut names: BTreeMap<String, (Option<String>, bool)> = BTreeMap::new();
    for (object, ids) in by_object {
        // Таблица, а не представление: запись из корзины тоже названа.
        let sql = format!(
            "SELECT t.id::text, t.name::text, t.is_deleted FROM crm.{} t WHERE t.id = ANY ($1)",
            quote_ident(&object)
        );
        let rows: Vec<(String, Option<String>, bool)> =
            sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(&ids).fetch_all(&mut *conn).await?;
        names.extend(rows.into_iter().map(|(id, name, deleted)| (id, (name, deleted))));
    }
    for share in answer["shares"].as_array_mut().into_iter().flatten() {
        let Some((name, deleted)) = share["record_id"].as_str().and_then(|id| names.get(id)) else {
            continue;
        };
        share["record_name"] = name.clone().into();
        share["record_deleted"] = (*deleted).into();
    }
    Ok(answer)
}

/// Ключи порядка обзора объекта, по старшинству: название записи без учёта регистра,
/// Id записи, название получателя без учёта регистра, Id получателя.
const OBJECT_SHARES_ORDER: [&str; 4] = ["record_name_key", "record_id", "recipient_name_key", "recipient_id"];

/// `GET /api/objects/{object}/shares?limit=&offset=` — все перечни объекта, только
/// администратору: `{"shares": [{"record_id", "record_name", "record_deleted",
/// "user_id", "user_name", "role_id", "role_name", "group_id", "group_name", "deleted",
/// "access", "created_by_id", "created_by_name", "created_date"}], "total"}`. Порядок — по
/// названию записи без учёта регистра, Id записи, затем по получателю, как в перечне
/// записи. Объект без владельца, дочерний или с настройкой `read_write` отвечает тем,
/// что лежит в таблице (у последнего — «спящие» перечни).
pub async fn of_object(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    Query(params): Query<OverviewParams>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let (limit, offset) =
        page_bounds_within(params.limit, params.offset, OVERVIEW_DEFAULT_LIMIT, OVERVIEW_MAX_LIMIT)?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    // Порядок страницы: название записи без учёта регистра, Id записи, получатель
    // (название без учёта регистра, затем Id) — тот же, что у [`RECIPIENT_ORDER`].
    // Внутренний запрос несёт только ключи и режет страницу; JSON строится лишь для её
    // строк — соединением обратно с перечнем (пара «запись, получатель» уникальна).
    // Ключи заданы один раз: по ним режется страница (`k`) и собирается её JSON (`p`).
    let order = |alias: &str| OBJECT_SHARES_ORDER.map(|key| format!("{alias}.{key}")).join(", ");
    let (keys_order, page_order) = (order("k"), order("p"));
    // Записи из корзины перечень хранит: таблица, а не представление.
    let sql = format!(
        "SELECT jsonb_build_object(
                    'total', (SELECT count(*) FROM crm.record_share s WHERE s.object_rel = $1::regclass),
                    'shares', (SELECT coalesce(jsonb_agg(jsonb_build_object(
                                                  'record_id', s.record_id, 'record_name', t.name,
                                                  'record_deleted', coalesce(t.is_deleted, false),
                                                  {RECIPIENT_KEYS}, {GRANT_KEYS})
                                                  ORDER BY {page_order}), '[]'::jsonb)
                                 FROM (SELECT k.*
                                         FROM (SELECT q.record_id, coalesce(q.user_id, q.role_id, q.group_id) AS recipient_id,
                                                      lower(t.name) AS record_name_key,
                                                      lower(coalesce(u.name, r.name, g.name)) COLLATE \"C\" AS recipient_name_key
                                                 FROM crm.record_share q
                                                 LEFT JOIN {table} t ON t.id = q.record_id
                                                 LEFT JOIN crm.app_user u ON u.id = q.user_id
                                                 LEFT JOIN crm.role r ON r.id = q.role_id
                                                 LEFT JOIN crm.user_group g ON g.id = q.group_id
                                                WHERE q.object_rel = $1::regclass) k
                                        ORDER BY {keys_order}
                                        LIMIT $2 OFFSET $3) p
                                 JOIN crm.record_share s ON s.record_id = p.record_id
                                                        AND {RECIPIENT} = p.recipient_id
                                 LEFT JOIN {table} t ON t.id = s.record_id
                                 {SHARE_JOINS}))",
        table = obj.table()
    );
    let answer: Value = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(obj.table())
        .bind(limit)
        .bind(offset)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(answer))
}
