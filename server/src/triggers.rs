//! Пользовательские триггеры: скрипты, которые выполняются при создании,
//! изменении, удалении и восстановлении записей.
//!
//! Вызывают их операции модулей [`crate::records`] и [`crate::batch`], поэтому
//! триггеры срабатывают на любую запись через сервер: из формы, импорта, пакетного
//! API, конвертации лида, другого триггера. Сохраняются записи пачкой
//! (`docs/bulk-save.md`): построчный триггер вызывается для каждой записи пачки,
//! пакетный (`scope: batch`) — один раз со всеми. Не срабатывают триггеры на то, что
//! база делает сама: каскадное удаление дочерних записей и пересчёт сводных полей.
//!
//! Скрипт выполняется в транзакции операции. Ошибка в поштучном сохранении и в пачке
//! «всё или ничего» отменяет всё, что было сделано. В пачке с частичным успехом
//! отклонённая запись не остаётся с половиной дела: если триггеры успели изменить
//! данные через `db.insert`/`update`/`delete`, попытка откатывается и пачка
//! сохраняется заново без неё (`docs/bulk-save.md`). Внутри скрипта доступны все
//! записи, какие бы права ни были у пользователя; автором изменений остаётся пользователь.

use std::collections::{HashMap, HashSet};
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, Connection, PgConnection};
use tokio::sync::{OwnedSemaphorePermit, mpsc, oneshot};

use crate::access::Access;
use crate::auth::CurrentUser;
use crate::batch::{self, Entry};
use crate::error::{ApiError, ApiJson, FieldError};
use crate::filter::Filter;
use crate::flowman::{FLOWS_BUSY, Flowman};
use crate::meta::{ObjectMeta, load_object};
use crate::records::{self, Selection};
use crate::rules::ClientTimeZone;
use crate::script::{self, Compiled, Outcome, ScriptError};
use crate::{AppState, before_flows, begin_as};

/// Время на все триггеры одной пачки, вместе с их обращениями к базе, у работающего сервера. Действует предел из
/// [`AppState::trigger_time`]: тесты числа обращений не должны зависеть от загрузки машины.
pub const TIME_LIMIT: Duration = Duration::from_secs(10);
/// Обращений к базе из триггеров за одну пачку.
const MAX_CALLS: usize = 1000;
/// Отказ в обращении сверх [`MAX_CALLS`]; так его и узнают, когда он доходит до скрипта.
const CALLS_MESSAGE: &str = "one save may make at most 1000 db calls in triggers";
/// Глубина, на которой триггеры могут вызывать друг друга.
const MAX_DEPTH: usize = 10;
const MAX_QUERY: i64 = 500;
const MAX_LOG: usize = 500;
const MAX_LOG_CHARS: usize = 2000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Timing {
    Before,
    After,
}

impl Timing {
    fn name(self) -> &'static str {
        match self {
            Timing::Before => "before",
            Timing::After => "after",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    Insert,
    Update,
    Delete,
    Undelete,
}

impl Event {
    fn name(self) -> &'static str {
        match self {
            Event::Insert => "insert",
            Event::Update => "update",
            Event::Delete => "delete",
            Event::Undelete => "undelete",
        }
    }
}

#[derive(Debug, Clone, sqlx::FromRow)]
struct Trigger {
    /// Пусто у черновика, который ещё не сохраняли.
    id: Option<String>,
    label: String,
    timing: String,
    events: Vec<String>,
    source: String,
    /// Пакетный: вызывается один раз на всю пачку.
    batch: bool,
    /// Разобранный `source`, см. [`Trigger::compiled`].
    #[sqlx(skip)]
    compiled: OnceLock<Result<Arc<Compiled>, ScriptError>>,
}

/// Запись пачки, как её видят триггеры.
pub struct Subject {
    /// Запись; before-триггеры вставки и обновления меняют её поля.
    pub record: Value,
    /// Запись до правки.
    pub old: Option<Value>,
    /// Отказ: запись выпала, следующие триггеры её не видят.
    pub error: Option<ApiError>,
}

impl Subject {
    pub fn new(record: Value, old: Option<Value>) -> Self {
        Subject { record, old, error: None }
    }
}

/// Ход одного запроса: сколько времени и обращений потратили триггеры, как
/// глубоко они вложены. Создаётся на каждый запрос, меняющий записи. Лимиты — на
/// пачку: повтор пачки ([`crate::batch`]) начинает их заново.
pub struct Run {
    user_id: String,
    user: Option<Value>,
    system: Option<Arc<Access>>,
    /// Права пользователя этого запуска (у администратора скрытых полей нет).
    own: Option<Arc<Access>>,
    is_admin: bool,
    objects: HashMap<String, Arc<ObjectMeta>>,
    triggers: HashMap<String, Arc<Vec<Trigger>>>,
    /// Сколько времени есть у триггеров пачки.
    time_limit: Duration,
    deadline: Option<Instant>,
    calls: usize,
    /// Сколько раз скрипты успешно изменили данные (`db.insert`/`update`/`delete`) за
    /// ход; пачка по нему узнаёт, что отказавшая запись оставила следы.
    writes: usize,
    depth: usize,
    /// Превышенный лимит (обращений, времени, глубины): попытка сохранить пачку
    /// падает целиком, даже если скрипт перехватил отказ.
    limit: Option<ApiError>,
    /// Записи пачек, которые сейчас обрабатывают before-триггеры.
    saving: Vec<String>,
    /// Флоу объектов до сохранения, см. [`crate::before_flows`].
    pub(crate) before_flows: HashMap<String, Option<Arc<crate::before_flows::Flows>>>,
    pub(crate) flowman: Flowman,
    /// Место среди ждущих флоу до сохранения: одно на всё сохранение, и вложенные записи второго не ждут.
    pub(crate) flow_place: Option<OwnedSemaphorePermit>,
    /// Проверяемый черновик: его объект и сам триггер.
    draft: Option<(String, Trigger)>,
    /// Что скрипты написали в консоль: (триггер, текст).
    log: Vec<(String, String)>,
    /// Ошибка черновика, чтобы показать её строку в редакторе.
    draft_error: Option<ScriptError>,
    /// Часовой пояс клиента: в нём правила проверки считают дни и периоды дат.
    pub(crate) time_zone: String,
    /// Действующие правила проверки объектов, см. [`crate::rules`].
    pub(crate) rules: HashMap<String, Arc<Vec<crate::rules::Rule>>>,
    /// Те из них, что проверяют и до записи: у объекта — для новых записей и для правки.
    pub(crate) early_rules: HashMap<(String, bool), Arc<Vec<crate::rules::EarlyRule>>>,
    /// Действующие правила цены, см. [`crate::price_rules`].
    pub(crate) price_rules: Option<crate::price_rules::Cached>,
    /// Действующие правила состава, см. [`crate::config_rules`].
    pub(crate) config_rules: Option<crate::config_rules::Cached>,
    /// Правила состава ждут конца правок: сколько раз их просили подождать и какие квоты за это время менялись.
    pub(crate) held_rules: usize,
    pub(crate) unruled: std::collections::BTreeSet<String>,
    /// Включённые процессы согласования объектов, см. [`crate::approvals`].
    pub(crate) approval_processes: HashMap<String, Arc<Vec<crate::approvals::Process>>>,
    /// Согласуют ли записи объекта или главные над ними.
    pub(crate) approved_objects: HashMap<String, bool>,
    /// Планы действий, которые сейчас создают задачи, см. [`crate::action_plans`].
    pub(crate) advancing: Vec<String>,
    /// Отказ обращения скрипта, который пройдёт сам: столкновение с чужим сохранением или молчащий флоу. В отказе самого триггера
    /// его код уже не виден.
    pub(crate) passing: Option<ApiError>,
}

tokio::task_local! {
    /// Предел времени триггеров на время обработки запроса ([`with_time_limit`]).
    static REQUEST_TIME_LIMIT: Duration;
}

/// Помнит предел сервера, пока обрабатывается запрос: [`Run`] создают многие обработчики, и передавать его каждому незачем.
pub(crate) async fn with_time_limit(
    State(limit): State<Duration>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    REQUEST_TIME_LIMIT.scope(limit, next.run(request)).await
}

impl Run {
    pub fn new(user: &CurrentUser) -> Self {
        Run {
            time_limit: REQUEST_TIME_LIMIT.try_with(|limit| *limit).unwrap_or(TIME_LIMIT),
            user_id: user.id.clone(),
            user: None,
            system: None,
            own: None,
            is_admin: user.is_admin,
            objects: HashMap::new(),
            triggers: HashMap::new(),
            deadline: None,
            calls: 0,
            writes: 0,
            depth: 0,
            limit: None,
            saving: Vec::new(),
            before_flows: HashMap::new(),
            flowman: Flowman::current(),
            flow_place: None,
            draft: None,
            log: Vec::new(),
            draft_error: None,
            time_zone: "UTC".to_string(),
            rules: HashMap::new(),
            early_rules: HashMap::new(),
            price_rules: None,
            config_rules: None,
            held_rules: 0,
            unruled: Default::default(),
            approval_processes: HashMap::new(),
            approved_objects: HashMap::new(),
            advancing: Vec::new(),
            passing: None,
        }
    }

    /// Тот же ход в часовом поясе клиента.
    pub fn in_time_zone(mut self, zone: &str) -> Self {
        self.time_zone = zone.to_string();
        self
    }

    /// Новая попытка сохранить пачку: новый срок и счётчик обращений с нуля.
    pub(crate) fn reset_budget(&mut self) {
        // Вложенная пачка — часть чужого хода: срок у него один.
        if self.depth > 0 {
            return;
        }
        self.deadline = None;
        self.calls = 0;
        self.limit = None;
    }

    /// Сколько изменяющих обращений скриптов уже было (вложенные пачки тоже считаются).
    pub(crate) fn writes(&self) -> usize {
        self.writes
    }

    /// Сделанное с тех пор, как изменений было `was`, откачено.
    pub(crate) fn forget_writes(&mut self, was: usize) {
        self.writes = was;
    }

    /// Ставит предел времени одного запроса к базе заново: откат точки сохранения снимает
    /// `statement_timeout`, который поставили внутри неё, а срок пачки (`deadline`)
    /// идёт дальше. Предел — на один оператор, поэтому полный, как у `execute`.
    pub(crate) async fn rearm_timeout(&self, conn: &mut PgConnection) -> Result<(), ApiError> {
        if self.deadline.is_some() {
            sqlx::query("SELECT set_config('statement_timeout', $1, true)")
                .bind(self.time_limit.as_millis().to_string())
                .execute(conn)
                .await?;
        }
        Ok(())
    }

    /// Не сохраняется ли эта запись прямо сейчас: менять её через `db.update` или шагом флоу нельзя, а как можно — скажет `refusal`.
    pub(crate) fn check_free(&self, id: &str, refusal: &str) -> Result<(), ApiError> {
        if self.saving.iter().any(|saved| saved == id) {
            return Err(ApiError::bad_request("trigger_failed", refusal));
        }
        Ok(())
    }

    /// Кто сохраняет.
    pub(crate) fn user_id(&self) -> &str {
        &self.user_id
    }

    /// Превышенный лимит, если он был.
    pub(crate) fn limit(&self) -> Option<&ApiError> {
        self.limit.as_ref()
    }

    /// Отмечает лимит превышенным: попытка сохранить пачку падает целиком.
    pub(crate) fn exceed(&mut self, error: ApiError) {
        self.limit.get_or_insert(error);
    }

    pub(crate) fn time_limit(&self) -> Duration {
        self.time_limit
    }

    /// Проверяют ли черновик триггера.
    pub(crate) fn is_draft(&self) -> bool {
        self.draft.is_some()
    }

    /// Срок триггеров и флоу пачки; пошёл он с первого из них.
    pub(crate) async fn start_deadline(&mut self, conn: &mut PgConnection) -> Result<Instant, ApiError> {
        if let Some(deadline) = self.deadline {
            return Ok(deadline);
        }
        // Запрос к базе из скрипта тоже не должен длиться дольше.
        sqlx::query("SELECT set_config('statement_timeout', $1, true)").bind(self.time_limit.as_millis().to_string()).execute(conn).await?;
        Ok(*self.deadline.insert(Instant::now() + self.time_limit))
    }

    /// Отмечает записи пачки как сохраняемые, пока идут её before-триггеры: менять их
    /// через `db.update`/`db.delete` нельзя. Возвращает метку для [`Run::release_saving`].
    pub(crate) fn hold_saving(&mut self, ids: impl IntoIterator<Item = String>) -> usize {
        let mark = self.saving.len();
        self.saving.extend(ids);
        mark
    }

    pub(crate) fn release_saving(&mut self, mark: usize) {
        self.saving.truncate(mark);
    }

    /// Права, с которыми работают скрипты и конвертация: доступны все записи.
    pub async fn system_access(&mut self, conn: &mut PgConnection) -> Result<Arc<Access>, ApiError> {
        if let Some(access) = &self.system {
            return Ok(access.clone());
        }
        let everyone = CurrentUser { id: self.user_id.clone(), is_admin: true };
        let access = Arc::new(Access::load(conn, &everyone).await?);
        self.system = Some(access.clone());
        Ok(access)
    }

    /// Сохраняет ли с этим доступом триггер или сама CRM, а не пользователь.
    pub fn is_system(&self, access: &Access) -> bool {
        self.system.as_ref().is_some_and(|system| std::ptr::eq(Arc::as_ptr(system), access))
    }

    /// Текст ошибки вложенной операции без скрытых от пользователя запуска подробностей.
    /// Вынесено из рекурсивного `call`, чтобы его будущее не росло в стеке.
    pub(crate) async fn generic_for_user(&mut self, conn: &mut PgConnection, object: String, e: ApiError) -> Result<ApiError, ApiError> {
        let own = self.own_access(conn).await?;
        Ok(own.with_generic_text(&object, e))
    }

    /// Поле, скрытое от пользователя запуска, которое не приводится к своему типу: база
    /// при отказе колонку не называет. Видимым полям поле в ошибке не добавляется.
    async fn hidden_failing_field(
        &mut self,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
        changes: &Value,
    ) -> Result<Option<String>, ApiError> {
        let own = self.own_access(conn).await?;
        let hidden: Vec<&str> =
            own.hidden_fields(&obj.name).into_iter().filter(|f| changes.get(f).is_some()).collect();
        records::failing_field(conn, obj, changes, &hidden).await
    }

    /// Права пользователя запуска, для текстов ошибок, которые уходят ему.
    async fn own_access(&mut self, conn: &mut PgConnection) -> Result<Arc<Access>, ApiError> {
        if let Some(access) = &self.own {
            return Ok(access.clone());
        }
        let user = CurrentUser { id: self.user_id.clone(), is_admin: self.is_admin };
        let access = Arc::new(Access::load(conn, &user).await?);
        self.own = Some(access.clone());
        Ok(access)
    }

    async fn object(&mut self, conn: &mut PgConnection, name: &str) -> Result<Arc<ObjectMeta>, ApiError> {
        if let Some(obj) = self.objects.get(name) {
            return Ok(obj.clone());
        }
        let obj = Arc::new(load_object(conn, name).await?);
        self.objects.insert(name.to_string(), obj.clone());
        Ok(obj)
    }

    async fn user(&mut self, conn: &mut PgConnection) -> Result<Value, ApiError> {
        if let Some(user) = &self.user {
            return Ok(user.clone());
        }
        // `role` — основная роль (в корзине — `null`: прав она не даёт), `roles` — все роли не из корзины: основная первой,
        // остальные по алфавиту (docs/user-roles.md).
        let user: Value = sqlx::query_scalar(
            "SELECT jsonb_build_object('id', u.id, 'name', u.name, 'username', u.username,
                                       'is_admin', u.is_admin, 'role', r.name,
                                       'roles', ARRAY(SELECT ur.name FROM crm.role ur
                                                       WHERE ur.id IN (SELECT crm.user_role_ids(u.id))
                                                       ORDER BY ur.id IS DISTINCT FROM u.role_id, lower(ur.name), ur.name))
               FROM crm.app_user u LEFT JOIN crm.role r ON r.id = u.role_id AND NOT r.is_deleted
              WHERE u.id = $1",
        )
        .bind(&self.user_id)
        .fetch_one(conn)
        .await?;
        self.user = Some(user.clone());
        Ok(user)
    }

    /// Действующие триггеры объекта в порядке выполнения.
    async fn triggers(
        &mut self,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
    ) -> Result<Arc<Vec<Trigger>>, ApiError> {
        if let Some(triggers) = self.triggers.get(&obj.name) {
            return Ok(triggers.clone());
        }
        let mut triggers: Vec<Trigger> = sqlx::query_as(
            "SELECT id::text, label, timing, events, source, scope = 'batch' AS batch FROM crm.record_trigger
              WHERE object_rel = $1::regclass AND (is_active OR id::text = $2)
              ORDER BY sort_order, lower(label)",
        )
        .bind(obj.table())
        .bind(self.draft.as_ref().and_then(|(_, t)| t.id.as_deref()))
        .fetch_all(conn)
        .await?;
        if let Some((object, draft)) = &self.draft
            && *object == obj.name
        {
            match triggers.iter_mut().find(|t| t.id.is_some() && t.id == draft.id) {
                Some(saved) => *saved = draft.clone(),
                None => triggers.push(draft.clone()),
            }
        }
        let triggers = Arc::new(triggers);
        self.triggers.insert(obj.name.clone(), triggers.clone());
        Ok(triggers)
    }

    /// Есть ли у объекта триггеры на это событие или флоу до него.
    pub async fn has(
        &mut self,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
        timing: Timing,
        event: Event,
    ) -> Result<bool, ApiError> {
        let has_triggers = self.triggers(conn, obj).await?.iter().any(|t| t.fires(timing, event));
        Ok(has_triggers || timing == Timing::Before && before_flows::any(self, conn, obj, event).await?)
    }

    /// Выполняет триггеры объекта на событие для одной записи: восстановление. `record` — запись после операции, `old` — до неё. Отказ — ошибка.
    pub async fn fire(
        &mut self,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
        timing: Timing,
        event: Event,
        record: Value,
        old: Option<&Value>,
    ) -> Result<Value, ApiError> {
        let mut subjects = [Subject::new(record, old.cloned())];
        self.fire_all(conn, obj, timing, event, &mut subjects, true).await?;
        let [subject] = subjects;
        match (subject.error, &self.limit) {
            (Some(error), _) => Err(error),
            (None, Some(limit)) => Err(limit.clone()),
            (None, None) => Ok(subject.record),
        }
    }

    /// Выполняет триггеры объекта на событие для записей пачки в общем порядке
    /// `order`: построчный — для каждой ещё не отклонённой записи, пакетный — один раз
    /// со всеми. Отказ записи ложится в её `error`, и следующие триггеры её не видят;
    /// before-триггеры вставки и обновления меняют поля `record`. Раньше before-триггеров — флоу до сохранения.
    ///
    /// Останавливается после первого отказа, если `stop_at_error`, и после
    /// превышения лимита ([`Run::limit`]). `Err` — только ошибка сервера.
    pub async fn fire_all(
        &mut self,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
        timing: Timing,
        event: Event,
        subjects: &mut [Subject],
        stop_at_error: bool,
    ) -> Result<(), ApiError> {
        if timing == Timing::Before && self.limit.is_none() {
            // `Box` — чтобы будущее рекурсивных сохранений не росло в стеке.
            Box::pin(before_flows::fire(self, conn, obj, event, subjects, stop_at_error)).await?;
        }
        let triggers = self.triggers(conn, obj).await?;
        let editable = timing == Timing::Before && event != Event::Delete;
        let stop = |run: &Run, subjects: &[Subject]| {
            run.limit.is_some() || stop_at_error && subjects.iter().any(|s| s.error.is_some())
        };
        if stop(self, subjects) {
            return Ok(());
        }
        for trigger in triggers.iter().filter(|t| t.fires(timing, event)) {
            let live: Vec<usize> = (0..subjects.len()).filter(|&i| subjects[i].error.is_none()).collect();
            if live.is_empty() {
                break;
            }
            if self.limit.is_some() {
                return Ok(());
            }
            let moment = Moment { obj, trigger, timing, event, editable };
            if trigger.batch {
                self.invoke_batch(conn, &moment, subjects, &live).await?;
            } else {
                for i in live {
                    if self.limit.is_some() {
                        return Ok(());
                    }
                    let result = self.invoke_row(conn, &moment, &mut subjects[i]).await;
                    if let Err(error) = result {
                        if error.status.is_server_error() {
                            return Err(error);
                        }
                        subjects[i].error = Some(error);
                    }
                    if stop(self, subjects) {
                        return Ok(());
                    }
                }
            }
            if stop(self, subjects) {
                return Ok(());
            }
        }
        Ok(())
    }

    /// На ступень глубже: ниже — сохранения из шага флоу. `false` — глубже некуда.
    pub(crate) fn descend(&mut self) -> bool {
        let is_possible = self.depth < MAX_DEPTH;
        self.depth += usize::from(is_possible);
        is_possible
    }

    pub(crate) fn ascend(&mut self) {
        self.depth -= 1;
    }

    /// Отказ «слишком глубоко»; он же — превышенный лимит.
    fn too_deep(&mut self, trigger: &Trigger) -> Option<ApiError> {
        if self.depth < MAX_DEPTH {
            return None;
        }
        let error = ApiError::bad_request(
            "trigger_failed",
            format!(
                "trigger \"{}\" was not run: triggers call each other more than {MAX_DEPTH} levels deep",
                trigger.label
            ),
        );
        self.limit.get_or_insert_with(|| error.clone());
        Some(error)
    }

    /// Вход скрипта: общее для построчного и пакетного.
    async fn input(&mut self, conn: &mut PgConnection, moment: &Moment<'_>) -> Result<Value, ApiError> {
        let Moment { obj, trigger, timing, event, editable } = *moment;
        let writable: Option<Vec<&str>> =
            editable.then(|| obj.fields.iter().filter(|f| !f.read_only).map(|f| f.name.as_str()).collect());
        Ok(json!({
            "object": obj.name,
            "timing": timing.name(),
            "event": event.name(),
            "scope": if trigger.batch { "batch" } else { "record" },
            "writable": writable,
            "user": self.user(conn).await?,
        }))
    }

    /// Построчный триггер на одной записи.
    async fn invoke_row(
        &mut self,
        conn: &mut PgConnection,
        moment: &Moment<'_>,
        subject: &mut Subject,
    ) -> Result<(), ApiError> {
        let trigger = moment.trigger;
        if let Some(error) = self.too_deep(trigger) {
            return Err(error);
        }
        let mut input = self.input(conn, moment).await?;
        input["record"] = subject.record.clone();
        input["old"] = subject.old.clone().unwrap_or(Value::Null);
        let outcome = self.run_script(conn, trigger, input).await?;
        let changes = self.settle(trigger, outcome)?;
        if moment.editable {
            self.apply(conn, moment.obj, &mut subject.record, &changes).await.map_err(|error| trigger.blame(error))?;
        }
        Ok(())
    }

    /// Пакетный триггер: один вызов со всеми живыми записями `live`. Исключение
    /// скрипта (не `fail`) роняет все записи, которые он получил.
    async fn invoke_batch(
        &mut self,
        conn: &mut PgConnection,
        moment: &Moment<'_>,
        subjects: &mut [Subject],
        live: &[usize],
    ) -> Result<(), ApiError> {
        let report = match self.run_batch(conn, moment, subjects, live).await {
            Ok(report) => report,
            Err(error) if error.status.is_server_error() => return Err(error),
            Err(error) => {
                for &i in live {
                    subjects[i].error = Some(error.clone());
                }
                return Ok(());
            }
        };
        for rejection in report["rejected"].as_array().into_iter().flatten() {
            let Some(&i) = rejection["index"].as_u64().and_then(|k| live.get(k as usize)) else { continue };
            // У каждого сообщения своё поле: у сообщения без поля чужого нет.
            let errors: Vec<FieldError> = rejection["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|m| {
                    Some(FieldError {
                        message: m["message"].as_str()?.to_string(),
                        field: m["field"].as_str().map(str::to_string),
                        authored: true,
                        rule: None,
                    })
                })
                .collect();
            subjects[i].error = Some(rejected(errors));
        }
        if moment.editable {
            for (k, &i) in live.iter().enumerate() {
                if subjects[i].error.is_some() {
                    continue;
                }
                let changes = &report["changes"][k];
                let mut record = std::mem::take(&mut subjects[i].record);
                let applied = self.apply(conn, moment.obj, &mut record, changes).await.map_err(|error| moment.trigger.blame(error));
                subjects[i].record = record;
                match applied {
                    Ok(()) => {}
                    Err(error) if error.status.is_server_error() => return Err(error),
                    Err(error) => subjects[i].error = Some(error),
                }
            }
        }
        Ok(())
    }

    async fn run_batch(
        &mut self,
        conn: &mut PgConnection,
        moment: &Moment<'_>,
        subjects: &[Subject],
        live: &[usize],
    ) -> Result<Value, ApiError> {
        let trigger = moment.trigger;
        if let Some(error) = self.too_deep(trigger) {
            return Err(error);
        }
        let mut input = self.input(conn, moment).await?;
        input["records"] = live.iter().map(|&i| subjects[i].record.clone()).collect();
        let old: Map<String, Value> = live
            .iter()
            .filter_map(|&i| {
                let old = subjects[i].old.as_ref()?;
                Some((old["id"].as_str()?.to_string(), old.clone()))
            })
            .collect();
        input["old"] = Value::Object(old);
        let outcome = self.run_script(conn, trigger, input).await?;
        self.settle(trigger, outcome)
    }

    /// Выполняет скрипт на одну ступень глубже.
    async fn run_script(&mut self, conn: &mut PgConnection, trigger: &Trigger, input: Value) -> Result<Outcome, ApiError> {
        self.depth += 1;
        let outcome = self.execute(conn, trigger, input).await;
        self.depth -= 1;
        outcome
    }

    /// Ставит в запись поля, которые изменил before-триггер или флоу, — такими, какими их
    /// сохранит база: следующий триггер получит число, а не строку. Негодное значение
    /// — его ошибка; точка сохранения оставляет транзакцию годной для остальных
    /// записей пачки.
    pub(crate) async fn apply(
        &mut self,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
        record: &mut Value,
        changes: &Value,
    ) -> Result<(), ApiError> {
        if changes.as_object().is_none_or(|c| c.is_empty()) {
            return Ok(());
        }
        let mut savepoint = conn.begin().await?;
        match records::typed(&mut savepoint, obj, changes).await {
            Ok(typed) => {
                savepoint.commit().await?;
                for (name, value) in typed {
                    record[name] = value;
                }
                Ok(())
            }
            Err(error) => {
                savepoint.rollback().await?;
                let mut error = error;
                if error.field.is_none() && !self.is_admin && !error.status.is_server_error() {
                    error.field = Box::pin(self.hidden_failing_field(conn, obj, changes)).await?;
                }
                Err(error)
            }
        }
    }

    /// Превращает итог скрипта в изменения полей (у пакетного — в отчёт
    /// `{changes, rejected}`) или в ошибку операции.
    fn settle(&mut self, trigger: &Trigger, outcome: Outcome) -> Result<Value, ApiError> {
        match outcome {
            Outcome::Done(changes) => match serde_json::from_str(&changes) {
                Ok(changes) => Ok(changes),
                // Скрипт добрался до внутренностей движка: отказ этого сохранения, а не сервера.
                Err(_) => {
                    self.settle(trigger, Outcome::Failed(ScriptError::ours("the record it returned cannot be read")))
                }
            },
            Outcome::Rejected { message, field } => {
                let mut error = ApiError::bad_request("trigger_rejected", message).authored();
                error.field = field;
                Err(error)
            }
            Outcome::Failed(error) => {
                let message = failed(trigger, &error);
                tracing::warn!("{message}");
                let foreign = error.foreign.clone();
                self.note_draft_error(trigger, error);
                let error = ApiError { foreign, ..ApiError::bad_request("trigger_failed", message) };
                // Скрипт остановлен по времени: срок на пачку вышел.
                if self.deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                    self.limit.get_or_insert_with(|| error.clone());
                }
                Err(error)
            }
            Outcome::Nested(error) => {
                let (message, foreign) = (error.message.clone(), error.foreign.clone());
                self.note_draft_error(trigger, error);
                Err(ApiError { foreign, ..ApiError::bad_request("trigger_failed", message) })
            }
            Outcome::Limit(error) => {
                // Своё обращение сверх лимита называет этот триггер, вложенное уже названо.
                let message = if error.message == CALLS_MESSAGE {
                    failed(trigger, &error)
                } else {
                    error.message.clone()
                };
                self.note_draft_error(trigger, error);
                let error = ApiError::bad_request("trigger_limit", message);
                // Остальные записи пачки получат ошибку с именем триггера, а не голый отказ.
                if self.limit.as_ref().is_none_or(|limit| limit.message == CALLS_MESSAGE) {
                    self.limit = Some(error.clone());
                }
                Err(error)
            }
        }
    }

    fn note_draft_error(&mut self, trigger: &Trigger, error: ScriptError) {
        if self.draft.as_ref().is_some_and(|(_, draft)| draft.id == trigger.id) {
            self.draft_error = Some(error);
        }
    }

    /// Выполняет скрипт в отдельном потоке и отвечает на его обращения к базе.
    async fn execute(
        &mut self,
        conn: &mut PgConnection,
        trigger: &Trigger,
        input: Value,
    ) -> Result<Outcome, ApiError> {
        let compiled = match trigger.compiled() {
            Ok(compiled) => compiled,
            Err(error) => return Ok(Outcome::Failed(error)),
        };
        let deadline = self.start_deadline(conn).await?;
        let time_limit = self.time_limit;
        let (sender, mut requests) = mpsc::unbounded_channel::<(String, oneshot::Sender<String>)>();
        let running = tokio::task::spawn_blocking(move || {
            script::execute(&compiled, &input.to_string(), deadline, time_limit, move |request| {
                let (reply, answer) = oneshot::channel();
                sender.send((request, reply)).ok()?;
                answer.blocking_recv().ok()
            })
        });
        // Канал закроется, когда скрипт закончит. Если прервут сам запрос, скрипт
        // не дождётся ответа и остановится.
        while let Some((request, reply)) = requests.recv().await {
            let answer = match self.call(conn, trigger, &request).await {
                Ok(value) => json!({ "value": value }),
                // Повторить надо весь запрос: скрипту, который перехватил бы такой отказ, решать нечего. Без ответа он остановится.
                Err(e) if e.code == FLOWS_BUSY => return Err(e),
                Err(e) => json!({ "error": { "message": e.message, "code": e.code, "field": e.field, "index": e.index, "foreign": e.foreign_text() } }),
            };
            let _ = reply.send(answer.to_string());
        }
        running.await.map_err(|e| {
            tracing::error!(error = %e, trigger = %trigger.label, "the script engine crashed");
            ApiError::bad_request("trigger_failed", format!("trigger \"{}\" crashed", trigger.label))
        })
    }

    /// Ещё одно обращение к базе из скрипта или флоу.
    pub(crate) fn count_call(&mut self) -> Result<(), ApiError> {
        self.calls += 1;
        if self.calls <= MAX_CALLS {
            return Ok(());
        }
        let error = ApiError::bad_request("trigger_limit", CALLS_MESSAGE);
        self.limit.get_or_insert_with(|| error.clone());
        Err(error)
    }

    /// Обращение кончилось: `was` — сколько изменений было до него. Откатанные вложенные изменения не в счёт.
    pub(crate) fn settle_call(&mut self, was: usize, done: Result<bool, &ApiError>) {
        match done {
            Ok(has_written) => self.writes += usize::from(has_written),
            Err(error) => {
                self.writes = was;
                if matches!(error.code.as_ref(), "conflict" | before_flows::UNAVAILABLE) {
                    self.passing = Some(error.clone());
                }
            }
        }
    }

    /// Одно обращение скрипта. Точка сохранения оставляет транзакцию годной, если
    /// скрипт перехватит ошибку, и отменяет то, что успела сделать неудавшаяся операция.
    ///
    /// Тип записан явно, потому что вызов рекурсивный: операция запускает свои триггеры.
    fn call<'a>(
        &'a mut self,
        conn: &'a mut PgConnection,
        trigger: &'a Trigger,
        request: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Value, ApiError>> + Send + 'a>> {
        Box::pin(async move {
            let call: Call = serde_json::from_str(request)
                .map_err(|e| ApiError::bad_request("invalid_body", format!("wrong arguments: {e}")))?;
            if let Call::Log { text } = call {
                self.write_log(&trigger.label, text);
                return Ok(Value::Null);
            }
            self.count_call()?;
            let mutating = matches!(call, Call::Insert { .. } | Call::Update { .. } | Call::Delete { .. });
            let writes = self.writes;
            let object = call.object().map(str::to_string);
            let mut savepoint = conn.begin().await?;
            let result = Box::pin(self.perform(&mut savepoint, trigger, call)).await;
            match result {
                Ok(value) => {
                    savepoint.commit().await?;
                    // Пустой массив ничего не меняет.
                    self.settle_call(writes, Ok(mutating && value.as_array().is_none_or(|list| !list.is_empty())));
                    Ok(value)
                }
                Err(e) => {
                    savepoint.rollback().await?;
                    self.settle_call(writes, Err(&e));
                    // Скрипт видит код и поле отказа, но текст про поле, скрытое от пользователя
                    // запуска, получает общий: иначе он дошёл бы до пользователя в `trigger_failed`.
                    match object {
                        Some(object) if !self.is_admin => Err(Box::pin(self.generic_for_user(conn, object, e)).await?),
                        _ => Err(e),
                    }
                }
            }
        })
    }

    async fn perform(&mut self, conn: &mut PgConnection, trigger: &Trigger, call: Call) -> Result<Value, ApiError> {
        let access = self.system_access(conn).await?;
        let own = if trigger.batch { "records" } else { "record" };
        let refusal = format!("this record is being saved right now: change the fields of `{own}` instead");
        let check_free = |run: &Run, id: &str| run.check_free(id, &refusal);
        match call {
            Call::Log { .. } => unreachable!("handled before"),
            Call::Label { name } => Ok(Value::String(crate::translations::label(conn, &name).await?)),
            Call::Get { object, id } => {
                let obj = self.object(conn, &object).await?;
                Ok(records::raw_record(conn, &obj, &id).await?.unwrap_or(Value::Null))
            }
            Call::Query { object, selection } => {
                let obj = self.object(conn, &object).await?;
                let limit = selection.limit.unwrap_or(MAX_QUERY);
                if !(1..=MAX_QUERY).contains(&limit) {
                    return Err(ApiError::bad_request(
                        "invalid_parameter",
                        format!("limit must be between 1 and {MAX_QUERY}"),
                    ));
                }
                let offset = selection.offset.unwrap_or(0).max(0);
                let sort = selection.sort.clone().unwrap_or_else(|| "name".to_string());
                let (wanted, filter) = selection.filters()?;
                let found = Selection::new(&obj, &access)
                    .filter(conn, &wanted, "UTC")
                    .await?
                    .filter(conn, &filter, "UTC")
                    .await?
                    .sort(conn, &sort)
                    .await?
                    .fetch(conn, limit, offset)
                    .await?;
                Ok(Value::Array(found))
            }
            Call::Count { object, selection } => {
                let obj = self.object(conn, &object).await?;
                let (wanted, filter) = selection.filters()?;
                let count = Selection::new(&obj, &access)
                    .filter(conn, &wanted, "UTC")
                    .await?
                    .filter(conn, &filter, "UTC")
                    .await?
                    .count(conn)
                    .await?;
                Ok(count.into())
            }
            Call::Insert { object, values: Value::Array(list) } => {
                let obj = self.object(conn, &object).await?;
                let entries = list.into_iter().map(|body| Entry { id: None, body }).collect();
                self.save_many(conn, &access, &obj, entries).await
            }
            Call::Insert { object, values } => {
                let obj = self.object(conn, &object).await?;
                Ok(without_access(records::insert_record(conn, self, &access, &obj, &values).await?))
            }
            Call::Update { object, id: Some(id), values } => {
                check_free(self, &id)?;
                let obj = self.object(conn, &object).await?;
                Ok(without_access(records::update_record(conn, self, &access, &obj, &id, &values).await?))
            }
            Call::Update { object, id: None, values } => {
                let Value::Array(list) = values else {
                    return Err(ApiError::bad_request("invalid_body", "db.update needs the id of the record"));
                };
                let mut entries = Vec::with_capacity(list.len());
                for (index, item) in list.into_iter().enumerate() {
                    let at = |error: ApiError| ApiError { index: Some(index), ..error };
                    let Value::Object(mut body) = item else {
                        return Err(at(ApiError::bad_request("invalid_body", "each record must be an object with an id")));
                    };
                    let Some(Value::String(id)) = body.remove("id") else {
                        return Err(at(ApiError::bad_request("invalid_body", "each record must have the id as text")));
                    };
                    check_free(self, &id).map_err(at)?;
                    entries.push(Entry { id: Some(id), body: Value::Object(body) });
                }
                let obj = self.object(conn, &object).await?;
                self.save_many(conn, &access, &obj, entries).await
            }
            Call::Delete { object, id: OneOrMany::One(id) } => {
                check_free(self, &id)?;
                let obj = self.object(conn, &object).await?;
                records::delete_record(conn, self, &access, &obj, &id).await?;
                Ok(Value::Null)
            }
            Call::Delete { object, id: OneOrMany::Many(ids) } => {
                for (index, id) in ids.iter().enumerate() {
                    check_free(self, id).map_err(|error| ApiError { index: Some(index), ..error })?;
                }
                let obj = self.object(conn, &object).await?;
                let options = batch::Options::all_or_none(&access);
                let deleted = self.run_many(conn, &obj, &options.to_delete(), batch::deletions(ids)).await?;
                Ok(json!(deleted))
            }
        }
    }

    /// `db.insert`/`db.update` с массивом: ответ — сохранённые записи по порядку.
    async fn save_many(
        &mut self,
        conn: &mut PgConnection,
        access: &Access,
        obj: &ObjectMeta,
        entries: Vec<Entry>,
    ) -> Result<Value, ApiError> {
        let ids = self.run_many(conn, obj, &batch::Options::all_or_none(access), entries).await?;
        let saved = batch::read_records(conn, obj, &ids).await?;
        let mut list = Vec::with_capacity(ids.len());
        for (index, id) in ids.iter().enumerate() {
            let record = saved.get(id).cloned().ok_or_else(|| ApiError {
                index: Some(index),
                ..ApiError::bad_request("trigger_failed", "a trigger deleted this record while it was being saved")
            })?;
            list.push(record);
        }
        Ok(Value::Array(list))
    }

    /// Массив в `db.insert`/`db.update`/`db.delete`: одна пачка, всё или ничего. Ошибка — первой
    /// упавшей записи, с её номером `index`; ответ — Id записей по порядку.
    async fn run_many(
        &mut self,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
        options: &batch::Options<'_>,
        entries: Vec<Entry>,
    ) -> Result<Vec<String>, ApiError> {
        if entries.is_empty() {
            return Ok(Vec::new());
        }
        if entries.len() > batch::MAX_RECORDS {
            return Err(ApiError::bad_request(
                "invalid_body",
                format!("db.insert, db.update and db.delete take at most {} records at once", batch::MAX_RECORDS),
            ));
        }
        if let Some((first, second)) = batch::repeated_id(&entries) {
            return Err(ApiError { index: Some(second), ..batch::duplicate_id(first, second) });
        }
        let results = batch::save(conn, self, obj, options, &entries).await?;
        let mut ids = Vec::with_capacity(results.len());
        let mut rolled_back = None;
        for (index, result) in results.into_iter().enumerate() {
            match result {
                Ok(done) => ids.push(done.id),
                Err(error) if error.code == batch::ROLLED_BACK => rolled_back = rolled_back.or(Some((index, error))),
                Err(error) => return Err(ApiError { index: Some(index), ..error }),
            }
        }
        if let Some((index, error)) = rolled_back {
            return Err(ApiError { index: Some(index), ..error });
        }
        Ok(ids)
    }

    fn write_log(&mut self, trigger: &str, text: String) {
        let text: String = text.chars().take(MAX_LOG_CHARS).collect();
        tracing::info!(trigger, "{text}");
        if self.log.len() < MAX_LOG {
            self.log.push((trigger.to_string(), text));
        }
    }
}

/// Отказ записи словами администратора; у каждого сообщения — своё поле.
pub(crate) fn rejected(mut errors: Vec<FieldError>) -> ApiError {
    if errors.len() != 1 {
        return ApiError::several("trigger_rejected", errors);
    }
    let FieldError { message, field, .. } = errors.remove(0);
    ApiError { field, ..ApiError::bad_request("trigger_rejected", message).authored() }
}

/// Ключ `_access` — для клиента, скрипту он не нужен.
fn without_access(mut record: Value) -> Value {
    if let Some(fields) = record.as_object_mut() {
        fields.remove("_access");
    }
    record
}

/// Где и когда вызывается триггер.
#[derive(Clone, Copy)]
struct Moment<'a> {
    obj: &'a ObjectMeta,
    trigger: &'a Trigger,
    timing: Timing,
    event: Event,
    /// Можно ли менять поля записи: before-триггеры вставки и обновления.
    editable: bool,
}

impl Trigger {
    /// Скрипт, готовый к выполнению: разбирается при первом вызове, один раз на всё сохранение ([`Run::triggers`]).
    fn compiled(&self) -> Result<Arc<Compiled>, ScriptError> {
        self.compiled.get_or_init(|| script::compile(&self.source).map(Arc::new)).clone()
    }

    fn fires(&self, timing: Timing, event: Event) -> bool {
        self.timing == timing.name() && self.events.iter().any(|e| e == event.name())
    }

    /// Ошибка в значениях, которые поставил триггер, — ошибка триггера.
    fn blame(&self, error: ApiError) -> ApiError {
        ApiError { message: format!("trigger \"{}\": {}", self.label, error.message), ..error }
    }
}

/// Обращение скрипта к серверу, см. `prelude.js`.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Call {
    Log {
        text: String,
    },
    /// Своя надпись администратора на языке запроса.
    Label {
        name: String,
    },
    Get {
        object: String,
        id: String,
    },
    Query {
        object: String,
        #[serde(flatten)]
        selection: CallSelection,
    },
    Count {
        object: String,
        #[serde(flatten)]
        selection: CallSelection,
    },
    Insert {
        object: String,
        values: Value,
    },
    /// Без `id`, с массивом `values` — правка нескольких записей, у каждой свой `id`.
    Update {
        object: String,
        #[serde(default)]
        id: Option<String>,
        values: Value,
    },
    /// Массив `id` — удаление нескольких записей.
    Delete {
        object: String,
        id: OneOrMany,
    },
}

#[derive(Deserialize)]
#[serde(untagged, expecting = "the id must be text or an array of texts")]
enum OneOrMany {
    One(String),
    Many(Vec<String>),
}

impl Call {
    /// Объект, к которому обращается скрипт.
    fn object(&self) -> Option<&str> {
        match self {
            Call::Log { .. } | Call::Label { .. } => None,
            Call::Get { object, .. }
            | Call::Query { object, .. }
            | Call::Count { object, .. }
            | Call::Insert { object, .. }
            | Call::Update { object, .. }
            | Call::Delete { object, .. } => Some(object),
        }
    }
}

#[derive(Deserialize)]
struct CallSelection {
    #[serde(rename = "where")]
    wanted: Value,
    filter: Value,
    sort: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

impl CallSelection {
    fn filters(self) -> Result<(Filter, Filter), ApiError> {
        Ok((Filter::from_json(json!({ "conditions": self.wanted }))?, Filter::from_json(self.filter)?))
    }
}

// ---------------------------------------------------------------------------
// Настройка триггеров; всё — только для администратора
// ---------------------------------------------------------------------------

const TRIGGER_JSON: &str = "jsonb_build_object(
    'id', t.id, 'label', t.label, 'active', t.is_active, 'timing', t.timing, 'events', t.events, 'scope', t.scope,
    'order', t.sort_order, 'source', t.source, 'last_modified_date', t.last_modified_date,
    'last_modified_by', (SELECT u.name FROM crm.app_user u WHERE u.id = t.last_modified_by_id))";

fn yes() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TriggerBody {
    label: String,
    #[serde(default = "yes")]
    active: bool,
    /// `before` или `after`.
    timing: String,
    /// `insert`, `update`, `delete`, `undelete`.
    events: Vec<String>,
    /// Порядок среди триггеров объекта.
    #[serde(default)]
    order: i32,
    /// `record` — для каждой записи пачки, `batch` — один раз на всю пачку.
    #[serde(default = "record_scope")]
    scope: String,
    source: String,
}

fn record_scope() -> String {
    "record".to_string()
}

fn check_scope(scope: &str) -> Result<(), ApiError> {
    if matches!(scope, "record" | "batch") {
        Ok(())
    } else {
        Err(invalid("scope must be \"record\" or \"batch\"", "scope"))
    }
}

fn invalid(message: impl Into<String>, field: &str) -> ApiError {
    ApiError::bad_request("validation_failed", message).with_field(field)
}

/// Ошибка черновика на языке пользователя; слова движка и триггера — как есть.
fn shown(error: &ScriptError) -> String {
    crate::language::but(&error.message, error.foreign.as_deref())
}

fn failed(trigger: &Trigger, error: &ScriptError) -> String {
    let (label, message) = (&trigger.label, &error.message);
    match error.line {
        Some(line) => format!("trigger \"{label}\" failed on line {line}: {message}"),
        None => format!("trigger \"{label}\" failed: {message}"),
    }
}

/// Негодный скрипт обнаружится при сохранении, а не у пользователя.
fn check_source(source: &str) -> Result<(), ApiError> {
    if source.chars().count() > 100_000 {
        return Err(invalid("the code is longer than 100000 characters", "source"));
    }
    script::compile(source)
        .map(|_| ())
        .map_err(|e| ApiError { line: e.line, foreign: e.foreign.clone(), ..ApiError::bad_request("invalid_script", e.to_string()).with_field("source") })
}

fn check_moment(timing: &str, events: &[String]) -> Result<(), ApiError> {
    if !matches!(timing, "before" | "after") {
        return Err(invalid("timing must be \"before\" or \"after\"", "timing"));
    }
    if events.is_empty() {
        return Err(invalid("choose at least one event", "events"));
    }
    let mut seen = HashSet::new();
    for event in events {
        if !matches!(event.as_str(), "insert" | "update" | "delete" | "undelete") {
            return Err(invalid(format!("unknown event \"{event}\""), "events"));
        }
        if !seen.insert(event) {
            return Err(invalid(format!("event \"{event}\" is listed twice"), "events"));
        }
    }
    if timing == "before" && seen.contains(&"undelete".to_string()) {
        return Err(invalid("\"undelete\" is only available after the record is restored", "events"));
    }
    Ok(())
}

impl TriggerBody {
    /// Проверяет всё и возвращает имя без лишних пробелов.
    fn check(&self) -> Result<String, ApiError> {
        let label = self.label.trim().to_string();
        if !(1..=80).contains(&label.chars().count()) {
            return Err(invalid("the name must have 1 to 80 characters", "label"));
        }
        check_moment(&self.timing, &self.events)?;
        check_scope(&self.scope)?;
        check_source(&self.source)?;
        Ok(label)
    }
}

fn trigger_not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("trigger \"{id}\" not found"))
}

fn save_error(err: sqlx::Error, label: &str) -> ApiError {
    if err.as_database_error().and_then(|e| e.constraint()) == Some("record_trigger_label_key") {
        return ApiError::conflict("duplicate_value", format!("a trigger named \"{label}\" already exists"))
            .with_field("label");
    }
    err.into()
}

pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let triggers: Value = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT coalesce(jsonb_agg({TRIGGER_JSON} ORDER BY t.sort_order, lower(t.label)), '[]'::jsonb)
           FROM crm.record_trigger t WHERE t.object_rel = $1::regclass"
    )))
    .bind(obj.table())
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "triggers": triggers })))
}

pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<TriggerBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_admin()?;
    let label = body.check()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let created: Value = sqlx::query_scalar(AssertSqlSafe(format!(
        "INSERT INTO crm.record_trigger AS t
                (object_rel, label, is_active, timing, events, sort_order, source, last_modified_by_id, scope)
         VALUES ($1::regclass, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING {TRIGGER_JSON}"
    )))
    .bind(obj.table())
    .bind(&label)
    .bind(body.active)
    .bind(&body.timing)
    .bind(&body.events)
    .bind(body.order)
    .bind(&body.source)
    .bind(&user.id)
    .bind(&body.scope)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| save_error(e, &label))?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(created)))
}

pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
    ApiJson(body): ApiJson<TriggerBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let label = body.check()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let updated: Option<Value> = sqlx::query_scalar(AssertSqlSafe(format!(
        "UPDATE crm.record_trigger AS t
            SET label = $3, is_active = $4, timing = $5, events = $6, sort_order = $7, source = $8,
                last_modified_by_id = $9, last_modified_date = now(), scope = $10
          WHERE t.id::text = $1 AND t.object_rel = $2::regclass
         RETURNING {TRIGGER_JSON}"
    )))
    .bind(&id)
    .bind(obj.table())
    .bind(&label)
    .bind(body.active)
    .bind(&body.timing)
    .bind(&body.events)
    .bind(body.order)
    .bind(&body.source)
    .bind(&user.id)
    .bind(&body.scope)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| save_error(e, &label))?;
    tx.commit().await?;
    updated.map(Json).ok_or_else(|| trigger_not_found(&id))
}

pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let deleted =
        sqlx::query("DELETE FROM crm.record_trigger WHERE id::text = $1 AND object_rel = $2::regclass")
            .bind(&id)
            .bind(obj.table())
            .execute(&mut *tx)
            .await?
            .rows_affected();
    tx.commit().await?;
    if deleted == 0 { Err(trigger_not_found(&id)) } else { Ok(StatusCode::NO_CONTENT) }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TestBody {
    /// Id сохранённого триггера, вместо которого выполняется черновик.
    id: Option<String>,
    timing: String,
    /// Событие, которое надо воспроизвести.
    event: String,
    /// Вид черновика: `record` (по умолчанию) или `batch` — тогда он получит
    /// `records` из одной записи-образца.
    #[serde(default = "record_scope")]
    scope: String,
    source: String,
    /// Запись: её меняют, удаляют или, при `insert`, берут за образец новой.
    record_id: Option<String>,
    /// Новые значения полей — для `insert` и `update`.
    #[serde(default)]
    values: Map<String, Value>,
}

/// `POST /api/objects/{object}/triggers/test` — выполняет настоящую операцию с
/// черновиком вместо сохранённого триггера, показывает итог и всё отменяет.
/// Остальные действующие триггеры при этом тоже срабатывают.
pub async fn test(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<TestBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    check_moment(&body.timing, std::slice::from_ref(&body.event))?;
    check_scope(&body.scope)?;
    if let Err(error) = script::compile(&body.source) {
        return Ok(Json(json!({
            "error": { "message": shown(&error), "line": error.line, "field": null }, "log": [], "changes": [],
        })));
    }
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    let sample = match body.record_id.as_deref().filter(|id| !id.is_empty()) {
        Some(id) => Some(records::raw_record(&mut tx, &obj, id).await?.ok_or_else(|| {
            ApiError::not_found(format!("record \"{id}\" not found")).with_field("record_id")
        })?),
        None if body.event == "insert" => None,
        None => return Err(invalid("choose a record to test on", "record_id")),
    };
    let id = sample.as_ref().and_then(|r| r["id"].as_str()).unwrap_or_default().to_string();
    if body.event == "undelete" {
        // Удаление — только подготовка: его триггеры к проверке не относятся.
        sqlx::query("SELECT crm.delete_record($1)").bind(&id).execute(&mut *tx).await?;
    }

    let mut run = Run::new(&user).in_time_zone(&zone);
    let draft = Trigger {
        id: body.id,
        label: "Draft".to_string(),
        timing: body.timing,
        events: vec![body.event.clone()],
        source: body.source,
        batch: body.scope == "batch",
        compiled: OnceLock::new(),
    };
    run.draft = Some((obj.name.clone(), draft));
    let mut values = body.values;
    let result = match body.event.as_str() {
        "insert" => {
            // Новая запись — копия образца: всё, что можно задать самому.
            for field in obj.fields.iter().filter(|f| !f.read_only) {
                if let Some(value) = sample.as_ref().and_then(|s| s.get(&field.name)).filter(|v| !v.is_null()) {
                    values.entry(&field.name).or_insert_with(|| value.clone());
                }
            }
            records::insert_record(&mut tx, &mut run, &access, &obj, &Value::Object(values)).await.map(Some)
        }
        "update" => {
            // Без новых значений — сохранение записи такой, какая она есть.
            if values.is_empty()
                && let Some(field) = obj.fields.iter().find(|f| !f.read_only)
                && let Some(value) = sample.as_ref().and_then(|s| s.get(&field.name))
            {
                values.insert(field.name.clone(), value.clone());
            }
            records::update_record(&mut tx, &mut run, &access, &obj, &id, &Value::Object(values)).await.map(Some)
        }
        "delete" => records::delete_record(&mut tx, &mut run, &access, &obj, &id).await.map(|()| None),
        _ => records::undelete_record(&mut tx, &mut run, &access, &obj, &id).await.map(|_| None),
    };
    // Проверка ничего не сохраняет.
    tx.rollback().await?;

    let log: Vec<Value> =
        run.log.iter().map(|(trigger, text)| json!({ "trigger": trigger, "text": text })).collect();
    let (changes, error) = match result {
        Ok(saved) => {
            let before = if body.event == "insert" { None } else { sample.as_ref() };
            let changes: Vec<Value> = obj
                .fields
                .iter()
                .filter(|f| !f.system || f.name == "name")
                .filter_map(|f| {
                    let to = saved.as_ref()?.get(&f.name).cloned().unwrap_or_default();
                    let from = before.and_then(|b| b.get(&f.name)).cloned().unwrap_or_default();
                    (from != to).then(|| json!({ "field": f.name, "from": from, "to": to }))
                })
                .collect();
            (changes, Value::Null)
        }
        Err(e) => {
            // Ошибку черновика мог перехватить другой скрипт, а помешало что-то ещё.
            let own = run.draft_error.filter(|own| e.message.ends_with(&own.message));
            let line = own.as_ref().and_then(|own| own.line);
            let message = own.map_or_else(|| e.said(), |own| shown(&own));
            (Vec::new(), json!({ "message": message, "line": line, "field": e.field }))
        }
    };
    Ok(Json(json!({ "error": error, "log": log, "changes": changes })))
}
