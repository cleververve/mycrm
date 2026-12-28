//! Флоу, которые выбирают из списка (контракт — `docs/flows.md`): встроенного Flowman (MC-84) или подключённого — один адрес и один
//! токен на всю CRM (MC-74). Ни в журнал, ни в ошибки не идут ни токен, ни адрес, ни слова самого Flowman.

use std::sync::{Arc, Weak};
use std::time::Duration;

use axum::Json;
use axum::extract::{Query, Request, State};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::Response;
use flowman_client::{Client, Error, RecordFlows, Settings};
use flowman_server::Embedded;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgConnection;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};
use tokio::time::timeout;
use url::Url;

use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson};
use crate::flows::{Hidden, invalid, wake};
use crate::{AppState, begin_as};

/// Как сервер связывается с Flowman. Копия дешёвая, и места у копий общие.
#[derive(Clone)]
pub struct Flowman {
    own: Arc<watch::Sender<Own>>,
    /// Какие встроенные флоу привели к тому, что сейчас делается.
    chain: Chain,
    /// Свои корневые сертификаты (`CRM_FLOWMAN_CA`).
    roots: Arc<Vec<Vec<u8>>>,
    /// Сколько пачек сразу ждут флоу до сохранения.
    places: Arc<Semaphore>,
}

/// Встроенный Flowman.
#[derive(Clone, Default)]
enum Own {
    #[default]
    Off,
    /// Продолжает прежние запуски, а сам ещё не готов: их шаги сохраняют записи уже сейчас.
    Starting,
    /// Держит его программа: он сам держит приложение, а с ним и это.
    Work(Weak<Embedded>),
}

/// Номера встроенных флоу по возрастанию. В расширениях запроса — от шага флоу.
#[derive(Clone, Default)]
pub(crate) struct Chain(Arc<[i64]>);

impl Chain {
    pub fn new(mut flows: Vec<i64>) -> Self {
        flows.sort_unstable();
        flows.dedup();
        Self(flows.into())
    }

    pub fn flows(&self) -> &[i64] {
        &self.0
    }

    /// Дальше флоу друг друга не запускают. То же число — в `crm.tg_flow_event`.
    pub fn is_full(&self) -> bool {
        self.0.len() >= 10
    }

    /// Настройка `crm.flow_chain`: с ней сверяет подписки `crm.tg_flow_event`.
    pub fn text(&self) -> String {
        let flows: Vec<String> = self.0.iter().map(i64::to_string).collect();
        format!("{{{}}}", flows.join(","))
    }
}

/// Ожидающее сохранение держит соединение с базой и замки записей; предел обрывает и цепочку, в которой флоу зовут друг друга.
const PLACES: usize = 4;
/// Код отказа, когда места среди ждущих флоу нет.
pub(crate) const FLOWS_BUSY: &str = "flows_busy";
const LONGEST_QUEUE: Duration = Duration::from_secs(1);

tokio::task_local! {
    static CURRENT: Flowman;
}

/// Помнит Flowman сервера, пока обрабатывается запрос: сохраняют записи многие обработчики.
pub(crate) async fn with_flowman(State(flowman): State<Flowman>, request: Request, next: Next) -> Response {
    let chain = request.extensions().get::<Chain>().cloned().unwrap_or_default();
    Flowman { chain, ..flowman }.during(next.run(request)).await
}

impl Default for Flowman {
    fn default() -> Self {
        Self::new(Vec::new())
    }
}

impl Flowman {
    pub fn new(roots: Vec<Vec<u8>>) -> Self {
        Self { own: Arc::default(), chain: Chain::default(), roots: Arc::new(roots), places: Arc::new(Semaphore::new(PLACES)) }
    }

    /// Встроенный Flowman запускается: кто его спросит, подождёт.
    pub(crate) fn own_starts(&self) {
        self.own.send_replace(Own::Starting);
    }

    /// Запустился он или нет; действует на все копии.
    pub(crate) fn own_started(&self, own: Option<&Arc<Embedded>>) {
        self.own.send_replace(own.map_or(Own::Off, |own| Own::Work(Arc::downgrade(own))));
    }

    /// Встроенный Flowman; `None` — на этом сервере он не работает.
    pub(crate) async fn own(&self) -> Option<Arc<Embedded>> {
        let own = self.own.subscribe().wait_for(|own| !matches!(own, Own::Starting)).await.ok()?.clone();
        if let Own::Work(own) = own { own.upgrade() } else { None }
    }

    pub(crate) fn chain(&self) -> &Chain {
        &self.chain
    }

    /// Тот же Flowman, но для того, что делает флоу.
    pub(crate) fn with_chain(&self, chain: Chain) -> Self {
        Self { chain, ..self.clone() }
    }

    pub(crate) fn roots(&self) -> Vec<Vec<u8>> {
        self.roots.to_vec()
    }

    /// Выполняет `work` с этим Flowman: его возьмёт каждое сохранение в ней. Своей задаче (`tokio::spawn`) он не достаётся.
    pub async fn during<T>(self, work: impl Future<Output = T>) -> T {
        CURRENT.scope(self, work).await
    }

    pub(crate) fn current() -> Self {
        CURRENT.try_with(Self::clone).unwrap_or_default()
    }

    /// Место для сохранения, которое ждёт флоу. Нет свободного — отказ всей пачке, что бы ни говорила настройка флоу.
    pub(crate) async fn place(&self) -> Result<OwnedSemaphorePermit, ApiError> {
        let place = timeout(LONGEST_QUEUE, Arc::clone(&self.places).acquire_owned()).await;
        place.ok().and_then(Result::ok).ok_or_else(|| {
            let text = "too many saves are waiting for flows: try again in a few seconds";
            ApiError::new(StatusCode::SERVICE_UNAVAILABLE, FLOWS_BUSY, text)
        })
    }

    /// Флоу по подключению; `timeout` — на весь ответ, соединения ждут не дольше.
    pub(crate) fn flows(&self, link: &Link, timeout: Duration) -> Result<RecordFlows, Error> {
        let settings = Settings {
            connect_timeout: timeout.min(Duration::from_secs(5)),
            timeout,
            attempts: 1,
            longest_answer: LONGEST_ANSWER,
            extra_roots: self.roots.to_vec(),
            ..Settings::default()
        };
        link.flows(settings)
    }
}

const LONGEST_ANSWER: usize = 8 << 20;

/// Адрес и токен. Без `Debug`: токен — право вызвать любой из флоу.
#[derive(sqlx::FromRow)]
pub(crate) struct Link {
    pub url: String,
    pub token: String,
}

impl Link {
    pub fn flows(&self, settings: Settings) -> Result<RecordFlows, Error> {
        Client::new(&self.url, settings)?.record_flows(&self.token)
    }
}

/// Подключение. Держит его до конца транзакции: удаление и правка подождут.
pub(crate) async fn link(conn: &mut PgConnection) -> Result<Option<Link>, ApiError> {
    Ok(sqlx::query_as("SELECT url, token FROM crm.flowman_connection FOR KEY SHARE").fetch_optional(conn).await?)
}

pub(crate) fn not_connected() -> ApiError {
    ApiError::conflict("not_connected", "Flowman is not connected: set its address and token first")
}

async fn read(conn: &mut PgConnection) -> Result<Value, ApiError> {
    let found = sqlx::query_scalar("SELECT jsonb_build_object('url', url, 'token_tail', right(token, 4)) FROM crm.flowman_connection");
    Ok(found.fetch_optional(conn).await?.unwrap_or(Value::Null))
}

/// `GET /api/flowman` — `{"url", "token_tail"}` или `null`.
pub async fn get(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    Ok(Json(read(&mut tx).await?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Body {
    url: String,
    #[serde(default)]
    token: Option<Hidden>,
}

/// Адрес, каким его понял разбор; пароля и параметров в нём нет.
fn address(url: &str) -> Result<Url, ApiError> {
    let parsed = Url::parse(url.trim()).ok().filter(|url| url.as_str().chars().count() <= 2000 && Client::new(url.as_str(), Settings::default()).is_ok());
    parsed.ok_or_else(|| invalid("the address must look like https://<server>, with no user name and no parameters", "url"))
}

/// `PUT /api/flowman`. Без `token` остаётся прежний, если узел тот же: иначе его получил бы другой сервер.
pub async fn put(State(state): State<AppState>, user: CurrentUser, ApiJson(body): ApiJson<Body>) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let url = address(&body.url)?;
    let token = body.token.map(|token| token.0.trim().to_string()).filter(|token| !token.is_empty());
    if let Some(token) = &token
        && !((16..=500).contains(&token.len()) && token.bytes().all(|byte| byte.is_ascii_graphic()))
    {
        return Err(invalid("the token must have 16 to 500 characters, without spaces", "token"));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let old: Option<Link> = sqlx::query_as("SELECT url, token FROM crm.flowman_connection FOR UPDATE").fetch_optional(&mut *tx).await?;
    let token = match (token, old) {
        (Some(token), _) => token,
        (None, Some(old)) if Url::parse(&old.url).is_ok_and(|old| old.origin() == url.origin()) => old.token,
        (None, Some(_)) => return Err(invalid("the server is another one: enter its access token", "token")),
        (None, None) => return Err(invalid("the access token is required", "token")),
    };
    sqlx::query(
        "INSERT INTO crm.flowman_connection (url, token, last_modified_by_id) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET url = excluded.url, token = excluded.token, last_modified_by_id = excluded.last_modified_by_id, last_modified_date = now()",
    )
    .bind(url.as_str())
    .bind(token)
    .bind(&user.id)
    .execute(&mut *tx)
    .await?;
    // Подождать просил прежний.
    sqlx::query("UPDATE crm.flow_subscription SET paused_until = NULL WHERE is_connected AND paused_until IS NOT NULL").execute(&mut *tx).await?;
    wake(&mut tx).await?;
    let saved = read(&mut tx).await?;
    tx.commit().await?;
    Ok(Json(saved))
}

/// `DELETE /api/flowman`.
pub async fn delete(State(state): State<AppState>, user: CurrentUser) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let deleted = sqlx::query("DELETE FROM crm.flowman_connection").execute(&mut *tx).await;
    deleted.map_err(|error| match error.as_database_error().and_then(|error| error.code()).as_deref() {
        // foreign_key_violation: на подключение ссылаются выбранные флоу.
        Some("23503") => ApiError::conflict("in_use", "some objects use flows chosen from this Flowman: delete those flows first"),
        _ => error.into(),
    })?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

fn unavailable(text: &str) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, "flowman_unavailable", text)
}

#[derive(Deserialize)]
pub struct Which {
    #[serde(default)]
    connected: bool,
}

/// `GET /api/flowman/flows` — флоу, которые можно выбрать: `{"flows": [{"id", "name", "description"}], "is_own"}`. Работает встроенный
/// Flowman — они его (`is_own`), иначе — подключённого; с `?connected=true` — подключённого и тогда.
pub async fn flows(State(state): State<AppState>, user: CurrentUser, Query(which): Query<Which>) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    if !which.connected
        && let Some(own) = state.flowman.own().await
    {
        let flows = own.record_flows().await.map_err(|error| {
            tracing::error!("the list of flows did not come: {error}");
            unavailable("Flowman did not answer: try again in a few seconds")
        })?;
        return Ok(Json(json!({ "flows": flows, "is_own": true })));
    }
    // Соединение с базой ответа чужого сервера не ждёт.
    let link = link(&mut *state.db.acquire().await?).await?.ok_or_else(not_connected)?;
    let listed = async { state.flowman.flows(&link, Duration::from_secs(10))?.list().await };
    let flows = listed.await.map_err(|error| match error {
        Error::Refused { status: 401 | 403, .. } => {
            let text = "Flowman does not accept the access token: it must belong to an editor or an administrator and not be expired";
            ApiError::new(StatusCode::BAD_GATEWAY, "flowman_refused", text)
        }
        error => {
            tracing::error!("the list of flows did not come: {error}");
            unavailable("Flowman did not answer: check its address and that it is running")
        }
    })?;
    Ok(Json(json!({ "flows": flows, "is_own": false })))
}
