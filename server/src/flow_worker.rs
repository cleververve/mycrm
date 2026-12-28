//! Отправка событий записей и нажатых кнопок во Flowman (MC-64, `docs/flows.md`, «Доставка»). Очередь — таблица `crm.flow_delivery`: работник
//! собирает из доставок одной транзакции вызов, берёт его в аренду, вызывает флоу без соединения с базой и записывает исход. Повторы
//! и сроки ведёт база, поэтому остановка сервера посреди отправки ничего не теряет.

use std::collections::HashMap;
use std::ops::Range;
use std::pin::pin;
use std::time::Duration;

use flowman_server::{Cause, Refused};
use serde_json::Value;
use sqlx::postgres::PgPoolOptions;
use sqlx::{Acquire, AssertSqlSafe, PgConnection, PgPool, Postgres, Transaction};
use tokio::task::{Id, JoinSet};
use tokio::time::{Instant, MissedTickBehavior};

use crate::access::Access;
use crate::action_plans::{listen, woken};
use crate::auth::CurrentUser;
use crate::error::ApiError;
use crate::filter::Moment;
use crate::flow_condition;
use crate::flowman::Flowman;
use crate::meta::load_object;

/// Сюда пишут триггер `_a_flow_event` и нажатие кнопки.
pub(crate) const CHANNEL: &str = "crm_flows";
const SLOTS: usize = 8;
const TICK: Duration = Duration::from_secs(15);
const CLEANING: Duration = Duration::from_secs(3600);
const AFTER_FAILURE: Duration = Duration::from_secs(5);
const BLOCKED: Duration = Duration::from_secs(1);
/// Сколько раз по [`MAX_RECORDS`] записей проверяют условия за один заход: всё это время стоят другие работники.
const CHECKS: usize = 10;
/// Сколько раз порцию, в которой условие падает, делят пополам: хватает, чтобы найти две негодные записи из двухсот.
const HALVINGS: usize = 16;
/// Записей в одном вызове.
const MAX_RECORDS: i64 = 200;
/// Байт в записях одного вызова; запись больше этого идёт одна.
const MAX_BYTES: i64 = 4 << 20;
/// Сколько вызов ждёт работника, который его взял и пропал. У начатой отправки аренду продлевают трижды за это время.
pub const LEASE: Duration = Duration::from_secs(30);
/// Сколько остановка сервера ждёт начатых отправок.
pub const GRACE: Duration = Duration::from_secs(5);
/// Срок вышел раньше, чем кто-нибудь ответил.
pub(crate) const OUT_OF_TIME: &str = "Flowman could not be reached in time";
pub(crate) const NOT_CHECKED: &str = "the condition of the flow cannot be checked: correct it and retry";
/// Флоу этой подписки были у прежнего, отдельного Flowman; его здесь нет.
pub(crate) const NOT_CHOSEN: &str = "no flow is chosen: choose one and retry";
/// Пишет `crm.tg_flow_event`.
pub(crate) const TOO_LONG_CHAIN: &str = "not started: flows started each other ten times in a row";
/// Сколько ждут начала запуска. Номер вызова не даст второму начаться, если он опоздал.
const LONGEST_CALL: Duration = Duration::from_secs(60);
/// Сколько подписка ждёт, когда Flowman занят: памятью или остановкой.
const BUSY: Duration = Duration::from_secs(5);

/// Вызов в аренде: доставки одной транзакции, подписки, события и пользователя.
struct Taken {
    /// Номер вызова, он же ключ повтора.
    id: String,
    /// Номер попытки, он же признак аренды: исход прежней запишется, только пока номер тот же.
    attempts: i32,
    /// Срок вышел, пока сервер не работал.
    is_late: bool,
    /// С этой попытки пошли трое суток серии.
    starts_series: bool,
    /// `None` — не выбран.
    flow: Option<i64>,
    /// Кто и с какими флоу к вызову привёл.
    cause: Cause,
    /// JSON текстом базы: через `serde_json::Value` длинные числа потеряли бы точность.
    body: String,
}

/// Первая готовая доставка очереди: с ней уйдут остальные из её транзакции.
#[derive(sqlx::FromRow)]
struct Lead {
    /// Номер вызова: у ещё не отправленной — новый.
    call: String,
    is_repeat: bool,
    starts_series: bool,
    subscription: String,
    xid: String,
    event: String,
    user_id: String,
    created_date: String,
    number: i64,
    /// Какие флоу привели к правке; у доставок одного вызова — одни и те же.
    flow_chain: Vec<i64>,
    /// Условие подписки ещё не проверено.
    is_unchecked: bool,
}

/// Вызовы в пути: номер вызова и номер попытки.
type Held = HashMap<Id, (String, i32)>;

enum Outcome {
    /// Начат запуск; `None` — начат ещё прежней попыткой.
    Done(Option<i64>),
    /// Flowman занят: ждёт вся подписка.
    Busy(String),
    Again(String),
    Failed(Option<String>),
}

/// Отправляет доставки, пока не велят остановиться; первый раз — сразу после запуска. `lease` — обычно [`LEASE`].
pub async fn keep_going(db: PgPool, flowman: Flowman, lease: Duration, stop: impl Future<Output = ()>) {
    tokio::select! {
        () = send_all(&db, flowman, lease, stop) => {}
        // Рядом, а не по очереди: долгая уборка не задержит ни отправку, ни аренды.
        () = keep_clean(&db) => {}
    }
}

async fn keep_clean(db: &PgPool) {
    loop {
        let wait = match clean(db).await {
            Ok(()) => CLEANING,
            Err(error) => {
                tracing::error!("flows, old deliveries: {error}");
                TICK
            }
        };
        tokio::time::sleep(wait).await;
    }
}

async fn send_all(db: &PgPool, flowman: Flowman, lease: Duration, stop: impl Future<Output = ()>) {
    // Слушает своим соединением: соединения пула — запросам.
    let own = PgPoolOptions::new().max_connections(1).max_lifetime(None).idle_timeout(None).connect_lazy_with((*db.connect_options()).clone());
    let mut listener = None;
    let mut sending = JoinSet::new();
    let mut held: Held = HashMap::new();
    let mut renewal = tokio::time::interval_at(Instant::now() + lease / 3, lease / 3);
    renewal.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut stop = pin!(stop);
    loop {
        if listener.is_none() {
            listener = listen(&own, &[CHANNEL]).await.inspect_err(|error| tracing::error!("flows: {error}")).ok();
        }
        let took = tokio::select! {
            biased;
            // Остановка застала `take`: без фиксации доставки остаются в очереди, какими были.
            () = &mut stop => break,
            took = take(db, SLOTS - sending.len(), lease) => took,
        };
        let taken = match took {
            Ok((tx, taken, wait)) => tx.commit().await.map(|()| (taken, wait)),
            Err(error) => Err(error),
        };
        let wait = match taken {
            Ok((taken, wait)) => {
                for call in taken {
                    let hold = (call.id.clone(), call.attempts);
                    held.insert(sending.spawn(deliver(db.clone(), flowman.clone(), call)).id(), hold);
                }
                wait
            }
            Err(error) => {
                tracing::error!("flows: {error}");
                AFTER_FAILURE
            }
        };
        tokio::select! {
            biased;
            () = &mut stop => break,
            _ = renewal.tick(), if !held.is_empty() => if let Err(error) = renew(db, &held, lease).await {
                // Не продлили — вызов уйдёт ещё раз с тем же ключом.
                tracing::warn!("flows, leases: {error}");
            },
            Some(ended) = sending.join_next_with_id() => forget(&mut held, ended),
            () = woken("flows", &mut listener) => {}
            () = tokio::time::sleep(wait) => {}
        }
    }

    // Начатое успеет дойти, остальное возвращается в очередь: иначе следующий сервер ждал бы конца аренды.
    let _ = tokio::time::timeout(GRACE, async {
        while let Some(ended) = sending.join_next_with_id().await {
            forget(&mut held, ended);
        }
    })
    .await;
    sending.shutdown().await;
    if !held.is_empty()
        && let Err(error) = release(db, &held).await
    {
        tracing::error!("flows, on stopping: {error}");
    }
}

fn forget(held: &mut Held, ended: Result<(Id, ()), tokio::task::JoinError>) {
    let id = match ended {
        Ok((id, ())) => id,
        Err(error) => {
            // Аренда кончится сама, и вызов уйдёт снова.
            tracing::error!("a call of a flow was cut short: {error}");
            error.id()
        }
    };
    held.remove(&id);
}

fn columns(held: &Held) -> (Vec<&str>, Vec<i32>) {
    held.values().map(|(id, attempts)| (id.as_str(), *attempts)).unzip()
}

/// Начатые отправки ещё идут. Строку, занятую другой транзакцией, не ждут: за ней встали бы и остальные.
async fn renew(db: &PgPool, held: &Held, lease: Duration) -> Result<(), sqlx::Error> {
    let (ids, attempts) = columns(held);
    sqlx::query(
        "UPDATE crm.flow_delivery SET leased_until = now() + make_interval(secs => $3)
          WHERE id IN (SELECT d.id FROM crm.flow_delivery d JOIN unnest($1::text[], $2::int4[]) h (id, attempts) ON d.call_id = h.id::uuid
                        WHERE d.status = 'sending' AND d.attempts = h.attempts FOR UPDATE OF d SKIP LOCKED)",
    )
    .bind(ids)
    .bind(attempts)
    .bind(lease.as_secs_f64())
    .execute(db)
    .await?;
    Ok(())
}

async fn release(db: &PgPool, held: &Held) -> Result<(), sqlx::Error> {
    let (ids, attempts) = columns(held);
    sqlx::query(
        "UPDATE crm.flow_delivery d SET status = 'pending', leased_until = NULL
           FROM unnest($1::text[], $2::int4[]) h (id, attempts)
          WHERE d.call_id = h.id::uuid AND d.attempts = h.attempts AND d.status = 'sending'",
    )
    .bind(ids)
    .bind(attempts)
    .execute(db)
    .await?;
    Ok(())
}

async fn clean(db: &PgPool) -> Result<(), sqlx::Error> {
    sqlx::query("DELETE FROM crm.flow_delivery WHERE status = 'skipped' OR finished_date < now() - interval '30 days'").execute(db).await?;
    Ok(())
}

/// У записи впереди нет ни более раннего события, ни того, что отправляется сейчас: повтор прежнего (Retry) бывает и позже
/// следующего. `delivery` — имя строки, о которой речь.
fn in_turn(delivery: &str) -> String {
    format!(
        "NOT EXISTS (SELECT 1 FROM crm.flow_delivery o
                      WHERE o.record_id = {delivery}.record_id AND o.subscription_id = {delivery}.subscription_id AND o.id <> {delivery}.id
                        AND o.status IN ('pending', 'sending') AND (o.status = 'sending' OR o.number < {delivery}.number))"
    )
}

/// Берёт в аренду до `free` вызовов: они взяты, когда транзакция зафиксирована. Последним — через сколько подойдёт следующий
/// срок: доставки, паузы или аренды.
async fn take(db: &PgPool, free: usize, lease: Duration) -> Result<(Transaction<'static, Postgres>, Vec<Taken>, Duration), sqlx::Error> {
    let mut tx = db.begin().await?;
    // Статистику собрали, пока очередь была почти пуста, — и план читал бы её всю ради каждой из тысяч доставок одной заливки. Своя
    // причина та же у триггера, который их пишет (миграция 0095).
    sqlx::query("SET LOCAL enable_seqscan = off").execute(&mut *tx).await?;
    // Работники берут по очереди: вдвоём они разделили бы одну транзакцию на два вызова.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('crm.flow_delivery', 0))").execute(&mut *tx).await?;
    // Аренда вызова кончилась, когда не продлена ни у одной его доставки: занятую строку продление обходит.
    sqlx::query(
        "UPDATE crm.flow_delivery SET status = 'pending', leased_until = NULL
          WHERE id IN (SELECT d.id FROM crm.flow_delivery d
                        WHERE d.status = 'sending' AND d.leased_until <= now()
                          AND NOT EXISTS (SELECT 1 FROM crm.flow_delivery o WHERE o.call_id = d.call_id AND o.leased_until > now())
                          FOR UPDATE SKIP LOCKED)",
    )
    .execute(&mut *tx)
    .await?;
    let mut taken = Vec::new();
    let mut set_aside: Vec<String> = Vec::new();
    let mut checks = CHECKS;
    while taken.len() < free {
        let Some(lead) = next(&mut tx, &set_aside).await? else { break };
        if lead.is_unchecked {
            if checks == 0 {
                // Остальное — следующим заходом: этот и так долго держит очередь.
                return Ok((tx, taken, Duration::ZERO));
            }
            sift(&mut tx, &lead, &mut checks).await?;
            continue;
        }
        if !gather(&mut tx, &lead).await? {
            set_aside.push(lead.call);
            continue;
        }
        taken.push(lease_call(&mut tx, lead, lease).await?);
    }
    let soonest: Option<f64> = sqlx::query_scalar(
        "SELECT extract(epoch FROM min(at) - now())::float8
           FROM (SELECT greatest(d.next_try_at, s.paused_until) AS at
                   FROM crm.flow_subscription s
                  CROSS JOIN LATERAL (SELECT next_try_at FROM crm.flow_delivery
                                       WHERE subscription_id = s.id AND status = 'pending'
                                         AND next_try_at > CASE WHEN s.paused_until > now() THEN '-infinity' ELSE now() END
                                       ORDER BY next_try_at LIMIT 1) d
                 UNION ALL
                 -- Чужая аренда: работник, который её взял, мог и пропасть.
                 SELECT min(leased_until) FROM crm.flow_delivery WHERE status = 'sending') x",
    )
    .fetch_one(&mut *tx)
    .await?;
    // Срок вышел, а доставка осталась — её держит чужая транзакция: без передышки цикл крутился бы до её конца.
    let wait = soonest.map_or(TICK, |seconds| if seconds > 0.0 { TICK.min(Duration::from_secs_f64(seconds)) } else { BLOCKED });
    Ok((tx, taken, wait))
}

/// Первая доставка следующего вызова. Меньше занятые подписки — первыми: зависший флоу с длинной очередью не займёт все места.
/// `set_aside` — вызовы, которые сейчас не взять.
async fn next(conn: &mut PgConnection, set_aside: &[String]) -> Result<Option<Lead>, sqlx::Error> {
    // Повтор вызова начинает первая из его доставок, и только когда свободны все: шлют тот же состав.
    let sql = format!(
        "SELECT coalesce(w.call_id, gen_random_uuid())::text AS call, w.call_id IS NOT NULL AS is_repeat, w.series_from IS NULL AS starts_series,
                s.id::text AS subscription, w.xid::text, w.event, w.user_id::text, w.created_date::text, w.number, w.flow_chain, w.unchecked IS NOT NULL AS is_unchecked
           FROM crm.flow_subscription s
          CROSS JOIN LATERAL (SELECT count(DISTINCT o.call_id) AS n FROM crm.flow_delivery o WHERE o.subscription_id = s.id AND o.status = 'sending') busy
          -- Предел — постоянный: по нему очередь из тысяч доставок читается с начала, а не вся. OFFSET 0 — чтобы и повторяемый
          -- вызов проверялся по своим строкам, а не по всей таблице разом.
          CROSS JOIN LATERAL (
                 SELECT d.* FROM crm.flow_delivery d
                  WHERE d.subscription_id = s.id AND d.status = 'pending' AND d.next_try_at <= now()
                    AND CASE WHEN d.call_id IS NULL THEN {}
                             ELSE d.call_id <> ALL ($1::text[]::uuid[])
                              AND NOT EXISTS (SELECT 1 FROM crm.flow_delivery m
                                               WHERE m.call_id = d.call_id AND (m.status = 'sending' OR m.status = 'pending' AND m.number < d.number))
                              AND NOT EXISTS (SELECT 1 FROM crm.flow_delivery m WHERE m.call_id = d.call_id AND m.status = 'pending' AND NOT ({}) OFFSET 0) END
                  ORDER BY d.next_try_at, d.number
                  LIMIT 1
                    FOR UPDATE SKIP LOCKED) w
          WHERE busy.n < 2 AND (s.paused_until IS NULL OR s.paused_until <= now())
          ORDER BY busy.n, w.next_try_at
          LIMIT 1",
        in_turn("d"),
        in_turn("m")
    );
    sqlx::query_as(AssertSqlSafe(sql)).bind(set_aside).fetch_optional(conn).await
}

/// Проверяет условие подписки у доставок этой транзакции по порядку, пока не наберётся на вызов: неподходящие удаляет, у
/// подошедших стирает запись. `checks` — сколько проверок ещё можно.
async fn sift(conn: &mut PgConnection, lead: &Lead, checks: &mut usize) -> Result<(), sqlx::Error> {
    let (condition, object): (Option<Value>, String) = sqlx::query_as(
        "SELECT s.condition, c.relname::text FROM crm.flow_subscription s JOIN pg_class c ON c.oid = s.object_rel WHERE s.id = $1::uuid",
    )
    .bind(&lead.subscription)
    .fetch_one(&mut *conn)
    .await?;
    let mut matched = 0;
    while *checks > 0 && matched < MAX_RECORDS as usize {
        *checks -= 1;
        let (ids, records, old, zone): (Vec<String>, Vec<String>, Vec<String>, Option<String>) = sqlx::query_as(AssertSqlSafe(format!(
            "WITH found AS MATERIALIZED (
                SELECT d.id, d.number, d.unchecked FROM crm.flow_delivery d
                 WHERE d.subscription_id = $1::uuid AND d.xid = $2::text::xid8 AND d.event = $3 AND d.user_id = $4 AND d.created_date = $5::timestamptz
                   AND d.flow_chain = $7 AND d.number >= $6 AND d.status = 'pending' AND d.call_id IS NULL AND d.unchecked IS NOT NULL
                 ORDER BY d.number LIMIT {MAX_RECORDS} FOR UPDATE SKIP LOCKED),
             measured AS (SELECT *, row_number() OVER w AS place, sum(octet_length(unchecked::text)) OVER w AS size FROM found WINDOW w AS (ORDER BY number))
             SELECT coalesce(array_agg(id::text ORDER BY number), '{{}}'), coalesce(array_agg((unchecked -> 'record')::text ORDER BY number), '{{}}'),
                    coalesce(array_agg(CASE WHEN $3 = 'changed' THEN coalesce((unchecked -> 'old')::text, 'null') ELSE 'null' END ORDER BY number), '{{}}'), min(unchecked ->> 'zone')
               FROM measured WHERE place = 1 OR size <= {MAX_BYTES}"
        )))
        .bind(&lead.subscription)
        .bind(&lead.xid)
        .bind(&lead.event)
        .bind(&lead.user_id)
        .bind(&lead.created_date)
        .bind(lead.number)
        .bind(&lead.flow_chain)
        .fetch_one(&mut *conn)
        .await?;
        if ids.is_empty() {
            break;
        }
        // Подошла ли запись; `None` — не узнать.
        let mut verdicts: Vec<Option<bool>> = vec![Some(true); ids.len()];
        // Условие тем временем убрали — подходят все.
        if let Some(condition) = &condition {
            let check = async |conn: &mut PgConnection, rows: Range<usize>| {
                check(conn, lead, &object, condition, zone.as_deref(), &records[rows.clone()], &old[rows]).await
            };
            let mut unsure: Vec<_> = std::iter::once(0..ids.len()).collect();
            let mut splits = 0;
            while let Some(rows) = unsure.pop() {
                match check(conn, rows.clone()).await? {
                    Ok(matching) => verdicts[rows].iter_mut().zip(matching).for_each(|(verdict, matches)| *verdict = Some(matches)),
                    // Дело в значениях какой-то из записей: прочие из-за неё не пропадут. Ищем её делением пополам, а
                    // когда негодных много (поле сменило тип) — уже по одной: пополам вышло бы вдвое дольше.
                    Err(error) if error.code == "invalid_value" && rows.len() > 1 => {
                        // Долго: другим работникам — очередь после этого.
                        *checks = 0;
                        splits += 1;
                        let size = if splits <= HALVINGS { rows.len().div_ceil(2) } else { 1 };
                        let end = rows.end;
                        unsure.extend(rows.step_by(size).map(|start| start..end.min(start + size)));
                    }
                    Err(_) => verdicts[rows].fill(None),
                }
            }
        }
        let with = |verdict: Option<bool>| ids.iter().zip(&verdicts).filter(|(_, found)| **found == verdict).map(|(id, _)| id.as_str()).collect::<Vec<_>>();
        let (yes, no, unknown) = (with(Some(true)), with(Some(false)), with(None));
        if !unknown.is_empty() {
            // Условие поправят, и Retry проверит снова — пока есть запись.
            sqlx::query(
                "UPDATE crm.flow_delivery
                    SET status = 'failed', error = $2, finished_date = now(), payload = CASE WHEN record_gone THEN '{}' ELSE payload END,
                        payload_before = CASE WHEN NOT record_gone THEN payload_before END, unchecked = CASE WHEN NOT record_gone THEN unchecked END
                  WHERE id = ANY ($1::text[]::uuid[])",
            )
            .bind(unknown)
            .bind(NOT_CHECKED)
            .execute(&mut *conn)
            .await?;
        }
        matched += yes.len();
        sqlx::query("DELETE FROM crm.flow_delivery WHERE id = ANY ($1::text[]::uuid[])").bind(no).execute(&mut *conn).await?;
        sqlx::query("UPDATE crm.flow_delivery SET unchecked = NULL WHERE id = ANY ($1::text[]::uuid[])").bind(yes).execute(&mut *conn).await?;
    }
    Ok(())
}

/// Каким записям подходит условие, или почему его не проверить. `records` и `old` — записи и их прежние значения в JSON.
async fn check(
    conn: &mut PgConnection,
    lead: &Lead,
    object: &str,
    condition: &Value,
    zone: Option<&str>,
    records: &[String],
    old: &[String],
) -> Result<Result<Vec<bool>, ApiError>, sqlx::Error> {
    let moment = match lead.event.as_str() {
        "deleted" => Moment::Delete,
        "restored" => Moment::Restore,
        _ => Moment::Save,
    };
    let zone = zone.filter(|zone| !zone.is_empty()).unwrap_or("UTC");
    let list = |rows: &[String]| format!("[{}]", rows.join(","));
    let mut savepoint = conn.begin().await?;
    let checked = async {
        // «Я» и «сегодня» в условиях — того, кто менял запись.
        sqlx::query("SELECT set_config('crm.user_id', $1, true), set_config('crm.time_zone', $2, true)")
            .bind(&lead.user_id)
            .bind(zone)
            .execute(&mut *savepoint)
            .await?;
        let obj = load_object(&mut savepoint, object).await?;
        let access = Access::load(&mut savepoint, &CurrentUser { id: lead.user_id.clone(), is_admin: true }).await?;
        flow_condition::matching(&mut savepoint, &access, &obj, condition, moment, zone, list(records), list(old)).await
    };
    let checked: Result<Vec<bool>, ApiError> = checked.await;
    match checked {
        Ok(matching) => {
            savepoint.commit().await?;
            Ok(Ok(matching))
        }
        Err(error) => {
            tracing::warn!("flow {}: its condition cannot be checked ({})", lead.subscription, error.code);
            savepoint.rollback().await?;
            Ok(Err(error))
        }
    }
}

/// Запись вызова: то, что уйдёт в `records`, без номера.
const RECORD: &str = "jsonb_build_object('record_id', d.record_id, 'changed', CASE WHEN d.event = 'changed' THEN d.changed ELSE '{}' END,
                                         'record', d.payload, 'old', CASE WHEN d.event = 'changed' THEN d.payload_before END)";

/// Собирает доставки вызова под его номером. `false` — часть повторяемого вызова занята другой транзакцией.
async fn gather(conn: &mut PgConnection, lead: &Lead) -> Result<bool, sqlx::Error> {
    if lead.is_repeat {
        return sqlx::query_scalar(
            "SELECT count(*) = (SELECT count(*) FROM crm.flow_delivery WHERE call_id = $1::uuid AND status = 'pending')
               FROM (SELECT 1 FROM crm.flow_delivery WHERE call_id = $1::uuid AND status = 'pending' FOR UPDATE SKIP LOCKED) x",
        )
        .bind(&lead.call)
        .fetch_one(conn)
        .await;
    }
    // Запись, у которой впереди другое недоставленное событие, уйдёт потом своим вызовом.
    let sql = format!(
        "WITH ready AS MATERIALIZED (
            SELECT d.id, d.number, octet_length({RECORD}::text) AS size
              FROM crm.flow_delivery d
             WHERE d.subscription_id = $2::uuid AND d.xid = $3::text::xid8 AND d.event = $4 AND d.user_id = $5 AND d.created_date = $6::timestamptz
               AND d.flow_chain = $8 AND d.number >= $7 AND d.status = 'pending' AND d.call_id IS NULL AND d.unchecked IS NULL AND d.next_try_at <= now() AND {}
             ORDER BY d.number
             LIMIT {MAX_RECORDS}
               FOR UPDATE SKIP LOCKED)
         UPDATE crm.flow_delivery d SET call_id = $1::uuid
           FROM (SELECT id, row_number() OVER w AS place, sum(size) OVER w AS size FROM ready WINDOW w AS (ORDER BY number)) r
          WHERE d.id = r.id AND (r.place = 1 OR r.size <= {MAX_BYTES})",
        in_turn("d")
    );
    let gathered = sqlx::query(AssertSqlSafe(sql))
        .bind(&lead.call)
        .bind(&lead.subscription)
        .bind(&lead.xid)
        .bind(&lead.event)
        .bind(&lead.user_id)
        .bind(&lead.created_date)
        .bind(lead.number)
        .bind(&lead.flow_chain)
        .execute(conn)
        .await?;
    Ok(gathered.rows_affected() > 0)
}

/// Отдаёт собранный вызов в аренду.
async fn lease_call(conn: &mut PgConnection, lead: Lead, lease: Duration) -> Result<Taken, sqlx::Error> {
    sqlx::query(
        "UPDATE crm.flow_delivery
            -- Не now(): до аренды эта транзакция могла долго ждать очереди и проверять условия.
            SET status = 'sending', attempts = attempts + 1, leased_until = clock_timestamp() + make_interval(secs => $2),
                first_try_at = coalesce(first_try_at, now()), series_from = coalesce(series_from, now())
          WHERE call_id = $1::uuid AND status = 'pending'",
    )
    .bind(&lead.call)
    .bind(lease.as_secs_f64())
    .execute(&mut *conn)
    .await?;
    let (attempts, is_late, flow, body): (i32, bool, Option<i64>, String) = sqlx::query_as(AssertSqlSafe(format!(
        "SELECT c.attempts, c.is_late, s.flow_id,
                jsonb_build_object('id', $1::uuid, 'object', (SELECT relname FROM pg_class WHERE oid = s.object_rel), 'event', $3::text, 'moment', 'after',
                                   'user_id', $4::text, 'at', to_char($5::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'),
                                   'records', c.records)::text
           FROM crm.flow_subscription s
          CROSS JOIN (SELECT max(d.attempts) AS attempts, bool_or(d.give_up_at <= now()) AS is_late,
                        jsonb_agg({RECORD} || jsonb_build_object('index', d.place - 1) ORDER BY d.place) AS records
                   FROM (SELECT x.*, crm.flow_give_up_at(x) AS give_up_at, row_number() OVER (ORDER BY x.number) AS place FROM crm.flow_delivery x
                          WHERE x.call_id = $1::uuid AND x.status = 'sending') d) c
          WHERE s.id = $2::uuid"
    )))
    .bind(&lead.call)
    .bind(&lead.subscription)
    .bind(&lead.event)
    .bind(&lead.user_id)
    .bind(&lead.created_date)
    .fetch_one(conn)
    .await?;
    let cause = Cause { author: Some(lead.user_id), chain: lead.flow_chain };
    Ok(Taken { id: lead.call, attempts, is_late, starts_series: lead.starts_series, flow, cause, body })
}

async fn deliver(db: PgPool, flowman: Flowman, call: Taken) {
    let outcome = match call.flow {
        _ if call.is_late => Outcome::Failed(None),
        Some(flow) => begin(&flowman, &call, flow).await,
        None => Outcome::Failed(Some(NOT_CHOSEN.to_string())),
    };
    if let Err(error) = finish(&db, &call, outcome).await {
        tracing::error!("flow call {}: its result is not saved, it will be sent again: {error}", call.id);
    }
}

async fn begin(flowman: &Flowman, call: &Taken, flow: i64) -> Outcome {
    let Some(engine) = flowman.engine().await else {
        return Outcome::Again("flows do not work on this server".to_string());
    };
    let begun = tokio::time::timeout(LONGEST_CALL, engine.begin(flow, &call.id, call.body.clone().into_bytes(), call.cause.clone()));
    let refused = match begun.await {
        Ok(Ok(run)) => return Outcome::Done(run),
        Ok(Err(refused)) => refused,
        Err(_) => return Outcome::Again("the flow did not start in time".to_string()),
    };
    match refused {
        Refused::Busy => Outcome::Busy(refused.to_string()),
        Refused::Internal => Outcome::Again(refused.to_string()),
        _ => Outcome::Failed(Some(refused.to_string())),
    }
}

/// Записывает исход всем доставкам вызова, если аренда всё ещё эта.
async fn finish(db: &PgPool, call: &Taken, outcome: Outcome) -> Result<(), sqlx::Error> {
    let (status, error, run) = match outcome {
        Outcome::Done(run) => ("done", None, run),
        Outcome::Busy(error) => return pause(db, call, &error).await,
        Outcome::Again(error) => ("pending", Some(error), None),
        Outcome::Failed(error) => ("failed", error, None),
    };
    // Отправленные значения больше не нужны: повторяют только неудачную доставку, и ту — пока есть запись. О конце запуска
    // Flowman мог сообщить раньше, чем ответил здесь; назвал он другой запуск — тот, прежний, уже не в счёт.
    sqlx::query(
        "UPDATE crm.flow_delivery d
            SET status = n.status, leased_until = NULL, run_id = coalesce($5, d.run_id),
                run_status = CASE WHEN $5 IS NULL OR d.run_id = $5 THEN d.run_status END,
                run_error = CASE WHEN NOT d.record_gone AND ($5 IS NULL OR d.run_id = $5) THEN d.run_error END,
                run_ended_at = CASE WHEN $5 IS NULL OR d.run_id = $5 THEN d.run_ended_at END,
                error = CASE WHEN n.status <> 'done' THEN coalesce($4, d.error, $6) END,
                payload = CASE WHEN n.status = 'done' OR (n.status = 'failed' AND d.record_gone) THEN '{}' ELSE d.payload END,
                payload_before = CASE WHEN n.status = 'pending' OR (n.status = 'failed' AND NOT d.record_gone) THEN d.payload_before END,
                finished_date = CASE WHEN n.status <> 'pending' THEN now() END,
                next_try_at = now() + n.wait, pause = least(d.pause * 2, interval '1 hour')
           FROM (SELECT w.id, w.wait, CASE WHEN $3 = 'pending' AND now() + w.wait > w.give_up_at THEN 'failed' ELSE $3 END AS status
                   -- По записям: в том же порядке их берёт окончательное удаление.
                   FROM (SELECT o.id, crm.flow_give_up_at(o) AS give_up_at, o.pause AS wait
                           FROM crm.flow_delivery o WHERE o.call_id = $1::uuid ORDER BY o.record_id FOR NO KEY UPDATE) w) n
          WHERE d.id = n.id AND d.status = 'sending' AND d.attempts = $2",
    )
    .bind(&call.id)
    .bind(call.attempts)
    .bind(status)
    .bind(error)
    .bind(run)
    .bind(OUT_OF_TIME)
    .execute(db)
    .await?;
    Ok(())
}

/// Возвращает вызов в очередь, а подписку останавливает: Flowman занят весь, и следующая доставка получила бы тот же ответ.
/// Самому вызову это не в счёт — ни в паузу, ни в трое суток.
async fn pause(db: &PgPool, call: &Taken, error: &str) -> Result<(), sqlx::Error> {
    // Сначала пауза: иначе вызов тут же взяли бы снова. Флоу тем временем сменили — прежний новому не указ.
    sqlx::query(
        "UPDATE crm.flow_subscription s SET paused_until = greatest(s.paused_until, now() + make_interval(secs => $2))
          WHERE s.id = (SELECT subscription_id FROM crm.flow_delivery WHERE call_id = $1::uuid LIMIT 1) AND s.flow_id = $3",
    )
    .bind(&call.id)
    .bind(BUSY.as_secs_f64())
    .bind(call.flow)
    .execute(db)
    .await?;
    sqlx::query(
        "UPDATE crm.flow_delivery
            SET status = 'pending', leased_until = NULL, error = $3, series_from = CASE WHEN NOT $4 THEN series_from END
          WHERE id IN (SELECT id FROM crm.flow_delivery WHERE call_id = $1::uuid AND status = 'sending' AND attempts = $2
                        ORDER BY record_id FOR NO KEY UPDATE)",
    )
    .bind(&call.id)
    .bind(call.attempts)
    .bind(error)
    .bind(call.starts_series)
    .execute(db)
    .await?;
    Ok(())
}
