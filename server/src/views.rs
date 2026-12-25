//! Сохранённые представления списков: личные и общие.
//!
//! Личное видит и меняет только владелец. Общие видят все, а создаёт, меняет и
//! удаляет их администратор. Чужое личное представление для всех остальных,
//! включая администратора, не существует. Кто не читает записи объекта, тому
//! недоступны и его представления.
//!
//! Права на поля (`docs/field-permissions.md`): представление отдаётся пользователю
//! без условий, колонок и сортировки по скрытым от него полям ([`without_hidden`]).
//! Убранные условия продолжают отбирать записи: список с параметром `view`
//! добавляет их к своему фильтру ([`hidden_conditions`]).
//!
//! Администратор у каждого общего представления получает ключ `warnings` ([`add_warnings`]):
//! какие роли читают объект списка, но не читают объект за ссылкой, через которую идут
//! условие, колонка или сортировка представления. С таким условием список у пользователей
//! этих ролей отвечает `forbidden`; колонки и сортировку по такому объекту интерфейс у них
//! отбрасывает сам (запрос к API с ними — тоже `forbidden`).

use std::collections::{BTreeMap, HashSet};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgConnection;

use crate::access::{Access, Action, is_admin_object};
use crate::auth::CurrentUser;
use crate::board::{self, Board};
use crate::error::{ApiError, ApiJson};
use crate::filter::Filter;
use crate::meta::{ObjectMeta, load_object, quote_ident};
use crate::source::Source;
use crate::{AppState, begin_as};

const VIEW_JSON: &str = "jsonb_build_object(
    'id', v.id, 'label', v.label, 'shared', v.owner_id IS NULL, 'default', v.is_default,
    'editable', v.owner_id IS NOT NULL OR $1,
    'filter', v.filter, 'sort', v.sort, 'columns', v.columns, 'filter_mode', v.filter_mode, 'board', v.board)";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ViewBody {
    label: String,
    /// Общее представление: его видят все пользователи.
    #[serde(default)]
    shared: bool,
    /// С него открывается список объекта; только для общего.
    #[serde(default)]
    default: bool,
    /// Условия отбора, см. [`crate::filter`]; без них — все записи.
    filter: Option<Value>,
    /// Как параметр `sort` списка записей; по умолчанию `name`.
    sort: Option<String>,
    /// Поля в порядке показа, в том числе связанных записей; без них — стандартный набор колонок.
    columns: Option<Vec<String>>,
    /// Как фильтруют список: `row` — строка под заголовками (по умолчанию), `panel` — панель.
    filter_mode: Option<String>,
    /// Доска вместо таблицы (`docs/board.md`); `null` или нет ключа — таблица.
    board: Option<Board>,
}

/// Проверенное определение представления, готовое к записи в базу.
struct Definition {
    label: String,
    filter: Value,
    sort: String,
    columns: Option<Vec<String>>,
    filter_mode: String,
    board: Option<Value>,
}

impl ViewBody {
    async fn check(
        &self,
        conn: &mut PgConnection,
        access: &Access,
        obj: &ObjectMeta,
    ) -> Result<Definition, ApiError> {
        let label = self.label.trim().to_string();
        if !(1..=80).contains(&label.chars().count()) {
            return Err(ApiError::bad_request(
                "validation_failed",
                "the name must have 1 to 80 characters",
            )
            .with_field("label"));
        }
        if self.default && !self.shared {
            return Err(ApiError::bad_request(
                "validation_failed",
                "only a shared view can be the default one",
            )
            .with_field("default"));
        }
        let filter = self.filter.clone().unwrap_or_else(|| json!({ "conditions": [] }));
        // Негодное условие обнаружится сейчас, а не при каждом открытии списка.
        let conditions = Filter::from_json(filter.clone())?;
        let mut source = Source::new(obj, access);
        for field in conditions.fields() {
            source.connect(conn, field).await?;
        }
        conditions.to_sql(&source, "UTC", &mut Vec::new())?;
        let sort = self.sort.clone().unwrap_or_else(|| "name".to_string());
        source.order_by(conn, &sort).await?;
        if let Some(columns) = &self.columns {
            if columns.is_empty() {
                return Err(ApiError::bad_request("validation_failed", "choose at least one column")
                    .with_field("columns"));
            }
            let mut seen = HashSet::new();
            for column in columns {
                source.connect(conn, column).await?;
                if source.column(column).is_none() {
                    return Err(ApiError::bad_request(
                        "unknown_field",
                        format!("unknown column \"{column}\""),
                    )
                    .with_field(column));
                }
                if !seen.insert(column) {
                    return Err(ApiError::bad_request(
                        "validation_failed",
                        format!("column \"{column}\" is listed twice"),
                    )
                    .with_field(column));
                }
            }
        }
        let filter_mode = self.filter_mode.clone().unwrap_or_else(|| "row".to_string());
        if !matches!(filter_mode.as_str(), "row" | "panel") {
            return Err(ApiError::bad_request(
                "invalid_filter_mode",
                format!("unknown filter mode \"{filter_mode}\": use \"row\" or \"panel\""),
            )
            .with_field("filter_mode"));
        }
        if let Some(board) = &self.board {
            board.check(&source, obj)?;
        }
        let board = self.board.as_ref().map(|board| json!(board));
        Ok(Definition { label, filter, sort, columns: self.columns.clone(), filter_mode, board })
    }
}

/// Представление глазами пользователя: условия по скрытым от него полям убраны из
/// `filter.conditions` (логика и прочие условия — как сохранены), скрытые колонки —
/// из `columns` (не осталось ни одной — `null`, стандартный набор), сортировка по
/// скрытому полю — `name`; доска — [`board::without_hidden`]. «Скрытое» — [`Source::hides`].
fn without_hidden(view: &mut Value, source: &Source) {
    board::without_hidden(view, source);
    let hidden = |path: &Value| path.as_str().is_some_and(|path| source.hides(path));
    if let Some(conditions) = view.pointer_mut("/filter/conditions").and_then(Value::as_array_mut) {
        conditions.retain(|condition| !hidden(&condition["field"]));
    }
    if let Some(columns) = view.get_mut("columns").and_then(Value::as_array_mut) {
        columns.retain(|column| !hidden(column));
        if columns.is_empty() {
            view["columns"] = Value::Null;
        }
    }
    let sort = view["sort"].as_str().map(|sort| sort.strip_prefix('-').unwrap_or(sort));
    if sort.is_some_and(|path| source.hides(path)) {
        view["sort"] = json!("name");
    }
}

/// Где путь используется в представлении.
#[derive(Clone, Copy, PartialEq)]
enum PathUse {
    Condition,
    Sort,
    Column,
}

/// Пути представления в порядке «условия, сортировка (без минуса), колонки» с тем, где
/// каждый используется; повторы остаются — их уберёт [`add_warnings`].
fn view_paths(view: &Value) -> Vec<(String, PathUse)> {
    let text = |value: &Value| value.as_str().map(str::to_string);
    let conditions = view.pointer("/filter/conditions").and_then(Value::as_array).into_iter().flatten();
    let mut paths: Vec<(String, PathUse)> =
        conditions.filter_map(|c| text(&c["field"])).map(|p| (p, PathUse::Condition)).collect();
    if let Some(sort) = view["sort"].as_str() {
        paths.push((sort.strip_prefix('-').unwrap_or(sort).to_string(), PathUse::Sort));
    }
    let columns = view["columns"].as_array().into_iter().flatten();
    paths.extend(columns.filter_map(text).map(|p| (p, PathUse::Column)));
    paths
}

/// Пути представления, которым нужен один объект за ссылкой.
#[derive(Default)]
struct Needed {
    /// Из условий: без чтения объекта представление не открывается.
    conditions: Vec<String>,
    /// Из сортировки и колонок, кроме названных в `conditions`: интерфейс без чтения объекта
    /// такие колонки убирает, а сортировку заменяет на `name`; запрос к API с ними — `forbidden`.
    display: Vec<String>,
}

/// Подсказка администратору (MC-17): ключ `warnings` у каждого общего представления из
/// `views` (у личного ключа нет). Элемент — объект за ссылкой, который нужно читать ради путей
/// представления ([`Source::reads`]), и роли не из корзины, которые читают объект списка, но
/// не читают этот: `{"object", "label", "conditions": […], "display": […], "roles": [{"id",
/// "name"}], "users": N}` ([`Needed`]). Пути — без повторов; в `display` — сортировка, затем колонки, кроме
/// путей из `conditions`; роли — по имени без учёта регистра; элементы — по подписи объекта,
/// затем по имени. Элемента без ролей нет; пользователи, роли и группы
/// (`is_admin_object`) читаются всеми: как объект за ссылкой они предупреждений не дают, а у их
/// собственных представлений читающие объект списка — все роли не из корзины. `users` — сколько
/// людей это затронет на деле (MC-20): пользователи не администраторы, активные и не из корзины,
/// которым объект списка читать даёт хотя бы одна роль, а этот — ни одна. Права на поля не
/// учитываются. `access` — администратора: источник подключает любой путь. Роли и люди читаются
/// двумя запросами на все представления (тест `view_warnings_take_the_same_number_of_queries`).
async fn add_warnings(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    views: &mut [Value],
) -> Result<(), ApiError> {
    let mut source = Source::new(obj, access);
    // По каждому общему представлению: объект → пути, которым он нужен.
    let mut needs: Vec<(usize, BTreeMap<String, Needed>)> = Vec::new();
    let mut targets: BTreeMap<String, String> = BTreeMap::new();
    for (index, view) in views.iter().enumerate() {
        if view["shared"] != true {
            continue;
        }
        let mut objects: BTreeMap<String, Needed> = BTreeMap::new();
        for (path, used) in view_paths(view) {
            for target in source.reads(conn, &path, used == PathUse::Sort).await? {
                if is_admin_object(&target) {
                    continue;
                }
                let needed = objects.entry(target.clone()).or_default();
                let paths = if used == PathUse::Condition { &mut needed.conditions } else { &mut needed.display };
                if !paths.contains(&path) {
                    paths.push(path.clone());
                }
                targets.entry(target).or_insert_with_key(|name| format!("crm.{}", quote_ident(name)));
            }
        }
        for needed in objects.values_mut() {
            let Needed { conditions, display } = needed;
            display.retain(|path| !conditions.contains(path));
        }
        needs.push((index, objects));
    }
    let (names, tables): (Vec<String>, Vec<String>) = targets.into_iter().unzip();
    let rows: Vec<(String, String, String)> = if names.is_empty() {
        Vec::new()
    } else {
        sqlx::query_as(
            "SELECT t.name, r.id::text, r.name
               FROM unnest($2::text[], $3::text[]) AS t(name, rel)
               JOIN crm.role r ON NOT r.is_deleted
              WHERE ($4 OR EXISTS (SELECT 1 FROM crm.object_permission p
                                    WHERE p.role_id = r.id AND p.object_rel = $1::regclass AND p.can_read))
                AND NOT EXISTS (SELECT 1 FROM crm.object_permission p
                                 WHERE p.role_id = r.id AND p.object_rel = t.rel::regclass AND p.can_read)
              ORDER BY t.name, lower(r.name), r.id",
        )
        .bind(obj.table())
        .bind(&names)
        .bind(&tables)
        .bind(is_admin_object(&obj.name))
        .fetch_all(&mut *conn)
        .await?
    };
    let users: BTreeMap<String, i64> = if rows.is_empty() {
        BTreeMap::new()
    } else {
        sqlx::query_as(
            "WITH reader AS MATERIALIZED (
                 SELECT u.id, ARRAY(SELECT crm.user_role_ids(u.id))::text[] AS roles
                   FROM crm.app_user u
                  WHERE u.is_active AND NOT u.is_admin AND NOT u.is_deleted AND u.id <> crm.system_user_id()),
             opened AS MATERIALIZED (
                 SELECT p.object_rel, r.id
                   FROM reader r JOIN crm.object_permission p ON p.role_id = ANY(r.roles) AND p.can_read
                  WHERE p.object_rel = $1::regclass OR p.object_rel = ANY($3::text[]::regclass[])
                  GROUP BY p.object_rel, r.id)
             SELECT t.name, count(*)
               FROM unnest($2::text[], $3::text[]) AS t(name, rel)
              CROSS JOIN reader r
              WHERE ($4 OR EXISTS (SELECT 1 FROM opened o WHERE o.id = r.id AND o.object_rel = $1::regclass))
                AND NOT EXISTS (SELECT 1 FROM opened o WHERE o.id = r.id AND o.object_rel = t.rel::regclass)
              GROUP BY t.name",
        )
        .bind(obj.table())
        .bind(&names)
        .bind(&tables)
        .bind(is_admin_object(&obj.name))
        .fetch_all(conn)
        .await?
        .into_iter()
        .collect()
    };
    let mut roles: BTreeMap<&str, Vec<Value>> = BTreeMap::new();
    for (object, id, name) in &rows {
        roles.entry(object.as_str()).or_default().push(json!({ "id": id, "name": name }));
    }
    for (index, objects) in needs {
        let mut warnings: Vec<(&str, &str, Value)> = objects
            .into_iter()
            .filter_map(|(object, Needed { conditions, display })| {
                let (object, roles) = roles.get_key_value(object.as_str())?;
                let label = access.label(object);
                let warning = json!({
                    "object": object, "label": label, "conditions": conditions, "display": display, "roles": roles,
                    "users": users.get(*object).copied().unwrap_or(0),
                });
                Some((label, *object, warning))
            })
            .collect();
        warnings.sort_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
        views[index]["warnings"] = Value::Array(warnings.into_iter().map(|(_, _, w)| w).collect());
    }
    Ok(())
}

/// Условия сохранённого представления `id` по полям, скрытым от пользователя, с
/// логикой представления; нет таких — пустой фильтр. `id` — общее представление
/// объекта или личное этого пользователя, иное — `not_found`. Разбирать их — в
/// доверенном режиме [`Source`]: пользователь их не видит.
pub async fn hidden_conditions(
    conn: &mut PgConnection,
    user: &CurrentUser,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
) -> Result<Filter, ApiError> {
    let found: Option<(Value, bool)> = sqlx::query_as(
        "SELECT filter, owner_id IS NULL FROM crm.list_view
          WHERE id::text = $1 AND object_rel = $2::regclass AND (owner_id IS NULL OR owner_id = $3)",
    )
    .bind(id)
    .bind(obj.table())
    .bind(&user.id)
    .fetch_optional(conn)
    .await?;
    let (mut filter, shared) = found.ok_or_else(|| view_not_found(id))?;
    // Личное представление принадлежит пользователю: скрытое от него условие в нём
    // отключено, а не действует молча (в общем оно задано администратором).
    if !shared {
        return Filter::from_json(json!({ "conditions": [] }));
    }
    let source = Source::new(obj, access);
    if let Some(conditions) = filter.get_mut("conditions").and_then(Value::as_array_mut) {
        conditions.retain(|condition| condition["field"].as_str().is_some_and(|path| source.hides(path)));
    }
    Filter::from_json(filter).map_err(unavailable)
}

/// Ошибка разбора скрытых условий представления: свой код `view_unavailable`, HTTP-статус
/// исходной ошибки, без поля и без текста, который назвал бы поле или значение, —
/// пользователь этих условий не видит.
pub fn unavailable(error: ApiError) -> ApiError {
    ApiError {
        code: "view_unavailable".into(),
        message: "this list view cannot be shown: one of its conditions is not available to you".to_string(),
        field: None,
        errors: Vec::new(),
        ..error
    }
}

fn view_not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("list view \"{id}\" not found"))
}

/// Занятое имя — понятной фразой, остальные ошибки базы — общим порядком.
fn save_error(err: sqlx::Error, label: &str) -> ApiError {
    let constraint = err.as_database_error().and_then(|e| e.constraint());
    if constraint == Some("list_view_label_key") {
        return ApiError::conflict(
            "duplicate_value",
            format!("a list view named \"{label}\" already exists"),
        )
        .with_field("label");
    }
    err.into()
}

/// Прежнее представление по умолчанию уступает место новому.
async fn clear_default(conn: &mut PgConnection, obj: &ObjectMeta) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE crm.list_view SET is_default = false WHERE object_rel = $1::regclass AND is_default",
    )
    .bind(obj.table())
    .execute(conn)
    .await?;
    Ok(())
}

/// Находит представление, которое пользователь видит, и проверяет, что он вправе
/// его менять.
async fn require_editable(
    conn: &mut PgConnection,
    user: &CurrentUser,
    obj: &ObjectMeta,
    id: &str,
) -> Result<(), ApiError> {
    let shared: Option<bool> = sqlx::query_scalar(
        "SELECT owner_id IS NULL FROM crm.list_view
          WHERE id::text = $1 AND object_rel = $2::regclass AND (owner_id IS NULL OR owner_id = $3)
            FOR UPDATE",
    )
    .bind(id)
    .bind(obj.table())
    .bind(&user.id)
    .fetch_optional(conn)
    .await?;
    if shared.ok_or_else(|| view_not_found(id))? {
        user.require_admin()?;
    }
    Ok(())
}

/// Общие представления объекта и личные того, кто спрашивает.
pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Read)?;
    let mut views: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT coalesce(jsonb_agg({VIEW_JSON}
                         ORDER BY v.owner_id IS NOT NULL, lower(v.label), v.id), '[]'::jsonb)
           FROM crm.list_view v
          WHERE v.object_rel = $2::regclass AND (v.owner_id IS NULL OR v.owner_id = $3)"
    )))
    .bind(user.is_admin)
    .bind(obj.table())
    .bind(&user.id)
    .fetch_one(&mut *tx)
    .await?;
    if user.is_admin
        && let Some(views) = views.as_array_mut()
    {
        add_warnings(&mut tx, &access, &obj, views).await?;
    }
    tx.commit().await?;
    let source = Source::new(&obj, &access);
    for view in views.as_array_mut().into_iter().flatten() {
        without_hidden(view, &source);
    }
    Ok(Json(json!({ "views": views })))
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<ViewBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Read)?;
    if body.shared {
        user.require_admin()?;
    }
    let view = body.check(&mut tx, &access, &obj).await?;
    if body.default {
        clear_default(&mut tx, &obj).await?;
    }
    let mut created: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "INSERT INTO crm.list_view AS v (object_rel, owner_id, is_default, label, filter, sort, columns, filter_mode, board)
         VALUES ($2::regclass, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING {VIEW_JSON}"
    )))
    .bind(user.is_admin)
    .bind(obj.table())
    .bind((!body.shared).then_some(&user.id))
    .bind(body.default)
    .bind(&view.label)
    .bind(&view.filter)
    .bind(&view.sort)
    .bind(&view.columns)
    .bind(&view.filter_mode)
    .bind(&view.board)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| save_error(e, &view.label))?;
    if user.is_admin {
        add_warnings(&mut tx, &access, &obj, std::slice::from_mut(&mut created)).await?;
    }
    tx.commit().await?;
    without_hidden(&mut created, &Source::new(&obj, &access));
    Ok((StatusCode::CREATED, Json(created)))
}

/// Заменяет представление целиком. Администратор так же делает личное общим и
/// обратно: переставшее быть общим становится его личным.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
    ApiJson(body): ApiJson<ViewBody>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    access.require(&obj.name, Action::Read)?;
    require_editable(&mut tx, &user, &obj, &id).await?;
    if body.shared {
        user.require_admin()?;
    }
    let view = body.check(&mut tx, &access, &obj).await?;
    if body.default {
        clear_default(&mut tx, &obj).await?;
    }
    let mut updated: Value = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "UPDATE crm.list_view AS v
            SET owner_id = $3, is_default = $4, label = $5, filter = $6, sort = $7, columns = $8, filter_mode = $9, board = $10
          WHERE v.id::text = $2
         RETURNING {VIEW_JSON}"
    )))
    .bind(user.is_admin)
    .bind(&id)
    .bind((!body.shared).then_some(&user.id))
    .bind(body.default)
    .bind(&view.label)
    .bind(&view.filter)
    .bind(&view.sort)
    .bind(&view.columns)
    .bind(&view.filter_mode)
    .bind(&view.board)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| save_error(e, &view.label))?;
    if user.is_admin {
        add_warnings(&mut tx, &access, &obj, std::slice::from_mut(&mut updated)).await?;
    }
    tx.commit().await?;
    without_hidden(&mut updated, &Source::new(&obj, &access));
    Ok(Json(updated))
}

pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    Access::load(&mut tx, &user).await?.require(&obj.name, Action::Read)?;
    require_editable(&mut tx, &user, &obj, &id).await?;
    sqlx::query("DELETE FROM crm.list_view WHERE id::text = $1").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
