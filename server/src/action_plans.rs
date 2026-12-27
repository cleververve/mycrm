//! Планы действий (MC-45, контракт — `docs/action-plans.md`): начало, ход и остановка плана у записи.
//!
//! Что и на какой день создавать, решает база (`crm.plan_ready`), создаёт задачи обычный путь сохранения
//! ([`crate::batch`]) с системным доступом. Ход плана двигают три события: задачу сохранили, удалили или вернули
//! ([`tasks_changed`]) и наступил срок повторения ([`tick`]).

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::postgres::PgListener;
use sqlx::{AssertSqlSafe, Connection, PgConnection, PgPool};
use tokio::time::timeout;

use crate::access::{Access, Action};
use crate::action_plan_templates::{Assignee, DaysFrom, TaskBody, TemplateBody};
use crate::auth::CurrentUser;
use crate::batch::{self, Entry, Options};
use crate::error::{ApiError, ApiJson};
use crate::flowman::Flowman;
use crate::health::Health;
use crate::meta::{ObjectMeta, load_object};
use crate::records::{record_not_found, require_record};
use crate::rules::ClientTimeZone;
use crate::triggers::Run;
use crate::{AppState, before_flows, begin_as};

pub const TASK: &str = "task";
const ORDER_LINE: &str = crate::orders::LINE_OBJECT;
/// Как часто сервер ищет планы, у которых подошёл срок повторения.
pub(crate) const TICK: Duration = Duration::from_secs(300);
/// Вести базы идут пачками (загрузка usage — по одной на 200 строк): проход ждёт, пока они не стихнут, но не дольше `LONGEST`.
const QUIET: Duration = Duration::from_secs(1);
const LONGEST: Duration = Duration::from_secs(5);
/// Почему задача не создана — для тех, кто видит план: полный текст мог бы назвать скрытое от них поле.
const NOT_CREATED: &str = "the task could not be created: ask your administrator";
/// Начатых и законченных планов в ответе.
const SHOWN: i64 = 50;

/// Поле задачи, которым она ссылается на записи объекта: `<объект>_id`, иначе первое.
pub async fn link_field(conn: &mut PgConnection, obj: &ObjectMeta) -> Result<Option<String>, ApiError> {
    if crate::access::is_admin_object(&obj.name) {
        return Ok(None);
    }
    Ok(sqlx::query_scalar(
        "SELECT r.column_name::text FROM crm.relationship r
           JOIN crm.field f ON f.object_rel = r.child_rel AND f.column_name = r.column_name AND NOT f.is_read_only
          WHERE r.child_rel = 'crm.task'::regclass AND r.parent_rel = $1::regclass
          ORDER BY r.column_name <> $2, r.column_name LIMIT 1",
    )
    .bind(obj.table())
    .bind(format!("{}_id", obj.name))
    .fetch_optional(conn)
    .await?)
}

/// Есть ли у объекта действующий шаблон или начатый план: показывать ли планы на карточке.
pub async fn is_planned(conn: &mut PgConnection, access: &Access, table: &str) -> Result<bool, ApiError> {
    if !access.can(TASK, Action::Read) {
        return Ok(false);
    }
    Ok(sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM crm.action_plan_template WHERE object_rel = $1::regclass AND is_active)
             OR EXISTS (SELECT 1 FROM crm.action_plan WHERE object_rel = $1::regclass)",
    )
    .bind(table)
    .fetch_one(conn)
    .await?)
}

/// День начала: сегодня в поясе клиента или позже.
pub async fn start_date(conn: &mut PgConnection, given: Option<&str>) -> Result<String, ApiError> {
    let bad = |text: &str| ApiError::bad_request("validation_failed", text).with_field("start_date");
    if let Some(day) = given {
        let shape = day.len() == 10 && day.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() });
        let valid: bool = shape
            && sqlx::query_scalar("SELECT pg_input_is_valid($1, 'date')").bind(day).fetch_one(&mut *conn).await?;
        if !valid {
            return Err(bad("start_date must be a date like 2026-12-31"));
        }
    }
    let (day, past, far): (String, bool, bool) = sqlx::query_as(
        "SELECT d.day::text, d.day < d.today, d.day > d.today + 3650
           FROM (SELECT coalesce($1::date, t.today) AS day, t.today
                   FROM (SELECT (now() AT TIME ZONE current_setting('crm.time_zone'))::date AS today) t) d",
    )
    .bind(given)
    .fetch_one(conn)
    .await?;
    if past {
        return Err(bad("a plan cannot start in the past"));
    }
    if far {
        return Err(bad("a plan can start at most 10 years ahead"));
    }
    Ok(day)
}

/// Даты, известные заранее. Задача, срок которой считается от выполнения других, до него дат не имеет.
pub async fn dates(conn: &mut PgConnection, template: &mut TemplateBody, start: &str) -> Result<Value, ApiError> {
    let order = template.order()?;
    let mut known: HashMap<&str, Vec<String>> = HashMap::new();
    for n in order {
        let task = &template.tasks[n];
        // Внутри повторения отсчёт — от его срока; первый раз — от первой даты.
        let base = match (&task.series, task.days_from) {
            (_, DaysFrom::Previous) => None,
            (Some(series), _) if *series != task.id => known[series.as_str()].first().cloned(),
            _ => Some(start.to_string()),
        };
        let days: Vec<String> = match base {
            None => Vec::new(),
            Some(base) => {
                sqlx::query_scalar(
                    "SELECT d::text FROM unnest(crm.plan_dates($1, $2::date, $3, $4,
                            (now() AT TIME ZONE current_setting('crm.time_zone'))::date)) d",
                )
                .bind(json!(task.repeat))
                .bind(base)
                .bind(task.days)
                .bind(template.skip_weekends)
                .fetch_all(&mut *conn)
                .await?
            }
        };
        known.insert(&task.id, days);
    }
    let steps: Vec<Value> = template.tasks.iter().map(|t| json!({ "task": t.id, "dates": known[t.id.as_str()] })).collect();
    Ok(json!({ "steps": steps }))
}

// ---------------------------------------------------------------------------
// Ход плана
// ---------------------------------------------------------------------------

/// Чему быть, если задачу создать не удалось.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Failure {
    /// Отказать всему: план начинает пользователь, и он ещё у экрана.
    Refuse,
    /// Записать причину в шаг: выполненная задача из-за следующей не отменяется.
    Remember,
}

#[derive(sqlx::FromRow)]
struct Plan {
    object: String,
    record_id: String,
    owner_id: Option<String>,
    tasks: Value,
    stopped: bool,
}

#[derive(sqlx::FromRow)]
struct Ready {
    task: String,
    number: i32,
    occurs_on: String,
    due_date: String,
}

/// Отказ, который пройдёт сам: столкновение, предел триггеров, молчащий флоу до сохранения.
fn is_passing(error: &ApiError) -> bool {
    matches!(error.code.as_ref(), "conflict" | "trigger_limit" | before_flows::UNAVAILABLE)
}

/// Двигает план. Его же задачу мог изменить триггер задачи, которую план как раз создаёт: такую правку увидит уже идущий
/// обход, а второй создал бы ту же задачу ещё раз.
async fn advance(conn: &mut PgConnection, run: &mut Run, id: &str, failure: Failure) -> Result<(), ApiError> {
    if run.advancing.iter().any(|plan| plan == id) {
        return Ok(());
    }
    run.advancing.push(id.to_string());
    let result = create_ready(conn, run, id, failure).await;
    run.advancing.pop();
    result
}

/// Создаёт всё, что пора создать, и обновляет состояние плана. У остановленного — только состояния шагов; запись в
/// корзине — ничего.
async fn create_ready(conn: &mut PgConnection, run: &mut Run, id: &str, failure: Failure) -> Result<(), ApiError> {
    let plan: Option<Plan> = sqlx::query_as(
        "SELECT c.relname::text AS object, p.record_id::text, p.owner_id::text, p.tasks, p.status = 'stopped' AS stopped
           FROM crm.action_plan p JOIN pg_class c ON c.oid = p.object_rel
          WHERE p.id = $1::uuid FOR NO KEY UPDATE OF p",
    )
    .bind(id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(plan) = plan else { return Ok(()) };
    if plan.stopped {
        return sync(conn, id).await;
    }
    let obj = load_object(conn, &plan.object).await?;
    // Отдельный оператор после блокировки: предшественника мог только что выполнить другой запрос.
    let owner = if obj.name == ORDER_LINE {
        // Своего владельца у строки нет: это владелец заказа.
        "(SELECT o.owner_id::text FROM crm.sales_order o WHERE o.id = t.sales_order_id)"
    } else if obj.field("owner_id").is_some() {
        "t.owner_id::text"
    } else {
        "NULL::text"
    };
    let sql = format!("SELECT {owner} FROM {} t WHERE t.id = $1 AND NOT t.is_deleted", obj.table());
    let record: Option<Option<String>> =
        sqlx::query_scalar(AssertSqlSafe(sql)).bind(&plan.record_id).fetch_optional(&mut *conn).await?;
    let Some(record_owner) = record else {
        // Вернут запись — план проснётся сразу ([`record_restored`]).
        sqlx::query("UPDATE crm.action_plan SET retry_after = now() + interval '1 hour' WHERE id = $1::uuid").bind(id).execute(conn).await?;
        return Ok(());
    };
    let broken = |e: String| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, "internal", format!("action plan {id}: {e}"));
    let tasks: Vec<TaskBody> = serde_json::from_value(plan.tasks.clone()).map_err(|e| broken(e.to_string()))?;
    let mut repeated: HashSet<String> = HashSet::new();
    loop {
        sync(conn, id).await?;
        let ready: Vec<Ready> = sqlx::query_as(
            "SELECT r.task, r.number, r.occurs_on::text, r.due_date::text
               FROM crm.action_plan p CROSS JOIN LATERAL crm.plan_ready(p) r WHERE p.id = $1::uuid",
        )
        .bind(id)
        .fetch_all(&mut *conn)
        .await?;
        if ready.is_empty() {
            break;
        }
        for step in ready {
            let task = tasks.iter().find(|t| t.id == step.task).ok_or_else(|| broken(format!("no task {}", step.task)))?;
            let created = if task.repeat.is_some() && !repeated.insert(step.task.clone()) {
                let text = "the task is closed as soon as it is created, so it would repeat without end";
                Err(ApiError::bad_request("validation_failed", text).authored())
            } else {
                run.passing = None;
                create_task(conn, run, &obj, &plan, record_owner.as_deref(), task, &step.due_date).await
            };
            let (record, error, detail) = match created {
                Ok(record) => (Some(record), None, None),
                // Причина пройдёт, а запомненный отказ — остался бы.
                Err(error) if run.passing.is_some() => return Err(run.passing.take().unwrap_or(error)),
                Err(error) if failure == Failure::Refuse || error.status.is_server_error() || is_passing(&error) => return Err(error),
                Err(error) => {
                    let public = error.public_text(NOT_CREATED);
                    let detail = Some(error.message).filter(|text| *text != public);
                    (None, Some(public), detail)
                }
            };
            sqlx::query(
                "INSERT INTO crm.action_plan_step (plan_id, task, number, record_id, occurs_on, due_date, state, error, detail)
                 VALUES ($1::uuid, $2, $3, $4, $5::date, $6::date, CASE WHEN $4 IS NULL THEN 'failed' ELSE 'open' END, $7, $8)",
            )
            .bind(id)
            .bind(&step.task)
            .bind(step.number)
            .bind(record)
            .bind(&step.occurs_on)
            .bind(&step.due_date)
            .bind(error)
            .bind(detail)
            .execute(&mut *conn)
            .await?;
        }
    }
    sqlx::query("SELECT crm.settle_plan($1::uuid)").bind(id).execute(conn).await?;
    Ok(())
}

/// Приводит шаги к нынешнему состоянию их задач.
async fn sync(conn: &mut PgConnection, id: &str) -> Result<(), ApiError> {
    sqlx::query("SELECT crm.sync_plan(p) FROM crm.action_plan p WHERE p.id = $1::uuid").bind(id).execute(conn).await?;
    Ok(())
}

/// Запись вернули из корзины: её планы ждать дальше нечего. Планы записей, вернувшихся вместе с ней, проснутся сами —
/// не позже чем через час.
pub async fn record_restored(conn: &mut PgConnection, id: &str) -> Result<(), ApiError> {
    sqlx::query("UPDATE crm.action_plan SET retry_after = NULL WHERE record_id = $1 AND retry_after IS NOT NULL").bind(id).execute(conn).await?;
    Ok(())
}

type Saving<'x> = std::pin::Pin<Box<dyn Future<Output = Result<Vec<Result<batch::Done, ApiError>>, ApiError>> + Send + 'x>>;

/// Сохранение задач зовёт планы, а планы — сохранение: будущее вложенного — в куче и с названным типом.
fn save<'x>(conn: &'x mut PgConnection, run: &'x mut Run, obj: &'x ObjectMeta, options: &'x Options<'x>, entries: &'x [Entry]) -> Saving<'x> {
    Box::pin(batch::save(conn, run, obj, options, entries))
}

/// Создаёт задачу шага; ответ — её Id.
async fn create_task(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    plan: &Plan,
    record_owner: Option<&str>,
    task: &TaskBody,
    due: &str,
) -> Result<String, ApiError> {
    let link = link_field(conn, obj).await?.ok_or_else(|| {
        ApiError::bad_request("no_task_lookup", format!("a task can no longer refer to \"{}\"", obj.name))
    })?;
    let chosen = match &task.assignee {
        Assignee::RecordOwner => record_owner,
        Assignee::PlanOwner => None,
        Assignee::User { id } => Some(id.as_str()),
    };
    // Исполнитель, который не может войти, задачи не увидит: она — тому, кто начал план.
    let owner: Option<String> = sqlx::query_scalar(
        "SELECT u.id::text FROM unnest(ARRAY[$1, $2, $3]) WITH ORDINALITY AS c (id, n)
           JOIN crm.app_user u ON u.id = c.id AND u.is_active AND NOT u.is_deleted ORDER BY c.n LIMIT 1",
    )
    .bind(chosen)
    .bind(plan.owner_id.as_deref())
    .bind(run.user_id().to_string())
    .fetch_optional(&mut *conn)
    .await?;
    let mut body = Map::from_iter([
        ("name".to_string(), json!(task.subject)),
        ("due_date".to_string(), json!(due)),
        (link, json!(plan.record_id)),
    ]);
    let given = [("description", task.description.as_ref()), ("priority", task.priority.as_ref()), ("owner_id", owner.as_ref())];
    for (field, value) in given {
        if let Some(value) = value {
            body.insert(field.to_string(), json!(value));
        }
    }
    if obj.name == "lead" {
        // Активности конвертированного лида идут дальше с клиентом и сделкой — и новые тоже; удалённой записи задача
        // не достаётся.
        let links: Value = sqlx::query_scalar(
            "SELECT coalesce(jsonb_object_agg(l.col, l.id) FILTER (WHERE l.col IS NOT NULL AND l.id IS NOT NULL), '{}')
               FROM crm.lead t CROSS JOIN LATERAL (VALUES
                    (crm.link_column('crm.task', 'crm.account'),     (SELECT x.id FROM crm.account x WHERE x.id = t.converted_account_id AND NOT x.is_deleted)),
                    (crm.link_column('crm.task', 'crm.contact'),     (SELECT x.id FROM crm.contact x WHERE x.id = t.converted_contact_id AND NOT x.is_deleted)),
                    (crm.link_column('crm.task', 'crm.opportunity'), (SELECT x.id FROM crm.opportunity x WHERE x.id = t.converted_opportunity_id AND NOT x.is_deleted))) AS l (col, id)
              WHERE t.id = $1 AND t.is_converted",
        )
        .bind(&plan.record_id)
        .fetch_one(&mut *conn)
        .await?;
        body.extend(links.as_object().cloned().unwrap_or_default());
    }
    if obj.name == ORDER_LINE {
        // Видна и у заказа, и у клиента.
        let links: Value = sqlx::query_scalar(
            "SELECT jsonb_strip_nulls(jsonb_build_object('sales_order_id', o.id, 'account_id',
                        (SELECT a.id FROM crm.account a WHERE a.id = o.account_id AND NOT a.is_deleted)))
               FROM crm.order_line l JOIN crm.sales_order o ON o.id = l.sales_order_id WHERE l.id = $1",
        )
        .bind(&plan.record_id)
        .fetch_one(&mut *conn)
        .await?;
        body.extend(links.as_object().cloned().unwrap_or_default());
    }
    let system = run.system_access(conn).await?;
    let tasks = load_object(conn, TASK).await?;
    let entry = Entry { id: None, body: Value::Object(body) };
    let mut results = save(conn, run, &tasks, &Options::all_or_none(&system), std::slice::from_ref(&entry)).await?;
    Ok(results.pop().expect("one record, one result")?.id)
}

/// Задачи сохранили, удалили или вернули из корзины: двигает планы, в которых они стоят. Планы — по порядку Id, чтобы
/// встречные запросы не ждали друг друга.
///
/// Следующую задачу не дал создать молчащий флоу — эта всё равно сохраняется, а план остаётся, каким был: его двинет [`tick`].
pub async fn tasks_changed(conn: &mut PgConnection, run: &mut Run, ids: &[&str]) -> Result<(), ApiError> {
    let plans: Vec<String> = sqlx::query_scalar(
        "SELECT p.id::text FROM crm.action_plan p
          WHERE p.id IN (SELECT plan_id FROM crm.action_plan_step WHERE record_id = ANY ($1))
          ORDER BY p.id",
    )
    .bind(ids)
    .fetch_all(&mut *conn)
    .await?;
    for plan in plans {
        let mut savepoint = conn.begin().await?;
        match advance(&mut savepoint, run, &plan, Failure::Remember).await {
            Ok(()) => savepoint.commit().await?,
            Err(error) if error.code == before_flows::UNAVAILABLE => {
                tracing::warn!("action plan {plan}: {} ({}), it will go on later", error.message, error.code);
                savepoint.rollback().await?;
                run.rearm_timeout(conn).await?;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

/// Планы, до которых дошла очередь: подошёл срок повторения либо задачу закрыли или удалили мимо пути записи.
/// Каждый — своей транзакцией: ошибка одного не задерживает остальных. Ответ — сколько обработано.
pub async fn tick(db: &PgPool) -> Result<usize, ApiError> {
    // Строку заказа отменили: дальше её план не нужен. Начатые задачи закроет или удалит тот, кому они достались.
    let stopped = sqlx::query(
        "UPDATE crm.action_plan SET status = 'stopped', finished_date = now(), next_check = NULL
          WHERE id IN (SELECT p.id FROM crm.action_plan p JOIN crm.order_line l ON l.id = p.record_id AND l.status = 'Cancelled'
                        WHERE p.for_order AND p.status = 'active' ORDER BY p.id FOR NO KEY UPDATE OF p SKIP LOCKED)",
    )
    .execute(db)
    .await;
    // Остальные планы из-за этого не ждут.
    if let Err(error) = stopped {
        tracing::error!("action plans of cancelled order lines: {error}");
    }
    let plans: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT p.id::text, coalesce(u.id, crm.system_user_id())::text, p.time_zone
           FROM crm.action_plan p LEFT JOIN crm.app_user u ON u.id = p.owner_id AND u.is_active AND NOT u.is_deleted
          WHERE p.status = 'active' AND (p.retry_after IS NULL OR p.retry_after <= now())
            AND p.id IN (
                -- Впереди UTC не больше чем на день: по этому сравнению работает индекс, по поясу плана — уже нет.
                SELECT d.id FROM crm.action_plan d
                 WHERE d.status = 'active' AND d.next_check <= (now() AT TIME ZONE 'UTC')::date + 1 AND d.next_check <= crm.plan_today(d)
                UNION
                SELECT s.plan_id FROM crm.action_plan_step s LEFT JOIN crm.task t ON t.id = s.record_id
                 WHERE s.state = 'open' AND (t.id IS NULL OR t.is_deleted OR t.is_closed))
          ORDER BY p.id",
    )
    .fetch_all(db)
    .await?;
    let mut done = 0;
    for (plan, user, zone) in plans {
        let checked = {
            let (db, plan) = (db.clone(), plan.clone());
            guarded(async move { tick_one(&db, &plan, &user, &zone).await }).await
        };
        match checked {
            Ok(checked) => done += usize::from(checked),
            Err(error) => {
                tracing::error!("action plan {plan}: {} ({})", error.message, error.code);
                // Триггер, который не укладывается в свой предел, не должен каждый раз задерживать остальные планы.
                if error.code != "conflict" {
                    sqlx::query("UPDATE crm.action_plan SET retry_after = now() + interval '1 hour' WHERE id = $1::uuid").bind(&plan).execute(db).await?;
                }
            }
        }
    }
    Ok(done)
}

/// Работа фоном своей задачей: паника в ней — ошибка этой работы, а не конец всех следующих проходов.
pub(crate) async fn guarded<T: Send + 'static>(
    work: impl Future<Output = Result<T, ApiError>> + Send + 'static,
) -> Result<T, ApiError> {
    tokio::spawn(Flowman::current().during(work)).await.unwrap_or_else(|error| {
        Err(ApiError::new(axum::http::StatusCode::INTERNAL_SERVER_ERROR, "internal_error", format!("it was cut short: {error}")))
    })
}

/// `false` — план занят.
async fn tick_one(db: &PgPool, plan: &str, user: &str, zone: &str) -> Result<bool, ApiError> {
    let mut tx = begin_as(db, user).await?;
    sqlx::query("SELECT set_config('crm.time_zone', $1, true)").bind(zone).execute(&mut *tx).await?;
    // План, занятый запросом пользователя, дождётся следующего раза.
    let free: Option<i32> = sqlx::query_scalar("SELECT 1 FROM crm.action_plan WHERE id = $1::uuid FOR NO KEY UPDATE SKIP LOCKED")
        .bind(plan)
        .fetch_optional(&mut *tx)
        .await?;
    if free.is_some() {
        let user = CurrentUser { id: user.to_string(), is_admin: false };
        advance(&mut tx, &mut Run::new(&user).in_time_zone(zone), plan, Failure::Remember).await?;
        tx.commit().await?;
    }
    Ok(free.is_some())
}

/// Ждёт, пока база скажет, что работнику `who` есть что делать: приняли квоту, отменили строку заказа, изменили запись.
pub(crate) async fn woken(who: &str, listener: &mut Option<PgListener>) {
    if let Some(open) = listener {
        match open.recv().await {
            Ok(_) => return,
            Err(error) => tracing::error!("{who}: {error}"),
        }
        *listener = None;
    }
    std::future::pending().await
}

pub(crate) async fn listen(db: &PgPool, channels: &[&str]) -> Result<PgListener, sqlx::Error> {
    let mut listener = PgListener::connect_with(db).await?;
    listener.listen_all(channels.iter().copied()).await?;
    Ok(listener)
}

/// Проверяет планы, черновики счетов и раз в сутки сводные суммы по курсам, пока работает сервер; первый раз — сразу после запуска.
pub async fn keep_going(db: PgPool, health: Health) {
    let mut listener = None;
    let mut timer = tokio::time::interval(TICK);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        if listener.is_none() {
            listener = listen(&db, &["crm_action_plans", "crm_billing"]).await.inspect_err(|error| tracing::error!("action plans: {error}")).ok();
        }
        tokio::select! {
            _ = timer.tick() => {}
            () = woken("action plans", &mut listener) => {
                let more = async { while timeout(QUIET, woken("action plans", &mut listener)).await.is_ok() {} };
                let _ = timeout(LONGEST, more).await;
            }
        }
        let mut whole = true;
        let plans = db.clone();
        if let Err(error) = guarded(async move { tick(&plans).await }).await {
            whole = false;
            tracing::error!("action plans: {} ({})", error.message, error.code);
        }
        let invoices = db.clone();
        if let Err(error) = guarded(async move { crate::billing::tick(&invoices).await }).await {
            whole = false;
            tracing::error!("billing: {} ({})", error.message, error.code);
        }
        let rates = db.clone();
        if let Err(error) = guarded(async move { crate::currencies::tick(&rates).await }).await {
            whole = false;
            tracing::error!("roll-up totals by exchange rates: {} ({})", error.message, error.code);
        }
        if whole {
            health.worker_passed();
        }
    }
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

/// Вправе ли пользователь менять запись; не видит её — 404.
async fn editable(conn: &mut PgConnection, access: &Access, obj: &ObjectMeta, id: &str) -> Result<bool, ApiError> {
    access.require(&obj.name, Action::Read)?;
    let sql = format!(
        "SELECT {} FROM {} t WHERE t.id = $1 AND {}",
        Access::flag(&access.row_condition(&obj.name, Action::Edit)),
        obj.view(),
        access.row_condition(&obj.name, Action::Read)
    );
    let found: Option<bool> = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(id).fetch_optional(conn).await?;
    found.ok_or_else(|| record_not_found(id))
}

/// Планы записи (или один) глазами пользователя. У повторяющейся задачи — последнее повторение; задача, которой он не
/// видит, — без ссылки и срока.
async fn plans(
    conn: &mut PgConnection,
    access: &Access,
    user: &CurrentUser,
    editable: bool,
    record: &str,
    plan: Option<&str>,
) -> Result<Value, ApiError> {
    let due = if access.field_hidden(TASK, "due_date") { "NULL::date" } else { "CASE WHEN s.record_id IS NULL THEN s.due_date ELSE v.due_date END" };
    let sql = format!(
        "SELECT coalesce(jsonb_agg(x.plan ORDER BY x.status <> 'active', x.created_date DESC), '[]') FROM (
            SELECT p.status, p.created_date, jsonb_build_object(
                'id', p.id, 'label', p.label, 'status', p.status, 'start_date', p.start_date, 'finished_date', p.finished_date,
                'owner', (SELECT jsonb_build_object('id', u.id, 'name', u.name) FROM crm.app_user u WHERE u.id = p.owner_id),
                'can_stop', p.status = 'active' AND ($3 OR p.owner_id = $4), 'can_retry', p.status = 'active' AND $3 AND $5,
                'steps', (SELECT jsonb_agg(jsonb_build_object(
                        'task', t.id, 'subject', t.body ->> 'subject', 'after', t.after, 'repeat', t.repeat, 'required', t.required,
                        'state', coalesce(s.state, 'waiting'), 'number', s.number, 'record_id', v.id, 'due_date', {due},
                        'error', CASE WHEN $6 THEN coalesce(s.detail, s.error) ELSE s.error END) ORDER BY t.place)
                    FROM crm.plan_tasks(p.tasks) t
                    LEFT JOIN LATERAL (
                        SELECT o.* FROM crm.action_plan_step o
                         WHERE o.plan_id = p.id AND o.task = t.id
                           -- Повторяющаяся ушла вперёд, а зависимая её ещё ждёт. Неудавшийся шаг ждёт человека, поэтому виден первым.
                           AND (o.done_on IS NULL OR t.series IS NULL OR o.number = (
                                    SELECT max(l.number) FROM crm.action_plan_step l WHERE l.plan_id = p.id AND l.task = t.series))
                         ORDER BY o.state <> 'failed', o.number DESC LIMIT 1) s ON true
                    LEFT JOIN (SELECT t.id, t.due_date FROM crm.task t WHERE NOT t.is_deleted AND {visible}) v ON v.id = s.record_id)
                ) AS plan
              FROM crm.action_plan p
             WHERE p.record_id = $1 AND ($2::text IS NULL OR p.id::text = $2)
             ORDER BY p.status <> 'active', p.created_date DESC LIMIT {SHOWN}) x",
        visible = access.row_condition(TASK, Action::Read)
    );
    Ok(sqlx::query_scalar(AssertSqlSafe(sql))
        .persistent(false)
        .bind(record)
        .bind(plan)
        .bind(editable || user.is_admin)
        .bind(&user.id)
        .bind(access.can(TASK, Action::Create))
        .bind(user.is_admin)
        .fetch_one(conn)
        .await?)
}

/// `GET /api/records/{object}/{id}/action-plans`.
pub async fn of_record(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let obj = load_object(&mut tx, &object).await?;
    let editable = editable(&mut tx, &access, &obj, &id).await?;
    if !access.can(TASK, Action::Read) {
        return Ok(Json(json!({ "can_start": false, "templates": [], "plans": [] })));
    }
    let can_start = editable && access.can(TASK, Action::Create) && link_field(&mut tx, &obj).await?.is_some();
    let templates: Value = if can_start {
        sqlx::query_scalar(
            "SELECT coalesce(jsonb_agg(jsonb_build_object('id', x.id, 'label', x.label, 'description', x.description,
                        'tasks', (SELECT jsonb_agg(jsonb_build_object('id', t.id, 'subject', t.body ->> 'subject', 'after', t.after,
                                                                      'repeat', t.repeat, 'required', t.required) ORDER BY t.place)
                                    FROM crm.plan_tasks(x.tasks) t)) ORDER BY lower(x.label)), '[]')
               FROM crm.action_plan_template x WHERE x.object_rel = $1::regclass AND x.is_active",
        )
        .bind(obj.table())
        .fetch_one(&mut *tx)
        .await?
    } else {
        json!([])
    };
    Ok(Json(json!({
        "can_start": can_start && templates.as_array().is_some_and(|t| !t.is_empty()),
        "templates": templates,
        "plans": plans(&mut tx, &access, &user, editable, &id, None).await?,
    })))
}

/// Действующий шаблон объекта.
async fn template(conn: &mut PgConnection, obj: &ObjectMeta, id: &str) -> Result<TemplateBody, ApiError> {
    let found: Option<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('label', x.label, 'skip_weekends', x.skip_weekends, 'tasks', x.tasks)
           FROM crm.action_plan_template x WHERE x.object_rel = $1::regclass AND x.id::text = $2 AND x.is_active",
    )
    .bind(obj.table())
    .bind(id)
    .fetch_optional(conn)
    .await?;
    let found = found.ok_or_else(|| {
        ApiError::bad_request("template_unavailable", "this action plan template is no longer available: choose another one").with_field("template_id")
    })?;
    serde_json::from_value(found).map_err(|e| ApiError::bad_request("template_unavailable", e.to_string()))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StartBody {
    template_id: String,
    start_date: Option<String>,
}

/// `GET /api/records/{object}/{id}/action-plans/preview?template_id&start_date`.
pub async fn preview(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
    Query(query): Query<StartBody>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let obj = load_object(&mut tx, &object).await?;
    access.require(TASK, Action::Create)?;
    if !editable(&mut tx, &access, &obj, &id).await? {
        return Err(ApiError::forbidden("you cannot change this record"));
    }
    let mut template = template(&mut tx, &obj, &query.template_id).await?;
    let start = start_date(&mut tx, query.start_date.as_deref()).await?;
    Ok(Json(dates(&mut tx, &mut template, &start).await?))
}

/// `POST /api/records/{object}/{id}/action-plans` — начинает план: права — менять запись и создавать задачи.
pub async fn start(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path((object, id)): Path<(String, String)>,
    ApiJson(body): ApiJson<StartBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let obj = load_object(&mut tx, &object).await?;
    require_record(&mut tx, &access, &obj, &id, Action::Edit, false).await?;
    access.require(TASK, Action::Create)?;
    let template = template(&mut tx, &obj, &body.template_id).await?;
    let start = start_date(&mut tx, body.start_date.as_deref()).await?;
    let plan: String = sqlx::query_scalar(
        "INSERT INTO crm.action_plan (object_rel, record_id, template_id, label, skip_weekends, tasks, start_date, owner_id, time_zone)
         SELECT x.object_rel, $2, x.id, x.label, x.skip_weekends, x.tasks, $3::date, $4, current_setting('crm.time_zone')
           FROM crm.action_plan_template x WHERE x.id::text = $1 RETURNING id::text",
    )
    .bind(&body.template_id)
    .bind(&id)
    .bind(&start)
    .bind(&user.id)
    .fetch_one(&mut *tx)
    .await?;
    let mut run = Run::new(&user).in_time_zone(&zone);
    advance(&mut tx, &mut run, &plan, Failure::Refuse).await.map_err(|mut e| {
        // Задачу создаёт система, и отказ мог бы назвать значение, которого пользователь не видит. Поле ошибки — задачи,
        // а не формы, где выбирают шаблон. Преходящий отказ значений не называет, а совет у него свой.
        let open = user.is_admin || is_passing(&e) || (!e.errors.is_empty() && e.errors.iter().all(|e| e.authored));
        let text = if open { e.said() } else { crate::language::message(&e.public_text(NOT_CREATED)) };
        // Ошибки по отдельности ответ не несёт, поэтому на язык пользователя текст переводится уже здесь.
        e.message = crate::language::around(|text| format!("the plan \"{}\" was not started: {text}", template.label()), &text);
        e.authored = true;
        e.errors.clear();
        e.without_fields()
    })?;
    let mut plans = plans(&mut tx, &access, &user, true, &id, Some(&plan)).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(plans[0].take())))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StopBody {
    #[serde(default)]
    delete_open_tasks: bool,
}

/// План, который пользователь вправе вести: начал его, меняет запись или администратор. Ответ — объект и Id записи.
async fn managed(conn: &mut PgConnection, access: &Access, user: &CurrentUser, plan: &str) -> Result<(ObjectMeta, String, bool), ApiError> {
    let missing = || ApiError::not_found(format!("action plan \"{plan}\" not found"));
    let found: Option<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT c.relname::text, p.record_id::text, p.owner_id::text
           FROM crm.action_plan p JOIN pg_class c ON c.oid = p.object_rel WHERE p.id::text = $1",
    )
    .bind(plan)
    .fetch_optional(&mut *conn)
    .await?;
    let (object, record, owner) = found.ok_or_else(missing)?;
    let obj = load_object(conn, &object).await?;
    if !access.can(&obj.name, Action::Read) || !access.can(TASK, Action::Read) {
        return Err(missing());
    }
    let editable = editable(conn, access, &obj, &record).await.map_err(|e| if e.status == StatusCode::NOT_FOUND { missing() } else { e })?;
    if !editable && !user.is_admin && owner.as_deref() != Some(&user.id) {
        return Err(ApiError::forbidden("only the person who started the plan or someone who can edit the record can do this"));
    }
    Ok((obj, record, editable))
}

fn finished() -> ApiError {
    ApiError::conflict("plan_finished", "this plan is no longer running: reload the page")
}

/// `POST /api/action-plans/{id}/stop`. С `delete_open_tasks` удаляются только те задачи, которые пользователь мог бы удалить сам.
pub async fn stop(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(plan): Path<String>,
    ApiJson(body): ApiJson<StopBody>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let (_, record, editable) = managed(&mut tx, &access, &user, &plan).await?;
    // Задачи — раньше плана, как у сохранения задачи.
    let open: Vec<String> = if body.delete_open_tasks && access.can(TASK, Action::Delete) {
        let sql = format!(
            "SELECT t.id::text FROM crm.task t
              WHERE t.id IN (SELECT s.record_id FROM crm.action_plan_step s WHERE s.plan_id::text = $1 AND s.state = 'open')
                AND NOT t.is_deleted AND NOT t.is_closed AND {} AND {} ORDER BY t.id FOR UPDATE",
            access.row_condition(TASK, Action::Read),
            access.row_condition(TASK, Action::Delete)
        );
        sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(&plan).fetch_all(&mut *tx).await?
    } else {
        Vec::new()
    };
    let stopped = sqlx::query(
        "UPDATE crm.action_plan SET status = 'stopped', finished_date = now(), next_check = NULL WHERE id::text = $1 AND status = 'active'",
    )
    .bind(&plan)
    .execute(&mut *tx)
    .await?;
    if stopped.rows_affected() == 0 {
        return Err(finished());
    }
    if !open.is_empty() {
        let mut run = Run::new(&user).in_time_zone(&zone);
        let tasks = load_object(&mut tx, TASK).await?;
        let results = batch::delete(&mut tx, &mut run, &tasks, &Options::all_or_none(&access), open).await?;
        if let Some(error) = results.into_iter().find_map(Result::err) {
            return Err(access.without_hidden_fields(TASK, error).without_fields());
        }
    }
    let mut plans = plans(&mut tx, &access, &user, editable, &record, Some(&plan)).await?;
    tx.commit().await?;
    Ok(Json(plans[0].take()))
}

/// `POST /api/action-plans/{id}/retry` — ещё раз создать то, что не удалось. Права — как у начала плана: задачи создаёт система.
pub async fn retry(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(plan): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let (_, record, editable) = managed(&mut tx, &access, &user, &plan).await?;
    access.require(TASK, Action::Create)?;
    if !editable {
        return Err(ApiError::forbidden("you cannot change this record"));
    }
    let active: Option<String> =
        sqlx::query_scalar("SELECT id::text FROM crm.action_plan WHERE id::text = $1 AND status = 'active' FOR NO KEY UPDATE")
            .bind(&plan)
            .fetch_optional(&mut *tx)
            .await?;
    if active.is_none() {
        return Err(finished());
    }
    // Серия уже ушла дальше: на прошедший срок ни саму задачу, ни зависимые от неё не создают, а план без них не должен
    // застрять.
    sqlx::query(
        "WITH missed AS (
         UPDATE crm.action_plan_step s SET state = 'skipped', done_on = crm.plan_today(p), error = NULL, detail = NULL
           FROM crm.action_plan p JOIN crm.plan_tasks(p.tasks) t ON t.series = t.id
          WHERE p.id::text = $1 AND s.plan_id = p.id AND s.task = t.id AND s.state = 'failed'
            AND EXISTS (SELECT 1 FROM crm.action_plan_step l WHERE l.plan_id = p.id AND l.task = s.task AND l.number > s.number)
        RETURNING s.plan_id, s.task, s.number, s.occurs_on, s.due_date, s.done_on, p.tasks)
         INSERT INTO crm.action_plan_step (plan_id, task, number, occurs_on, due_date, state, done_on)
         SELECT m.plan_id, t.id, m.number, m.occurs_on, m.due_date, 'skipped', m.done_on
           FROM missed m JOIN crm.plan_tasks(m.tasks) t ON t.series = m.task AND t.id <> m.task",
    )
    .bind(&plan)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM crm.action_plan_step WHERE plan_id::text = $1 AND state = 'failed'").bind(&plan).execute(&mut *tx).await?;
    advance(&mut tx, &mut Run::new(&user).in_time_zone(&zone), &plan, Failure::Remember).await?;
    let mut plans = plans(&mut tx, &access, &user, editable, &record, Some(&plan)).await?;
    tx.commit().await?;
    Ok(Json(plans[0].take()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_panic_in_background_work_is_its_error() {
        assert_eq!(guarded(async { Ok(5) }).await.unwrap(), 5);
        let panicked = guarded(async { if TICK > std::time::Duration::ZERO { panic!("boom") } else { Ok(()) } }).await.unwrap_err();
        assert_eq!(panicked.code, "internal_error");
        let refused = guarded(async { Err::<(), _>(ApiError::conflict("conflict", "busy")) }).await.unwrap_err();
        assert_eq!(refused.code, "conflict");
    }
}
