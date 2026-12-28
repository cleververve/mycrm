//! Activity Timeline (MC-42, `docs/activities.md`): предстоящие и прошедшие активности записи.
//!
//! Что считать активностью, говорят виды (`crm.activity_kind`, [`crate::activities`]). В ленту
//! записи попадают активности, которые ссылаются на неё саму, и — если лента это собирает —
//! активности подчинённых записей: у клиента это контакты, сделки и квоты. Активность видна
//! по общему правилу доступа, подчинённая запись, которой пользователь не видит, своих
//! активностей не даёт. Вид, у которого от пользователя скрыто хоть одно поле, решающее,
//! прошла ли активность и когда, ему не показывается вовсе: положение в ленте выдало бы значение.

use std::collections::{BTreeMap, HashMap};

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action, Saving, is_admin_object};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::language;
use crate::meta::{ObjectMeta, load_object, quote_ident, view_name};
use crate::records::{access_json, page_bounds_within, record_not_found};
use crate::seats::Tx;
use crate::{AppState, begin_as};

const DEFAULT_LIMIT: i64 = 20;
const MAX_LIMIT: i64 = 100;

/// Лента этого объекта без настройки собирает активности подчинённых записей; остальных — нет.
const ROLLED_UP_OBJECT: &str = "account";

/// Вид активностей.
#[derive(Debug, Clone, sqlx::FromRow)]
struct Kind {
    key: String,
    label: String,
    icon: String,
    object: String,
    subtype_field: Option<String>,
    subtype_value: Option<String>,
    date_field: String,
    date_type: String,
    end_field: Option<String>,
    end_type: Option<String>,
    done_field: Option<String>,
    done_date_field: Option<String>,
    done_date_type: Option<String>,
    defaults: Value,
    completion: Option<Value>,
    is_active: bool,
    quick_create: bool,
}

impl Kind {
    /// Поля, по которым запись попадает в вид и на своё место в ленте.
    fn fields(&self) -> impl Iterator<Item = &str> {
        [
            self.subtype_field.as_deref(),
            Some(self.date_field.as_str()),
            self.end_field.as_deref(),
            self.done_field.as_deref(),
            self.done_date_field.as_deref(),
        ]
        .into_iter()
        .flatten()
    }

    /// Вправе ли пользователь задать все эти значения при таком сохранении.
    fn may_set(&self, access: &Access, values: &Value, saving: Saving) -> bool {
        values.as_object().into_iter().flat_map(Map::keys).all(|f| access.field_writable(&self.object, f, saving))
    }
}

/// Связь: поле `field` объекта `object` ссылается на объект `parent`.
#[derive(Debug, Clone, sqlx::FromRow)]
struct Link {
    object: String,
    field: String,
    parent: String,
    read_only: bool,
}

/// Из чего складывается лента объекта глазами пользователя.
pub struct Timeline {
    /// Все виды, и выключенные: их записи не должны достаться виду «остальные».
    kinds: Vec<Kind>,
    /// Ключи видов, которые есть в этой ленте.
    shown: Vec<String>,
    /// Ссылки активностей на объект страницы и на объекты подчинённых записей.
    links: Vec<Link>,
    /// Подчинённые записи, чьи активности лента может собрать.
    children: Vec<Link>,
    object: String,
}

/// Подчинённые записи в запросе и в блоке формы.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Child {
    pub object: String,
    pub field: String,
}

impl Timeline {
    pub async fn load(conn: &mut PgConnection, access: &Access, object: &str) -> Result<Self, ApiError> {
        let mut timeline = Timeline {
            kinds: Vec::new(),
            shown: Vec::new(),
            links: Vec::new(),
            children: Vec::new(),
            object: object.to_string(),
        };
        // На пользователя ссылается владелец любой записи: лентой его карточки это не делает.
        if is_admin_object(object) {
            return Ok(timeline);
        }
        timeline.kinds = sqlx::query_as(
            "SELECT k.key, k.label, k.icon, c.relname::text AS object, k.subtype_field, k.subtype_value,
                    k.date_field, d.type AS date_type, k.end_field, e.type AS end_type,
                    k.done_field, k.done_date_field, dd.type AS done_date_type, k.defaults, k.completion, k.is_active,
                    k.quick_create
               FROM crm.activity_kind k
               JOIN pg_class c ON c.oid = k.object_rel
               JOIN crm.field d ON d.object_rel = k.object_rel AND d.column_name = k.date_field
               LEFT JOIN crm.field e ON e.object_rel = k.object_rel AND e.column_name = k.end_field
               LEFT JOIN crm.field dd ON dd.object_rel = k.object_rel AND dd.column_name = k.done_date_field
              ORDER BY k.sort_order, k.key",
        )
        .fetch_all(&mut *conn)
        .await?;
        let links: Vec<Link> = sqlx::query_as(
            "SELECT c.relname::text AS object, r.column_name AS field, p.relname::text AS parent,
                    f.is_read_only AS read_only
               FROM crm.relationship r
               JOIN pg_class c ON c.oid = r.child_rel
               JOIN pg_class p ON p.oid = r.parent_rel
               JOIN crm.field f ON f.object_rel = r.child_rel AND f.column_name = r.column_name
              WHERE r.parent_rel = (SELECT rel FROM crm.object_type WHERE rel = to_regclass('crm.' || quote_ident($1)))
                 OR r.child_rel IN (SELECT object_rel FROM crm.activity_kind WHERE is_active)
              ORDER BY c.relname, r.column_name",
        )
        .bind(object)
        .fetch_all(&mut *conn)
        .await?;

        let readable = |link: &Link| {
            access.can(&link.object, Action::Read)
                && !is_admin_object(&link.object)
                && !access.field_hidden(&link.object, &link.field)
        };
        let links: Vec<Link> = links.into_iter().filter(readable).collect();
        let usable = |kind: &Kind| {
            kind.is_active
                && access.can(&kind.object, Action::Read)
                && !kind.fields().any(|f| access.field_hidden(&kind.object, f))
        };
        let activities: Vec<&str> = timeline.kinds.iter().filter(|k| usable(k)).map(|k| k.object.as_str()).collect();
        // Подчинённые записи — те, на которые, в свою очередь, ссылаются активности.
        let children: Vec<Link> = links
            .iter()
            .filter(|l| l.parent == object && !timeline.kinds.iter().any(|k| k.object == l.object))
            .filter(|l| links.iter().any(|a| a.parent == l.object && activities.contains(&a.object.as_str())))
            .cloned()
            .collect();
        let links: Vec<Link> = links
            .into_iter()
            .filter(|l| {
                activities.contains(&l.object.as_str())
                    && (l.parent == object || children.iter().any(|c| c.object == l.parent))
            })
            .collect();
        let shown = timeline
            .kinds
            .iter()
            .filter(|k| usable(k) && links.iter().any(|l| l.object == k.object))
            .map(|k| k.key.clone())
            .collect();
        timeline.shown = shown;
        timeline.links = links;
        timeline.children = children;
        Ok(timeline)
    }

    /// Объекты, записи которых показывает лента.
    pub fn objects(&self) -> Vec<&str> {
        let mut objects: Vec<&str> = Vec::new();
        for kind in self.shown() {
            if !objects.contains(&kind.object.as_str()) {
                objects.push(&kind.object);
            }
        }
        objects
    }

    fn shown(&self) -> impl Iterator<Item = &Kind> {
        self.kinds.iter().filter(|k| self.shown.contains(&k.key))
    }

    /// Подчинённые записи по умолчанию: у клиента — те, что привязывают к нему люди (ссылку
    /// конвертированного лида ставит система, и его активности ссылаются на клиента сами), без дочерних клиентов.
    fn default_children(&self) -> Vec<&Link> {
        if self.object != ROLLED_UP_OBJECT {
            return Vec::new();
        }
        self.children.iter().filter(|c| !c.read_only && c.object != self.object).collect()
    }

    /// Подчинённые записи запроса: `объект.поле` через запятую; нет параметра — стандартные.
    fn chosen_children(&self, rollup: Option<&str>) -> Result<Vec<&Link>, ApiError> {
        let Some(rollup) = rollup else { return Ok(self.default_children()) };
        let mut chosen: Vec<&Link> = Vec::new();
        for name in rollup.split(',').filter(|name| !name.is_empty()) {
            let child = self.children.iter().find(|c| name.split_once('.') == Some((&c.object, &c.field)));
            // Связь, скрытая от пользователя, для него не существует.
            let child = child.ok_or_else(|| {
                ApiError::bad_request(
                    "unknown_relationship",
                    format!("\"{name}\" is not a field of a record with activities that refers to \"{}\"", self.object),
                )
                .with_field("rollup")
            })?;
            if !chosen.iter().any(|c| c.object == child.object && c.field == child.field) {
                chosen.push(child);
            }
        }
        Ok(chosen)
    }

    /// Поле, которым новая активность сошлётся на запись страницы: `<объект>_id`, иначе первое.
    fn link_field(&self, access: &Access, kind: &Kind) -> Option<&str> {
        let own = format!("{}_id", self.object);
        let fields = || {
            self.links
                .iter()
                .filter(|l| l.object == kind.object && l.parent == self.object && !l.read_only)
                .filter(|l| access.field_writable(&l.object, &l.field, Saving::New))
                .map(|l| l.field.as_str())
        };
        fields().find(|f| *f == own).or_else(|| fields().next())
    }

    fn describe(&self, access: &Access) -> Value {
        let kinds: Vec<Value> = self
            .shown()
            .map(|k| {
                let link = self.link_field(access, k);
                let creates = k.quick_create
                    && access.can(&k.object, Action::Create)
                    && link.is_some()
                    && k.may_set(access, &k.defaults, Saving::New);
                let completion = k.completion.as_ref().filter(|values| {
                    access.can(&k.object, Action::Edit) && k.may_set(access, values, Saving::Existing)
                });
                json!({
                    "key": k.key, "label": language::setup("activity", &k.key, "label", &k.label), "icon": k.icon, "object": k.object,
                    "date_field": k.date_field, "end_field": k.end_field,
                    "done_field": k.done_field, "done_date_field": k.done_date_field,
                    "link_field": link, "create": creates,
                    // Значения называют поля, которых роль может не видеть: они — тому, кто их поставит.
                    "defaults": if creates { k.defaults.clone() } else { json!({}) },
                    "completion": completion,
                })
            })
            .collect();
        let children = |children: Vec<&Link>| -> Vec<Child> {
            children.into_iter().map(|c| Child { object: c.object.clone(), field: c.field.clone() }).collect()
        };
        json!({
            "kinds": kinds,
            "rollup": children(self.children.iter().collect()),
            "default_rollup": children(self.default_children()),
        })
    }
}

// ---------------------------------------------------------------------------
// Фильтр
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Range {
    #[default]
    All,
    #[serde(rename = "next_7")]
    Next7,
    #[serde(rename = "last_7")]
    Last7,
    #[serde(rename = "last_30")]
    Last30,
}

impl Range {
    /// Дни от сегодняшнего: первый и следующий за последним, как у периодов фильтра.
    fn days(self) -> Option<(i32, i32)> {
        match self {
            Range::All => None,
            Range::Next7 => Some((0, 7)),
            Range::Last7 => Some((-6, 1)),
            Range::Last30 => Some((-29, 1)),
        }
    }
}

/// Порядок предстоящих; без срока — всегда в конце.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Order {
    Oldest,
    #[default]
    Newest,
}

/// Фильтр, каким его хранит база и присылает клиент.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields, default)]
pub struct TimelineFilter {
    range: Range,
    /// Только активности самого пользователя.
    mine: bool,
    /// Ключи видов; `null` — все, и те, что появятся потом.
    kinds: Option<Vec<String>>,
    sort: Order,
}

const MAX_KINDS: usize = 100;

async fn load(
    state: &AppState,
    user: &CurrentUser,
    object: &str,
) -> Result<(Tx, ObjectMeta, Access), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, object).await?;
    let access = Access::load(&mut tx, user).await?;
    access.require(&obj.name, Action::Read)?;
    Ok((tx, obj, access))
}

/// `GET /api/objects/{object}/timeline` — что показывает лента записей объекта: виды с правами
/// спрашивающего, подчинённые записи, чьи активности можно собрать, и его сохранённый фильтр.
pub async fn describe(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let (mut tx, obj, access) = load(&state, &user, &object).await?;
    let timeline = Timeline::load(&mut tx, &access, &obj.name).await?;
    let filter: Option<Value> = sqlx::query_scalar(
        "SELECT filter FROM crm.timeline_filter WHERE user_id = $1 AND object_rel = $2::regclass",
    )
    .bind(&user.id)
    .bind(obj.table())
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut described = timeline.describe(&access);
    // Виды, которых в ленте больше нет, из фильтра уходят; не осталось ни одного — показываются все.
    let filter = filter.and_then(|f| serde_json::from_value::<TimelineFilter>(f).ok()).map(|mut filter| {
        if let Some(kinds) = &mut filter.kinds {
            kinds.retain(|k| timeline.shown.contains(k));
        }
        filter.kinds = filter.kinds.filter(|kinds| !kinds.is_empty());
        filter
    });
    described["filter"] = json!(filter);
    Ok(Json(described))
}

/// `PUT /api/objects/{object}/timeline/filter` — запоминает фильтр пользователя для лент объекта.
pub async fn save_filter(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    ApiJson(filter): ApiJson<TimelineFilter>,
) -> Result<Json<Value>, ApiError> {
    if filter.kinds.as_ref().is_some_and(|k| k.is_empty() || k.len() > MAX_KINDS || k.iter().any(|k| k.len() > 40)) {
        return Err(ApiError::bad_request("validation_failed", "kinds must name activity types or be null")
            .with_field("kinds"));
    }
    let (mut tx, obj, _) = load(&state, &user, &object).await?;
    let filter = json!(filter);
    sqlx::query(
        "INSERT INTO crm.timeline_filter (user_id, object_rel, filter) VALUES ($1, $2::regclass, $3)
         ON CONFLICT (user_id, object_rel) DO UPDATE SET filter = excluded.filter",
    )
    .bind(&user.id)
    .bind(obj.table())
    .bind(&filter)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(filter))
}

/// `DELETE /api/objects/{object}/timeline/filter` — забывает его.
pub async fn delete_filter(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<StatusCode, ApiError> {
    let (mut tx, obj, _) = load(&state, &user, &object).await?;
    sqlx::query("DELETE FROM crm.timeline_filter WHERE user_id = $1 AND object_rel = $2::regclass")
        .bind(&user.id)
        .bind(obj.table())
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---------------------------------------------------------------------------
// Лента
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Section {
    Upcoming,
    Past,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TimelineParams {
    section: Section,
    #[serde(default)]
    range: Range,
    #[serde(default)]
    mine: bool,
    /// Ключи видов через запятую; незнакомые пропускаются.
    kinds: Option<String>,
    #[serde(default)]
    sort: Order,
    /// Подчинённые записи: `объект.поле` через запятую; пустая строка — не собирать.
    rollup: Option<String>,
    /// `next` прежней страницы.
    after: Option<String>,
    limit: Option<i64>,
}

const ZONE: &str = "current_setting('crm.time_zone')";

/// Момент по полю записи `x`: у даты — начало дня в поясе клиента. Дата вмещает годы, которых нет у
/// `timestamp`: без границ одна такая запись, даже закрытая, отказала бы всей ленте. Первый день первого
/// года в восточном поясе — ещё до нашей эры: такого момента не разберёт клиент.
fn moment(field: &str, field_type: &str) -> String {
    let column = format!("x.{}", quote_ident(field));
    if field_type != "date" {
        return column;
    }
    format!(
        "(CASE WHEN {column} IS NOT NULL THEN least(greatest({column}, DATE '0001-01-02'), DATE '9999-12-31') END
          ::timestamp AT TIME ZONE {ZONE})"
    )
}

/// Начало дня, до которого от сегодняшнего `days` дней.
fn day(days: i32) -> String {
    format!("(((now() AT TIME ZONE {ZONE})::date + ({days}))::timestamp AT TIME ZONE {ZONE})")
}

fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

/// Когда активность вида и подходит ли она разделу: (ключ порядка, условия над записью `x`).
/// Активность без срока стоит последней, какой бы порядок ни выбрали.
fn place(kind: &Kind, params: &TimelineParams) -> (String, Vec<String>) {
    let date = moment(&kind.date_field, &kind.date_type);
    let end = kind.end_field.as_deref().zip(kind.end_type.as_deref()).map(|(field, kind)| {
        format!("coalesce({}, {date})", moment(field, kind))
    });
    let stop = end.as_deref().unwrap_or(&date);
    // Активность на весь день не прошла, пока день не кончился. Конец не указан — судит дата.
    let bound = |field_type: &str| if field_type == "date" { day(0) } else { "now()".to_string() };
    let now = match (&kind.end_field, &kind.end_type) {
        (Some(field), Some(end_type)) if *end_type != kind.date_type => format!(
            "CASE WHEN x.{} IS NULL THEN {} ELSE {} END",
            quote_ident(field),
            bound(&kind.date_type),
            bound(end_type)
        ),
        _ => bound(&kind.date_type),
    };
    let mut conditions = Vec::new();
    let key = match (params.section, &kind.done_field) {
        (Section::Upcoming, Some(done)) => {
            conditions.push(format!("x.{} IS NOT TRUE", quote_ident(done)));
            date.clone()
        }
        (Section::Upcoming, None) => {
            conditions.push(format!("({stop} >= {now} OR {stop} IS NULL)"));
            date.clone()
        }
        (Section::Past, Some(done)) => {
            conditions.push(format!("x.{}", quote_ident(done)));
            let done_date = kind.done_date_field.as_deref().zip(kind.done_date_type.as_deref());
            let done_date = done_date.map(|(field, kind)| format!("{}, ", moment(field, kind))).unwrap_or_default();
            format!("coalesce({done_date}{date}, x.created_date)")
        }
        (Section::Past, None) => {
            conditions.push(format!("{stop} < {now}"));
            format!("coalesce({date}, {stop})")
        }
    };
    if let Some((from, to)) = params.range.days() {
        // Встреча, которая идёт несколько дней, попадает в период, если задела его.
        let last = if kind.done_field.is_none() { format!("coalesce({stop}, {key})") } else { key.clone() };
        conditions.push(format!("{last} >= {} AND {key} < {}", day(from), day(to)));
    }
    if params.section == Section::Past {
        return (key, conditions);
    }
    let last = if params.sort == Order::Oldest { "infinity" } else { "-infinity" };
    (format!("coalesce({key}, '{last}'::timestamptz)"), conditions)
}

impl Timeline {
    /// Условие «запись `x` — этого вида»: свой подтип либо, у вида без значения, ничей.
    fn subtype(&self, kind: &Kind) -> Option<String> {
        let column = format!("x.{}", quote_ident(kind.subtype_field.as_deref()?));
        if let Some(value) = &kind.subtype_value {
            return Some(format!("{column} = {}", literal(value)));
        }
        let others: Vec<String> = self
            .kinds
            .iter()
            .filter(|k| k.object == kind.object)
            .filter_map(|k| k.subtype_value.as_deref())
            .map(literal)
            .collect();
        (!others.is_empty()).then(|| format!("({column} IS NULL OR {column} NOT IN ({}))", others.join(", ")))
    }

    /// Запрос страницы ленты: `kind, object, id, key`. `$1` — запись, `$2` — пользователь, `$3` и `$4` — место, с
    /// которого продолжать, `$5` — сколько строк. `None` — показывать нечего.
    fn sql(&self, access: &Access, params: &TimelineParams, children: &[&Link], kinds: &[&Kind]) -> Option<String> {
        let past = params.section == Section::Past || params.sort == Order::Newest;
        let (dir, cmp) = if past { ("DESC", "<") } else { ("ASC", ">") };
        let branches: Vec<String> = kinds
            .iter()
            .filter_map(|kind| {
                let table = format!("crm.{}", quote_ident(&kind.object));
                // У формулы колонки в таблице нет, а вид вправе ставить дату по ней.
                let view = view_name(&kind.object);
                let (key, mut conditions) = place(kind, params);
                conditions.push("NOT x.is_deleted".into());
                conditions.extend(self.subtype(kind));
                if params.mine {
                    conditions.push("x.owner_id = $2".into());
                }
                if params.after.is_some() {
                    conditions.push(format!(
                        "({key}, x.id COLLATE \"C\") {cmp} ($3::timestamp AT TIME ZONE 'UTC', $4 COLLATE \"C\")"
                    ));
                }
                let conditions = conditions.join(" AND ");
                let links = |parent: &str| {
                    let parent = parent.to_string();
                    self.links
                        .iter()
                        .filter(move |l| l.object == kind.object && l.parent == parent)
                        .map(|l| quote_ident(&l.field))
                };
                let mut found: Vec<String> = links(&self.object)
                    .map(|column| format!("SELECT x.id, {key} AS key FROM {view} x WHERE x.{column} = $1 AND {conditions}"))
                    .collect();
                for child in children {
                    let ids = format!(
                        "SELECT t.id FROM crm.{} t WHERE t.{} = $1 AND NOT t.is_deleted AND {}",
                        quote_ident(&child.object),
                        quote_ident(&child.field),
                        access.row_condition(&child.object, Action::Read)
                    );
                    found.extend(links(&child.object).map(|column| {
                        format!("SELECT x.id, {key} AS key FROM {view} x WHERE x.{column} IN ({ids}) AND {conditions}")
                    }));
                }
                // Вид ссылается только на подчинённые записи, а их лента не собирает.
                if found.is_empty() {
                    return None;
                }
                // Доступ проверяется у найденного по порядку, пока не наберётся страница: у
                // клиента бывают десятки тысяч активностей, а показать нужно двадцать.
                Some(format!(
                    "(SELECT {}::text AS kind, h.id, h.key
                        FROM (SELECT id, key FROM ({}) u ORDER BY key {dir}, id COLLATE \"C\" {dir} OFFSET 0) h
                       CROSS JOIN LATERAL (SELECT 1 FROM {table} t WHERE t.id = h.id AND {} OFFSET 0) a
                       ORDER BY h.key {dir}, h.id COLLATE \"C\" {dir} LIMIT $5)",
                    literal(&kind.key),
                    found.join(" UNION "),
                    access.row_condition(&kind.object, Action::Read),
                ))
            })
            .collect();
        if branches.is_empty() {
            return None;
        }
        Some(format!(
            "SELECT p.kind, p.id::text, (p.key AT TIME ZONE 'UTC')::text,
                    CASE WHEN isfinite(p.key) THEN to_jsonb(p.key) END
               FROM ({}) p ORDER BY p.key {dir}, p.id COLLATE \"C\" {dir} LIMIT $5",
            branches.join(" UNION ALL ")
        ))
    }
}

/// Место в ленте: `<момент UTC>|<Id>`.
fn parse_cursor(after: &str) -> Result<(&str, &str), ApiError> {
    after
        .split_once('|')
        .filter(|(key, id)| {
            let known = |c: char| c.is_ascii_digit() || "-:. ".contains(c);
            (matches!(*key, "infinity" | "-infinity") || key.trim_end_matches(" BC").chars().all(known))
                && !key.is_empty()
                && id.chars().all(|c| c.is_ascii_alphanumeric())
        })
        .ok_or_else(|| ApiError::bad_request("invalid_parameter", "after is not a place in the timeline").with_field("after"))
}

/// `GET /api/records/{object}/{id}/timeline?section=upcoming|past` — страница ленты:
/// `{"rows": [{"kind", "object", "at", "record"}], "next"}`. `at` — место в ленте (у прошедшей — когда
/// состоялась; `null` — без срока), `record` — запись, как в карточке, с `_access`; `next` — `after`
/// следующей страницы, `null` — больше ничего нет. О скрытых активностях лента не сообщает.
pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
    Query(params): Query<TimelineParams>,
) -> Result<Json<Value>, ApiError> {
    let (limit, _) = page_bounds_within(params.limit, None, DEFAULT_LIMIT, MAX_LIMIT)?;
    let after = params.after.as_deref().map(parse_cursor).transpose()?;

    let (mut tx, obj, access) = load(&state, &user, &object).await?;
    let visible: Option<i32> = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT 1 FROM {} t WHERE t.id = $1 AND {}",
        // Записи в корзине в представлении нет: её лента, как и карточка, — 404.
        obj.view(),
        access.row_condition(&obj.name, Action::Read)
    )))
    .persistent(false)
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?;
    if visible.is_none() {
        return Err(record_not_found(&id));
    }
    let timeline = Timeline::load(&mut tx, &access, &obj.name).await?;
    let children = timeline.chosen_children(params.rollup.as_deref())?;
    let asked: Option<Vec<&str>> = params.kinds.as_deref().map(|kinds| kinds.split(',').collect());
    let kinds: Vec<&Kind> =
        timeline.shown().filter(|k| asked.as_ref().is_none_or(|asked| asked.contains(&k.key.as_str()))).collect();
    let Some(sql) = timeline.sql(&access, &params, &children, &kinds) else {
        return Ok(Json(json!({ "rows": [], "next": null })));
    };
    let mut found: Vec<(String, String, String, Option<Value>)> = sqlx::query_as(AssertSqlSafe(sql))
        .persistent(false)
        .bind(&id)
        .bind(&user.id)
        .bind(after.map(|(key, _)| key))
        .bind(after.map(|(_, id)| id))
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await?;
    let more = found.len() as i64 > limit;
    found.truncate(limit as usize);
    let next = found.last().filter(|_| more).map(|(_, id, key, _)| format!("{key}|{id}"));

    let object_of = |key: &str| kinds.iter().find(|k| k.key == key).map_or("", |k| k.object.as_str());
    let mut ids: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (kind, id, ..) in &found {
        ids.entry(object_of(kind)).or_default().push(id);
    }
    let mut records: HashMap<String, Value> = HashMap::new();
    for (object, ids) in ids {
        let activity = load_object(&mut tx, object).await?;
        let rows: Vec<(String, Value)> = sqlx::query_as(AssertSqlSafe(format!(
            "SELECT t.id::text, {} || {} FROM {} t WHERE t.id = ANY ($1) AND NOT t.is_deleted AND {}",
            access.record_json(object),
            access_json(&access, &activity),
            activity.view(),
            access.row_condition(object, Action::Read)
        )))
        .persistent(false)
        .bind(ids)
        .fetch_all(&mut *tx)
        .await?;
        records.extend(rows);
    }
    tx.commit().await?;
    let rows: Vec<Value> = found
        .iter()
        // Запись, удалённая или закрытая между двумя запросами, пропускается.
        .filter_map(|(kind, id, _, at)| {
            let record = records.remove(id)?;
            Some(json!({ "kind": kind, "object": object_of(kind), "at": at, "record": record }))
        })
        .collect();
    Ok(Json(json!({ "rows": rows, "next": next })))
}
