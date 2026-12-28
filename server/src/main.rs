use std::env;
use std::io::{self, BufRead, IsTerminal};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use mycrm_server::embedded_flows::{Flows, Start, with_flows};
use mycrm_server::flowman::Flowman;
use mycrm_server::health::Health;
use mycrm_server::limits::{self, Limits};
use mycrm_server::mail::Mail;
use mycrm_server::request_log::note_panics;
use mycrm_server::seats::Seats;
use mycrm_server::triggers::TIME_LIMIT;
use mycrm_server::web::{Client, Https, with_client};
use mycrm_server::{AppState, MIGRATOR, app, auth, backups, flow_worker, print};
use sqlx::PgPool;
use sqlx::postgres::PgConnectOptions;
use tokio::signal::unix::{SignalKind, signal};
use tokio::sync::watch;
use tracing_subscriber::filter::Targets;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

/// По нему Flowman ограничивает память флоу; с обычным он не запустится.
#[global_allocator]
static ALLOCATOR: flowman_server::Counting = flowman_server::Counting;

const USAGE: &str = "usage:
  mycrm-server                                 run the API server
  mycrm-server create-user <username> [name]   add a user and set their password
  mycrm-server create-admin <username> [name]  the same, with administrator rights
  mycrm-server set-password <username>         set or reset a user's password
  mycrm-server grant-admin <username>          make a user an administrator
  mycrm-server revoke-admin <username>         take administrator rights away

The password is asked on the terminal, or read from the first line of stdin.";

/// Настройки из переменных окружения:
///   DATABASE_URL       — строка подключения к PostgreSQL (обязательна);
///   CRM_BIND           — адрес сервера, по умолчанию 127.0.0.1:8080;
///   CRM_WEB            — папка собранного клиента (`web/dist`); без неё сервер отдаёт только API;
///   CRM_HTTPS          — адрес HTTPS, например 0.0.0.0:5173; CRM_HTTPS_CERT и CRM_HTTPS_KEY — его
///                        сертификат и ключ (docs/https.md);
///   CRM_COOKIE_SECURE  — `false` разрешает cookie сессии по обычному HTTP
///                        (для разработки); по умолчанию cookie только для HTTPS;
///   CRM_FONTS          — каталог своих шрифтов для документов, в дополнение к встроенным;
///   CRM_BACKUPS        — папка ежедневных копий базы: перестали сниматься — скажет администратору (docs/backup.md);
///   CRM_FLOWMAN_CA     — файл PEM со своим центром сертификации серверов Flowman, в дополнение к общеизвестным (docs/flows.md);
///   CRM_FLOWS_KEY      — ключ, которым зашифрованы учётные данные флоу; без него флоу выключены. Остальные CRM_FLOWS_… и CRM_URL —
///                        docs/embedded-flows.md;
///   CRM_REHEARSAL      — `true` у пробы на копии базы: сервер отвечает, но сам ничего не начинает и наружу не шлёт;
///   CRM_MIGRATE        — `true` разрешает применить к базе новые миграции; без него сборка,
///                        которой они нужны, отказывается работать с базой.
fn main() -> ExitCode {
    flowman_server::return_large_blocks();
    // Печать документа — свой процесс: ни базы, ни настроек ему не нужно.
    if env::args().nth(1).as_deref() == Some(print::COMMAND) {
        return print::run();
    }
    start()
}

/// Стек рабочих потоков: скрипту триггера движок отводит свою долю, а вложенные триггеры
/// (глубина 10) идут друг в друге. С обычными 2 МиБ переполнение роняло весь сервер.
const STACK: usize = 8 << 20;

/// Без строки о каждом запросе к Flowman: о долгих и неудачных говорит журнал самой CRM.
fn usual_levels() -> Targets {
    Targets::new().with_default(tracing::Level::INFO).with_target("flowman_server::guard", tracing::Level::WARN)
}

/// Уровни — из `RUST_LOG`. В файле цвета мешают искать: их знаки стоят внутри `user=…` и `route=…`.
fn log() {
    let levels = env::var("RUST_LOG").ok().and_then(|levels| levels.parse::<Targets>().inspect_err(|error| eprintln!("RUST_LOG: {error}")).ok());
    let lines = tracing_subscriber::fmt::layer().with_ansi(io::stdout().is_terminal());
    tracing_subscriber::registry().with(lines).with(levels.unwrap_or_else(usual_levels)).init();
}

fn start() -> ExitCode {
    log();
    note_panics();
    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().thread_stack_size(STACK).build() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("error: {error}");
            return ExitCode::FAILURE;
        }
    };
    let done = runtime.block_on(run());
    // Не ждать скриптов и подсчётов, которых не дождалась и остановка сервера.
    runtime.shutdown_background();
    match done {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let known = matches!(
        args[..],
        [] | ["create-user" | "create-admin", _]
            | ["create-user" | "create-admin", _, _]
            | ["set-password" | "grant-admin" | "revoke-admin", _]
    );
    if !known {
        return Err(USAGE.into());
    }

    let database_url = env::var("DATABASE_URL").map_err(|_| "DATABASE_URL is not set")?;
    let options = without_jit(database_url.parse()?);
    // Миграции и команды — без сроков: заполнить большую таблицу или построить индекс может быть долго.
    let db = PgPool::connect_with(options.clone()).await?;
    migrate(&db).await?;

    match args[..] {
        ["create-user", username] => create_user(&db, username, username, false).await,
        ["create-user", username, name] => create_user(&db, username, name, false).await,
        ["create-admin", username] => create_user(&db, username, username, true).await,
        ["create-admin", username, name] => create_user(&db, username, name, true).await,
        ["set-password", username] => reset_password(&db, username).await,
        ["grant-admin", username] => set_admin(&db, username, true).await,
        ["revoke-admin", username] => set_admin(&db, username, false).await,
        _ => {
            db.close().await;
            serve(limits::pool().connect_with(Limits::default().connect(options)).await?).await
        }
    }
}

const MIGRATE: &str = "CRM_MIGRATE";

/// Да или нет; не задана — нет.
fn flag(name: &str) -> Result<bool, String> {
    match env::var(name).as_deref() {
        Err(_) | Ok("false") => Ok(false),
        Ok("true") => Ok(true),
        Ok(other) => Err(format!("{name} must be true or false, not \"{other}\"")),
    }
}

/// Новые миграции применяет только выкатка (`CRM_MIGRATE=true`): сборка из ветки, запущенная с базой по ошибке, и
/// команда вроде `set-password` рабочую базу не переделывают.
async fn migrate(db: &PgPool) -> Result<(), Box<dyn std::error::Error>> {
    if !flag(MIGRATE)? {
        let started: bool = sqlx::query_scalar("SELECT to_regclass('_sqlx_migrations') IS NOT NULL").fetch_one(db).await?;
        let applied: Vec<i64> = if started {
            sqlx::query_scalar("SELECT version FROM _sqlx_migrations").fetch_all(db).await?
        } else {
            Vec::new()
        };
        let pending: Vec<String> =
            MIGRATOR.iter().filter(|m| !applied.contains(&m.version)).map(|m| format!("{:04}", m.version)).collect();
        if let (Some(first), Some(last)) = (pending.first(), pending.last()) {
            let which = if first == last { first.clone() } else { format!("{first} to {last}") };
            return Err(format!(
                "the database needs {} new migration(s), {which}: back it up and start with CRM_MIGRATE=true to apply them",
                pending.len()
            )
            .into());
        }
    }
    // Без новых миграций — только сверка: те же ли применены.
    Ok(MIGRATOR.run(db).await?)
}

/// JIT PostgreSQL выключен: запросы сервера короткие, но у многих оценка цены выше его
/// порога, и компиляция занимала сотни миллисекунд ради единиц (MC-28). Свой `jit` в
/// `options` строки подключения остаётся в силе.
fn without_jit(options: PgConnectOptions) -> PgConnectOptions {
    limits::unless_set(options, "jit", "off")
}

async fn serve(db: PgPool) -> Result<(), Box<dyn std::error::Error>> {
    let bind = env::var("CRM_BIND").unwrap_or_else(|_| "127.0.0.1:8080".to_string());
    let secure_cookies = match env::var("CRM_COOKIE_SECURE").as_deref() {
        Err(_) | Ok("true") => true,
        Ok("false") => {
            tracing::warn!("CRM_COOKIE_SECURE=false: the session cookie is also sent over plain HTTP");
            false
        }
        Ok(other) => return Err(format!("CRM_COOKIE_SECURE must be true or false, not \"{other}\"").into()),
    };

    let admins: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM crm.app_user u JOIN crm.user_password p ON p.user_id = u.id
          WHERE u.is_admin AND u.is_active AND NOT u.is_deleted",
    )
    .fetch_one(&db)
    .await?;
    if admins == 0 {
        tracing::warn!(
            "no administrator can sign in yet: run `mycrm-server create-admin <username>` \
             or `mycrm-server grant-admin <username>`"
        );
    }

    auth::prepare().await.map_err(|e| e.message)?;
    let client = env::var_os("CRM_WEB").map(|dir| Client::load(dir.as_ref())).transpose().map_err(|e| format!("CRM_WEB: {e}"))?;
    let https = match env::var("CRM_HTTPS") {
        Ok(address) => {
            let file = |name: &str| env::var_os(name).map(PathBuf::from).ok_or(format!("CRM_HTTPS needs {name}"));
            Some(Https::bind(&address, &file("CRM_HTTPS_CERT")?, &file("CRM_HTTPS_KEY")?).await.map_err(|e| format!("CRM_HTTPS: {e}"))?)
        }
        Err(_) => None,
    };
    let flowman_roots = match env::var_os("CRM_FLOWMAN_CA") {
        Some(file) => flow_worker::roots(file.as_ref()).map_err(|e| format!("CRM_FLOWMAN_CA: {e}"))?,
        None => Vec::new(),
    };
    let is_rehearsal = flag("CRM_REHEARSAL")?;
    let listener = tokio::net::TcpListener::bind(&bind).await?;
    let flowman = Flowman::new(flowman_roots);
    let mut state = AppState { db: db.clone(), secure_cookies, trigger_time: TIME_LIMIT, printer: env::current_exe()?, backups: backups::folder(), mail: Mail::from_env(|name| env::var(name).ok()), flowman: flowman.clone(), seats: Seats::default(), limits: Limits::default(), health: Health::default() };
    // Шаги флоу идут к приложению с теми же местами; о том, работают ли флоу, оно ещё не знает, но его об этом и не спросят.
    let start = Start { may_migrate: flag(MIGRATE)?, is_rehearsal };
    let own_flows = Flows::start(&db, &flowman, app(state.clone()), start, |name| env::var(name).ok()).await;
    let health = Health::with_flows(own_flows.work());
    state.health = health.clone();
    let (stopping, stopped) = watch::channel(false);
    let mut terminated = signal(SignalKind::terminate())?;
    tokio::spawn(async move {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminated.recv() => {}
        }
        stopping.send_replace(true);
    });
    let stop = || {
        let mut stopped = stopped.clone();
        async move {
            let _ = stopped.wait_for(|stopped| *stopped).await;
        }
    };
    let deliveries = (!is_rehearsal).then(|| {
        tokio::spawn(flowman.clone().during(mycrm_server::action_plans::keep_going(db.clone(), health)));
        tokio::spawn(flow_worker::keep_going(db, flowman, flow_worker::LEASE, stop()))
    });
    let app = app(state);
    let app = match client {
        Some(client) => with_client(app, client),
        None => app,
    };
    let app = with_flows(app, own_flows.clone());
    // Порт HTTP открывается последним: по его ответу выкатка судит, что сервер поднялся.
    tracing::info!("listening on http://{}", listener.local_addr()?);
    let plain = axum::serve(listener, app.clone().into_make_service_with_connect_info::<SocketAddr>()).with_graceful_shutdown(stop());
    let https = https.map(|https| {
        tracing::info!("listening on https://{}", https.address());
        https.serve(app, stop())
    });
    let secure = async {
        if let Some(https) = https {
            https.await;
        }
    };
    let background = async {
        stop().await;
        own_flows.stop().await;
        if let Some(deliveries) = deliveries {
            let _ = deliveries.await;
        }
    };
    tokio::select! {
        (plain, (), ()) = async { tokio::join!(plain.into_future(), secure, background) } => Ok(plain?),
        // Долгий запрос выкатку не держит: его транзакция откатится.
        () = async { stop().await; tokio::time::sleep(LAST_REQUESTS).await } => {
            tracing::warn!("stopped without waiting for the last requests");
            Ok(())
        }
    }
}

/// Сколько остановка ждёт начатых запросов: дольше, чем отправки флоу — своих, а встроенные флоу — конца запусков
/// (`CRM_FLOWS_SHUTDOWN_TIMEOUT`).
const LAST_REQUESTS: Duration = Duration::from_secs(20);
const _: () = assert!(LAST_REQUESTS.as_secs() > flow_worker::GRACE.as_secs());

/// Пароль с терминала (дважды, без показа на экране) либо первой строкой stdin.
fn read_password() -> Result<String, Box<dyn std::error::Error>> {
    let password = if io::stdin().is_terminal() {
        let password = rpassword::prompt_password("Password: ")?;
        if rpassword::prompt_password("Repeat password: ")? != password {
            return Err("the passwords do not match".into());
        }
        password
    } else {
        let mut line = String::new();
        io::stdin().lock().read_line(&mut line)?;
        line.trim_end_matches(['\r', '\n']).to_string()
    };
    auth::validate_new_password(&password).map_err(|e| e.message)?;
    Ok(password)
}

async fn create_user(
    db: &PgPool,
    username: &str,
    name: &str,
    admin: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let password = read_password()?;
    let mut tx = db.begin().await?;
    sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await?;
    let id: String =
        sqlx::query_scalar(
            "INSERT INTO crm.app_user (name, username, is_admin) VALUES ($1, $2, $3) RETURNING id::text",
        )
            .bind(name)
            .bind(username)
            .bind(admin)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| match e.as_database_error() {
                Some(db) if db.is_unique_violation() => format!("user \"{username}\" already exists").into(),
                _ => Box::<dyn std::error::Error>::from(e),
            })?;
    tx.commit().await?;
    auth::set_password(db, &id, &password, None).await.map_err(|e| e.message)?;
    println!("{} \"{username}\" created", if admin { "administrator" } else { "user" });
    if !admin {
        println!("the user sees no records until an administrator assigns them a role");
    }
    Ok(())
}

async fn reset_password(db: &PgPool, username: &str) -> Result<(), Box<dyn std::error::Error>> {
    let id: Option<String> = sqlx::query_scalar(
        "SELECT id::text FROM crm.app_user WHERE lower(username) = lower($1) AND NOT is_deleted",
    )
    .bind(username)
    .fetch_optional(db)
    .await?;
    let id = id.ok_or_else(|| format!("no user \"{username}\""))?;
    let password = read_password()?;
    auth::set_password(db, &id, &password, None).await.map_err(|e| e.message)?;
    println!("password of \"{username}\" is set; their sessions are closed");
    Ok(())
}

async fn set_admin(db: &PgPool, username: &str, admin: bool) -> Result<(), Box<dyn std::error::Error>> {
    let mut tx = db.begin().await?;
    sqlx::query("SELECT set_config('crm.user_id', crm.system_user_id(), true)").execute(&mut *tx).await?;
    let updated = sqlx::query(
        "UPDATE crm.app_user SET is_admin = $2 WHERE lower(username) = lower($1) AND NOT is_deleted",
    )
    .bind(username)
    .bind(admin)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    tx.commit().await?;
    if updated == 0 {
        return Err(format!("no user \"{username}\"").into());
    }
    println!("\"{username}\" is {} an administrator", if admin { "now" } else { "no longer" });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jit_is_off_unless_the_connection_string_sets_it() {
        let options = |url: &str| without_jit(url.parse().unwrap()).get_options().unwrap_or_default().to_string();
        assert_eq!(options("postgres://localhost/mycrm"), "-c jit=off");
        assert_eq!(options("postgres://localhost/mycrm?options=-c%20jit%3Don"), "-c jit=on");
        assert_eq!(options("postgres://localhost/mycrm?options=-c%20jit_above_cost%3D5"), "-c jit_above_cost=5 -c jit=off");
        assert_eq!(options("postgres://localhost/mycrm?options=-c%20work_mem%3D8MB"), "-c work_mem=8MB -c jit=off");
    }
}
