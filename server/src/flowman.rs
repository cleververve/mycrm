//! Флоу встроенного Flowman (MC-84, контракт — `docs/flows.md`): кто на вызовы отвечает и какие из флоу привели к тому, что делается сейчас.

use std::sync::{Arc, Weak};
use std::time::Duration;

use axum::Json;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::Response;
use flowman_server::{Cause, Embedded, Records, Refused};
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};
use tokio::time::timeout;

use crate::AppState;
use crate::auth::CurrentUser;
use crate::error::ApiError;

/// Движок флоу: встроенный Flowman, а в тестах очереди и сохранения — заглушка. Смысл вызовов — у [`Embedded`].
pub trait Engine: Send + Sync {
    /// Флоу для записей: `[{"id", "name", "description"}]`.
    fn list(&self) -> BoxFuture<'_, Result<Value, Refused>>;

    /// Начинает флоу; `None` — вызов `call` он уже получил.
    fn begin<'a>(&'a self, flow: i64, call: &'a str, body: Vec<u8>, cause: Cause) -> BoxFuture<'a, Result<Option<i64>, Refused>>;

    /// Выход флоу текстом JSON; его шаги просят `records`.
    fn decide(&self, flow: i64, body: Vec<u8>, cause: Cause, records: Arc<dyn Records>) -> BoxFuture<'_, Result<String, Refused>>;
}

impl Engine for Embedded {
    fn list(&self) -> BoxFuture<'_, Result<Value, Refused>> {
        async { Ok(json!(self.record_flows().await?)) }.boxed()
    }

    fn begin<'a>(&'a self, flow: i64, call: &'a str, body: Vec<u8>, cause: Cause) -> BoxFuture<'a, Result<Option<i64>, Refused>> {
        self.begin(flow, call, body, cause).boxed()
    }

    fn decide(&self, flow: i64, body: Vec<u8>, cause: Cause, records: Arc<dyn Records>) -> BoxFuture<'_, Result<String, Refused>> {
        self.decide(flow, body, cause, records).boxed()
    }
}

/// Флоу для записей этого сервера. Копия дешёвая, движок и места у копий общие.
#[derive(Clone)]
pub struct Flowman {
    engine: Arc<watch::Sender<Work>>,
    /// Какие флоу привели к тому, что сейчас делается.
    chain: Chain,
    /// Сколько пачек сразу ждут флоу до сохранения.
    places: Arc<Semaphore>,
}

/// Что с движком.
#[derive(Clone, Default)]
enum Work {
    #[default]
    Off,
    /// Продолжает прежние запуски, а сам ещё не готов: их шаги сохраняют записи уже сейчас.
    Starting,
    /// Держит его программа: он сам держит приложение, а с ним и это.
    On(Weak<dyn Engine>),
}

/// Номера флоу по возрастанию. В расширениях запроса — от шага флоу.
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
        Self { engine: Arc::default(), chain: Chain::default(), places: Arc::new(Semaphore::new(PLACES)) }
    }
}

impl Flowman {
    /// Движок запускается: кто его спросит, подождёт.
    pub(crate) fn starts(&self) {
        self.engine.send_replace(Work::Starting);
    }

    /// Запустился он или нет; действует на все копии.
    pub fn started(&self, engine: Option<Arc<dyn Engine>>) {
        self.engine.send_replace(engine.map_or(Work::Off, |engine| Work::On(Arc::downgrade(&engine))));
    }

    /// `None` — на этом сервере флоу не работают.
    pub(crate) async fn engine(&self) -> Option<Arc<dyn Engine>> {
        let work = self.engine.subscribe().wait_for(|work| !matches!(work, Work::Starting)).await.ok()?.clone();
        if let Work::On(engine) = work { engine.upgrade() } else { None }
    }

    pub(crate) fn chain(&self) -> &Chain {
        &self.chain
    }

    /// Тот же Flowman, но для того, что делает флоу.
    pub(crate) fn with_chain(&self, chain: Chain) -> Self {
        Self { chain, ..self.clone() }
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
}

/// `GET /api/flowman/flows` — флоу, которые можно выбрать: `{"flows": [{"id", "name", "description"}]}`.
pub async fn flows(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let unavailable = |text: &str| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "flowman_unavailable", text);
    let engine = state.flowman.engine().await.ok_or_else(|| unavailable("flows do not work on this server"))?;
    let flows = engine.list().await.map_err(|error| {
        tracing::error!("the list of flows did not come: {error}");
        unavailable("Flowman did not answer: try again in a few seconds")
    })?;
    Ok(Json(json!({ "flows": flows })))
}
