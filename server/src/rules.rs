//! Правила проверки записей (MC-6, `docs/validation-rules.md`): условие ошибки в
//! формате фильтра списка и сообщение.
//!
//! Проверяет их пакетное сохранение ([`crate::batch`]) сразу после записи в базу и
//! до after-триггеров, одним запросом на все записанные записи: сработало правило —
//! запись получает ошибку, её запись откатывается, остальные пишутся заново. Поля
//! связанных записей правило видит независимо от прав пользователя.
//!
//! Если у объекта есть флоу или триггеры до сохранения, правила проверяются и перед ними ([`failures_before`]): незачем
//! запускать их ради записи, которую правило и так отклонит.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Json;
use axum::extract::{FromRequestParts, Path, State};
use axum::http::StatusCode;
use axum::http::request::Parts;
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, Connection, PgConnection};

use crate::access::Access;
use crate::approvals::{self, Place};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson, FieldError};
use crate::filter::{Filter, Moment, RECORD, Saving};
use crate::flow_condition;
use crate::meta::{ObjectMeta, load_object};
use crate::quotes::{QUOTE_OBJECT, is_everyones};
use crate::source::Source;
use crate::triggers::Run;
use crate::{AppState, begin_as};

/// Действующее правило объекта.
pub struct Rule {
    id: String,
    label: String,
    condition: Filter,
    message: String,
    error_field: Option<String>,
}

/// Ошибка в сохранённом условии — ошибка этого правила, а не записи.
fn blame(label: &str, error: ApiError) -> ApiError {
    ApiError { message: format!("validation rule \"{label}\": {}", error.message), ..error }
}

impl Rule {
    fn blame(&self, error: ApiError) -> ApiError {
        blame(&self.label, error)
    }

    fn failure(&self) -> FieldError {
        FieldError { message: self.message.clone(), field: self.error_field.clone(), authored: true, rule: Some(self.id.clone()) }
    }
}

/// Объект, о записях которого правило может спросить, что по ним выставлено, и сами эти условия.
const ORDER: &str = "sales_order";
const ORDER_BILLING: [&str; 2] = ["invoiced", "pack_used"];

/// Сохранённая запись, которую проверяют правила: её Id и значения до правки —
/// JSON строки из базы как есть (`None` — запись только что создана). Через
/// `serde_json::Value` их не пропустить: длинное десятичное число стало бы `f64`
/// и «изменилось» бы само.
pub struct Saved<'a> {
    pub id: &'a str,
    pub old: Option<&'a str>,
    /// Запись сохраняет само согласование: запрета «ждёт согласования» для него нет.
    pub approving: bool,
}

/// Строка с прежними значениями и признак новой записи в запросе проверки.
fn saving(moment: Moment) -> Saving {
    Saving {
        old: "o".to_string(),
        is_new: "(jsonb_typeof(x.item -> 'old') = 'null')".to_string(),
        facts: "x.item".to_string(),
        moment,
    }
}

/// Действующие правила объекта по имени; за ход запроса читаются один раз.
async fn active_rules(conn: &mut PgConnection, run: &mut Run, obj: &ObjectMeta) -> Result<Arc<Vec<Rule>>, ApiError> {
    if let Some(rules) = run.rules.get(&obj.name) {
        return Ok(rules.clone());
    }
    let rows: Vec<(String, String, Value, String, Option<String>)> = sqlx::query_as(
        "SELECT id::text, label, condition, message, error_field FROM crm.validation_rule
          WHERE object_rel = $1::regclass AND is_active
          ORDER BY lower(label)",
    )
    .bind(obj.table())
    .fetch_all(&mut *conn)
    .await?;
    let mut rules = Vec::with_capacity(rows.len());
    for (id, label, condition, message, error_field) in rows {
        let condition = Filter::conditions_from_json(condition).map_err(|e| blame(&label, e))?;
        rules.push(Rule { id, label, condition, message, error_field });
    }
    let rules = Arc::new(rules);
    run.rules.insert(obj.name.clone(), rules.clone());
    Ok(rules)
}

/// Какие правила сработали у каждой из записей, в том же порядке, что `saved`.
/// Все правила и все записи — одним запросом вместе со связанными записями.
///
/// Удаляемую запись проверяют до переноса в корзину, возвращаемую — после возврата; действуют только
/// правила, которые этот момент называют ([`Filter::applies_to`]).
pub async fn failures(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    saved: &[Saved<'_>],
    moment: Moment,
) -> Result<Vec<Vec<FieldError>>, ApiError> {
    fired(conn, run, obj, saved, moment, None).await
}

/// То же при сохранении, но только по правилам, которые смотрят за ссылку `link`.
pub async fn failures_about(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    saved: &[Saved<'_>],
    link: &str,
) -> Result<Vec<Vec<FieldError>>, ApiError> {
    fired(conn, run, obj, saved, Moment::Save, Some(link)).await
}

async fn fired(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    saved: &[Saved<'_>],
    moment: Moment,
    link: Option<&str>,
) -> Result<Vec<Vec<FieldError>>, ApiError> {
    let mut found = vec![Vec::new(); saved.len()];
    let rules = active_rules(conn, run, obj).await?;
    let asked = |rule: &&Rule| {
        link.is_none_or(|link| rule.condition.fields().any(|path| path.split_once('.').is_some_and(|(first, _)| first == link)))
    };
    let rules: Vec<&Rule> = rules.iter().filter(|r| r.condition.applies_to(moment)).filter(asked).collect();
    if rules.is_empty() || saved.is_empty() {
        return Ok(found);
    }
    let needing = if rules.iter().any(|rule| rule.condition.asks(&["needs_approval"])) {
        let ids: Vec<&str> = saved.iter().filter(|s| !s.approving).map(|s| s.id).collect();
        crate::approvals::needing(conn, run, obj, &ids).await?
    } else {
        Default::default()
    };
    // Id → (по заказу выставлен счёт, из его пакета брали).
    let billing: HashMap<String, (bool, bool)> = if obj.name == ORDER && rules.iter().any(|rule| rule.condition.asks(&ORDER_BILLING)) {
        let ids: Vec<&str> = saved.iter().map(|s| s.id).collect();
        let rows: Vec<(String, bool, bool)> = sqlx::query_as("SELECT order_id, invoiced, pack_used FROM crm.order_billing($1, $2)")
            .bind(ids)
            .bind(moment == Moment::Delete)
            .fetch_all(&mut *conn)
            .await?;
        rows.into_iter().map(|(id, invoiced, pack_used)| (id, (invoiced, pack_used))).collect()
    } else {
        HashMap::new()
    };
    let access = run.system_access(conn).await?;
    let time_zone = known_zone(conn, &run.time_zone).await?;
    let mut source = Source::new(obj, &access);
    for rule in rules.iter() {
        for field in rule.condition.fields() {
            source.connect(conn, field).await.map_err(|e| rule.blame(e))?;
        }
    }
    let items: Vec<String> = saved
        .iter()
        .map(|s| {
            let needs = needing.contains(s.id);
            let (invoiced, pack_used) = billing.get(s.id).copied().unwrap_or_default();
            format!(
                "{{\"id\": {}, \"needs_approval\": {needs}, \"invoiced\": {invoiced}, \"pack_used\": {pack_used}, \"old\": {}}}",
                json!(s.id),
                s.old.unwrap_or("null")
            )
        })
        .collect();
    let mut binds = vec![format!("[{}]", items.join(", "))];
    let saving = saving(moment);
    let mut checks = Vec::with_capacity(rules.len());
    for (index, rule) in rules.iter().enumerate() {
        let condition = rule
            .condition
            .to_rule_sql(&source, time_zone, &mut binds, &saving)
            .map_err(|e| rule.blame(e))?;
        checks.push(format!("CASE WHEN coalesce({condition}, false) THEN {index} END"));
    }
    let view = obj.view();
    let sql = format!(
        "SELECT x.n::int, array_remove(ARRAY[{}], NULL)
           FROM {} JOIN jsonb_array_elements($1::jsonb) WITH ORDINALITY AS x (item, n) ON t.id = x.item ->> 'id'
          CROSS JOIN LATERAL jsonb_populate_record(
                NULL::{view}, coalesce(nullif(x.item -> 'old', 'null'::jsonb), '{{}}'::jsonb)) o",
        checks.join(", "),
        source.from_sql(),
    );
    let mut query = sqlx::query_as::<_, (i32, Vec<i32>)>(AssertSqlSafe(sql)).persistent(false);
    for value in &binds {
        query = query.bind(value);
    }
    // Значения условий проверены при сохранении правил; если база всё же отказала,
    // пусть будет понятно, откуда ошибка.
    let rows = query.fetch_all(&mut *conn).await.map_err(|e| {
        let error = ApiError::from(e);
        ApiError { message: format!("validation rules of \"{}\": {}", obj.name, error.message), ..error }
    })?;
    for (n, fired) in rows {
        let Some(slot) = usize::try_from(n - 1).ok().and_then(|i| found.get_mut(i)) else { continue };
        for index in fired {
            let rule = rules[index as usize];
            slot.push(rule.failure());
        }
    }
    Ok(found)
}

/// Обычные поля, которые при записи может поставить или поправить сама система: BEFORE-триггеры таблиц, расчёт строк квоты и правила
/// состава. До записи о них судить рано. Полноту сверяет тест, но видит он только триггеры: то, что ставит сервер, добавлять руками.
const FILLED: [(&str, &[&str]); 16] = [
    ("bundle_component", &["quantity", "quantity_rule"]),
    ("contracted_price", &["quantity_from"]),
    ("invoice", &["bill_to", "currency", "due_date", "owner_id", "status"]),
    ("invoice_line", &["amount", "description", "sort_order"]),
    ("opportunity", &["forecast_category", "probability"]),
    ("opportunity_product", &["unit_price"]),
    ("order_line", &["fulfilled_quantity", "status"]),
    ("payment", &["paid_on"]),
    ("pricebook_entry", &["derived_scope", "unit_price"]),
    ("product", &["attribute_overrides"]),
    ("quote", &["account_id", "effective_date", "is_primary", "language", "pricebook_id"]),
    ("quote_group", &["sort_order"]),
    // Триггеры — и компоненты бандлов, и умолчания атрибутов.
    (
        "quote_line",
        &[
            "attributes", "component_quantity", "end_date", "included_usage", "pricebook_entry_id", "quantity", "quote_group_id", "sort_order", "start_date", "term",
            "usage_minimum", "usage_months", "usage_price", "usage_rollover",
        ],
    ),
    ("task", &["completed_at"]),
    ("usage_record", &["account_id", "subscription_id", "usage_type_id", "used_on"]),
    // Начало звонка сдвигается к ответу или концу, когда часы телефонии отстают от часов CRM.
    ("voice_call", &["started_at"]),
];

/// Что из полей только для чтения у записанной записи уже не меняется. Имя, которое составляет система, меняется вместе со своими частями.
const LASTING: [&str; 3] = ["id", "created_date", "created_by_id"];

/// Чужие записи, у которых сохранение меняет любые поля: продукты сделки переписывает строка основной квоты, а принятая квота может снять
/// согласование клиента.
fn is_rewritten(object: &str, saved: &str) -> bool {
    object == "opportunity_product" || object == "account" && saved == QUOTE_OBJECT
}

/// Правило, исход которого виден до записи: номер среди действующих и поля — (объект, поле), — от которых он зависит.
pub(crate) struct EarlyRule {
    index: usize,
    used: Vec<(String, String)>,
}

/// Поле, от которого зависит правило: своё или записи за ссылкой, у формулы — каждое, что она читает.
#[derive(sqlx::FromRow)]
struct Used {
    rule: i32,
    object: String,
    name: String,
    read_only: bool,
    /// Формула может читать по этой ссылке другую запись того же объекта, что сохраняется.
    to_own: bool,
}

impl Used {
    /// Будет ли его значение после записи таким же, каким его видно до неё.
    fn is_known(&self, obj: &ObjectMeta, is_new: bool) -> bool {
        let is_own = self.object == obj.name;
        if self.to_own || !is_own && is_rewritten(&self.object, &obj.name) {
            return false;
        }
        if self.read_only {
            return LASTING.contains(&self.name.as_str()) && !(is_own && is_new);
        }
        !FILLED.iter().any(|(object, names)| *object == self.object && names.contains(&self.name.as_str()))
    }
}

/// Правила о сохранении, исход которых виден до записи. Прочие ждут её: пока система не поставила своих полей, они
/// отказывали бы зря.
async fn early_rules(conn: &mut PgConnection, run: &mut Run, obj: &ObjectMeta, is_new: bool) -> Result<Arc<Vec<EarlyRule>>, ApiError> {
    let key = (obj.name.clone(), is_new);
    if let Some(known) = run.early_rules.get(&key) {
        return Ok(known.clone());
    }
    let rules = active_rules(conn, run, obj).await?;
    let (mut asked, mut objects, mut names) = (Vec::new(), Vec::new(), Vec::new());
    let mut early = Vec::new();
    for (index, rule) in rules.iter().enumerate() {
        if !rule.condition.applies_to(Moment::Save) || rule.condition.asks(&flow_condition::RULES_ONLY) {
            continue;
        }
        let Some(fields) = named_fields(obj, &rule.condition) else { continue };
        early.push(EarlyRule { index, used: Vec::new() });
        for (object, name) in fields {
            asked.push(index as i32);
            objects.push(object);
            names.push(name);
        }
    }
    let used: Vec<Used> = sqlx::query_as(
        "WITH RECURSIVE used AS (
            SELECT u.rule, ('crm.' || quote_ident(u.object))::regclass AS rel, u.name, false AS in_formula
              FROM unnest($1::int[], $2::text[], $3::text[]) AS u (rule, object, name)
            UNION
            SELECT u.rule, r.used_rel, r.used_column, true
              FROM used u JOIN crm.formula_reference r ON r.object_rel = u.rel AND r.column_name = u.name)
         SELECT u.rule, c.relname::text AS object, u.name, coalesce(f.is_read_only, true) AS read_only,
                u.in_formula AND coalesce(f.references_rel = $4::regclass, false) AS to_own
           FROM used u JOIN pg_class c ON c.oid = u.rel
           LEFT JOIN crm.field f ON f.object_rel = u.rel AND f.column_name = u.name
          WHERE NOT EXISTS (SELECT 1 FROM crm.formula x WHERE x.object_rel = u.rel AND x.column_name = u.name)",
    )
    .bind(asked)
    .bind(objects)
    .bind(names)
    .bind(obj.table())
    .fetch_all(conn)
    .await?;
    let of = |rule: &EarlyRule| used.iter().filter(move |field| field.rule as usize == rule.index).collect::<Vec<_>>();
    early.retain(|rule| of(rule).iter().all(|field| field.is_known(obj, is_new)));
    for rule in &mut early {
        rule.used = of(rule).into_iter().map(|field| (field.object.clone(), field.name.clone())).collect();
    }
    let early = Arc::new(early);
    run.early_rules.insert(key, early.clone());
    Ok(early)
}

/// Поля, которые называет условие, — (объект, поле). `None` — судить рано: путь длиннее одной ссылки или ведёт к записи того же
/// объекта, а её может менять та же пачка.
fn named_fields(obj: &ObjectMeta, condition: &Filter) -> Option<Vec<(String, String)>> {
    let mut named = Vec::new();
    for path in condition.fields().filter(|path| *path != RECORD) {
        let (first, rest) = path.split_once('.').map_or((path, None), |(first, rest)| (first, Some(rest)));
        let field = obj.field(first)?;
        named.push((obj.name.clone(), first.to_string()));
        if let Some(name) = rest {
            let target = field.references.as_ref().filter(|target| **target != obj.name && !name.contains('.'))?;
            named.push((target.clone(), name.to_string()));
        }
    }
    Some(named)
}

/// Какие правила сработали бы у записей, которые вот-вот сохранятся: по значениям до флоу и before-триггеров. `records` —
/// запись и её прежние значения. Проверку после записи не заменяет: флоу и триггеры меняют поля, а часть правил
/// ([`early_rules`]) здесь пропущена. Не посчиталось само условие — решит та проверка.
pub async fn failures_before(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    records: &[(&Value, Option<&Value>)],
) -> Result<Vec<Vec<FieldError>>, ApiError> {
    let nothing = vec![Vec::new(); records.len()];
    let Some((_, old)) = records.first() else { return Ok(nothing) };
    let rules = active_rules(conn, run, obj).await?;
    if rules.is_empty() {
        return Ok(nothing);
    }
    let early = early_rules(conn, run, obj, old.is_none()).await?;
    if early.is_empty() {
        return Ok(nothing);
    }
    let conditions: Vec<&Filter> = early.iter().map(|rule| &rules[rule.index].condition).collect();
    let access = run.system_access(conn).await?;
    let zone = known_zone(conn, &run.time_zone).await?;
    let news = Value::from_iter(records.iter().map(|(record, _)| (*record).clone())).to_string();
    let olds = Value::from_iter(records.iter().map(|(_, old)| old.cloned().unwrap_or_default())).to_string();
    let mut savepoint = conn.begin().await?;
    let fired = match flow_condition::fulfilled(&mut savepoint, &access, obj, &conditions, Moment::Save, zone, news, olds).await {
        Ok(fired) => fired,
        Err(error) => {
            savepoint.rollback().await?;
            return if is_everyones(&error) { Err(error) } else { Ok(nothing) };
        }
    };
    savepoint.commit().await?;
    if fired.iter().all(Vec::is_empty) {
        return Ok(nothing);
    }
    let places: Vec<Place> = records
        .iter()
        .map(|(record, old)| Place {
            id: old.and_then(|old| old["id"].as_str()),
            values: std::iter::once(*record).chain(*old).collect(),
        })
        .collect();
    let withdrawn = approvals::withdrawn_fields(conn, run, obj, &places).await?;
    let failures = fired.iter().zip(&withdrawn).map(|(fired, withdrawn)| {
        let sure = fired.iter().map(|&n| &early[n as usize]).filter(|rule| !rule.used.iter().any(|field| withdrawn.contains(field)));
        sure.map(|rule| rules[rule.index].failure()).collect()
    });
    Ok(failures.collect())
}

/// Значения записей до правки для [`failures`]: Id → JSON строки из базы как есть.
/// `None` — у объекта нет действующих правил, проверять нечего.
pub async fn snapshots(
    conn: &mut PgConnection,
    run: &mut Run,
    obj: &ObjectMeta,
    ids: &[String],
) -> Result<Option<HashMap<String, String>>, ApiError> {
    if active_rules(conn, run, obj).await?.is_empty() {
        return Ok(None);
    }
    let sql = format!("SELECT t.id::text, to_jsonb(t)::text FROM {} t WHERE t.id = ANY($1)", obj.view());
    let rows: Vec<(String, String)> =
        sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(ids).fetch_all(&mut *conn).await?;
    Ok(Some(rows.into_iter().collect()))
}

/// Пояса, которые знает база: заголовок шлёт каждый запрос, а `pg_timezone_names`
/// читается небыстро. Перечень один на всё время работы — имена от клиента его не растят.
static ZONES: std::sync::OnceLock<std::collections::HashSet<String>> = std::sync::OnceLock::new();

/// Пояс, если база его знает, иначе UTC: незнакомый пояс клиента не должен
/// ломать сохранение записей.
pub(crate) async fn known_zone<'a>(conn: &mut PgConnection, zone: &'a str) -> Result<&'a str, ApiError> {
    if zone == "UTC" {
        return Ok(zone);
    }
    let zones = match ZONES.get() {
        Some(zones) => zones,
        None => {
            let names: Vec<String> = sqlx::query_scalar("SELECT name FROM pg_timezone_names").fetch_all(conn).await?;
            ZONES.get_or_init(|| names.into_iter().collect())
        }
    };
    Ok(if zones.contains(zone) { zone } else { "UTC" })
}

tokio::task_local! {
    /// Пояс клиента на время обработки запроса ([`with_time_zone`]).
    static REQUEST_ZONE: String;
}

/// Помнит пояс клиента, пока обрабатывается запрос: [`crate::begin_as`] ставит его в базе для
/// формул с `TODAY()` — их читает почти любой запрос, и передавать пояс каждому незачем.
pub(crate) async fn with_time_zone(
    ClientTimeZone(zone): ClientTimeZone,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    REQUEST_ZONE.scope(zone, next.run(request)).await
}

/// Пояс клиента, приславшего запрос; вне запроса — UTC.
pub(crate) fn request_zone() -> String {
    REQUEST_ZONE.try_with(Clone::clone).unwrap_or_else(|_| "UTC".into())
}

/// Часовой пояс клиента из заголовка `X-Time-Zone`; нет его — UTC. Пояс,
/// которого не знает база, правила тоже считают UTC.
pub struct ClientTimeZone(pub String);

impl<S: Send + Sync> FromRequestParts<S> for ClientTimeZone {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        let zone = parts
            .headers
            .get("x-time-zone")
            .and_then(|v| v.to_str().ok())
            .filter(|z| {
                (1..=64).contains(&z.len()) && z.chars().all(|c| c.is_ascii_alphanumeric() || "/_+-".contains(c))
            })
            .unwrap_or("UTC");
        Ok(ClientTimeZone(zone.to_string()))
    }
}

// ---------------------------------------------------------------------------
// Настройка правил: только администратор.
// ---------------------------------------------------------------------------

const RULE_JSON: &str = "jsonb_build_object(
    'id', r.id, 'label', r.label, 'active', r.is_active, 'condition', r.condition,
    'description', r.description, 'message', r.message, 'error_field', r.error_field, 'last_modified_date', r.last_modified_date,
    'last_modified_by', (SELECT u.name FROM crm.app_user u WHERE u.id = r.last_modified_by_id))";

fn yes() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuleBody {
    label: String,
    #[serde(default = "yes")]
    active: bool,
    /// Зачем правило нужно; обязательно у нового, при правке нет ключа — остаётся прежнее.
    description: Option<String>,
    /// Условие ошибки в формате фильтра, см. [`crate::filter`].
    condition: Value,
    message: String,
    /// Поле, у которого показать сообщение; нет — над формой.
    error_field: Option<String>,
}

/// Проверенное правило, готовое к записи в базу.
struct Definition {
    label: String,
    description: Option<String>,
    message: String,
    error_field: Option<String>,
}

fn invalid(message: impl Into<String>, field: &str) -> ApiError {
    ApiError::bad_request("validation_failed", message).with_field(field)
}

impl RuleBody {
    async fn check(&self, conn: &mut PgConnection, access: &Access, obj: &ObjectMeta) -> Result<Definition, ApiError> {
        let label = self.label.trim().to_string();
        if !(1..=80).contains(&label.chars().count()) {
            return Err(invalid("the name must have 1 to 80 characters", "label"));
        }
        let message = self.message.trim().to_string();
        if !(1..=255).contains(&message.chars().count()) {
            return Err(invalid("the error message must have 1 to 255 characters", "message"));
        }
        let description = self.description.as_deref().map(|d| d.trim().to_string());
        if description.as_ref().is_some_and(|d| !(1..=1000).contains(&d.chars().count())) {
            return Err(invalid("describe what the rule is for, in 1 to 1000 characters", "description"));
        }
        // Негодное условие обнаружится сейчас, а не при каждом сохранении записи.
        let condition = Filter::conditions_from_json(self.condition.clone())?;
        if condition.is_empty() {
            return Err(invalid("add at least one condition", "condition"));
        }
        if obj.name != ORDER && condition.asks(&ORDER_BILLING) {
            let message = "invalid filter: only orders are asked whether they are invoiced or their pack is used";
            return Err(ApiError::bad_request("invalid_filter", message).with_field("condition"));
        }
        let mut source = Source::new(obj, access);
        for field in condition.fields() {
            source.connect(conn, field).await?;
        }
        condition.to_rule_sql(&source, "UTC", &mut Vec::new(), &saving(Moment::Save))?;
        condition.check_values(&source)?;
        let error_field = self.error_field.as_deref().map(str::trim).filter(|f| !f.is_empty());
        if let Some(name) = error_field {
            let field = obj.field(name).ok_or_else(|| {
                ApiError::bad_request("unknown_field", format!("unknown field \"{name}\"")).with_field("error_field")
            })?;
            if field.read_only {
                return Err(invalid(
                    format!("field \"{name}\" is read-only: show the message at a field users can change"),
                    "error_field",
                ));
            }
        }
        Ok(Definition { label, description, message, error_field: error_field.map(str::to_string) })
    }
}

fn rule_not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("validation rule \"{id}\" not found"))
}

/// Занятое имя — понятной фразой, остальные ошибки базы — общим порядком.
fn save_error(err: sqlx::Error, label: &str) -> ApiError {
    if err.as_database_error().and_then(|e| e.constraint()) == Some("validation_rule_label_key") {
        return ApiError::conflict("duplicate_value", format!("a validation rule named \"{label}\" already exists"))
            .with_field("label");
    }
    err.into()
}

/// `GET /api/objects/{object}/rules` — правила объекта по имени.
pub async fn list(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let rules: Value = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT coalesce(jsonb_agg({RULE_JSON} ORDER BY lower(r.label)), '[]'::jsonb)
           FROM crm.validation_rule r WHERE r.object_rel = $1::regclass"
    )))
    .bind(obj.table())
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(json!({ "rules": rules })))
}

/// `POST /api/objects/{object}/rules`.
pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(object): Path<String>,
    ApiJson(body): ApiJson<RuleBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    let rule = body.check(&mut tx, &access, &obj).await?;
    let Some(description) = &rule.description else {
        return Err(invalid("describe what the rule is for, in 1 to 1000 characters", "description"));
    };
    let created: Value = sqlx::query_scalar(AssertSqlSafe(format!(
        "INSERT INTO crm.validation_rule AS r
                (object_rel, label, is_active, condition, message, error_field, last_modified_by_id, description)
         VALUES ($1::regclass, $2, $3, $4, $5, $6, $7, $8)
         RETURNING {RULE_JSON}"
    )))
    .bind(obj.table())
    .bind(&rule.label)
    .bind(body.active)
    .bind(&body.condition)
    .bind(&rule.message)
    .bind(&rule.error_field)
    .bind(&user.id)
    .bind(description)
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| save_error(e, &rule.label))?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// `PUT /api/objects/{object}/rules/{id}` — заменяет правило целиком.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
    ApiJson(body): ApiJson<RuleBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let access = Access::load(&mut tx, &user).await?;
    let rule = body.check(&mut tx, &access, &obj).await?;
    let updated: Option<Value> = sqlx::query_scalar(AssertSqlSafe(format!(
        "UPDATE crm.validation_rule AS r
            SET label = $3, is_active = $4, condition = $5, message = $6, error_field = $7,
                description = coalesce($9, description), last_modified_by_id = $8, last_modified_date = now()
          WHERE r.id::text = $1 AND r.object_rel = $2::regclass
         RETURNING {RULE_JSON}"
    )))
    .bind(&id)
    .bind(obj.table())
    .bind(&rule.label)
    .bind(body.active)
    .bind(&body.condition)
    .bind(&rule.message)
    .bind(&rule.error_field)
    .bind(&user.id)
    .bind(&rule.description)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| save_error(e, &rule.label))?;
    let updated = updated.ok_or_else(|| rule_not_found(&id))?;
    tx.commit().await?;
    Ok(Json(updated))
}

/// `DELETE /api/objects/{object}/rules/{id}`.
pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path((object, id)): Path<(String, String)>,
) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let obj = load_object(&mut tx, &object).await?;
    let deleted = sqlx::query("DELETE FROM crm.validation_rule WHERE id::text = $1 AND object_rel = $2::regclass")
        .bind(&id)
        .bind(obj.table())
        .execute(&mut *tx)
        .await?
        .rows_affected();
    tx.commit().await?;
    if deleted == 0 { Err(rule_not_found(&id)) } else { Ok(StatusCode::NO_CONTENT) }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Новая миграция научила BEFORE-триггер ставить обычное поле — его надо назвать в [`FILLED`], иначе правило о нём
    /// откажет раньше, чем поле заполнится.
    #[sqlx::test(migrator = "crate::MIGRATOR")]
    async fn fields_the_database_fills_are_named(db: sqlx::PgPool) {
        let filled: Vec<(String, String)> = sqlx::query_as(
            "SELECT DISTINCT c.relname::text, f.column_name
               FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
               JOIN crm.field f ON f.object_rel = t.tgrelid AND NOT f.is_read_only
              WHERE NOT t.tgisinternal AND t.tgtype & 2 = 2 AND p.proname <> 'tg_system_fields'
                AND (p.prosrc ~* ('NEW\\.' || f.column_name || '\\s*:=')
                     OR EXISTS (SELECT 1 FROM regexp_matches(p.prosrc, 'INTO\\s+(?:STRICT\\s+)?((?:[\\w.\\[\\]]+\\s*,\\s*)*[\\w.\\[\\]]+)', 'gi') m
                                 WHERE m[1] ~* ('NEW\\.' || f.column_name || '\\M')))
              ORDER BY 1, 2",
        )
        .fetch_all(&db)
        .await
        .unwrap();
        assert!(filled.len() > 10, "{filled:?}");
        let is_named = |object: &str, name: &str| FILLED.iter().any(|(o, names)| *o == object && names.contains(&name));
        let missing: Vec<_> = filled.iter().filter(|(object, name)| !is_named(object, name)).collect();
        assert!(missing.is_empty(), "{missing:?}");
        // Присвоения, которых запрос выше не видит: NEW целиком, поле в кавычках или через «=».
        let unseen: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT p.proname::text FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid JOIN crm.object_type o ON o.rel = t.tgrelid
              WHERE NOT t.tgisinternal AND t.tgtype & 2 = 2 AND p.proname <> 'tg_system_fields'
                AND p.prosrc ~* '(\\mNEW\\s*:=|\\mNEW\\.\"|(;|\\mBEGIN|\\mTHEN|\\mELSE)\\s*NEW\\.\\w+\\s*=|INTO\\s+(STRICT\\s+)?NEW\\M(?!\\.)|RETURN\\s+jsonb_populate_record)'",
        )
        .fetch_all(&db)
        .await
        .unwrap();
        assert!(unseen.is_empty(), "{unseen:?}");
    }
}
