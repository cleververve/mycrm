//! Согласование записей (MC-33, контракт — `docs/approvals.md`): отправка, решения и то, что от них зависит при
//! сохранении — закрытая на рассмотрении запись и согласование, снятое правкой. Процессы настраивает
//! [`crate::approval_processes`].
//!
//! Пакетное сохранение ([`crate::batch`]) спрашивает [`guard`] до записи и [`withdraw`] после неё, до правил проверки.
//! Отправка, решение и отзыв сами сохраняют запись той же пачкой ([`Options::approval`]).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action};
use crate::approval_processes::{Approver, LevelBody};
use crate::auth::CurrentUser;
use crate::batch::{self, Entry, Options};
use crate::error::{ApiError, ApiJson};
use crate::filter::Filter;
use crate::meta::{FieldMeta, ObjectMeta, load_object, quote_ident};
use crate::records::require_record;
use crate::rules::{ClientTimeZone, known_zone};
use crate::seats::Tx;
use crate::source::{FIELDS_PER_CALL, Source};
use crate::triggers::Run;
use crate::{AppState, begin_as, quotes};

/// Поле состояния; ставит его только сервер.
pub const STATUS_FIELD: &str = "approval_status";
const PENDING: &str = "Pending";
const APPROVED: &str = "Approved";
const REJECTED: &str = "Rejected";

/// Символов в комментарии.
const MAX_COMMENT: usize = 2000;
/// Запросов в истории записи.
const HISTORY: i64 = 20;

/// Включённый процесс объекта.
pub struct Process {
    id: String,
    label: String,
    condition: Filter,
    levels: Vec<Level>,
    updates: Value,
}

struct Level {
    body: LevelBody,
    condition: Filter,
}

impl Level {
    /// Поля, смена которых требует согласовать заново.
    fn paths(&self) -> impl Iterator<Item = &str> {
        self.condition.fields().chain(self.body.watch.iter().map(String::as_str))
    }
}

/// Процессы объекта по порядку; за ход запроса читаются один раз.
async fn active(conn: &mut PgConnection, run: &mut Run, obj: &ObjectMeta) -> Result<Arc<Vec<Process>>, ApiError> {
    if let Some(processes) = run.approval_processes.get(&obj.name) {
        return Ok(processes.clone());
    }
    let rows: Vec<(String, String, Value, Value, Value)> = sqlx::query_as(
        "SELECT id::text, label, condition, levels, updates FROM crm.approval_process
          WHERE object_rel = $1::regclass AND is_active ORDER BY position, lower(label)",
    )
    .bind(obj.table())
    .fetch_all(conn)
    .await?;
    let mut processes = Vec::with_capacity(rows.len());
    for (id, label, condition, levels, updates) in rows {
        let bodies: Vec<LevelBody> = serde_json::from_value(levels)
            .map_err(|e| blame(&label, ApiError::bad_request("invalid_process", e.to_string())))?;
        let mut levels = Vec::with_capacity(bodies.len());
        for body in bodies {
            let condition = Filter::conditions_from_json(body.condition.clone()).map_err(|e| blame(&label, e))?;
            levels.push(Level { body, condition });
        }
        let condition = Filter::conditions_from_json(condition).map_err(|e| blame(&label, e))?;
        processes.push(Process { id, label, condition, levels, updates });
    }
    let processes = Arc::new(processes);
    run.approval_processes.insert(obj.name.clone(), processes.clone());
    Ok(processes)
}

/// Ошибка в сохранённом процессе — ошибка его, а не записи.
fn blame(label: &str, error: ApiError) -> ApiError {
    ApiError { message: format!("approval process \"{label}\": {}", error.message), ..error }
}

// ---------------------------------------------------------------------------
// Значения и условия.
// ---------------------------------------------------------------------------

/// Значение поля для сравнения «то же или нет» — текст: число JSON потеряло бы знаки, а время зависело бы от пояса.
fn comparable(column: &str, field: &FieldMeta) -> String {
    match field.field_type.as_str() {
        "decimal" => format!("trim_scale({column})::text"),
        "datetime" => format!("extract(epoch FROM {column})::text"),
        _ => format!("to_jsonb({column})::text"),
    }
}

/// JSON `{путь: значение}` подключённых путей; которых больше нет, пропускаются.
fn values_sql(source: &Source, paths: &BTreeSet<&str>) -> String {
    let pairs: Vec<String> = paths
        .iter()
        .filter_map(|path| {
            let (column, field) = source.column(path)?;
            Some(format!("'{}', {}", path.replace('\'', "''"), comparable(&column, field)))
        })
        .collect();
    let parts = pairs.chunks(FIELDS_PER_CALL).map(|chunk| format!("jsonb_build_object({})", chunk.join(", ")));
    std::iter::once("'{}'::jsonb".to_string()).chain(parts).collect::<Vec<_>>().join(" || ")
}

/// Что процесс говорит о записи.
struct Plan {
    /// Номер процесса.
    process: usize,
    /// Нужные уровни: номер и согласован ли уже — в прошлый раз и при тех же значениях.
    levels: Vec<(usize, bool)>,
    values: Map<String, Value>,
}

impl Plan {
    /// Есть ли кому смотреть.
    fn waits(&self) -> bool {
        self.levels.iter().any(|(_, passed)| !passed)
    }

    fn watched<'p>(&self, paths: impl Iterator<Item = &'p str>) -> Map<String, Value> {
        paths.filter_map(|path| Some((path.to_string(), self.values.get(path)?.clone()))).collect()
    }
}

/// Нынешние значения путей у записей; пути, которых больше нет, пропускаются.
async fn current(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    paths: &BTreeSet<&str>,
    ids: &[&str],
) -> Result<HashMap<String, Map<String, Value>>, ApiError> {
    let access = run.system_access(conn).await?;
    let mut source = Source::new(obj, &access).deep();
    for path in paths {
        source.connect(conn, path).await?;
    }
    let sql = format!("SELECT t.id::text, {} FROM {} WHERE t.id = ANY ($1)", values_sql(&source, paths), source.from_sql());
    let rows: Vec<(String, Value)> = sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(ids).fetch_all(conn).await?;
    Ok(rows.into_iter().filter_map(|(id, values)| Some((id, values.as_object()?.clone()))).collect())
}

/// Те же ли значения. Поля, которого больше нет, нет и среди нынешних.
fn unchanged(watched: &Map<String, Value>, now: &Map<String, Value>) -> bool {
    watched.iter().all(|(path, value)| now.get(path).is_none_or(|now| now == value))
}

/// Процессы и нужные уровни записей. Кого в ответе нет — тому не подходит ни один процесс.
async fn plans(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    processes: &[Process],
    ids: &[&str],
) -> Result<HashMap<String, Plan>, ApiError> {
    if processes.is_empty() || ids.is_empty() {
        return Ok(HashMap::new());
    }
    let access = run.system_access(conn).await?;
    let zone = known_zone(conn, &run.time_zone).await?;
    let mut source = Source::new(obj, &access).deep();
    let mut binds = Vec::new();
    let mut paths = BTreeSet::new();
    let mut cases = String::new();
    let mut needed = Vec::new();
    for (index, process) in processes.iter().enumerate() {
        let wrong = |e| blame(&process.label, e);
        paths.extend(process.condition.fields());
        for level in &process.levels {
            paths.extend(level.paths());
            if let Approver::Field { field } = &level.body.approver {
                paths.insert(field);
            }
        }
        for path in &paths {
            source.connect(conn, path).await.map_err(wrong)?;
        }
        let condition = process.condition.to_sql(&source, zone, &mut binds).map_err(wrong)?;
        cases.push_str(&format!(" WHEN coalesce({condition}, false) THEN {index}"));
        for level in &process.levels {
            let condition = level.condition.to_sql(&source, zone, &mut binds).map_err(wrong)?;
            needed.push(format!("coalesce({condition}, false)"));
        }
    }
    let sql = format!(
        "SELECT t.id::text, (CASE{cases} END)::int, ARRAY[{}]::boolean[], {} FROM {} WHERE t.id = ANY (${})",
        needed.join(", "),
        values_sql(&source, &paths),
        source.from_sql(),
        binds.len() + 1,
    );
    let mut query = sqlx::query_as::<_, (String, Option<i32>, Vec<bool>, Value)>(AssertSqlSafe(sql)).persistent(false);
    for value in &binds {
        query = query.bind(value);
    }
    let rows = query.bind(ids).fetch_all(&mut *conn).await?;
    // Чем кончилось для уровня в последний раз, когда о нём решали.
    let decided: Vec<(String, String, String, bool, Value)> = sqlx::query_as(
        "SELECT DISTINCT ON (q.record_id, q.process_id, l.level_key)
                q.record_id::text, q.process_id::text, l.level_key, l.status <> 'rejected', l.watched
           FROM crm.approval_request q JOIN crm.approval_level l ON l.request_id = q.id
          WHERE q.record_id = ANY ($1) AND q.process_id IS NOT NULL AND l.status IN ('approved', 'skipped', 'rejected')
          ORDER BY q.record_id, q.process_id, l.level_key, q.submitted_date DESC",
    )
    .bind(ids)
    .fetch_all(conn)
    .await?;
    let decided: HashMap<(String, String, String), (bool, Value)> =
        decided.into_iter().map(|(record, process, level, passed, watched)| ((record, process, level), (passed, watched))).collect();
    let mut plans = HashMap::new();
    for (id, chosen, needed, values) in rows {
        let Some(chosen) = chosen.map(|n| n as usize) else { continue };
        let Value::Object(values) = values else { continue };
        let process = &processes[chosen];
        let first: usize = processes[..chosen].iter().map(|p| p.levels.len()).sum();
        let mut plan = Plan { process: chosen, levels: Vec::new(), values };
        for (number, level) in process.levels.iter().enumerate() {
            if !needed[first + number] {
                continue;
            }
            let key = (id.clone(), process.id.clone(), level.body.id.clone().unwrap_or_default());
            let passed = decided
                .get(&key)
                .is_some_and(|(passed, watched)| *passed && *watched == Value::Object(plan.watched(level.paths())));
            plan.levels.push((number, passed));
        }
        plans.insert(id, plan);
    }
    Ok(plans)
}

/// Какие из записей ждут согласования — условие `needs_approval` правил проверки. Согласованная не ждёт.
pub async fn needing(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    ids: &[&str],
) -> Result<HashSet<String>, ApiError> {
    if obj.field(STATUS_FIELD).is_none() {
        return Ok(HashSet::new());
    }
    let processes = active(conn, run, obj).await?;
    let mut waiting: HashSet<String> = plans(conn, run, obj, &processes, ids)
        .await?
        .into_iter()
        .filter(|(_, plan)| plan.waits())
        .map(|(id, _)| id)
        .collect();
    if waiting.is_empty() {
        return Ok(waiting);
    }
    let approved: Vec<String> =
        sqlx::query_scalar("SELECT record_id::text FROM crm.approval_request WHERE record_id = ANY ($1) AND status = 'approved'")
            .bind(ids)
            .fetch_all(conn)
            .await?;
    waiting.retain(|id| !approved.contains(id));
    Ok(waiting)
}

// ---------------------------------------------------------------------------
// Сохранение записи.
// ---------------------------------------------------------------------------

/// Записи, чьё согласование задевает сохранение: сама запись и главные над ней — (объект, Id).
pub type Family = Vec<(String, String)>;

/// Сохраняемая запись: её Id, если она уже есть, и значения — новые и прежние, — где искать главную.
pub struct Place<'a> {
    pub id: Option<&'a str>,
    pub values: Vec<&'a Value>,
}

/// Согласуют ли записи объекта или главные над ними; за ход запроса узнаётся один раз.
async fn is_relevant(conn: &mut PgConnection, run: &mut Run, obj: &ObjectMeta) -> Result<bool, ApiError> {
    if let Some(known) = run.approved_objects.get(&obj.name) {
        return Ok(*known);
    }
    let relevant: bool =
        sqlx::query_scalar("SELECT crm.has_approvals($1::regclass)").bind(obj.table()).fetch_one(conn).await?;
    run.approved_objects.insert(obj.name.clone(), relevant);
    Ok(relevant)
}

/// Находит [`Family`] каждой записи.
pub async fn families(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    places: &[Place<'_>],
) -> Result<Vec<Family>, ApiError> {
    let mut families = vec![Family::new(); places.len()];
    if !is_relevant(conn, run, obj).await? {
        return Ok(families);
    }
    // Объект → Id → номера записей пачки.
    let mut starts: BTreeMap<String, BTreeMap<&str, Vec<usize>>> = BTreeMap::new();
    for (n, place) in places.iter().enumerate() {
        if let Some(id) = place.id {
            starts.entry(obj.table()).or_default().entry(id).or_default().push(n);
        }
        // Новая запись встаёт под главную, а переносимая уходит от прежней.
        for field in obj.fields.iter().filter(|f| f.field_type == "masterdetail") {
            let Some(master) = &field.references else { continue };
            for id in place.values.iter().filter_map(|v| v.get(&field.name)?.as_str()) {
                starts.entry(format!("crm.{}", quote_ident(master))).or_default().entry(id).or_default().push(n);
            }
        }
    }
    for (table, ids) in starts {
        let found: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT s.id, c.relname::text, s.record_id
               FROM crm.approval_scope($1::regclass, $2::text[]) s JOIN pg_class c ON c.oid = s.object_rel",
        )
        .bind(table)
        .bind(ids.keys().copied().collect::<Vec<_>>())
        .fetch_all(&mut *conn)
        .await?;
        for (start, object, record) in found {
            for &n in ids.get(start.as_str()).into_iter().flatten() {
                let member = (object.clone(), record.clone());
                if !families[n].contains(&member) {
                    families[n].push(member);
                }
            }
        }
    }
    Ok(families)
}

/// Отказы записям, которые закрыты: сами или те, кого они задевают, на рассмотрении. Главные блокируются, иначе правка
/// дочерней проскочила бы мимо отправки, идущей в то же мгновение; записи самого `obj` держит тот, кто зовёт. `saved` —
/// Id сохраняемых записей, `own` — та, которую сохраняет само согласование.
pub async fn guard(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    families: &[Family],
    saved: &[Option<&str>],
    own: Option<&str>,
) -> Result<Vec<Option<ApiError>>, ApiError> {
    let mut objects: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    for (object, id) in families.iter().flatten() {
        objects.entry(object).or_default().insert(id);
    }
    if objects.is_empty() {
        return Ok(vec![None; families.len()]);
    }
    let ids: Vec<&str> = objects.values().flatten().copied().collect();
    // Снизу вверх, как их берёт и правка самой главной: она держит себя, а потом блокирует тех, кто над ней.
    let mut masters: Vec<String> = objects.keys().filter(|object| **object != obj.name).map(|o| o.to_string()).collect();
    if masters.len() > 1 {
        masters = sqlx::query_scalar(
            "SELECT o FROM unnest($1::text[]) o ORDER BY crm.master_depth(('crm.' || quote_ident(o))::regclass) DESC, o",
        )
        .bind(&masters)
        .fetch_all(&mut *conn)
        .await?;
    }
    for object in &masters {
        let records: Vec<&str> = objects[object.as_str()].iter().copied().collect();
        let sql = format!("SELECT 1 FROM crm.{} WHERE id = ANY ($1) ORDER BY id FOR NO KEY UPDATE", quote_ident(object));
        sqlx::query(AssertSqlSafe(sql)).bind(&records).execute(&mut *conn).await?;
    }
    let pending: Vec<String> =
        sqlx::query_scalar("SELECT record_id::text FROM crm.approval_request WHERE record_id = ANY ($1) AND status = 'pending'")
            .bind(ids)
            .fetch_all(&mut *conn)
            .await?;
    if pending.is_empty() {
        return Ok(vec![None; families.len()]);
    }
    let access = run.system_access(conn).await?;
    let refusal = |(object, id): &(String, String), saved: Option<&str>| {
        if !pending.contains(id) || own == Some(id) {
            return None;
        }
        let message = if saved == Some(id) {
            "this record is waiting for approval: recall the request to change it".to_string()
        } else if *object == obj.name {
            format!("another {} that this would change is waiting for approval: recall its request first", access.label(object))
        } else {
            format!("the {} this record belongs to is waiting for approval: recall the request to change it", access.label(object))
        };
        Some(ApiError::conflict("approval_pending", message))
    };
    let refusals = families.iter().zip(saved).map(|(family, saved)| family.iter().find_map(|member| refusal(member, *saved)));
    Ok(refusals.collect())
}

/// Поля — (объект, поле), — которые у каждой записи и её главных поменяет само сохранение, если снимет согласование.
pub async fn withdrawn_fields(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    places: &[Place<'_>],
) -> Result<Vec<HashSet<(String, String)>>, ApiError> {
    let families = families(conn, run, obj, places).await?;
    let ids: BTreeSet<&str> = families.iter().flatten().map(|(_, id)| id.as_str()).collect();
    if ids.is_empty() {
        return Ok(vec![HashSet::new(); places.len()]);
    }
    let fields: Vec<(String, String)> = sqlx::query_as(
        "SELECT q.record_id::text, k.name
           FROM crm.approval_request q CROSS JOIN LATERAL jsonb_object_keys(coalesce(q.updates -> 'withdraw', '{}')) AS k (name)
          WHERE q.record_id = ANY ($1) AND q.status = 'approved'",
    )
    .bind(ids.into_iter().collect::<Vec<_>>())
    .fetch_all(conn)
    .await?;
    let of = |(object, id): &(String, String)| {
        fields.iter().filter(|(record, _)| record == id).map(|(_, name)| (object.clone(), name.clone())).collect::<Vec<_>>()
    };
    Ok(families.iter().map(|family| family.iter().flat_map(of).collect()).collect())
}

/// Согласованные записи, на которые смотрел процесс и у которых теперь другие значения, больше не согласованы.
/// `own` — запись, которую сохраняет само согласование: свои правки его не снимают, см. [`carry`].
pub async fn withdraw(
    conn: &mut PgConnection,
    run: &mut Run,
    families: impl Iterator<Item = &(String, String)>,
    own: Option<&str>,
) -> Result<(), ApiError> {
    let ids: BTreeSet<&str> = families.map(|(_, id)| id.as_str()).collect();
    if ids.is_empty() {
        return Ok(());
    }
    let approved: Vec<(String, String, String, Value, Value)> = sqlx::query_as(
        "SELECT c.relname::text, q.id::text, q.record_id::text, q.watched, coalesce(q.updates -> 'withdraw', '{}')
           FROM crm.approval_request q JOIN pg_class c ON c.oid = q.object_rel
          WHERE q.record_id = ANY ($1) AND q.status = 'approved' ORDER BY q.record_id",
    )
    .bind(ids.into_iter().collect::<Vec<_>>())
    .fetch_all(&mut *conn)
    .await?;
    let mut objects: BTreeMap<String, Vec<(String, String, Value, Value)>> = BTreeMap::new();
    for (object, request, record, watched, updates) in approved {
        objects.entry(object).or_default().push((request, record, watched, updates));
    }
    for (object, requests) in objects {
        let obj = load_object(conn, &object).await?;
        let paths: BTreeSet<&str> =
            requests.iter().filter_map(|(_, _, watched, _)| watched.as_object()).flat_map(|w| w.keys().map(String::as_str)).collect();
        let records: Vec<&str> = requests.iter().map(|(_, record, ..)| record.as_str()).collect();
        let now = current(conn, run, &obj, &paths, &records).await?;
        for (request, record, watched, updates) in &requests {
            // Главная запись в корзине: решать о ней нечего.
            let (Some(now), Some(watched)) = (now.get(record), watched.as_object()) else { continue };
            if own == Some(record) || unchanged(watched, now) {
                continue;
            }
            finish(conn, run, request, "withdrawn", None).await?;
            let mut body = known_updates(&obj, updates);
            body.insert(STATUS_FIELD.to_string(), Value::Null);
            let sets: Vec<String> = body.keys().map(|name| format!("{0} = r.{0}", quote_ident(name))).collect();
            let view = obj.view();
            let sql = format!(
                "UPDATE {view} AS t SET {} FROM jsonb_populate_record(NULL::{view}, $1) r WHERE t.id = $2",
                sets.join(", ")
            );
            sqlx::query(AssertSqlSafe(sql)).persistent(false).bind(Value::Object(body)).bind(record).execute(&mut *conn).await?;
            carry(conn, run, &obj, record, request, now).await?;
        }
    }
    Ok(())
}

/// Согласование само поменяло запись: то, что от этого стало другим, — новая точка отсчёта и для запроса, и для уровней.
/// `before` — значения до этого. Что поменял кто-то другой, остаётся отличием.
pub async fn carry(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    record: &str,
    request: &str,
    before: &Map<String, Value>,
) -> Result<(), ApiError> {
    let paths: BTreeSet<&str> = before.keys().map(String::as_str).collect();
    let Some(after) = current(conn, run, obj, &paths, &[record]).await?.remove(record) else { return Ok(()) };
    let changed: Map<String, Value> =
        after.into_iter().filter(|(path, value)| before.get(path).is_some_and(|old| old != value)).collect();
    if changed.is_empty() {
        return Ok(());
    }
    for (table, key) in [("approval_request", "id"), ("approval_level", "request_id")] {
        let sql = format!(
            "UPDATE crm.{table} AS t
                SET watched = t.watched || (SELECT coalesce(jsonb_object_agg(x.key, x.value), '{{}}') FROM jsonb_each($3) x
                                             WHERE t.watched -> x.key = $2 -> x.key)
              WHERE t.{key} = $1::uuid"
        );
        sqlx::query(AssertSqlSafe(sql))
            .bind(request)
            .bind(json!(before))
            .bind(json!(changed))
            .execute(&mut *conn)
            .await?;
    }
    Ok(())
}

/// Правки полей, которые у объекта ещё есть: запрос помнит процесс таким, каким он был при отправке.
fn known_updates(obj: &ObjectMeta, updates: &Value) -> Map<String, Value> {
    let known = |name: &String| obj.field(name).is_some_and(|f| !f.read_only);
    updates.as_object().into_iter().flatten().filter(|(name, _)| known(name)).map(|(k, v)| (k.clone(), v.clone())).collect()
}

async fn finish(
    conn: &mut PgConnection,
    run: &Run,
    request: &str,
    status: &str,
    comment: Option<&str>,
) -> Result<(), ApiError> {
    sqlx::query(
        "UPDATE crm.approval_request
            SET status = $2, finished_by_id = $3, finished_date = clock_timestamp(), finish_comment = $4 WHERE id = $1::uuid",
    )
    .bind(request)
    .bind(status)
    .bind(run.user_id())
    .bind(comment)
    .execute(conn)
    .await?;
    Ok(())
}

/// Сохранение записи самим согласованием ([`Options::approval`]).
pub struct Step<'a> {
    /// Новое состояние.
    pub status: &'a Value,
    pub request: &'a str,
    /// Значения, за которыми следит запрос, до этого сохранения.
    pub before: &'a Map<String, Value>,
}

/// Сохраняет запись вместе с новым состоянием согласования; `updates` — какие правки процесса при этом сделать.
#[allow(clippy::too_many_arguments)]
async fn save(
    conn: &mut PgConnection,
    run: &mut Run,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
    request: &str,
    status: Option<&str>,
    updates: &Value,
) -> Result<(), ApiError> {
    let system = run.system_access(conn).await?;
    let watched = watched_by(conn, request).await?;
    let paths: BTreeSet<&str> = watched.keys().map(String::as_str).collect();
    let before = current(conn, run, obj, &paths, &[id]).await?.remove(id).unwrap_or_default();
    let approved = status == Some(APPROVED);
    let status = json!(status);
    let step = Step { status: &status, request, before: &before };
    let options = Options { approval: Some(&step), ..Options::all_or_none(&system) };
    let entry = Entry { id: Some(id.to_string()), body: Value::Object(known_updates(obj, updates)) };
    let mut results = batch::save(conn, run, obj, &options, std::slice::from_ref(&entry)).await?;
    // Сохраняет система, а ошибку читает пользователь.
    results.pop().expect("one record, one result").map_err(|e| access.without_hidden_fields(&obj.name, e))?;
    if approved {
        let kept: bool = sqlx::query_scalar("SELECT status = 'approved' FROM crm.approval_request WHERE id = $1::uuid")
            .bind(request)
            .fetch_one(conn)
            .await?;
        if !kept {
            let message = "a trigger changes the fields this approval looks at whenever the record is approved: ask your administrator";
            return Err(ApiError::conflict("approval_outdated", message));
        }
    }
    Ok(())
}

/// Значения, за которыми следит запрос.
async fn watched_by(conn: &mut PgConnection, request: &str) -> Result<Map<String, Value>, ApiError> {
    let watched: Value = sqlx::query_scalar("SELECT watched FROM crm.approval_request WHERE id = $1::uuid")
        .bind(request)
        .fetch_one(conn)
        .await?;
    Ok(watched.as_object().cloned().unwrap_or_default())
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

/// Комментарий без пробелов по краям; пустой — то же, что никакого.
fn comment(text: &Option<String>) -> Result<Option<&str>, ApiError> {
    let text = text.as_deref().map(str::trim).filter(|t| !t.is_empty());
    if text.is_some_and(|t| t.chars().count() > MAX_COMMENT) {
        let message = format!("the comment can have at most {MAX_COMMENT} characters");
        return Err(ApiError::bad_request("validation_failed", message).with_field("comment"));
    }
    Ok(text)
}

fn moved() -> ApiError {
    ApiError::conflict("approval_moved", "this request is no longer waiting for this decision: reload the page")
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommentBody {
    #[serde(default)]
    comment: Option<String>,
    #[serde(default)]
    ask: bool,
}

/// Завершает действие. Принимает ли оно квоту, видно только сейчас: с `ask` такое действие отменяется, а ответ вместо
/// нового состояния называет эти квоты — человек подтвердит и повторит запрос без `ask`.
async fn answer(
    mut tx: Tx,
    access: &Access,
    ask: bool,
    record: &str,
    status: Value,
) -> Result<Json<Value>, ApiError> {
    if ask {
        let accepts = quotes::accepted_here(&mut tx, access, Some(record)).await?;
        if !accepts.is_empty() {
            tx.rollback().await?;
            return Ok(Json(json!({ "accepts": accepts })));
        }
    }
    tx.commit().await?;
    Ok(Json(json!({ "status": status })))
}

/// Блокирует сделку записи, если она есть, и саму запись — в том же порядке, что сохранение.
async fn lock_record(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    id: &str,
    action: Action,
) -> Result<(), ApiError> {
    let entry = Entry { id: Some(id.to_string()), body: Value::Null };
    quotes::lock_deals(conn, access, &obj.name, std::iter::once(&entry)).await?;
    require_record(conn, access, obj, id, action, false).await
}

/// `POST /api/records/{object}/{id}/approval` — отправляет запись на согласование.
pub async fn submit(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path((object, id)): Path<(String, String)>,
    ApiJson(body): ApiJson<CommentBody>,
) -> Result<Json<Value>, ApiError> {
    let comment = comment(&body.comment)?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let conn = &mut *tx;
    let access = Access::load(conn, &user).await?;
    let obj = load_object(conn, &object).await?;
    lock_record(conn, &access, &obj, &id, Action::Edit).await?;
    let current: Option<String> =
        sqlx::query_scalar("SELECT status FROM crm.approval_request WHERE record_id = $1 AND status IN ('pending', 'approved')")
            .bind(&id)
            .fetch_optional(&mut *conn)
            .await?;
    match current.as_deref() {
        Some("pending") => return Err(ApiError::conflict("approval_pending", "this record is already waiting for approval")),
        Some(_) => return Err(ApiError::conflict("already_approved", "this record is already approved")),
        None => {}
    }
    let mut run = Run::new(&user).in_time_zone(&zone);
    let processes = if obj.field(STATUS_FIELD).is_some() { active(conn, &mut run, &obj).await? } else { Arc::default() };
    let plan = plans(conn, &mut run, &obj, &processes, &[&id])
        .await?
        .remove(&id)
        .ok_or_else(|| ApiError::bad_request("no_approval_process", "no approval process applies to this record"))?;
    let process = &processes[plan.process];

    let mut levels = Vec::with_capacity(plan.levels.len());
    let mut waiting = false;
    for (index, (number, passed)) in plan.levels.iter().enumerate() {
        let level = &process.levels[*number];
        let mut row = json!({
            "number": index + 1, "level_key": level.body.id, "label": level.body.label, "everyone": false,
            "status": "skipped", "watched": plan.watched(level.paths()),
        });
        if !passed {
            row["status"] = json!(if std::mem::replace(&mut waiting, true) { "waiting" } else { "pending" });
            let (kind, approver) = approver_of(conn, &obj, &user.id, &level.body, &plan.values).await?;
            row[kind] = json!(approver);
            row["everyone"] = json!(level.body.everyone && kind != "user_id");
        }
        levels.push(row);
    }
    let paths = process.condition.fields().chain(process.levels.iter().flat_map(Level::paths));
    let request: String = sqlx::query_scalar(
        "INSERT INTO crm.approval_request (object_rel, record_id, process_id, label, updates, status, watched, submitted_by_id, comment)
         VALUES ($1::regclass, $2, $3::uuid, $4, $5, $6, $7, $8, $9) RETURNING id::text",
    )
    .bind(obj.table())
    .bind(&id)
    .bind(&process.id)
    .bind(&process.label)
    .bind(&process.updates)
    .bind(if waiting { "pending" } else { "approved" })
    .bind(Value::Object(plan.watched(paths)))
    .bind(&user.id)
    .bind(comment)
    .fetch_one(&mut *conn)
    .await?;
    sqlx::query(
        "INSERT INTO crm.approval_level (request_id, number, level_key, label, everyone, status, watched, user_id, role_id, group_id)
         SELECT $1::uuid, x.number, x.level_key, x.label, x.everyone, x.status, x.watched, x.user_id, x.role_id, x.group_id
           FROM jsonb_to_recordset($2) AS x (number integer, level_key text, label text, everyone boolean, status text,
                                             watched jsonb, user_id text, role_id text, group_id text)",
    )
    .bind(&request)
    .bind(Value::Array(levels))
    .execute(&mut *conn)
    .await?;
    let status = if waiting {
        save(conn, &mut run, &access, &obj, &id, &request, Some(PENDING), &process.updates["submit"]).await?;
        PENDING
    } else {
        // Всё уже согласовано раньше или согласовывать нечего.
        finish(conn, &run, &request, "approved", None).await?;
        save(conn, &mut run, &access, &obj, &id, &request, Some(APPROVED), &process.updates["approve"]).await?;
        APPROVED
    };
    answer(tx, &access, body.ask, &id, json!(status)).await
}

/// Кто решает на уровне: колонка и Id. Отправитель себе не согласует; если больше некому, решает его руководитель.
async fn approver_of(
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    submitter: &str,
    level: &LevelBody,
    values: &Map<String, Value>,
) -> Result<(&'static str, String), ApiError> {
    let named = match &level.approver {
        Approver::User { id } => Some(("user_id", id.clone())),
        Approver::Role { id } => Some(("role_id", id.clone())),
        Approver::Group { id } => Some(("group_id", id.clone())),
        Approver::Manager => None,
        // Значение — текст JSON, см. `comparable`.
        Approver::Field { field } => values
            .get(field)
            .and_then(Value::as_str)
            .and_then(|text| serde_json::from_str::<String>(text).ok())
            .map(|id| ("user_id", id)),
    };
    if let Some((kind, id)) = named {
        let only = |k: &str| (k == kind).then_some(id.as_str());
        let anyone: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM crm.approver_ids($1, $2, $3, $4, $5::regclass))")
            .bind(only("user_id"))
            .bind(only("role_id"))
            .bind(only("group_id"))
            .bind(submitter)
            .bind(obj.table())
            .fetch_one(&mut *conn)
            .await?;
        if anyone {
            return Ok((kind, id));
        }
    }
    let manager: Option<String> = sqlx::query_scalar("SELECT crm.manager_of($1, $2::regclass)")
        .bind(submitter)
        .bind(obj.table())
        .fetch_one(conn)
        .await?;
    manager.map(|id| ("user_id", id)).ok_or_else(|| {
        let message = format!(
            "nobody can approve the level \"{}\": you cannot approve your own request, and you have no manager who can",
            level.label
        );
        ApiError::bad_request("no_approver", message)
    })
}

/// Похож ли текст на Id запроса: на другом приведение к `uuid` упало бы.
fn is_uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(n, b)| if matches!(n, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() })
}

/// Запрос на рассмотрении; запись его заблокирована.
struct Request {
    id: String,
    obj: ObjectMeta,
    record: String,
    submitter: Option<String>,
    updates: Value,
    /// Номер уровня, который решают.
    level: i32,
    everyone: bool,
}

impl Request {
    /// `readable_by` — запись должна быть видна ему; нет — достаточно, что она есть.
    async fn lock(conn: &mut PgConnection, run: &mut Run, id: &str, readable_by: Option<&Access>) -> Result<Self, ApiError> {
        let found: Option<(String, String)> = if is_uuid(id) {
            sqlx::query_as(
                "SELECT c.relname::text, q.record_id::text FROM crm.approval_request q JOIN pg_class c ON c.oid = q.object_rel
                  WHERE q.id = $1::uuid",
            )
            .bind(id)
            .fetch_optional(&mut *conn)
            .await?
        } else {
            None
        };
        let (object, record) = found.ok_or_else(|| ApiError::not_found(format!("approval request \"{id}\" not found")))?;
        let obj = load_object(conn, &object).await?;
        let system = run.system_access(conn).await?;
        lock_record(conn, &system, &obj, &record, Action::Read).await?;
        if let Some(access) = readable_by {
            // Решил другой согласующий — и запись этому больше не видна.
            require_record(conn, access, &obj, &record, Action::Read, false).await.map_err(|e| match e.code.as_ref() {
                "not_found" => moved(),
                _ => e,
            })?;
        }
        let row: Option<(Option<String>, Value, i32, bool)> = sqlx::query_as(
            "SELECT q.submitted_by_id::text, q.updates, l.number, l.everyone
               FROM crm.approval_request q JOIN crm.approval_level l ON l.request_id = q.id AND l.status = 'pending'
              WHERE q.id = $1::uuid AND q.status = 'pending'",
        )
        .bind(id)
        .fetch_optional(conn)
        .await?;
        let (submitter, updates, level, everyone) = row.ok_or_else(moved)?;
        Ok(Request { id: id.to_string(), obj, record, submitter, updates, level, everyone })
    }

    /// Кого ждёт уровень: Id и решал ли он уже (`crm.approval_waits_for`).
    async fn waits_for(&self, conn: &mut PgConnection) -> Result<Vec<(String, bool)>, ApiError> {
        Ok(sqlx::query_as("SELECT id, decided FROM crm.approval_waits_for($1::uuid, $2)")
            .bind(&self.id)
            .bind(self.level)
            .fetch_all(conn)
            .await?)
    }

    async fn close_level(&self, conn: &mut PgConnection, status: &str) -> Result<(), ApiError> {
        sqlx::query("UPDATE crm.approval_level SET status = $3 WHERE request_id = $1::uuid AND number = $2")
            .bind(&self.id)
            .bind(self.level)
            .bind(status)
            .execute(conn)
            .await?;
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DecisionBody {
    /// Номер уровня, который видел решающий.
    level: i32,
    approve: bool,
    #[serde(default)]
    comment: Option<String>,
    #[serde(default)]
    ask: bool,
}

/// `POST /api/approvals/{request}/decision`.
pub async fn decide(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<DecisionBody>,
) -> Result<Json<Value>, ApiError> {
    let comment = comment(&body.comment)?;
    if !body.approve && comment.is_none() {
        return Err(ApiError::bad_request("validation_failed", "say why you reject the record").with_field("comment"));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let conn = &mut *tx;
    let access = Access::load(conn, &user).await?;
    let mut run = Run::new(&user).in_time_zone(&zone);
    let request = Request::lock(conn, &mut run, &id, Some(&access)).await?;
    if request.level != body.level {
        return Err(moved());
    }
    let waits_for = request.waits_for(conn).await?;
    if !waits_for.iter().any(|(id, _)| *id == user.id) {
        return Err(ApiError::forbidden("this request is not waiting for your decision"));
    }
    if body.approve {
        // Связанную запись на рассмотрении меняют свободно: согласовали бы то, чего нужные уровни не видели.
        let watched = watched_by(conn, &id).await?;
        let paths: BTreeSet<&str> = watched.keys().map(String::as_str).collect();
        let now = current(conn, &mut run, &request.obj, &paths, &[&request.record]).await?;
        if now.get(&request.record).is_some_and(|now| !unchanged(&watched, now)) {
            let message = "what this approval depends on has changed since the record was submitted: reject it, or have it recalled and submitted again";
            return Err(ApiError::conflict("approval_outdated", message));
        }
    }
    sqlx::query(
        "INSERT INTO crm.approval_decision AS d (request_id, number, user_id, approved, comment) VALUES ($1::uuid, $2, $3, $4, $5)
             ON CONFLICT (request_id, number, user_id)
             DO UPDATE SET approved = excluded.approved, comment = coalesce(excluded.comment, d.comment), decided_date = clock_timestamp()",
    )
        .bind(&id)
        .bind(body.level)
        .bind(&user.id)
        .bind(body.approve)
        .bind(comment)
        .execute(&mut *conn)
        .await?;
    let (obj, record) = (&request.obj, &request.record);
    let mut status = PENDING;
    if !body.approve {
        request.close_level(conn, "rejected").await?;
        finish(conn, &run, &id, "rejected", comment).await?;
        save(conn, &mut run, &access, obj, record, &id, Some(REJECTED), &request.updates["reject"]).await?;
        status = REJECTED;
    } else if !request.everyone || waits_for.iter().all(|(id, decided)| *decided || *id == user.id) {
        request.close_level(conn, "approved").await?;
        let next = sqlx::query(
            "UPDATE crm.approval_level SET status = 'pending'
              WHERE request_id = $1::uuid AND number = (SELECT min(number) FROM crm.approval_level
                                                         WHERE request_id = $1::uuid AND status = 'waiting')",
        )
        .bind(&id)
        .execute(&mut *conn)
        .await?
        .rows_affected();
        if next == 0 {
            finish(conn, &run, &id, "approved", None).await?;
            save(conn, &mut run, &access, obj, record, &id, Some(APPROVED), &request.updates["approve"]).await?;
            status = APPROVED;
        }
    }
    answer(tx, &access, body.ask, record, json!(status)).await
}

/// `POST /api/approvals/{request}/recall` — отправитель или администратор забирает запрос.
pub async fn recall(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<CommentBody>,
) -> Result<Json<Value>, ApiError> {
    let comment = comment(&body.comment)?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let conn = &mut *tx;
    let access = Access::load(conn, &user).await?;
    let mut run = Run::new(&user).in_time_zone(&zone);
    let request = Request::lock(conn, &mut run, &id, None).await?;
    if !user.is_admin && request.submitter.as_ref() != Some(&user.id) {
        return Err(ApiError::forbidden("only the person who submitted the record or an administrator can recall it"));
    }
    request.close_level(conn, "waiting").await?;
    finish(conn, &run, &id, "recalled", comment).await?;
    save(conn, &mut run, &access, &request.obj, &request.record, &id, None, &request.updates["withdraw"]).await?;
    answer(tx, &access, body.ask, &request.record, Value::Null).await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReassignBody {
    level: i32,
    user_id: String,
}

/// `POST /api/approvals/{request}/reassign` — администратор передаёт уровень другому человеку.
pub async fn reassign(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<ReassignBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let conn = &mut *tx;
    let request = Request::lock(conn, &mut Run::new(&user), &id, None).await?;
    if request.level != body.level {
        return Err(moved());
    }
    let able: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM crm.approver_ids($1, NULL, NULL, $2, $3::regclass))")
        .bind(&body.user_id)
        .bind(&request.submitter)
        .bind(request.obj.table())
        .fetch_one(&mut *conn)
        .await?;
    if !able {
        let message = "this user cannot decide: they submitted the record, cannot sign in or cannot view these records";
        return Err(ApiError::bad_request("no_approver", message).with_field("user_id"));
    }
    sqlx::query(
        "UPDATE crm.approval_level SET user_id = $3, role_id = NULL, group_id = NULL, everyone = false
          WHERE request_id = $1::uuid AND number = $2",
    )
    .bind(&id)
    .bind(body.level)
    .bind(&body.user_id)
    .execute(&mut *conn)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "status": PENDING })))
}

/// Пользователь в ответе: `{"id", "name"}`.
fn person(column: &str) -> String {
    format!("(SELECT jsonb_build_object('id', u.id, 'name', u.name) FROM crm.app_user u WHERE u.id = {column})")
}

/// `GET /api/records/{object}/{id}/approval` — состояние и история согласования записи.
pub async fn of_record(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path((object, id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let conn = &mut *tx;
    let access = Access::load(conn, &user).await?;
    let obj = load_object(conn, &object).await?;
    access.require(&obj.name, Action::Read)?;
    let sql = format!(
        "SELECT {} FROM {} t WHERE t.id = $1 AND {}",
        Access::flag(&access.row_condition(&obj.name, Action::Edit)),
        obj.view(),
        access.row_condition(&obj.name, Action::Read)
    );
    let editable: Option<bool> =
        sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(&id).fetch_optional(&mut *conn).await?;
    let editable = editable.ok_or_else(|| crate::records::record_not_found(&id))?;
    let sql = format!(
        "SELECT coalesce(jsonb_agg(x.item ORDER BY x.submitted_date DESC), '[]') FROM (
            SELECT q.submitted_date, jsonb_build_object(
                'id', q.id, 'process', q.label, 'status', q.status, 'submitted_by', {submitted}, 'submitted_date', q.submitted_date,
                'comment', q.comment, 'finished_by', {finished}, 'finished_date', q.finished_date, 'finish_comment', q.finish_comment,
                'levels', coalesce((SELECT jsonb_agg(jsonb_build_object(
                    'number', l.number, 'label', l.label, 'status', l.status, 'everyone', l.everyone,
                    'approver', CASE
                        WHEN l.user_id IS NOT NULL THEN {user} || '{{\"kind\": \"user\"}}'
                        WHEN l.role_id IS NOT NULL THEN (SELECT jsonb_build_object('kind', 'role', 'id', r.id, 'name', r.name)
                                                           FROM crm.role r WHERE r.id = l.role_id)
                        WHEN l.group_id IS NOT NULL THEN (SELECT jsonb_build_object('kind', 'group', 'id', g.id, 'name', g.name)
                                                            FROM crm.user_group g WHERE g.id = l.group_id) END,
                    'waiting_for', CASE WHEN l.status = 'pending' AND q.status = 'pending' THEN coalesce((
                        SELECT jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name) ORDER BY u.name)
                          FROM crm.approval_waits_for(l.request_id, l.number) a JOIN crm.app_user u ON u.id = a.id), '[]') END,
                    'decisions', coalesce((SELECT jsonb_agg(jsonb_build_object(
                                    'user', {decided}, 'approved', d.approved, 'comment', d.comment, 'date', d.decided_date) ORDER BY d.id)
                                  FROM crm.approval_decision d
                                 WHERE d.request_id = l.request_id AND d.number = l.number), '[]')) ORDER BY l.number)
                  FROM crm.approval_level l WHERE l.request_id = q.id), '[]')) AS item
              FROM crm.approval_request q WHERE q.record_id = $1 ORDER BY q.submitted_date DESC LIMIT {HISTORY}) x",
        submitted = person("q.submitted_by_id"),
        finished = person("q.finished_by_id"),
        user = person("l.user_id"),
        decided = person("d.user_id"),
    );
    let requests: Value = sqlx::query_scalar(AssertSqlSafe(sql)).bind(&id).fetch_one(&mut *conn).await?;
    let current = &requests[0];
    let status = match current["status"].as_str() {
        Some("pending") => Some(PENDING),
        Some("approved") => Some(APPROVED),
        Some("rejected") => Some(REJECTED),
        _ => None,
    };
    let pending = status == Some(PENDING);
    let mine = pending && current["submitted_by"]["id"] == json!(user.id);
    let me = json!(user.id);
    let can_decide = pending
        && current["levels"].as_array().into_iter().flatten().any(|level| {
            level["waiting_for"].as_array().into_iter().flatten().any(|person| person["id"] == me)
        });
    // Действующий запрос у записи один: пока он есть, отправлять нечего.
    let plan = if pending || status == Some(APPROVED) || obj.field(STATUS_FIELD).is_none() {
        None
    } else {
        let mut run = Run::new(&user).in_time_zone(&zone);
        let processes = active(conn, &mut run, &obj).await?;
        plans(conn, &mut run, &obj, &processes, &[&id]).await?.remove(&id)
    };
    Ok(Json(json!({
        "status": status,
        "needed": plan.as_ref().is_some_and(Plan::waits),
        // И там, где смотреть некому: запись согласуется сразу — например, когда правку, снявшую согласование, вернули.
        "can_submit": plan.is_some() && editable,
        "can_recall": pending && (mine || user.is_admin),
        "can_decide": can_decide,
        "can_reassign": pending && user.is_admin,
        "requests": requests,
    })))
}

/// Что ждёт решения пользователя, старое сверху: запросы, где он ещё не решил, а запись не в корзине.
async fn waiting(conn: &mut PgConnection, access: &Access, user: &str) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT c.relname::text, w.record_id, jsonb_build_object(
                    'request', q.id, 'level', l.number, 'level_label', l.label, 'process', q.label, 'object', c.relname,
                    'record_id', w.record_id, 'submitted_by', {}, 'submitted_date', q.submitted_date, 'comment', q.comment)
           FROM crm.approval_levels_of($1) w
           JOIN crm.approval_request q ON q.id = w.request_id
           JOIN crm.approval_level l ON l.request_id = w.request_id AND l.number = w.number
           JOIN pg_class c ON c.oid = w.object_rel
          WHERE EXISTS (SELECT 1 FROM crm.approval_waits_for(w.request_id, w.number) x WHERE x.id = $1)
          ORDER BY q.submitted_date",
        person("q.submitted_by_id")
    );
    let rows: Vec<(String, String, Value)> = sqlx::query_as(AssertSqlSafe(sql)).bind(user).fetch_all(&mut *conn).await?;
    let mut objects: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (object, record, _) in &rows {
        objects.entry(object).or_default().push(record);
    }
    let mut names: HashMap<String, Option<String>> = HashMap::new();
    for (object, ids) in objects {
        let obj = load_object(conn, object).await?;
        let sql = format!("SELECT t.id::text, t.name::text FROM {} t WHERE t.id = ANY ($1)", obj.view());
        let found: Vec<(String, Option<String>)> =
            sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(ids).fetch_all(&mut *conn).await?;
        names.extend(found);
    }
    Ok(rows
        .into_iter()
        .filter_map(|(object, record, mut item)| {
            item["record_name"] = json!(names.get(&record)?);
            item["object_label"] = json!(access.label(&object));
            Some(item)
        })
        .collect())
}

/// `GET /api/approvals`.
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    Ok(Json(json!({ "approvals": waiting(&mut tx, &access, &user.id).await? })))
}

/// `GET /api/approvals/count` — число для меню.
pub async fn count(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    Ok(Json(json!({ "count": waiting(&mut tx, &access, &user.id).await?.len() })))
}
