//! Отправка событий записей и нажатых кнопок во Flowman (MC-64, `docs/flows.md`, «Доставка»). Очередь — таблица `crm.flow_delivery`: работник
//! берёт доставку в аренду, вызывает флоу без соединения с базой и записывает исход. Повторы и сроки ведёт база, поэтому
//! остановка сервера посреди отправки ничего не теряет.

use std::collections::HashMap;
use std::path::Path;
use std::pin::pin;
use std::sync::Arc;
use std::time::Duration;

use flowman_client::{Called, Error, Note, Settings};
use rustls_pki_types::CertificateDer;
use rustls_pki_types::pem::PemObject;
use serde_json::value::RawValue;
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Postgres, Transaction};
use tokio::task::{Id, JoinSet};
use tokio::time::{Instant, MissedTickBehavior};

use crate::action_plans::{listen, woken};
use crate::flows::webhook;

/// Сюда пишут триггер `_a_flow_event` и нажатие кнопки.
pub(crate) const CHANNEL: &str = "crm_flows";
const SLOTS: usize = 8;
const TICK: Duration = Duration::from_secs(15);
const CLEANING: Duration = Duration::from_secs(3600);
const AFTER_FAILURE: Duration = Duration::from_secs(5);
const BLOCKED: Duration = Duration::from_secs(1);
/// Сколько доставка ждёт работника, который её взял и пропал. У начатой отправки аренду продлевают трижды за это время.
pub const LEASE: Duration = Duration::from_secs(30);
/// Сколько остановка сервера ждёт начатых отправок.
pub const GRACE: Duration = Duration::from_secs(5);
/// Webhook отвечает выходом флоу, а не сразу: такой запуск держит место и обрывается по времени.
pub(crate) const NOT_ACCEPTED: &str = "the flow answers with its output: set respond: accepted";
/// Срок вышел раньше, чем кто-нибудь ответил.
pub(crate) const OUT_OF_TIME: &str = "Flowman could not be reached in time";

/// Доставка в аренде. Без `Debug`: в ней адрес и секрет.
#[derive(sqlx::FromRow)]
struct Taken {
    id: String,
    /// Номер попытки, он же признак аренды: исход прежней запишется, только пока номер тот же.
    attempts: i32,
    /// Срок вышел, пока сервер не работал.
    is_late: bool,
    /// С этой попытки пошли трое суток серии.
    starts_series: bool,
    url: String,
    secret: String,
    /// JSON текстом базы: через `serde_json::Value` длинные числа потеряли бы точность.
    body: String,
}

enum Outcome {
    Done { run: Option<i64>, warning: Option<&'static str> },
    /// Flowman занят и просит подождать всю подписку.
    Busy { error: String, after: Duration },
    Again { error: String },
    Failed { error: Option<String> },
}

/// Свои корневые сертификаты из файла PEM.
pub fn roots(file: &Path) -> Result<Vec<Vec<u8>>, String> {
    let found = CertificateDer::pem_file_iter(file).and_then(Iterator::collect::<Result<Vec<_>, _>>);
    let found: Vec<Vec<u8>> = found.map_err(|error| error.to_string())?.iter().map(|root| root.to_vec()).collect();
    if found.is_empty() {
        return Err("there are no certificates in this file".to_string());
    }
    webhook("https://localhost/webhook/check", "check", settings(found.clone())).map_err(|error| error.to_string())?;
    Ok(found)
}

fn settings(extra_roots: Vec<Vec<u8>>) -> Settings {
    Settings { attempts: 1, timeout: Duration::from_secs(60), extra_roots, ..Settings::default() }
}

/// Отправляет доставки, пока не велят остановиться; первый раз — сразу после запуска. `lease` — обычно [`LEASE`].
pub async fn keep_going(db: PgPool, roots: Vec<Vec<u8>>, lease: Duration, stop: impl Future<Output = ()>) {
    tokio::select! {
        () = send_all(&db, roots, lease, stop) => {}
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

async fn send_all(db: &PgPool, roots: Vec<Vec<u8>>, lease: Duration, stop: impl Future<Output = ()>) {
    let roots = Arc::new(roots);
    // Слушает своим соединением: у пула их десять на всех.
    let own = PgPoolOptions::new().max_connections(1).max_lifetime(None).idle_timeout(None).connect_lazy_with((*db.connect_options()).clone());
    let mut listener = None;
    let mut sending = JoinSet::new();
    // Взятые доставки с номерами попыток.
    let mut held: HashMap<Id, (String, i32)> = HashMap::new();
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
                for delivery in taken {
                    let hold = (delivery.id.clone(), delivery.attempts);
                    held.insert(sending.spawn(deliver(db.clone(), Arc::clone(&roots), delivery)).id(), hold);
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
                // Не продлили — доставка уйдёт ещё раз с тем же ключом.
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

fn forget(held: &mut HashMap<Id, (String, i32)>, ended: Result<(Id, ()), tokio::task::JoinError>) {
    let id = match ended {
        Ok((id, ())) => id,
        Err(error) => {
            // Аренда кончится сама, и доставка уйдёт снова.
            tracing::error!("a flow delivery was cut short: {error}");
            error.id()
        }
    };
    held.remove(&id);
}

fn columns(held: &HashMap<Id, (String, i32)>) -> (Vec<&str>, Vec<i32>) {
    held.values().map(|(id, attempts)| (id.as_str(), *attempts)).unzip()
}

/// Начатые отправки ещё идут. Строку, занятую другой транзакцией, не ждут: за ней встали бы и остальные.
async fn renew(db: &PgPool, held: &HashMap<Id, (String, i32)>, lease: Duration) -> Result<(), sqlx::Error> {
    let (ids, attempts) = columns(held);
    sqlx::query(
        "UPDATE crm.flow_delivery SET leased_until = now() + make_interval(secs => $3)
          WHERE id IN (SELECT d.id FROM crm.flow_delivery d JOIN unnest($1::text[], $2::int4[]) h (id, attempts) ON d.id = h.id::uuid
                        WHERE d.status = 'sending' AND d.attempts = h.attempts FOR UPDATE OF d SKIP LOCKED)",
    )
    .bind(ids)
    .bind(attempts)
    .bind(lease.as_secs_f64())
    .execute(db)
    .await?;
    Ok(())
}

async fn release(db: &PgPool, held: &HashMap<Id, (String, i32)>) -> Result<(), sqlx::Error> {
    let (ids, attempts) = columns(held);
    sqlx::query(
        "UPDATE crm.flow_delivery d SET status = 'pending', leased_until = NULL
           FROM unnest($1::text[], $2::int4[]) h (id, attempts)
          WHERE d.id = h.id::uuid AND d.attempts = h.attempts AND d.status = 'sending'",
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

/// Берёт в аренду до `free` доставок: они взяты, когда транзакция зафиксирована. Последним — через сколько подойдёт следующий
/// срок: доставки, паузы или аренды.
async fn take(db: &PgPool, free: usize, lease: Duration) -> Result<(Transaction<'static, Postgres>, Vec<Taken>, Duration), sqlx::Error> {
    let mut tx = db.begin().await?;
    sqlx::query(
        "UPDATE crm.flow_delivery SET status = 'pending', leased_until = NULL
          WHERE id IN (SELECT id FROM crm.flow_delivery WHERE status = 'sending' AND leased_until <= now() FOR UPDATE SKIP LOCKED)",
    )
    .execute(&mut *tx)
    .await?;
    // Меньше занятые подписки — первыми: зависший флоу с длинной очередью не займёт все места. У записи впереди нет ни
    // более раннего события, ни того, что отправляется сейчас: повтор прежнего (Retry) бывает и позже следующего.
    let taken: Vec<Taken> = sqlx::query_as(
        "WITH picked AS MATERIALIZED (
            SELECT w.id, w.starts_series
              FROM crm.flow_subscription s
             CROSS JOIN LATERAL (SELECT count(*) AS n FROM crm.flow_delivery o WHERE o.subscription_id = s.id AND o.status = 'sending') busy
             -- Предел — постоянный: по нему очередь из тысяч доставок читается с начала, а не вся.
             CROSS JOIN LATERAL (
                    SELECT x.id, x.next_try_at, x.starts_series, row_number() OVER (ORDER BY x.next_try_at, x.number) AS place
                      FROM (SELECT d.id, d.next_try_at, d.number, d.series_from IS NULL AS starts_series
                              FROM crm.flow_delivery d
                             WHERE d.subscription_id = s.id AND d.status = 'pending' AND d.next_try_at <= now()
                               AND NOT EXISTS (SELECT 1 FROM crm.flow_delivery o
                                                WHERE o.record_id = d.record_id AND o.subscription_id = d.subscription_id AND o.id <> d.id
                                                  AND o.status IN ('pending', 'sending') AND (o.status = 'sending' OR o.number < d.number))
                             ORDER BY d.next_try_at, d.number
                             LIMIT 2
                               FOR UPDATE SKIP LOCKED) x) w
             WHERE busy.n + w.place <= 2 AND (s.paused_until IS NULL OR s.paused_until <= now())
             ORDER BY busy.n, w.next_try_at
             LIMIT $1)
         UPDATE crm.flow_delivery d
            SET status = 'sending', attempts = d.attempts + 1, leased_until = now() + make_interval(secs => $2),
                first_try_at = coalesce(d.first_try_at, now()), series_from = coalesce(d.series_from, now())
           FROM picked, crm.flow_subscription s
          WHERE d.id = picked.id AND s.id = d.subscription_id
         RETURNING d.id::text, d.attempts, crm.flow_give_up_at(d) <= now() AS is_late, picked.starts_series, s.url, s.secret,
                   jsonb_build_object(
                       'id', d.id, 'object', (SELECT relname FROM pg_class WHERE oid = d.object_rel), 'event', d.event,
                       'record_id', d.record_id, 'changed', CASE WHEN d.event = 'changed' THEN d.changed ELSE '{}' END,
                       'record', d.payload, 'user_id', d.user_id,
                       'at', to_char(d.created_date AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'))::text AS body",
    )
    .bind(free as i64)
    .bind(lease.as_secs_f64())
    .fetch_all(&mut *tx)
    .await?;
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

async fn deliver(db: PgPool, roots: Arc<Vec<Vec<u8>>>, delivery: Taken) {
    let outcome = if delivery.is_late { Outcome::Failed { error: None } } else { send(&delivery, &roots).await };
    if let Err(error) = finish(&db, &delivery, outcome).await {
        tracing::error!("flow delivery {}: its result is not saved, it will be sent again: {error}", delivery.id);
    }
}

async fn send(delivery: &Taken, roots: &[Vec<u8>]) -> Outcome {
    // `call`, а не `deliver`: ключ повтора в теле уже есть, а `deliver` пропускает тело через `serde_json::Value`.
    let called = async {
        let body = RawValue::from_string(delivery.body.clone()).map_err(|_| Error::Invalid("the body".to_string()))?;
        webhook(&delivery.url, &delivery.secret, settings(roots.to_vec()))?.call(&body).await
    };
    let called = called.await;
    // Запуск уже начат, и повторять нечего, но настройка не та.
    let warning = match &called {
        Ok(Called::Note(Note::Accepted { .. } | Note::Duplicate)) => None,
        _ => Some(NOT_ACCEPTED),
    };
    let error = match called {
        Ok(Called::Note(Note::Accepted { execution_id } | Note::Completed { execution_id, .. } | Note::Deleted { execution_id, .. })) => {
            return Outcome::Done { run: Some(execution_id), warning };
        }
        Ok(_) => return Outcome::Done { run: None, warning },
        Err(error) => error,
    };
    let text = shown(&error, delivery);
    match error {
        Error::Refused { status: 425 | 429, retry_after, .. } => Outcome::Busy { error: text, after: retry_after.unwrap_or_default() },
        // 500 — не здесь: чаще всего это упавший флоу, и ключ его запуска Flowman уже забыл — повтор начал бы флоу заново.
        // Удачный код без понятного тела — ответ оборвался, а запуск, скорее всего, начат: повтор это узнает.
        Error::NotSent(_) | Error::Uncertain { status: None | Some(200..=299 | 408 | 502..=504), .. } => Outcome::Again { error: text },
        _ => Outcome::Failed { error: Some(text) },
    }
}

/// Причина без адреса и секрета: ответивший мог их процитировать. Управляющие знаки убраны первыми — ими можно было бы
/// разорвать и секрет, а NUL база не примет.
fn shown(error: &Error, delivery: &Taken) -> String {
    let id = delivery.url.rsplit('/').next().unwrap_or_default();
    let text: String = error.to_string().chars().filter(|c| !c.is_control()).collect();
    [id, &delivery.secret].iter().filter(|hidden| !hidden.is_empty()).fold(text, |text, hidden| text.replace(*hidden, "…"))
}

/// Записывает исход, если аренда всё ещё эта.
async fn finish(db: &PgPool, delivery: &Taken, outcome: Outcome) -> Result<(), sqlx::Error> {
    let (status, error, run) = match outcome {
        Outcome::Done { run, warning } => ("done", warning.map(str::to_string), run),
        Outcome::Busy { error, after } => return pause(db, delivery, &error, after).await,
        Outcome::Again { error } => ("pending", Some(error), None),
        Outcome::Failed { error } => ("failed", error, None),
    };
    // Отправленные значения больше не нужны: повторяют только неудачную доставку, и ту — пока есть запись. О конце запуска
    // Flowman мог сообщить раньше, чем ответил здесь; назвал он другой запуск — тот, прежний, уже не в счёт.
    sqlx::query(
        "UPDATE crm.flow_delivery d
            SET status = n.status, leased_until = NULL, run_id = coalesce($5, d.run_id),
                run_status = CASE WHEN $5 IS NULL OR d.run_id = $5 THEN d.run_status END,
                run_error = CASE WHEN NOT d.record_gone AND ($5 IS NULL OR d.run_id = $5) THEN d.run_error END,
                run_ended_at = CASE WHEN $5 IS NULL OR d.run_id = $5 THEN d.run_ended_at END,
                error = CASE WHEN n.status = 'done' THEN $4 ELSE coalesce($4, d.error, $6) END,
                payload = CASE WHEN n.status = 'done' OR (n.status = 'failed' AND d.record_gone) THEN '{}' ELSE d.payload END,
                finished_date = CASE WHEN n.status <> 'pending' THEN now() END,
                next_try_at = now() + n.wait, pause = least(d.pause * 2, interval '1 hour')
           FROM (SELECT w.id, w.wait, CASE WHEN $3 = 'pending' AND now() + w.wait > w.give_up_at THEN 'failed' ELSE $3 END AS status
                   FROM (SELECT o.id, crm.flow_give_up_at(o) AS give_up_at, o.pause AS wait
                           FROM crm.flow_delivery o WHERE o.id = $1::uuid) w) n
          WHERE d.id = n.id AND d.status = 'sending' AND d.attempts = $2",
    )
    .bind(&delivery.id)
    .bind(delivery.attempts)
    .bind(status)
    .bind(error)
    .bind(run)
    .bind(OUT_OF_TIME)
    .execute(db)
    .await?;
    Ok(())
}

/// Возвращает доставку в очередь, а подписку останавливает: предел у Flowman — на адрес, и следующая получила бы тот же ответ.
/// Самой доставке это не в счёт — ни в паузу, ни в трое суток.
async fn pause(db: &PgPool, delivery: &Taken, error: &str, after: Duration) -> Result<(), sqlx::Error> {
    // Сначала пауза: иначе доставку тут же взяли бы снова. Не дольше часа, что бы ни велел чужой узел: потом спросят ещё раз.
    // Адрес тем временем сменили — прежний новому не указ.
    sqlx::query(
        "UPDATE crm.flow_subscription s SET paused_until = greatest(s.paused_until, now() + make_interval(secs => $2))
           FROM crm.flow_delivery d WHERE d.id = $1::uuid AND s.id = d.subscription_id AND s.url = $3",
    )
    .bind(&delivery.id)
    .bind(after.as_secs_f64().clamp(1.0, 3600.0))
    .bind(&delivery.url)
    .execute(db)
    .await?;
    sqlx::query(
        "UPDATE crm.flow_delivery
            SET status = 'pending', leased_until = NULL, error = $3, series_from = CASE WHEN NOT $4 THEN series_from END
          WHERE id = $1::uuid AND status = 'sending' AND attempts = $2",
    )
    .bind(&delivery.id)
    .bind(delivery.attempts)
    .bind(error)
    .bind(delivery.starts_series)
    .execute(db)
    .await?;
    Ok(())
}
