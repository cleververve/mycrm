//! Состав групп пользователей (MC-23, `docs/user-groups.md`). Сама группа — обычный объект
//! `user_group`; здесь — кто в неё входит: пользователи, роли и другие группы
//! (`crm.user_group_member`, миграция 0038). Кому группа даёт доступ, решает база
//! (`crm.groups_of`), условие доступа — [`crate::access::Access::condition`]. Состав смотрит и
//! ведёт только администратор: по одному участнику — с карточки группы ([`put`], [`delete`]),
//! массово — CLI и агент ([`change`]); правила у обоих путей одни ([`apply`]).

use std::collections::{HashMap, HashSet};

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{Acquire, AssertSqlSafe, PgConnection};

use crate::access::{GROUP_OBJECT, ROLE_OBJECT};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::records::page_bounds_within;
use crate::role_assignments::{Found, bad_cursor, distinct, find_named, find_users, next_page, unknown};
use crate::{AppState, begin_as};

/// Сколько строк принимает один массовый запрос.
const MAX_MEMBERS: usize = 200;
/// Страница состава на карточке и страница выгрузки: по умолчанию и не больше.
const CARD_LIMITS: (i64, i64) = (50, 200);
const EXPORT_LIMITS: (i64, i64) = (200, 1000);

/// Вид участника.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    User,
    Role,
    Group,
}

impl Kind {
    const ALL: [Kind; 3] = [Kind::User, Kind::Role, Kind::Group];

    /// Имя в запросах и в `field` ошибок.
    fn name(self) -> &'static str {
        match self {
            Kind::User => "user",
            Kind::Role => "role",
            Kind::Group => "member_group",
        }
    }
}

/// Участник строки состава `m`; этим же выражением задана уникальность пары (группа,
/// участник) — `user_group_member_idx`.
const MEMBER: &str = "coalesce(m.user_id, m.role_id, m.member_group_id)";

/// Строка состава в ответе — над `m` и [`MEMBER_JOINS`]: заполнен один участник из трёх,
/// `deleted` — он в корзине.
const MEMBER_JSON: &str = "jsonb_build_object(
        'group_id', g.id, 'group_name', g.name, 'user_id', u.id, 'user_name', u.name, 'username', u.username,
        'role_id', r.id, 'role_name', r.name, 'member_group_id', mg.id, 'member_group_name', mg.name,
        'deleted', coalesce(u.is_deleted, r.is_deleted, mg.is_deleted),
        'created_by_id', c.id, 'created_by_name', c.name, 'created_date', m.created_date)";

const MEMBER_JOINS: &str = "JOIN crm.user_group g ON g.id = m.group_id
          LEFT JOIN crm.app_user u ON u.id = m.user_id
          LEFT JOIN crm.role r ON r.id = m.role_id
          LEFT JOIN crm.user_group mg ON mg.id = m.member_group_id
          LEFT JOIN crm.app_user c ON c.id = m.created_by_id";

fn group_not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("group \"{id}\" not found"))
}

async fn require_group(conn: &mut PgConnection, id: &str) -> Result<(), ApiError> {
    let found: Option<bool> = sqlx::query_scalar("SELECT true FROM crm.user_group WHERE id = $1 AND NOT is_deleted")
        .bind(id)
        .fetch_optional(conn)
        .await?;
    found.map(|_| ()).ok_or_else(|| group_not_found(id))
}

/// Кого добавить в группу или убрать из неё: Id группы, вид и Id участника.
struct Change {
    group: String,
    kind: Kind,
    member: String,
}

/// Добавляет участников или убирает их; ответ по каждой строке — изменилось ли что-то либо
/// отказ. Негодная строка остальным не мешает, повтор ничего не меняет.
async fn apply(
    conn: &mut PgConnection,
    user: &CurrentUser,
    add: bool,
    changes: &[Change],
) -> Result<Vec<Result<bool, ApiError>>, ApiError> {
    let ids = |kind: Kind| changes.iter().filter(move |c| c.kind == kind).map(|c| c.member.as_str());
    // Порядок блокировок один на все запросы: вложения, группы (внешние и вложенные вместе, по
    // Id), пользователи, роли. Удаляемую насовсем строку запрос дожидается, а не упирается во
    // внешний ключ; уходящую в корзину — у групп и ролей. Пользователей держит слабее: их
    // правки запрос не задерживает, а добавленный одновременно с уходом в корзину — то же, что
    // добавленный перед ним.
    if add && ids(Kind::Group).next().is_some() {
        sqlx::query("SELECT crm.lock_group_nesting()").execute(&mut *conn).await?;
    }
    let group_ids = distinct(changes.iter().map(|c| c.group.as_str()).chain(ids(Kind::Group)));
    let role_ids = distinct(ids(Kind::Role));
    let user_ids = distinct(ids(Kind::User));
    // Есть ли запись и в корзине ли она.
    let mut deleted: HashMap<String, bool> = HashMap::new();
    for (sql, ids) in [
        ("SELECT id::text, is_deleted FROM crm.user_group WHERE id = ANY ($1) ORDER BY id FOR NO KEY UPDATE", &group_ids),
        ("SELECT id::text, is_deleted FROM crm.app_user WHERE id = ANY ($1) ORDER BY id FOR KEY SHARE", &user_ids),
        ("SELECT id::text, is_deleted FROM crm.role WHERE id = ANY ($1) ORDER BY id FOR SHARE", &role_ids),
    ] {
        let rows: Vec<(String, bool)> = sqlx::query_as(sql).bind(ids).fetch_all(&mut *conn).await?;
        deleted.extend(rows);
    }
    let system: String = sqlx::query_scalar("SELECT crm.system_user_id()::text").fetch_one(&mut *conn).await?;
    let members = distinct(changes.iter().map(|c| c.member.as_str()));
    let current: Vec<(String, String)> = sqlx::query_as(AssertSqlSafe(format!(
        "SELECT m.group_id::text, {MEMBER}::text FROM crm.user_group_member m
          WHERE m.group_id = ANY ($1) AND {MEMBER} = ANY ($2)"
    )))
    .bind(&group_ids)
    .bind(&members)
    .fetch_all(&mut *conn)
    .await?;
    let mut current: HashSet<(String, String)> = current.into_iter().collect();

    let mut outcomes = Vec::with_capacity(changes.len());
    for change in changes {
        let Change { group, kind, member } = change;
        let pair = (group.clone(), member.clone());
        let outcome = if deleted.get(group) != Some(&false) {
            Err(unknown("group", group))
        } else if current.contains(&pair) == add {
            // Уже в группе, хотя бы и из корзины, либо его там и не было.
            Ok(false)
        } else if !add {
            sqlx::query(AssertSqlSafe(format!(
                "DELETE FROM crm.user_group_member m WHERE m.group_id = $1 AND {MEMBER} = $2"
            )))
            .bind(group)
            .bind(member)
            .execute(&mut *conn)
            .await?;
            current.remove(&pair);
            Ok(true)
        } else if deleted.get(member) != Some(&false) {
            Err(unknown(kind.name(), member))
        } else if *member == system {
            Err(ApiError::bad_request("invalid_value", "the system user cannot be a member of a group").with_field("user"))
        } else {
            match insert(conn, user, change).await {
                Ok(()) => {
                    current.insert(pair);
                    Ok(true)
                }
                Err(error) if error.code == "group_cycle" => Err(error),
                Err(error) => return Err(error),
            }
        };
        outcomes.push(outcome);
    }
    Ok(outcomes)
}

/// Вставляет строку состава. Круг вложений отвергает триггер базы (`group_cycle`), поэтому
/// вложенная группа — в своей точке сохранения: остальные строки запроса остаются.
async fn insert(conn: &mut PgConnection, user: &CurrentUser, change: &Change) -> Result<(), ApiError> {
    let id_of = |kind: Kind| (change.kind == kind).then_some(change.member.as_str());
    let query = sqlx::query(
        "INSERT INTO crm.user_group_member (group_id, user_id, role_id, member_group_id, created_by_id)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(&change.group)
    .bind(id_of(Kind::User))
    .bind(id_of(Kind::Role))
    .bind(id_of(Kind::Group))
    .bind(&user.id);
    if change.kind == Kind::Group {
        let mut savepoint = conn.begin().await?;
        query.execute(&mut *savepoint).await?;
        savepoint.commit().await?;
    } else {
        query.execute(conn).await?;
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct PageParams {
    limit: Option<i64>,
    offset: Option<i64>,
}

/// `GET /api/groups/{id}/members?limit=&offset=` — `{"members": [...], "total"}`: прямые
/// участники, все виды вперемешку, по названию без учёта регистра (побайтно, как у остальных
/// перечней карточки), затем по Id.
pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    Query(params): Query<PageParams>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let (limit, offset) = page_bounds_within(params.limit, params.offset, CARD_LIMITS.0, CARD_LIMITS.1)?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_group(&mut tx, &id).await?;
    let order = format!("lower(coalesce(u.name, r.name, mg.name)) COLLATE \"C\", {MEMBER}");
    let sql = format!(
        "SELECT jsonb_build_object(
                    'total', (SELECT count(*) FROM crm.user_group_member WHERE group_id = $1),
                    'members', (SELECT coalesce(jsonb_agg({MEMBER_JSON} ORDER BY {order}), '[]'::jsonb)
                                  FROM (SELECT m.*
                                          FROM crm.user_group_member m
                                          LEFT JOIN crm.app_user u ON u.id = m.user_id
                                          LEFT JOIN crm.role r ON r.id = m.role_id
                                          LEFT JOIN crm.user_group mg ON mg.id = m.member_group_id
                                         WHERE m.group_id = $1
                                         ORDER BY {order} LIMIT $2 OFFSET $3) m
                                  {MEMBER_JOINS}))"
    );
    let answer: Value = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&id)
        .bind(limit)
        .bind(offset)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(answer))
}

/// Вид участника по его Id. Не нашёлся — `None`.
async fn kind_of(conn: &mut PgConnection, id: &str) -> Result<Option<Kind>, ApiError> {
    let kinds: (bool, bool, bool) = sqlx::query_as(
        "SELECT EXISTS (SELECT 1 FROM crm.app_user WHERE id = $1), EXISTS (SELECT 1 FROM crm.role WHERE id = $1),
                EXISTS (SELECT 1 FROM crm.user_group WHERE id = $1)",
    )
    .bind(id)
    .fetch_one(conn)
    .await?;
    let found = [kinds.0, kinds.1, kinds.2];
    Ok(Kind::ALL.into_iter().zip(found).find_map(|(kind, found)| found.then_some(kind)))
}

/// `PUT /api/groups/{id}/members/{member_id}` — добавляет в группу пользователя, роль или
/// другую группу (вид сервер определяет по Id). Ответ — строка состава; повтор ничего не
/// меняет.
pub async fn put(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((id, member_id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_group(&mut tx, &id).await?;
    let Some(kind) = kind_of(&mut tx, &member_id).await? else {
        return Err(ApiError::bad_request("invalid_reference", format!("record \"{member_id}\" not found")).with_field("member"));
    };
    let change = Change { group: id.clone(), kind, member: member_id.clone() };
    apply(&mut tx, &user, true, &[change]).await?.remove(0)?;
    let member: Value = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT {MEMBER_JSON} FROM crm.user_group_member m {MEMBER_JOINS} WHERE m.group_id = $1 AND {MEMBER} = $2"
    )))
    .persistent(false)
    .bind(&id)
    .bind(&member_id)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(member))
}

/// `DELETE /api/groups/{id}/members/{member_id}` — убирает участника. Его там нет — `404`.
pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((id, member_id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_group(&mut tx, &id).await?;
    let removed = match kind_of(&mut tx, &member_id).await? {
        Some(kind) => {
            let change = Change { group: id.clone(), kind, member: member_id.clone() };
            apply(&mut tx, &user, false, &[change]).await?.remove(0)?
        }
        None => false,
    };
    if !removed {
        return Err(ApiError::not_found(format!("\"{member_id}\" is not a member of the group")));
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
enum BulkAction {
    Add,
    Remove,
}

/// Строка массового запроса: группа и ровно один участник, по Id, логину или названию.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BulkRow {
    group: String,
    user: Option<String>,
    role: Option<String>,
    member_group: Option<String>,
}

impl BulkRow {
    fn member(&self) -> Result<(Kind, &str), ApiError> {
        let given = [(Kind::User, &self.user), (Kind::Role, &self.role), (Kind::Group, &self.member_group)];
        let mut given = given.into_iter().filter_map(|(kind, text)| Some((kind, text.as_deref()?.trim())));
        match (given.next(), given.next()) {
            (Some(member), None) => Ok(member),
            _ => Err(ApiError::bad_request("invalid_value", "name exactly one of \"user\", \"role\" and \"member_group\"")),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BulkRequest {
    action: BulkAction,
    members: Vec<BulkRow>,
}

/// `POST /api/group-members` — `{"action": "add" | "remove", "members": [{"group", "user" |
/// "role" | "member_group"}, …]}`, от 1 до 200. Ответ — `{"results": [...]}` в порядке запроса:
/// `{"group_id", "member_id", "result": "added" | "removed" | "unchanged"}` либо `{"error"}`.
pub async fn change(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<BulkRequest>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    if body.members.is_empty() || body.members.len() > MAX_MEMBERS {
        return Err(ApiError::bad_request("invalid_body", format!("send from 1 to {MAX_MEMBERS} members")));
    }
    let add = body.action == BulkAction::Add;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let named = |wanted: Kind| {
        distinct(body.members.iter().filter_map(|m| m.member().ok()).filter(|m| m.0 == wanted).map(|m| m.1))
    };
    let groups = find_named(&mut tx, GROUP_OBJECT, "group", &distinct(body.members.iter().map(|m| m.group.trim()))).await?;
    let members: [Found; 3] = [
        find_users(&mut tx, &named(Kind::User)).await?,
        find_named(&mut tx, ROLE_OBJECT, "role", &named(Kind::Role)).await?,
        find_named(&mut tx, GROUP_OBJECT, "member_group", &named(Kind::Group)).await?,
    ];
    // Строка запроса — её место среди годных либо отказ.
    let mut changes = Vec::new();
    let rows: Vec<Result<usize, ApiError>> = body
        .members
        .iter()
        .map(|row| {
            let (kind, text) = row.member()?;
            let group = groups[row.group.trim()].clone()?;
            let member = members[kind as usize][text].clone()?;
            changes.push(Change { group, kind, member });
            Ok(changes.len() - 1)
        })
        .collect();
    let outcomes = apply(&mut tx, &user, add, &changes).await?;
    let done = if add { "added" } else { "removed" };
    let results: Vec<Value> = rows
        .into_iter()
        .map(|row| {
            let index = row?;
            let changed = outcomes[index].clone()?;
            let Change { group, member, .. } = &changes[index];
            Ok(json!({ "group_id": group, "member_id": member, "result": if changed { done } else { "unchanged" } }))
        })
        .map(|result: Result<Value, ApiError>| result.unwrap_or_else(|e| json!({ "error": e.body() })))
        .collect();
    tx.commit().await?;
    Ok(Json(json!({ "results": results })))
}

#[derive(Deserialize)]
pub struct ExportParams {
    group: Option<String>,
    user: Option<String>,
    role: Option<String>,
    member_group: Option<String>,
    limit: Option<i64>,
    /// `next` прежней страницы.
    after: Option<String>,
}

/// Id записи, которую назвал отбор. Не нашлась — ошибка, а не пустой перечень: опечатка не
/// должна выглядеть как «никого нет».
async fn narrowed(conn: &mut PgConnection, kind: &'static str, text: Option<&str>) -> Result<Option<String>, ApiError> {
    let Some(text) = text.map(str::trim) else {
        return Ok(None);
    };
    let mut found = match kind {
        "user" => find_users(conn, &[text]).await?,
        "role" => find_named(conn, ROLE_OBJECT, kind, &[text]).await?,
        _ => find_named(conn, GROUP_OBJECT, kind, &[text]).await?,
    };
    found.remove(text).expect("asked for it").map(Some)
}

/// `GET /api/group-members?group=&user=&role=&member_group=&limit=&after=` — `{"members":
/// [...], "next"}`: прямой состав групп не из корзины. Порядок — по Id группы и участника:
/// страницы не сбиваются, когда между ними состав меняют.
pub async fn export(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(params): Query<ExportParams>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let (limit, _) = page_bounds_within(params.limit, None, EXPORT_LIMITS.0, EXPORT_LIMITS.1)?;
    let after = match params.after.as_deref() {
        None => None,
        Some(text) => Some(text.split_once('-').ok_or_else(|| bad_cursor("after"))?),
    };
    let mut tx = begin_as(&state.db, &user.id).await?;
    let group = narrowed(&mut tx, "group", params.group.as_deref()).await?;
    let member_user = narrowed(&mut tx, "user", params.user.as_deref()).await?;
    let role = narrowed(&mut tx, "role", params.role.as_deref()).await?;
    let member_group = narrowed(&mut tx, "member_group", params.member_group.as_deref()).await?;
    let sql = format!(
        "SELECT {MEMBER_JSON}
           FROM (SELECT m.* FROM crm.user_group_member m
                  WHERE ($1::text IS NULL OR m.group_id = $1) AND ($2::text IS NULL OR m.user_id = $2)
                    AND ($3::text IS NULL OR m.role_id = $3) AND ($4::text IS NULL OR m.member_group_id = $4)
                    AND ($5::text IS NULL OR (m.group_id, {MEMBER}) > ($5, $6))
                    AND EXISTS (SELECT 1 FROM crm.user_group x WHERE x.id = m.group_id AND NOT x.is_deleted)
                  ORDER BY m.group_id, {MEMBER} LIMIT $7) m
           {MEMBER_JOINS}
          ORDER BY m.group_id, {MEMBER}"
    );
    let mut rows: Vec<Value> = sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&group)
        .bind(&member_user)
        .bind(&role)
        .bind(&member_group)
        .bind(after.map(|a| a.0))
        .bind(after.map(|a| a.1))
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;
    let next = next_page(&mut rows, limit).map(|last| {
        let id = |key: &str| last[key].as_str();
        let member = id("user_id").or(id("role_id")).or(id("member_group_id")).unwrap_or_default();
        format!("{}-{member}", id("group_id").unwrap_or_default())
    });
    Ok(Json(json!({ "members": rows, "next": next })))
}

#[derive(Deserialize)]
pub struct UsersParams {
    group: String,
    limit: Option<i64>,
    after: Option<String>,
}

/// `GET /api/group-members/users?group=&limit=&after=` — `{"users": [{"user_id", "user_name",
/// "username"}], "next"}`: кто в группе на деле — сам, по роли и через вложенные группы, каждый
/// один раз; пользователей, ролей и групп из корзины нет. Порядок — по Id.
pub async fn users(
    State(state): State<AppState>,
    user: CurrentUser,
    Query(params): Query<UsersParams>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let (limit, _) = page_bounds_within(params.limit, None, EXPORT_LIMITS.0, EXPORT_LIMITS.1)?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let group = narrowed(&mut tx, "group", Some(&params.group)).await?;
    let mut rows: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('user_id', u.id, 'user_name', u.name, 'username', u.username)
           FROM crm.app_user u
          WHERE u.id IN (SELECT crm.group_user_ids($1)) AND ($2::text IS NULL OR u.id > $2)
          ORDER BY u.id LIMIT $3",
    )
    .persistent(false)
    .bind(&group)
    .bind(&params.after)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let next = next_page(&mut rows, limit).map(|last| last["user_id"].clone());
    Ok(Json(json!({ "users": rows, "next": next })))
}
