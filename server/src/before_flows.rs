//! Флоу до сохранения (MC-74, контракт — `docs/flows.md`): вся группа пачки — один вызов, и сохранение ждёт ответа. Флоу
//! меняет поля записей или отклоняет их, как before-триггер, и идёт раньше триггеров: [`Run::fire_all`].
//!
//! Флоу встроенного Flowman вызывают функцией (MC-84), подключённого — по сети.
//!
//! Сбой вызова — отказ записям либо, по настройке, сохранение без флоу; отказ самого флоу действует всегда. В журнал и в
//! текст ошибки не идут ни слова Flowman, ни адрес, ни данные.

use std::pin::pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use flowman_client::{Called, Error, Note};
use flowman_server::{Cause, Refused};
use serde::de::{DeserializeOwned, Error as _};
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value, json};
use sqlx::{Acquire, PgConnection};
use tokio::time::{sleep_until, timeout};

use crate::batch::same_value;
use crate::error::{ApiError, FieldError};
use crate::filter::Moment;
use crate::flowman::{Chain, Link};
use crate::{flow_condition, flow_steps};
use crate::meta::ObjectMeta;
use crate::records::check_references;
use crate::rules::known_zone;
use crate::triggers::{Event, Run, Subject, rejected};

/// Записей в одном вызове.
const MAX_RECORDS: usize = 200;
/// Байт в записях одного вызова; запись больше этого идёт одна.
const MAX_BYTES: usize = 4 << 20;
/// Сколько ждут одного ответа; и не больше половины срока пачки: сохранению без флоу тоже нужно время.
const LONGEST_CALL: Duration = Duration::from_secs(5);
const LONGEST_REASON: usize = 1000;
/// Код отказа записи, которой флоу сейчас не ответил.
pub(crate) const UNAVAILABLE: &str = "flow_unavailable";
/// Уход в корзину и возврат — свои события, а метки времени меняются всегда.
const NOT_A_CHANGE: [&str; 4] = ["is_deleted", "last_modified_by_id", "last_modified_date", "system_modstamp"];

#[derive(sqlx::FromRow)]
struct Flow {
    id: String,
    label: String,
    events: Vec<String>,
    watched_fields: Vec<String>,
    sent_fields: Vec<String>,
    flow_id: i64,
    /// Флоу встроенного Flowman.
    is_own: bool,
    /// Сбой вызова сохранению не мешает.
    is_optional: bool,
    condition: Option<Value>,
}

/// Флоу объекта до сохранения, по названию.
pub(crate) struct Flows {
    list: Vec<Flow>,
    /// Подключённый Flowman.
    link: Option<Link>,
    /// Колонки таблицы: у формул и отметок просмотра правки не ищут.
    columns: Vec<String>,
    /// Время транзакции.
    at: String,
}

fn event_name(event: Event) -> Option<&'static str> {
    match event {
        Event::Insert => Some("created"),
        Event::Update => Some("changed"),
        Event::Delete => Some("deleted"),
        // Возврат из корзины before-триггеров не вызывает.
        Event::Undelete => None,
    }
}

/// `None` — таких флоу у объекта нет.
async fn load(run: &mut Run, conn: &mut PgConnection, obj: &ObjectMeta) -> Result<Option<Arc<Flows>>, ApiError> {
    if let Some(flows) = run.before_flows.get(&obj.name) {
        return Ok(flows.clone());
    }
    let list: Vec<Flow> = sqlx::query_as(
        "SELECT id::text, label, events, watched_fields, sent_fields, flow_id, is_own, on_failure = 'skip' AS is_optional, condition FROM crm.flow_subscription
          WHERE object_rel = $1::regclass AND kind = 'before' AND is_active AND ignored_user_id IS DISTINCT FROM $2
          ORDER BY lower(label), id",
    )
    .bind(obj.table())
    .bind(run.user_id())
    .fetch_all(&mut *conn)
    .await?;
    let flows = if list.is_empty() {
        None
    } else {
        let (url, token, columns, at): (Option<String>, Option<String>, _, _) = sqlx::query_as(
            r#"SELECT url, token,
                      ARRAY(SELECT attname::text FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped),
                      to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
                 FROM (SELECT) one LEFT JOIN crm.flowman_connection ON true"#,
        )
        .bind(obj.table())
        .fetch_one(conn)
        .await?;
        let link = url.zip(token).map(|(url, token)| Link { url, token });
        Some(Arc::new(Flows { list, link, columns, at }))
    };
    run.before_flows.insert(obj.name.clone(), flows.clone());
    Ok(flows)
}

/// Есть ли у объекта флоу до этого события. При проверке черновика триггера флоу не вызывают.
pub(crate) async fn any(run: &mut Run, conn: &mut PgConnection, obj: &ObjectMeta, event: Event) -> Result<bool, ApiError> {
    if run.is_draft() {
        return Ok(false);
    }
    let flows = load(run, conn, obj).await?;
    Ok(flows.is_some_and(|flows| flows.list.iter().any(|flow| flow.starts_on(event, run.flowman.chain()))))
}

impl Flow {
    /// Флоу, который сам привёл к этой правке, она не запускает.
    fn starts_on(&self, event: Event, chain: &Chain) -> bool {
        let is_cause = self.is_own && chain.flows().contains(&self.flow_id);
        !is_cause && event_name(event).is_some_and(|name| self.events.iter().any(|event| event == name))
    }

    /// Что изменили из полей, за которыми следят; не названы — из любых.
    fn changed<'a>(&'a self, columns: &'a [String], subject: &Subject) -> Vec<&'a str> {
        let Some(old) = &subject.old else { return Vec::new() };
        let fields = if self.watched_fields.is_empty() { columns } else { &self.watched_fields };
        let fields = fields.iter().map(String::as_str).filter(|field| !NOT_A_CHANGE.contains(field));
        fields.filter(|field| !same_value(&old[*field], &subject.record[*field])).collect()
    }

    /// Каким из этих записей подходит условие: по значениям, которые вот-вот запишутся.
    async fn matching(
        &self,
        run: &mut Run,
        conn: &mut PgConnection,
        obj: &ObjectMeta,
        event: Event,
        subjects: &[Subject],
        candidates: &[(usize, Vec<&str>)],
    ) -> Result<Vec<bool>, ApiError> {
        let Some(condition) = self.condition.as_ref().filter(|_| !candidates.is_empty()) else { return Ok(vec![true; candidates.len()]) };
        let list = |value: fn(&Subject) -> &Value| Value::from_iter(candidates.iter().map(|&(i, _)| value(&subjects[i]).clone())).to_string();
        let (records, old) = (list(|subject| &subject.record), list(|subject| subject.old.as_ref().unwrap_or(&Value::Null)));
        let moment = if event == Event::Delete { Moment::Delete } else { Moment::Save };
        let system = run.system_access(conn).await?;
        let zone = known_zone(conn, &run.time_zone).await?;
        let mut savepoint = conn.begin().await?;
        let found = flow_condition::matching(&mut savepoint, &system, obj, condition, moment, zone, records, old).await;
        match &found {
            Ok(_) => savepoint.commit().await?,
            Err(_) => savepoint.rollback().await?,
        }
        found
    }

    /// Запись вызова, без номера.
    fn payload(&self, event: Event, subject: &Subject, changed: &[&str]) -> Value {
        let values = |record: &Value| self.sent_fields.iter().map(|field| (field.clone(), record[field].clone())).collect::<Map<_, _>>();
        let old = subject.old.as_ref().filter(|_| event == Event::Update).map(values);
        json!({ "record_id": subject.record["id"], "changed": changed, "record": values(&subject.record), "old": old })
    }
}

/// Вызывает флоу объекта по очереди: каждый следующий видит поля, которые поставил прежний. Останавливается, как
/// [`Run::fire_all`]: после первого отказа, если `stop_at_error`, и когда срок пачки вышел.
pub(crate) async fn fire(
    run: &mut Run,
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    event: Event,
    subjects: &mut [Subject],
    stop_at_error: bool,
) -> Result<(), ApiError> {
    if !any(run, conn, obj, event).await? {
        return Ok(());
    }
    let Some(flows) = load(run, conn, obj).await? else { return Ok(()) };
    let was_waiting = run.flow_place.is_some();
    let fired = ask_all(run, conn, obj, &flows, event, subjects, stop_at_error).await;
    if !was_waiting {
        run.flow_place = None;
    }
    fired
}

async fn ask_all(
    run: &mut Run,
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    flows: &Flows,
    event: Event,
    subjects: &mut [Subject],
    stop_at_error: bool,
) -> Result<(), ApiError> {
    let chain = run.flowman.chain().clone();
    for flow in flows.list.iter().filter(|flow| flow.starts_on(event, &chain)) {
        let mut watched = Vec::new();
        for (i, subject) in subjects.iter().enumerate().filter(|(_, subject)| subject.error.is_none()) {
            let changed = if event == Event::Update { flow.changed(&flows.columns, subject) } else { Vec::new() };
            if event != Event::Update || !changed.is_empty() {
                watched.push((i, changed));
            }
        }
        let matching = match flow.matching(run, conn, obj, event, subjects, &watched).await {
            Ok(matching) => matching,
            Err(error) if error.status.is_server_error() => return Err(error),
            Err(error) => {
                tracing::warn!("flow {} before a save: its condition cannot be checked ({})", flow.id, error.code);
                if !flow.is_optional {
                    let error = ApiError::bad_request("trigger_failed", format!("the condition of flow \"{}\" cannot be checked", flow.label));
                    watched.iter().for_each(|&(i, _)| subjects[i].error = Some(error.clone()));
                }
                vec![false; watched.len()]
            }
        };
        let matching = watched.into_iter().zip(matching).filter(|(_, matches)| *matches);
        let records = matching.map(|((i, changed), _)| (i, flow.payload(event, &subjects[i], &changed))).collect();
        for part in parts(records) {
            if run.flow_place.is_none() {
                // Место — на всю очередь флоу: начатую не бросают на полпути.
                run.flow_place = Some(run.flowman.place().await?);
            }
            call(run, conn, obj, flows, flow, event, subjects, part).await?;
            if run.limit().is_some() {
                return Ok(());
            }
        }
        if stop_at_error && subjects.iter().any(|subject| subject.error.is_some()) {
            return Ok(());
        }
    }
    Ok(())
}

/// Делит записи на вызовы по [`MAX_RECORDS`] и [`MAX_BYTES`].
fn parts(records: Vec<(usize, Value)>) -> Vec<Vec<(usize, Value)>> {
    let mut parts: Vec<Vec<(usize, Value)>> = Vec::new();
    let mut size = 0;
    for record in records {
        let own = record.1.to_string().len();
        size += own;
        match parts.last_mut() {
            Some(part) if part.len() < MAX_RECORDS && size <= MAX_BYTES => part.push(record),
            _ => {
                size = own;
                parts.push(vec![record]);
            }
        }
    }
    parts
}

/// Один вызов и его ответ. Отказы записей ложатся в них самих.
#[allow(clippy::too_many_arguments)]
async fn call(
    run: &mut Run,
    conn: &mut PgConnection,
    obj: &ObjectMeta,
    flows: &Flows,
    flow: &Flow,
    event: Event,
    subjects: &mut [Subject],
    part: Vec<(usize, Value)>,
) -> Result<(), ApiError> {
    let (sent, mut records): (Vec<usize>, Vec<Value>) = part.into_iter().unzip();
    for (index, record) in records.iter_mut().enumerate() {
        record["index"] = index.into();
    }
    let body = json!({
        "object": obj.name, "event": event_name(event), "moment": "before", "user_id": run.user_id(), "at": flows.at, "records": records,
    });
    let deadline = run.start_deadline(conn).await?;
    let limit = deadline.saturating_duration_since(Instant::now()).min(LONGEST_CALL).min(run.time_limit() / 2);
    let answered = match &flows.link {
        _ if flow.is_own => decide(run, conn, flow.flow_id, &body, sent.len(), limit).await?,
        Some(link) => ask(run, link, flow.flow_id, &body, limit).await.and_then(|output| decisions(output, sent.len())),
        // Подключение не удалить, пока им пользуются.
        None => Err(Problem::Unavailable),
    };
    let changes = match answered {
        Ok(changes) => changes,
        Err(problem) => {
            tracing::warn!("flow {} before a save: {problem:?}", flow.id);
            let error = problem.error(&flow.label);
            if Instant::now() >= deadline {
                run.exceed(error.clone());
            } else if flow.is_optional {
                return Ok(());
            }
            for &i in &sent {
                subjects[i].error = Some(error.clone());
            }
            return Ok(());
        }
    };
    for change in changes {
        let subject = &mut subjects[sent[change.index]];
        if let Some(errors) = change.reject {
            subject.error = Some(rejected(errors.into_iter().map(|error| error.of(obj)).collect()));
            continue;
        }
        let applied = apply(run, conn, obj, event, &subject.record, change.set.unwrap_or_default()).await;
        match applied {
            Ok(record) => subject.record = record,
            Err(Unapplied::Wrong(error)) if error.status.is_server_error() => return Err(error),
            Err(unapplied) => {
                let error = match unapplied {
                    Unapplied::Problem(problem) => problem.error(&flow.label),
                    Unapplied::Wrong(error) => ApiError { message: format!("flow \"{}\": {}", flow.label, error.message), ..error },
                };
                tracing::warn!("flow {} before a save: a record cannot take its values ({})", flow.id, error.code);
                if !flow.is_optional {
                    subject.error = Some(error);
                }
            }
        }
    }
    Ok(())
}

/// Ответ встроенного флоу о `count` записях. Его шаги `mycrm` исполняет само сохранение, пока ждёт ([`flow_steps`]); ответа нет или он негоден —
/// не остаётся и ничего из сделанного ими. `Err` снаружи — поломка соединения.
async fn decide(run: &mut Run, conn: &mut PgConnection, flow: i64, body: &Value, count: usize, limit: Duration) -> Result<Result<Vec<Change>, Problem>, ApiError> {
    let chain = run.flowman.chain();
    if chain.is_full() {
        return Ok(Err(Problem::Endless));
    }
    let cause = Cause { author: Some(run.user_id().to_string()), chain: chain.flows().to_vec() };
    let writes = run.writes();
    let end = tokio::time::Instant::now() + limit;
    let mut savepoint = conn.begin().await?;
    let decided = async {
        let Ok(Some(own)) = timeout(limit, run.flowman.own()).await else { return Err(Problem::Unavailable) };
        let (records, mut asked) = flow_steps::steps();
        let mut decision = pin!(own.decide(flow, body.to_string().into_bytes(), cause, records));
        loop {
            // Начатую просьбу доводят до конца: брошенная на полпути, она оставила бы ход сохранения в неизвестном виде. Время
            // каждого запроса к базе ограничено.
            tokio::select! {
                biased;
                decided = &mut decision => return decided.map_err(Problem::from),
                () = sleep_until(end) => return Err(Problem::Silent),
                Some(step) = asked.recv() => flow_steps::answer(run, &mut savepoint, step).await,
            }
        }
    };
    let read = |output: String| serde_json::from_str(&output).map_err(|_| Problem::Unreadable);
    let decided = decided.await.and_then(read).and_then(|output| decisions(output, count));
    if decided.is_ok() {
        savepoint.commit().await?;
    } else {
        savepoint.rollback().await?;
        run.forget_writes(writes);
    }
    Ok(decided)
}

impl From<Refused> for Problem {
    fn from(refused: Refused) -> Self {
        match refused {
            Refused::Unknown => Self::Refused(404),
            Refused::Unfit(_) => Self::Refused(400),
            Refused::Denied => Self::Refused(403),
            Refused::Busy => Self::Unavailable,
            Refused::Suspended(_) => Self::Unfinished,
            Refused::Failed(_) | Refused::Internal => Self::Failed,
        }
    }
}

/// Выход флоу. Запрос брошен — Flowman запуск отменит.
async fn ask(run: &Run, link: &Link, flow: i64, body: &Value, limit: Duration) -> Result<Value, Problem> {
    let asked = async { run.flowman.flows(link, limit)?.decide(flow, body).await };
    match timeout(limit, asked).await {
        Err(_) => Err(Problem::Silent),
        Ok(Ok(Called::Output(output))) => Ok(output),
        Ok(Ok(Called::Note(Note::Suspended { .. }))) => Err(Problem::Unfinished),
        // Flowman останавливается: запуск он записал, но решения сейчас не даст.
        Ok(Ok(Called::Note(Note::Accepted { .. }))) => Err(Problem::Unavailable),
        Ok(Ok(Called::Note(_))) => Err(Problem::Unreadable),
        Ok(Err(error)) => Err(match error {
            Error::NotSent(_) | Error::Refused { status: 425 | 429, .. } | Error::Uncertain { status: Some(408 | 502..=504), .. } => Problem::Unavailable,
            Error::Refused { status, .. } | Error::Uncertain { status: Some(status @ 400..=499), .. } => Problem::Refused(status),
            Error::Uncertain { status: None, .. } => Problem::Silent,
            Error::Uncertain { status: Some(200..=299), .. } => Problem::Unreadable,
            _ => Problem::Failed,
        }),
    }
}

/// Почему от вызова нет толку.
#[derive(Debug, PartialEq)]
enum Problem {
    Silent,
    Unavailable,
    Refused(#[allow(dead_code, reason = "код ответа — для журнала")] u16),
    Failed,
    Unfinished,
    /// Флоу запускают друг друга слишком долго.
    Endless,
    Unreadable,
    /// Ответ о записи, которой в вызове не было, или два об одной.
    WrongRecord,
    WrongField,
    /// Поля у удаляемой записи.
    Deleted,
}

impl Problem {
    fn error(&self, label: &str) -> ApiError {
        let text = match self {
            Self::Silent => format!("flow \"{label}\" did not answer in time"),
            Self::Unavailable => format!("flow \"{label}\" did not finish: Flowman is busy or not available"),
            Self::Refused(_) => format!("flow \"{label}\" did not run: Flowman refused the call"),
            Self::Failed => format!("flow \"{label}\" failed"),
            Self::Unfinished => format!("flow \"{label}\" stopped to wait: a flow before a save must finish at once"),
            Self::Endless => format!("flow \"{label}\" was not run: flows started each other ten times in a row"),
            Self::Unreadable => format!("flow \"{label}\" gave an unclear answer: it must return a list of changes or nothing"),
            Self::WrongRecord => format!("flow \"{label}\" gave an answer for a record it did not get, or two answers for one record"),
            Self::WrongField => format!("flow \"{label}\" set a field that does not exist or cannot be changed"),
            Self::Deleted => format!("flow \"{label}\" tried to change a record that is being deleted"),
        };
        ApiError::bad_request(if self.is_passing() { UNAVAILABLE } else { "trigger_failed" }, text)
    }

    /// Пройдёт ли само: то же сохранение потом может и удаться.
    fn is_passing(&self) -> bool {
        matches!(self, Self::Silent | Self::Unavailable)
    }
}

/// Только объект JSON: сам serde прочёл бы и список — по порядку полей.
struct Object<T>(T);

impl<'de, T: DeserializeOwned> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let object = Map::deserialize(deserializer)?;
        T::deserialize(Value::Object(object)).map(Self).map_err(D::Error::custom)
    }
}

/// Ответ флоу: `{"changes": […]}`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decisions {
    changes: Vec<Object<Decision>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decision {
    index: usize,
    #[serde(default)]
    set: Option<Map<String, Value>>,
    #[serde(default)]
    reject: Option<Reject>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Reject {
    Text(String),
    One(Object<Reason>),
    Many(Vec<Object<Reason>>),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reason {
    message: String,
    #[serde(default)]
    field: Option<String>,
}

impl Reason {
    /// Слова автора флоу. Поля, которого нет, не называют: сообщение встанет над формой.
    fn of(self, obj: &ObjectMeta) -> FieldError {
        FieldError {
            message: self.message.chars().take(LONGEST_REASON).collect(),
            field: self.field.filter(|field| obj.field(field).is_some()),
            authored: true,
            rule: None,
        }
    }
}

struct Change {
    index: usize,
    set: Option<Map<String, Value>>,
    reject: Option<Vec<Reason>>,
}

/// Разбирает выход флоу на `count` записей: ничего (`null`, `{}`) или список изменений. Остальное — ошибка, а не согласие: иначе
/// забытый последний шаг выглядел бы разрешением.
fn decisions(output: Value, count: usize) -> Result<Vec<Change>, Problem> {
    if output.is_null() || output.as_object().is_some_and(Map::is_empty) {
        return Ok(Vec::new());
    }
    let Object(answer): Object<Decisions> = serde_json::from_value(output).map_err(|_| Problem::Unreadable)?;
    let mut seen = vec![false; count];
    let mut changes = Vec::with_capacity(answer.changes.len());
    for Object(Decision { index, set, reject }) in answer.changes {
        let reject = reject.map(|reject| match reject {
            Reject::Text(message) => vec![Reason { message, field: None }],
            Reject::One(Object(reason)) => vec![reason],
            Reject::Many(reasons) => reasons.into_iter().map(|Object(reason)| reason).collect(),
        });
        let is_empty = reject.as_ref().is_some_and(|reasons| reasons.is_empty() || reasons.iter().any(|reason| reason.message.trim().is_empty()));
        if is_empty || set.is_none() && reject.is_none() {
            return Err(Problem::Unreadable);
        }
        match seen.get_mut(index) {
            Some(seen) if !*seen => *seen = true,
            _ => return Err(Problem::WrongRecord),
        }
        changes.push(Change { index, set, reject });
    }
    Ok(changes)
}

/// Запись не приняла полей от флоу.
enum Unapplied {
    Problem(Problem),
    Wrong(ApiError),
}

impl From<ApiError> for Unapplied {
    fn from(error: ApiError) -> Self {
        Self::Wrong(error)
    }
}

impl From<sqlx::Error> for Unapplied {
    fn from(error: sqlx::Error) -> Self {
        Self::Wrong(error.into())
    }
}

/// Запись с полями, которые поставил флоу, — тем же путём, что у before-триггера. Ссылки проверяются сразу: потом уже не узнать,
/// кто их поставил.
async fn apply(run: &mut Run, conn: &mut PgConnection, obj: &ObjectMeta, event: Event, record: &Value, set: Map<String, Value>) -> Result<Value, Unapplied> {
    if event == Event::Delete {
        return Err(Unapplied::Problem(Problem::Deleted));
    }
    if set.keys().any(|name| obj.field(name).is_none_or(|field| field.read_only)) {
        return Err(Unapplied::Problem(Problem::WrongField));
    }
    let (mut record, set) = (record.clone(), Value::Object(set));
    run.apply(conn, obj, &mut record, &set).await?;
    let system = run.system_access(conn).await?;
    let mut savepoint = conn.begin().await?;
    match check_references(&mut savepoint, &system, obj, &set, None).await {
        Ok(()) => savepoint.commit().await?,
        Err(error) => {
            savepoint.rollback().await?;
            return Err(error.into());
        }
    }
    Ok(record)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_are_split_by_number_and_size() {
        let sizes = |lengths: &[usize]| {
            let records = lengths.iter().enumerate().map(|(i, length)| (i, json!("x".repeat(length - 2)))).collect();
            parts(records).iter().map(Vec::len).collect::<Vec<_>>()
        };
        assert_eq!(sizes(&[10; 401]), [200, 200, 1]);
        assert_eq!(sizes(&[MAX_BYTES / 2, MAX_BYTES / 2, 10, MAX_BYTES + 1, 10, 10]), [2, 1, 1, 2]);
        assert_eq!(sizes(&[]), [0; 0]);
    }

    #[test]
    fn only_a_clear_answer_is_a_decision() {
        let read = |output: Value| {
            decisions(output, 3).map(|changes| {
                let count = |change: &Change| (change.index, change.set.as_ref().map(Map::len), change.reject.as_ref().map(Vec::len));
                changes.iter().map(count).collect::<Vec<_>>()
            })
        };
        for nothing in [json!(null), json!({}), json!({ "changes": [] })] {
            assert_eq!(read(nothing.clone()), Ok(vec![]), "{nothing}");
        }
        let all = json!({ "changes": [
            { "index": 2, "reject": "No" },
            { "index": 0, "set": { "phone": null, "name": "x" }, "reject": null },
            { "index": 1, "set": {}, "reject": [{ "message": "a", "field": "phone" }, { "message": "b" }] }] });
        assert_eq!(read(all), Ok(vec![(2, None, Some(1)), (0, Some(2), None), (1, Some(0), Some(2))]));
        for unclear in [
            json!("ok"), json!([]), json!(true), json!({ "status": "ok" }), json!({ "changes": null }), json!({ "changes": {} }),
            json!({ "changes": [], "more": 1 }), json!({ "changes": [{ "index": 0 }] }), json!({ "changes": [{ "set": {} }] }),
            json!({ "changes": [{ "index": "0", "set": {} }] }), json!({ "changes": [{ "index": -1, "set": {} }] }),
            json!({ "changes": [{ "index": 0, "set": [] }] }), json!({ "changes": [{ "index": 0, "set": {}, "rejct": "x" }] }),
            json!({ "changes": [{ "index": 0, "reject": "" }] }), json!({ "changes": [{ "index": 0, "reject": " " }] }),
            json!({ "changes": [{ "index": 0, "reject": [] }] }), json!({ "changes": [{ "index": 0, "reject": ["x"] }] }),
            json!({ "changes": [{ "index": 0, "reject": { "field": "phone" } }] }), json!({ "changes": [{ "index": 0, "reject": false }] }),
            json!([[]]), json!({ "changes": [[0, {}]] }),
        ] {
            assert_eq!(read(unclear.clone()), Err(Problem::Unreadable), "{unclear}");
        }
        for wrong in [json!([{ "index": 3, "set": {} }]), json!([{ "index": 1, "set": {} }, { "index": 1, "reject": "x" }])] {
            assert_eq!(read(json!({ "changes": wrong })), Err(Problem::WrongRecord), "{wrong}");
        }
    }
}
