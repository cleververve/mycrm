//! Выполнение правил состава (MC-36, контракт — `docs/config-rules.md`; сами правила — [`crate::config_rules`]).
//!
//! Правила приводят к порядку уже записанные строки квоты: путь записи ([`crate::batch`]) зовёт [`settle`] до расчёта цен.
//! Круг — это: прочесть строки, найти сработавшие правила ([`Engine::matched`]), решить, что изменить ([`Engine::plan`]), и
//! сохранить это вложенной пачкой с системным доступом ([`Engine::apply`]). Менять больше нечего — итог записывается; не
//! сошлось за [`ROUNDS`] кругов — правки правил откатываются, а у квоты остаётся ошибка.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::Arc;

use rust_decimal::{Decimal, RoundingStrategy};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sqlx::{AssertSqlSafe, Connection, PgConnection};

use crate::access::{Access, Action as Right};
use crate::attributes::{self, FIELD as ATTRIBUTES};
use crate::batch::{self, Entry, Options};
use crate::bundles::{self, COMPONENT, PARENT};
use crate::config_rules::{self, Action, Level, Per, Place, Row, Rule, Scope, SetValue, own_attribute};
use crate::counts::{Count, Tallies};
use crate::error::ApiError;
use crate::filter::Filter;
use crate::formula;
use crate::meta::{ObjectMeta, load_object, quote_ident};
use crate::quotes::{self, LINE_OBJECT, MAX_LINES, QUOTE_OBJECT};
use crate::rules::{self, Saved};
use crate::source::Source;
use crate::triggers::Run;

/// Кругов, за которые правила обязаны сойтись.
const ROUNDS: usize = 10;
/// Правил в одном запросе.
const RULES_PER_QUERY: usize = 40;
/// Знаков после точки у количества строки.
const QUANTITY_PLACES: u32 = 2;
/// Знаков после точки у числа из формулы.
const FORMULA_PLACES: i32 = 6;
/// Правка этих полей строку, добавленную правилом, своей для человека не делает: место в квоте, а не условия.
const PLACE_FIELDS: [&str; 8] =
    ["quote_id", "quote_group_id", PARENT, COMPONENT, "subscription_id", "is_renewal", "sort_order", "pricebook_entry_id"];
/// Поля компонента, которые следуют за бандлом.
const FROM_BUNDLE: [&str; 4] = ["quantity", "term", "start_date", "end_date"];

/// Поля строки, которые даёт группа с датами.
const DATES: [&str; 3] = ["term", "start_date", "end_date"];

/// Чьи строки складывает правило о строке `t` ([`crate::quotes`] считает так же).
const PERIOD: &str = "crm.line_period(t.quote_group_id::text, t.quote_id::text)";

/// Строка квоты, какой её видят правила. Числа — текстом.
#[derive(sqlx::FromRow)]
struct Line {
    id: String,
    product_id: String,
    product: String,
    class_id: Option<String>,
    parent_id: Option<String>,
    component_id: Option<String>,
    group_id: Option<String>,
    /// Период, к которому относится строка (`crm.period_place`), и его первый день.
    period: Option<String>,
    starts: Option<String>,
    /// Обязательный компонент: отдельно от бандла его не удалить.
    required: bool,
    is_bundle: bool,
    /// Строка о подписке: проданное правила не меняют.
    sold: bool,
    quantity: String,
    component_quantity: Option<String>,
    attributes: Value,
    selling_model: Option<String>,
    billing_period: Option<String>,
}

fn number(text: &str) -> Decimal {
    text.parse::<Decimal>().unwrap_or_default().normalize()
}

/// Количество, каким его хранит строка: точнее правило сравнивать не может — считало бы своё же значение чужим.
fn stored(quantity: Decimal, how: RoundingStrategy) -> Decimal {
    quantity.round_dp_with_strategy(QUANTITY_PLACES, how).normalize()
}

impl Line {
    fn quantity(&self) -> Decimal {
        number(&self.quantity)
    }

    /// Поле с количеством, которое меняют у этой строки, и его значение: у компонента оно — на один бандл.
    fn own_quantity(&self) -> (&'static str, Decimal) {
        match self.parent_id {
            Some(_) => (bundles::QUANTITY, number(self.component_quantity.as_deref().unwrap_or("0"))),
            None => ("quantity", self.quantity()),
        }
    }

    fn attribute(&self, code: &str) -> Option<&Value> {
        self.attributes.get(code).filter(|value| !value.is_null())
    }
}

/// Атрибут продукта, который стоит в строке.
#[derive(Deserialize)]
struct Attribute {
    code: String,
    label: String,
    #[serde(rename = "type")]
    kind: String,
    options: Option<Vec<String>>,
    required: bool,
    hidden: bool,
}

/// Где правило уже сработало (`crm.quote_rule_state`).
#[derive(Clone)]
struct Mark {
    rule: String,
    label: String,
    /// Бандл, в который встала строка; `:` и Id группы — период; у предложенного значения — сама строка; пусто — квота.
    anchor: String,
    line: Option<String>,
    /// Добавленную строку с тех пор менял человек.
    touched: bool,
}

struct Message {
    line: Option<String>,
    level: Level,
    text: String,
    rule: String,
    add: Option<Value>,
    about: Option<About>,
}

/// Что называет обычный текст сообщения: кому это закрыто, тот увидит только имя правила ([`shown`]).
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "snake_case")]
enum About {
    /// Атрибуты строки.
    Attributes,
    Product(String),
    /// Почему не выполняется само правило: это чинит администратор.
    Broken,
}

/// Сколько продукта требует правило в одном месте.
struct Demand {
    rule: usize,
    amount: Decimal,
    /// Первая строка, ради которой он нужен.
    first: Option<usize>,
    /// Годится и то, что стоит в периодах, а не только вне их.
    everywhere: bool,
}

/// Цена и срок требуемого продукта.
#[derive(sqlx::FromRow, Default)]
struct Offer {
    entry: Option<String>,
    model: Option<String>,
    term: Option<i64>,
    start_date: Option<String>,
    end_date: Option<String>,
    /// Почему на срок той строки его не продать.
    refusal: Option<String>,
}

/// Новая строка.
struct Addition {
    /// Продукт и место: по ним узнаётся отказ.
    key: String,
    product: String,
    body: Value,
    rules: Vec<usize>,
    anchor: String,
    /// Бессрочная строка периода — его первый день: она пойдёт и в следующих.
    lasts_from: Option<String>,
}

/// Удаление строки.
struct Removal {
    line: usize,
    label: String,
    /// Что сказать менеджеру и какой продукт при этом назван; правило убирает за собой молча.
    notice: Option<(String, About)>,
    /// Чья это строка: не удалится — правила её не забудут.
    marks: Vec<Mark>,
}

/// Правка строки.
#[derive(Default)]
struct Change {
    fields: Map<String, Value>,
    attributes: Map<String, Value>,
    labels: BTreeSet<String>,
    /// Предложенные значения: правило, которое их ставит.
    suggested: Vec<usize>,
}

/// Что правила хотят сделать за круг и что скажут, если делать больше нечего.
#[derive(Default)]
struct Plan {
    removals: Vec<Removal>,
    changes: BTreeMap<usize, Change>,
    additions: Vec<Addition>,
    /// Какими станут количества своих строк правил.
    expected: HashMap<usize, Decimal>,
    messages: Vec<Message>,
    choices: BTreeMap<String, BTreeMap<String, Vec<String>>>,
    hidden: BTreeMap<String, BTreeSet<String>>,
    products: BTreeSet<String>,
    classes: BTreeSet<String>,
    added: BTreeMap<String, String>,
    /// Запрещённые продукты и классы и правило, которое их запрещает.
    banned: HashMap<String, String>,
}

impl Plan {
    fn is_quiet(&self) -> bool {
        self.removals.is_empty() && self.changes.is_empty() && self.additions.is_empty()
    }

    /// Правила, чьи это правки.
    fn labels(&self, rules: &[Rule]) -> BTreeSet<String> {
        let removed = self.removals.iter().map(|r| r.label.clone());
        let changed = self.changes.values().flat_map(|c| c.labels.iter().cloned());
        let added = self.additions.iter().flat_map(|a| a.rules.iter().map(|&rule| rules[rule].label.clone()));
        removed.chain(changed).chain(added).collect()
    }
}

/// Место правила — сама квота (пусто) или её период, а не Id бандла.
fn is_whole(anchor: &str) -> bool {
    anchor.is_empty() || anchor.starts_with(':')
}

/// Требует ли правило что-то одно на всю квоту, какие бы периоды в ней ни были.
fn is_quote_wide(rule: &Rule) -> bool {
    rule.scope == Scope::Quote || matches!(rule.action, Action::Require { per: Per::Quote, place: Place::Quote, .. })
}

/// Сработавшее правило: строка (у правила о квоте её нет) и значение, если правило его ставит или сверяет.
type Hits = Vec<(Option<usize>, String)>;

/// Квоты, в шапке которых сменилось то, что читают правила. `olds` — записи до правки.
pub async fn ruled_headers(conn: &mut PgConnection, run: &mut Run, olds: &[&Value]) -> Result<Vec<String>, ApiError> {
    if olds.is_empty() {
        return Ok(Vec::new());
    }
    let active = config_rules::active(conn, run).await?;
    if active.quote_fields.is_empty() {
        return Ok(Vec::new());
    }
    let row = |alias: &str| {
        let columns: Vec<String> = active.quote_fields.iter().map(|f| format!("{alias}.{}", quote_ident(f))).collect();
        format!("ROW({})", columns.join(", "))
    };
    let sql = format!(
        "SELECT t.id::text FROM jsonb_array_elements($1::jsonb) AS x (item)
           JOIN crm.quote t ON t.id = x.item ->> 'id'
          CROSS JOIN LATERAL jsonb_populate_record(NULL::crm.quote, x.item) o
          WHERE {} IS DISTINCT FROM {} AND EXISTS (SELECT 1 FROM crm.quote_line l WHERE l.quote_id = t.id AND NOT l.is_deleted)",
        row("t"),
        row("o")
    );
    Ok(sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(json!(olds)).fetch_all(conn).await?)
}

/// Квоты, в группах которых сменились даты или то, что читают правила. `olds` — записи до правки.
pub async fn ruled_groups(conn: &mut PgConnection, run: &mut Run, olds: &[&Value]) -> Result<Vec<String>, ApiError> {
    let active = config_rules::active(conn, run).await?;
    if olds.is_empty() || active.rules.is_empty() {
        return Ok(Vec::new());
    }
    quotes::changed_groups(conn, &active.group_fields, &[], olds).await
}

/// Приводит квоты к правилам состава. Принятая квота не меняется никогда.
///
/// `header` — правят не строки, а шапку: если строки квоты заморожены, а правилам их надо менять, отказ получает она.
/// `saved` — только что сохранённые строки: если правило убирает такую, отказ получает она. Ответ — отказы по Id строки или квоты.
pub async fn settle(
    conn: &mut PgConnection,
    run: &mut Run,
    quotes: &[String],
    header: bool,
    saved: &[&str],
) -> Result<HashMap<String, ApiError>, ApiError> {
    // Свои же пачки правил второй раз их не запускают.
    run.held_rules += 1;
    let settled = settle_all(conn, run, quotes, header, saved).await;
    run.held_rules -= 1;
    settled
}

async fn settle_all(
    conn: &mut PgConnection,
    run: &mut Run,
    quotes: &[String],
    header: bool,
    saved: &[&str],
) -> Result<HashMap<String, ApiError>, ApiError> {
    let mut refused = HashMap::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut waiting: VecDeque<String> = quotes.iter().cloned().collect();
    while let Some(quote) = waiting.pop_front() {
        if seen.insert(quote.clone()) {
            let own = quotes.contains(&quote);
            settle_one(conn, run, &quote, header && own, saved, &mut refused).await?;
        }
        // Строки других квот, которые по дороге поменяли триггеры.
        waiting.extend(std::mem::take(&mut run.unruled));
    }
    Ok(refused)
}

async fn settle_one(
    conn: &mut PgConnection,
    run: &mut Run,
    quote: &str,
    header: bool,
    saved: &[&str],
    refused: &mut HashMap<String, ApiError>,
) -> Result<(), ApiError> {
    let active = config_rules::active(conn, run).await?;
    let known: Option<(Option<Value>, bool)> = sqlx::query_as(
        "SELECT (SELECT c.result FROM crm.quote_configuration c WHERE c.quote_id = q.id),
                EXISTS (SELECT 1 FROM crm.quote_rule_state s WHERE s.quote_id = q.id)
           FROM crm.quote q WHERE q.id = $1 AND NOT q.is_deleted AND q.accepted_date IS NULL",
    )
    .bind(quote)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((before, marked)) = known else { return Ok(()) };
    if active.rules.is_empty() && before.is_none() && !marked {
        return Ok(());
    }
    let mut engine = Engine {
        rules: &active.rules,
        quote,
        line: load_object(conn, LINE_OBJECT).await?,
        header: load_object(conn, QUOTE_OBJECT).await?,
        system: run.system_access(conn).await?,
        zone: crate::rules::known_zone(conn, &run.time_zone).await?.to_string(),
        broken: HashMap::new(),
        blocked: HashMap::new(),
        fresh: HashSet::new(),
        forbidden: HashMap::new(),
        notices: Vec::new(),
        marks: Vec::new(),
        attributes: HashMap::new(),
        positions: HashMap::new(),
        products: HashMap::new(),
    };
    engine.read_marks(conn).await?;
    let at_first = engine.marks.clone();
    let before = before.unwrap_or_default();

    let mut savepoint = conn.begin().await?;
    let mut disputed = BTreeSet::new();
    let mut round = 0;
    let settled = loop {
        let lines = engine.lines(&mut savepoint).await?;
        let plan = engine.plan(&mut savepoint, &lines).await?;
        if plan.is_quiet() {
            break Some((lines, plan));
        }
        if round == ROUNDS {
            break None;
        }
        // Спорят те, кто всё ещё что-то меняет под конец.
        if round + 3 > ROUNDS {
            disputed.extend(plan.labels(engine.rules));
        }
        if let Err(error) = engine.apply(&mut savepoint, run, &lines, plan, header).await? {
            savepoint.rollback().await?;
            refused.insert(quote.to_string(), error);
            return Ok(());
        }
        round += 1;
    };
    match settled {
        Some((lines, plan)) => {
            savepoint.commit().await?;
            for id in saved.iter().filter(|id| !lines.iter().any(|line| line.id == **id)) {
                // Строка могла быть и другой квоты этой пачки.
                if let Some(notice) = engine.removal_of(conn, id).await? {
                    refused.insert(id.to_string(), ApiError::bad_request("validation_failed", notice));
                }
            }
            engine.save_marks(conn).await?;
            engine.finish(conn, &lines, plan, &before).await
        }
        None => {
            savepoint.rollback().await?;
            engine.marks = at_first;
            engine.notices.clear();
            engine.blocked.clear();
            engine.forbidden.clear();
            let lines = engine.lines(conn).await?;
            let mut plan = engine.plan(conn, &lines).await?;
            let names: Vec<String> = disputed.iter().map(|label| format!("\"{label}\"")).collect();
            plan.messages.push(Message {
                line: None,
                level: Level::Error,
                text: format!("the rules {} contradict each other, so their changes were not made", names.join(", ")),
                rule: disputed.iter().next().cloned().unwrap_or_default(),
                add: None,
                about: None,
            });
            engine.finish(conn, &lines, plan, &before).await
        }
    }
}

struct Engine<'a> {
    rules: &'a [Rule],
    quote: &'a str,
    line: ObjectMeta,
    header: ObjectMeta,
    system: Arc<Access>,
    zone: String,
    /// Правила, которые не выполнились, и почему.
    broken: HashMap<usize, String>,
    /// Правки, которые не удалось сохранить: второй раз их не пробуют.
    blocked: HashMap<String, String>,
    /// Строки, добавленные в этом расчёте.
    fresh: HashSet<String>,
    /// Требуемое, которое тут же убрал запрет, — «продукт@место», и сам запрет: второй раз его не добавляют. Строку, стоявшую и
    /// раньше, запрет мог убрать из-за того, чего в квоте уже нет, — её пробуют вернуть.
    forbidden: HashMap<String, String>,
    /// Что правила убрали из квоты: Id строки и сообщение.
    notices: Vec<(String, Message)>,
    marks: Vec<Mark>,
    /// Атрибуты продукта в позиции бандла.
    attributes: HashMap<(String, String), Arc<Vec<Attribute>>>,
    /// Позиция продукта в составе бандла: по Id бандла и продукта.
    positions: HashMap<(String, String), Option<String>>,
    /// Имя и класс требуемых продуктов.
    products: HashMap<String, (String, Option<String>)>,
}

/// Поля строк, которые нужны действию: у самой строки и у складываемых.
fn action_fields(action: &Action) -> (Vec<&str>, Option<(&Value, Option<&str>)>) {
    if let Some(keys) = action.keys() {
        return (keys.iter().map(String::as_str).collect(), None);
    }
    match action {
        Action::Set { value: SetValue::Path { path }, .. } => (vec![path], None),
        Action::Set { value: SetValue::Sum { condition, field, .. }, .. } => {
            (Vec::new(), Some((condition, field.as_deref().filter(|field| !field.is_empty()))))
        }
        _ => (Vec::new(), None),
    }
}

/// Значение колонки тем текстом, каким его хранит таблица правила.
fn text_sql(source: &Source, path: &str) -> Result<String, ApiError> {
    let (column, field) = source
        .column(path)
        .ok_or_else(|| ApiError::bad_request("unknown_field", format!("unknown field \"{path}\"")).with_field(path))?;
    Ok(match field.field_type.as_str() {
        "decimal" | "integer" => format!("coalesce(trim_scale({column}::numeric)::text, '')"),
        _ => format!("coalesce({column}::text, '')"),
    })
}

impl Engine<'_> {
    async fn lines(&self, conn: &mut PgConnection) -> Result<Vec<Line>, ApiError> {
        Ok(sqlx::query_as(
            "SELECT l.id::text, l.product_id::text, p.name AS product, p.product_class_id::text AS class_id,
                    l.parent_line_id::text AS parent_id, l.bundle_component_id::text AS component_id,
                    l.quote_group_id::text AS group_id,
                    crm.period_place(l.quote_group_id::text) AS period,
                    (SELECT g.start_date::text FROM crm.quote_group g WHERE g.id = l.quote_group_id) AS starts,
                    l.parent_line_id IS NOT NULL AND coalesce(c.is_required AND NOT c.is_deleted, false) AS required,
                    EXISTS (SELECT 1 FROM crm.bundle_component b WHERE b.product_id = l.product_id AND NOT b.is_deleted) AS is_bundle,
                    l.subscription_id IS NOT NULL AS sold, l.quantity::text, l.component_quantity::text, l.attributes,
                    l.selling_model::text, l.billing_period::text
               FROM crm.quote_line l
               JOIN crm.product p ON p.id = l.product_id
               LEFT JOIN crm.bundle_component c ON c.id = l.bundle_component_id
              WHERE l.quote_id = $1 AND NOT l.is_deleted ORDER BY l.sort_order, l.id",
        )
        .bind(self.quote)
        .fetch_all(conn)
        .await?)
    }

    // -----------------------------------------------------------------------
    // Какие правила сработали
    // -----------------------------------------------------------------------

    /// По каждому правилу — где оно сработало. Правило, чьё условие или формула не посчитались, не выполняется.
    async fn matched(&mut self, conn: &mut PgConnection, lines: &[Line]) -> Result<Vec<Hits>, ApiError> {
        let places: HashMap<&str, usize> = lines.iter().enumerate().map(|(n, line)| (line.id.as_str(), n)).collect();
        let mut hits: Vec<Hits> = self.rules.iter().map(|_| Vec::new()).collect();
        for scope in [Scope::Line, Scope::Quote] {
            let indices: Vec<usize> =
                (0..self.rules.len()).filter(|n| self.rules[*n].scope == scope && !self.broken.contains_key(n)).collect();
            for chunk in indices.chunks(RULES_PER_QUERY) {
                let found = match self.ask(conn, scope, chunk).await? {
                    Ok(found) => vec![(chunk, found)],
                    // Одно правило роняет общий запрос; остальные от этого не зависят.
                    Err(_) => {
                        let mut found = Vec::new();
                        for rule in chunk.chunks(1) {
                            match self.ask(conn, scope, rule).await? {
                                Ok(rows) => found.push((rule, rows)),
                                Err(error) => {
                                    self.broken.insert(rule[0], error.message);
                                }
                            }
                        }
                        found
                    }
                };
                for (rules, rows) in found {
                    for (line, values) in rows {
                        let line = line.and_then(|id| places.get(id.as_str()).copied());
                        for (rule, value) in rules.iter().zip(values) {
                            hits[*rule].extend(value.map(|value| (line, value)));
                        }
                    }
                }
            }
        }
        Ok(hits)
    }

    /// Внутренняя ошибка — о самих правилах или значениях строк.
    #[allow(clippy::type_complexity)]
    async fn ask(
        &self,
        conn: &mut PgConnection,
        scope: Scope,
        rules: &[usize],
    ) -> Result<Result<Vec<(Option<String>, Vec<Option<String>>)>, ApiError>, ApiError> {
        let mut savepoint = conn.begin().await?;
        match self.query(&mut savepoint, scope, rules).await {
            Ok(rows) => {
                savepoint.commit().await?;
                Ok(Ok(rows))
            }
            Err(error) if quotes::is_everyones(&error) => Err(error),
            Err(error) => {
                savepoint.rollback().await?;
                Ok(Err(error))
            }
        }
    }

    async fn query(
        &self,
        conn: &mut PgConnection,
        scope: Scope,
        rules: &[usize],
    ) -> Result<Vec<(Option<String>, Vec<Option<String>>)>, ApiError> {
        let (owner, document) = match scope {
            Scope::Line => (&self.line, PERIOD),
            Scope::Quote => (&self.header, "t.id"),
        };
        let mut lines = Source::new(&self.line, &self.system).deep();
        let mut own = Source::new(owner, &self.system).deep();
        let mut sums: HashMap<usize, Filter> = HashMap::new();
        for &index in rules {
            let rule = &self.rules[index];
            let (fields, sum) = action_fields(&rule.action);
            for path in rule.condition.fields().chain(rule.counts.iter().filter_map(Count::own_field)).chain(fields) {
                own.connect(conn, path).await?;
            }
            for path in rule.counts.iter().flat_map(Count::line_fields) {
                lines.connect(conn, path).await?;
            }
            if let Some((condition, field)) = sum {
                let condition = Filter::conditions_from_json(condition.clone())?;
                for path in condition.fields().chain(field) {
                    lines.connect(conn, path).await?;
                }
                sums.insert(index, condition);
            }
        }
        let mut binds = vec![self.quote.to_string()];
        // Правило о строке складывает строки её периода, правило о квоте — все.
        let mut tallies = Tallies::new(if matches!(scope, Scope::Line) { PERIOD } else { "t.quote_id" }, "t.quote_id = $1");
        let mut parts = Vec::with_capacity(rules.len());
        for &index in rules {
            let rule = &self.rules[index];
            let condition = rule.condition.to_sql(&own, &self.zone, &mut binds)?;
            let counted = tallies.all(&rule.counts, &lines, &own, document, &self.zone, &mut binds)?;
            let value = match &rule.action {
                Action::Allow { keys } | Action::Set { value: SetValue::Table { keys }, .. } => {
                    let keys = keys.iter().map(|path| text_sql(&own, path)).collect::<Result<Vec<_>, _>>()?;
                    format!("jsonb_build_array({})::text", keys.join(", "))
                }
                Action::Set { value: SetValue::Path { path }, .. } => text_sql(&own, path)?,
                Action::Set { value: SetValue::Sum { within, field, .. }, .. } => {
                    let field = field.as_deref().filter(|field| !field.is_empty());
                    let total = tallies.total(*within, &sums[&index], field, &lines, document, &self.zone, &mut binds)?;
                    format!("trim_scale(coalesce({total}, 0))::text")
                }
                Action::Set { value: SetValue::Formula { expression }, field, .. } => {
                    let kind = match own_attribute(field) {
                        None => "decimal".to_string(),
                        Some(code) => {
                            let values = attributes::values_object(conn).await?;
                            values.field(code).map_or("text".to_string(), |f| f.field_type.clone())
                        }
                    };
                    let (kind, places) = match kind.as_str() {
                        "decimal" => ("decimal", Some(FORMULA_PLACES)),
                        "checkbox" => ("checkbox", None),
                        "date" => ("date", None),
                        _ => ("text", None),
                    };
                    format!("({})::text", formula::compile(conn, LINE_OBJECT, expression, kind, places).await?.sql())
                }
                _ => "''".to_string(),
            };
            parts.push(format!("CASE WHEN coalesce({condition} AND {counted}, false) THEN coalesce({value}, '') END"));
        }
        let (id, only) = match scope {
            Scope::Line => ("t.id::text", "t.quote_id = $1 AND t.subscription_id IS NULL ORDER BY t.sort_order, t.id"),
            Scope::Quote => ("NULL::text", "t.id = $1"),
        };
        let sql = format!(
            "WITH given AS (SELECT 1){} SELECT {id}, ARRAY[{}]::text[] FROM {}{} WHERE {only}",
            tallies.with(),
            parts.join(", "),
            own.from_sql(),
            tallies.joins(),
        );
        let mut query = sqlx::query_as(AssertSqlSafe(sql)).persistent(false);
        for value in &binds {
            query = query.bind(value);
        }
        Ok(query.fetch_all(conn).await?)
    }

    // -----------------------------------------------------------------------
    // Что изменить
    // -----------------------------------------------------------------------

    async fn plan(&mut self, conn: &mut PgConnection, lines: &[Line]) -> Result<Plan, ApiError> {
        let hits = self.matched(conn, lines).await?;
        self.read_attributes(conn, lines).await?;
        let mut plan = Plan::default();
        for (rule, reason) in &self.broken {
            plan.messages.push(Message {
                line: None,
                level: Level::Error,
                text: format!("{}: {reason}", broken(&self.rules[*rule].label)),
                rule: self.rules[*rule].label.clone(),
                add: None,
                about: Some(About::Broken),
            });
        }
        // Поле строки, которым распорядилось правило: следующие его уже не трогают.
        let mut claimed: HashSet<(usize, String)> = HashSet::new();
        self.marks.retain(|mark| match self.rules.iter().position(|rule| rule.id == mark.rule) {
            Some(rule) if matches!(self.rules[rule].action, Action::Set { .. }) => {
                hits[rule].iter().any(|(line, _)| line.is_some_and(|line| lines[line].id == mark.anchor))
            }
            _ => true,
        });
        self.plan_values(conn, lines, &hits, &mut plan, &mut claimed).await?;
        self.plan_choices(lines, &hits, &mut plan, &mut claimed);
        self.plan_bans(lines, &hits, &mut plan);
        self.plan_needs(conn, lines, &hits, &mut plan, &mut claimed).await?;
        Ok(plan)
    }

    /// Атрибуты продуктов в строках.
    async fn read_attributes(&mut self, conn: &mut PgConnection, lines: &[Line]) -> Result<(), ApiError> {
        let missing: BTreeSet<(String, String)> =
            lines.iter().map(attribute_key).filter(|key| !self.attributes.contains_key(key)).collect();
        if missing.is_empty() {
            return Ok(());
        }
        let (products, components): (Vec<&str>, Vec<&str>) = missing.iter().map(|(p, c)| (p.as_str(), c.as_str())).unzip();
        let rows: Vec<(String, String, Value)> = sqlx::query_as(
            "SELECT u.product, u.component,
                    (SELECT coalesce(jsonb_agg(a ORDER BY a.sort_order), '[]') FROM crm.product_attributes(u.product, u.component) a)
               FROM unnest($1::text[], $2::text[]) AS u (product, component)",
        )
        .bind(products)
        .bind(components)
        .fetch_all(conn)
        .await?;
        for (product, component, list) in rows {
            let list: Vec<Attribute> = serde_json::from_value(list).map_err(|e| ApiError::bad_request("invalid_value", e.to_string()))?;
            self.attributes.insert((product, component), Arc::new(list));
        }
        Ok(())
    }

    fn attributes_of(&self, line: &Line) -> Arc<Vec<Attribute>> {
        self.attributes.get(&attribute_key(line)).cloned().unwrap_or_default()
    }

    /// `set`: значения, которые правила ставят и предлагают.
    async fn plan_values(
        &mut self,
        conn: &mut PgConnection,
        lines: &[Line],
        hits: &[Hits],
        plan: &mut Plan,
        claimed: &mut HashSet<(usize, String)>,
    ) -> Result<(), ApiError> {
        struct Wanted {
            line: usize,
            rule: usize,
            code: String,
            suggested: bool,
            item: Value,
        }
        let mut wanted: Vec<Wanted> = Vec::new();
        for (index, rule) in self.rules.iter().enumerate() {
            let Action::Set { field, value, suggest } = &rule.action else { continue };
            for (line, found) in &hits[index] {
                let Some(n) = *line else { continue };
                let line = &lines[n];
                let found = match value {
                    SetValue::Value { value } => value.as_str().unwrap_or_default().to_string(),
                    SetValue::Table { .. } => match best_row(&rule.rows, found) {
                        Some(value) => value.to_string(),
                        None => continue,
                    },
                    _ => found.clone(),
                };
                if found.trim().is_empty() {
                    continue;
                }
                let Some(code) = own_attribute(field) else {
                    let (field, now) = line.own_quantity();
                    if !claimed.insert((n, field.to_string())) {
                        continue;
                    }
                    let quantity = found.parse::<Decimal>().ok().filter(|q| *q >= Decimal::ZERO);
                    let quantity = quantity.map(|q| stored(q, RoundingStrategy::MidpointAwayFromZero));
                    let Some(quantity) = quantity else {
                        plan.complain(line, rule, format!("the quantity cannot be {found}"));
                        continue;
                    };
                    if quantity != now {
                        self.change(plan, lines, n, index, field, json!(quantity.to_string()), false);
                    }
                    continue;
                };
                let list = self.attributes_of(line);
                let Some(attribute) = list.iter().find(|a| a.code == code) else { continue };
                if *suggest && (line.attribute(code).is_some() || self.is_marked(rule, &line.id)) {
                    continue;
                }
                if !claimed.insert((n, format!("{}.{code}", attributes::ATTR))) {
                    continue;
                }
                wanted.push(Wanted {
                    line: n,
                    rule: index,
                    code: code.to_string(),
                    suggested: *suggest,
                    item: json!({ "type": attribute.kind, "label": attribute.label, "options": attribute.options, "value": found }),
                });
            }
        }
        if wanted.is_empty() {
            return Ok(());
        }
        // Текст — к виду, в котором значение атрибута хранит база.
        let values: Vec<(Option<Value>, String)> = sqlx::query_as(
            "SELECT crm.attribute_value(x ->> 'type', o.list, x -> 'value'), crm.attribute_refusal(x ->> 'type', x ->> 'label', x -> 'value')
               FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS u (x, n)
              CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(x -> 'options') = 'array'
                                              THEN ARRAY(SELECT jsonb_array_elements_text(x -> 'options')) END) AS o (list)
              ORDER BY u.n",
        )
        .bind(json!(wanted.iter().map(|w| &w.item).collect::<Vec<_>>()))
        .fetch_all(conn)
        .await?;
        for (wanted, (value, refusal)) in wanted.into_iter().zip(values) {
            let line = &lines[wanted.line];
            match value {
                None => plan.complain_about(line, &self.rules[wanted.rule], Some(About::Attributes), refusal),
                Some(value) if line.attribute(&wanted.code) == Some(&value) => {}
                Some(value) => {
                    let field = format!("{}.{}", attributes::ATTR, wanted.code);
                    self.change(plan, lines, wanted.line, wanted.rule, &field, value, wanted.suggested);
                }
            }
        }
        Ok(())
    }

    fn is_marked(&self, rule: &Rule, anchor: &str) -> bool {
        self.marks.iter().any(|mark| mark.rule == rule.id && mark.anchor == anchor)
    }

    /// Правка поля строки — если она уже не сорвалась.
    #[allow(clippy::too_many_arguments)]
    fn change(&self, plan: &mut Plan, lines: &[Line], line: usize, rule: usize, field: &str, value: Value, suggested: bool) {
        let (id, rule_label) = (&lines[line].id, &self.rules[rule].label);
        if let Some(reason) = self.blocked.get(id) {
            plan.complain(&lines[line], &self.rules[rule], format!("the rule \"{rule_label}\" cannot change this line: {reason}"));
            return;
        }
        let change = plan.changes.entry(line).or_default();
        match own_attribute(field) {
            Some(code) => change.attributes.insert(code.to_string(), value),
            None => change.fields.insert(field.to_string(), value),
        };
        change.labels.insert(rule_label.clone());
        if suggested {
            change.suggested.push(rule);
        }
    }

    /// `limit`, `hide` и `allow`: какие значения строке доступны.
    fn plan_choices(&self, lines: &[Line], hits: &[Hits], plan: &mut Plan, claimed: &mut HashSet<(usize, String)>) {
        for (index, rule) in self.rules.iter().enumerate() {
            for (line, found) in &hits[index] {
                let Some(n) = *line else { continue };
                let line = &lines[n];
                let list = self.attributes_of(line);
                let known = |path: &str| list.iter().find(|a| own_attribute(path) == Some(a.code.as_str()));
                match &rule.action {
                    Action::Hide { attribute } => {
                        let Some(attribute) = known(attribute) else { continue };
                        plan.hidden.entry(line.id.clone()).or_default().insert(attribute.code.clone());
                        let field = format!("{}.{}", attributes::ATTR, attribute.code);
                        if line.attribute(&attribute.code).is_some() && claimed.insert((n, field.clone())) {
                            self.change(plan, lines, n, index, &field, Value::Null, false);
                        }
                    }
                    Action::Limit { attribute, values, except } => {
                        let Some(attribute) = known(attribute) else { continue };
                        plan.narrow(line, attribute, |value| values.iter().any(|v| v == value) != *except);
                        let chosen = line.attribute(&attribute.code).and_then(Value::as_str);
                        if chosen.is_some_and(|chosen| values.iter().any(|v| v == chosen) == *except) {
                            let text = rule.says(|| format!("{} has a value that is not available here", attribute.label));
                            plan.complain_about(line, rule, rule.names(About::Attributes), text);
                        }
                    }
                    // Пустая таблица ничего не говорит: иначе только что заведённое правило запретило бы всё.
                    Action::Allow { .. } if rule.rows.is_empty() => {}
                    Action::Allow { keys } => {
                        let own: Vec<Option<&Attribute>> = keys.iter().map(|path| known(path)).collect();
                        if keys.iter().zip(&own).any(|(path, found)| own_attribute(path).is_some() && found.is_none()) {
                            continue;
                        }
                        let chosen: Vec<String> = serde_json::from_str(found).unwrap_or_default();
                        // Невыбранное подходит к чему угодно.
                        let fits = |row: &Row, except: Option<usize>| {
                            row.keys.iter().zip(&chosen).enumerate().all(|(k, (key, value))| {
                                Some(k) == except || key.is_empty() || value.is_empty() || key == value
                            })
                        };
                        if !rule.rows.iter().any(|row| fits(row, None)) {
                            let labels = || {
                                let labels: Vec<&str> = own.iter().flatten().map(|a| a.label.as_str()).collect();
                                match labels.is_empty() {
                                    true => "this product does not go with this quote".to_string(),
                                    false => format!("this combination is not possible: {}", labels.join(", ")),
                                }
                            };
                            plan.complain_about(line, rule, rule.names(About::Attributes), rule.says(labels));
                        }
                        for (k, attribute) in own.iter().enumerate().filter_map(|(k, a)| Some((k, (*a)?))) {
                            let rows: Vec<&str> =
                                rule.rows.iter().filter(|row| fits(row, Some(k))).map(|row| row.keys[k].as_str()).collect();
                            if !rows.contains(&"") {
                                plan.narrow(line, attribute, |value| rows.contains(&value));
                            }
                        }
                    }
                    Action::Message { level } => plan.messages.push(rule.message(Some(line), *level, String::new)),
                    _ => {}
                }
            }
            if let (Action::Message { level }, Scope::Quote, false) = (&rule.action, rule.scope, hits[index].is_empty()) {
                plan.messages.push(rule.message(None, *level, String::new));
            }
        }
    }

    /// `forbid`: чего в квоте быть не может.
    fn plan_bans(&self, lines: &[Line], hits: &[Hits], plan: &mut Plan) {
        for (index, rule) in self.rules.iter().enumerate() {
            let Action::Forbid { products, classes, remove } = &rule.action else { continue };
            if hits[index].is_empty() {
                continue;
            }
            let itself = products.is_empty() && classes.is_empty();
            for named in products.iter().chain(classes) {
                plan.banned.entry(named.clone()).or_insert_with(|| rule.label.clone());
            }
            if !itself && rule.scope == Scope::Quote {
                plan.products.extend(products.iter().cloned());
                plan.classes.extend(classes.iter().cloned());
            }
            let matched: HashSet<usize> = hits[index].iter().filter_map(|(line, _)| *line).collect();
            let banned = lines.iter().enumerate().filter(|(n, line)| {
                let named = products.contains(&line.product_id) || line.class_id.as_ref().is_some_and(|class| classes.contains(class));
                !line.sold && !line.quantity().is_zero() && if itself { matched.contains(n) } else { named }
            });
            for (n, line) in banned {
                let text = || format!("\"{}\" cannot be sold in this quote", line.product);
                let about = About::Product(line.product_id.clone());
                if !remove || line.required {
                    plan.complain_about(line, rule, rule.names(about), rule.says(text));
                } else if let Some(reason) = self.blocked.get(&line.id) {
                    plan.complain_about(line, rule, Some(about), format!("\"{}\" cannot be removed: {reason}", line.product));
                } else if !plan.removals.iter().any(|removal| removal.line == n) {
                    let notice = format!("\"{}\" was removed: {}", line.product, rule.says(|| rule.label.clone()));
                    plan.removals.push(Removal { line: n, label: rule.label.clone(), notice: Some((notice, about)), marks: Vec::new() });
                }
            }
        }
    }

    /// `require`: чего в квоте не хватает и какие из добавленных строк больше не нужны.
    async fn plan_needs(
        &mut self,
        conn: &mut PgConnection,
        lines: &[Line],
        hits: &[Hits],
        plan: &mut Plan,
        claimed: &mut HashSet<(usize, String)>,
    ) -> Result<(), ApiError> {
        let places: HashMap<&str, usize> = lines.iter().enumerate().map(|(n, line)| (line.id.as_str(), n)).collect();
        let demands = self.demands(conn, lines, hits, &places).await?;
        // Правило и место, где ему что-то нужно, — и какой продукт.
        let asked: HashMap<(String, String), String> = demands
            .iter()
            .flat_map(|((product, anchor), demands)| {
                demands.iter().map(|demand| ((self.rules[demand.rule].id.clone(), anchor.clone()), product.clone()))
            })
            .collect();
        self.follow_lines(lines, &places, &asked);
        // Строки, которые ещё нужны хоть одному правилу.
        let mut dismissed: Vec<Mark> = Vec::new();
        let mut kept: Vec<Mark> = Vec::with_capacity(self.marks.len());
        let mut spare: Vec<Mark> = Vec::new();
        for mut mark in std::mem::take(&mut self.marks) {
            let set = self.rules.iter().any(|rule| rule.id == mark.rule && matches!(rule.action, Action::Set { .. }));
            let line = mark.line.as_deref().and_then(|id| places.get(id)).copied();
            match asked.get(&(mark.rule.clone(), mark.anchor.clone())) {
                _ if set => kept.push(mark),
                Some(product) => {
                    let other = line.is_some_and(|line| lines[line].product_id != *product);
                    if !mark.touched && (other || line.is_some_and(|line| self.is_misplaced(&mark, &lines[line]))) {
                        // Правило теперь о другом продукте или периоде: прежнюю строку оно уберёт, а новую добавит.
                        spare.push(mark);
                        continue;
                    }
                    if line.is_none() || other {
                        mark.line = None;
                    }
                    kept.push(mark);
                }
                None if line.is_some() => spare.push(mark),
                None if is_whole(&mark.anchor) => dismissed.push(mark),
                None => {}
            }
        }
        self.marks = kept;
        // От предложенного отказались, а строки, ради которых оно было, перешли в другой период: отказ в силе и там.
        for mark in dismissed {
            for (rule, place) in asked.keys().filter(|(rule, place)| *rule == mark.rule && is_whole(place)) {
                if !self.marks.iter().any(|known| known.rule == *rule && known.anchor == *place) {
                    self.marks.push(Mark { anchor: place.clone(), line: None, ..mark.clone() });
                }
            }
        }
        for mark in spare {
            let Some(n) = mark.line.as_deref().and_then(|id| places.get(id)).copied() else { continue };
            if self.marks.iter().any(|kept| kept.line == mark.line) {
                continue;
            }
            if mark.touched {
                plan.stays(&mark, "it was changed by hand, so it stays");
                self.marks.push(mark);
            } else if let Some(reason) = self.blocked.get(&lines[n].id) {
                plan.stays(&mark, &format!("it cannot be removed: {reason}"));
                self.marks.push(mark);
            } else {
                plan.remove(n, mark.label.clone(), vec![mark]);
            }
        }
        // Периоды — по порядку: бессрочное из прошлого идёт и в следующем. Сама квота — последней: нужное ей могут закрыть
        // строки, которые встанут в периоды.
        let starts: HashMap<&str, &str> = lines.iter().filter_map(|line| Some((line.period.as_deref()?, line.starts.as_deref()?))).collect();
        let mut ordered: Vec<((String, String), Vec<Demand>)> = Vec::with_capacity(demands.len());
        for (place, list) in demands {
            // У квоты с периодами нужное вне их и нужное всей квоте — разные строки.
            let (whole, outside): (Vec<_>, Vec<_>) = list.into_iter().partition(|d| !starts.is_empty() && place.1.is_empty() && d.everywhere);
            ordered.extend([outside, whole].into_iter().filter(|list| !list.is_empty()).map(|list| (place.clone(), list)));
        }
        ordered.sort_by_key(|((_, anchor), list)| (anchor.is_empty(), list[0].everywhere, starts.get(anchor.as_str()).copied()));
        let demands = ordered;
        for ((product, anchor), demands) in demands {
            self.plan_need(conn, lines, &places, (product, anchor), demands, plan, claimed).await?;
        }
        for mark in &self.marks {
            if let Some(line) = mark.line.as_ref().filter(|_| asked.contains_key(&(mark.rule.clone(), mark.anchor.clone()))) {
                plan.added.entry(line.clone()).or_insert_with(|| mark.label.clone());
            }
        }
        Ok(())
    }

    /// Метки идут за своими строками: группа получила даты, сдвинулась или разошлась с другой — период у строки теперь другой.
    fn follow_lines(&mut self, lines: &[Line], places: &HashMap<&str, usize>, asked: &HashMap<(String, String), String>) {
        for index in 0..self.marks.len() {
            let mark = &self.marks[index];
            let Some(&n) = mark.line.as_deref().and_then(|id| places.get(id)) else { continue };
            // Строку, которую правили руками, правило помнит там, где она ему нужна.
            let needed = mark.touched && asked.contains_key(&(mark.rule.clone(), mark.anchor.clone()));
            if needed || !self.is_misplaced(mark, &lines[n]) {
                continue;
            }
            let here = lines[n].period.clone().unwrap_or_default();
            let taken = self.marks.iter().any(|other| other.rule == mark.rule && other.anchor == here);
            if !taken && asked.contains_key(&(mark.rule.clone(), here.clone())) {
                self.marks[index].anchor = here;
            }
        }
        // Строка, общая для правил периода и всей квоты, остаётся первому: второе увидит её как уже стоящую.
        if lines.iter().any(|line| line.period.is_some()) {
            let quote_wide: HashSet<&str> = self.rules.iter().filter(|rule| is_quote_wide(rule)).map(|rule| rule.id.as_str()).collect();
            let is_wide = |mark: &Mark| quote_wide.contains(mark.rule.as_str());
            let own: HashSet<String> =
                self.marks.iter().filter(|mark| is_whole(&mark.anchor) && !is_wide(mark)).filter_map(|mark| mark.line.clone()).collect();
            self.marks.retain(|mark| mark.touched || !is_wide(mark) || mark.line.as_ref().is_none_or(|line| !own.contains(line)));
        }
    }

    /// Стоит ли строка правила не в том периоде, для которого её добавили.
    fn is_misplaced(&self, mark: &Mark, line: &Line) -> bool {
        is_whole(&mark.anchor)
            && line.period.as_deref().unwrap_or_default() != mark.anchor
            && !self.rules.iter().any(|rule| rule.id == mark.rule && is_quote_wide(rule))
    }

    /// Сколько чего и где требуют правила: по продукту и месту — бандлу, периоду или, если пусто, самой квоте.
    async fn demands(
        &mut self,
        conn: &mut PgConnection,
        lines: &[Line],
        hits: &[Hits],
        places: &HashMap<&str, usize>,
    ) -> Result<BTreeMap<(String, String), Vec<Demand>>, ApiError> {
        let mut demands: BTreeMap<(String, String), Vec<Demand>> = BTreeMap::new();
        for (index, rule) in self.rules.iter().enumerate() {
            let Action::Require { product_id, quantity, per, place, .. } = &rule.action else { continue };
            let quantity = number(quantity.as_str().unwrap_or("1"));
            let mut demand = |anchor: String, amount: Decimal, first: Option<usize>| {
                // Нужное не занижают.
                let amount = stored(amount, RoundingStrategy::AwayFromZero);
                demands.entry((product_id.clone(), anchor)).or_default().push(Demand { rule: index, amount, first, everywhere: is_quote_wide(rule) });
            };
            if rule.scope == Scope::Quote {
                if !hits[index].is_empty() {
                    demand(String::new(), quantity, None);
                }
                continue;
            }
            // Сам требуемый продукт себя не требует: иначе его количество росло бы без конца.
            let needing: Vec<usize> = hits[index]
                .iter()
                .filter_map(|(line, _)| *line)
                .filter(|&n| lines[n].product_id != *product_id && !lines[n].quantity().is_zero())
                .collect();
            let Some(&first) = needing.first() else { continue };
            if *place == Place::Quote && *per == Per::Quote {
                demand(String::new(), quantity, Some(first));
                continue;
            }
            // Нужное на каждую строку или штуку считают в каждом периоде отдельно: у него те же даты.
            let mut loose: BTreeMap<String, (Decimal, usize)> = BTreeMap::new();
            if *place == Place::Quote {
                for n in needing {
                    let times = if *per == Per::Unit { lines[n].quantity() } else { Decimal::ONE };
                    loose.entry(lines[n].period.clone().unwrap_or_default()).or_insert((Decimal::ZERO, n)).0 += times;
                }
                for (period, (times, first)) in loose {
                    demand(period, quantity.saturating_mul(times), Some(first));
                }
                continue;
            }
            let mut seen = HashSet::new();
            for n in needing {
                let parent = lines[n].parent_id.as_deref().and_then(|id| places.get(id)).copied();
                let bundle = if lines[n].is_bundle { n } else { parent.unwrap_or(n) };
                if !seen.insert(bundle) {
                    continue;
                }
                let key = (lines[bundle].product_id.clone(), product_id.clone());
                let position = match self.positions.get(&key) {
                    Some(position) => position.clone(),
                    None => {
                        let position = position(conn, &key.0, &key.1).await?;
                        self.positions.insert(key, position.clone());
                        position
                    }
                };
                if position.is_some() {
                    demand(lines[bundle].id.clone(), quantity, Some(n));
                } else {
                    loose.entry(lines[bundle].period.clone().unwrap_or_default()).or_insert((Decimal::ZERO, n)).0 += quantity.saturating_mul(lines[bundle].quantity());
                }
            }
            for (period, (amount, first)) in loose {
                demand(period, amount, Some(first));
            }
        }
        Ok(demands)
    }

    #[allow(clippy::too_many_arguments)]
    async fn plan_need(
        &mut self,
        conn: &mut PgConnection,
        lines: &[Line],
        places: &HashMap<&str, usize>,
        (product, anchor): (String, String),
        demands: Vec<Demand>,
        plan: &mut Plan,
        claimed: &mut HashSet<(usize, String)>,
    ) -> Result<(), ApiError> {
        let options = |demand: &Demand| match self.rules[demand.rule].action {
            Action::Require { add, must, .. } => (add, must),
            _ => (false, false),
        };
        // Метка правила здесь — но не о прежнем его продукте, который не дали удалить.
        let marked = |marks: &[Mark], rule: usize| {
            marks.iter().position(|mark| {
                let line = mark.line.as_deref().and_then(|id| places.get(id));
                mark.rule == self.rules[rule].id && mark.anchor == anchor && line.is_none_or(|&line| lines[line].product_id == product)
            })
        };
        // Своя строка: добавлена правилом и человеком не тронута.
        let own = demands.iter().find_map(|demand| {
            let mark = &self.marks[marked(&self.marks, demand.rule)?];
            mark.line.as_deref().filter(|_| !mark.touched).and_then(|id| places.get(id)).copied()
        });
        // Место — сама квота или её период, а не бандл.
        let whole = is_whole(&anchor);
        let starts = lines.iter().find(|line| line.period.as_deref() == Some(&anchor)).and_then(|line| line.starts.as_deref());
        // Поставленное для всей квоты другим не в счёт: иначе правила уступали бы место друг другу.
        let parted = lines.iter().any(|line| line.period.is_some());
        let of_quote = |line: &Line| {
            let wide = |mark: &Mark| self.rules.iter().any(|rule| rule.id == mark.rule && is_quote_wide(rule));
            let mut marks = self.marks.iter().filter(|mark| is_whole(&mark.anchor) && mark.line.as_ref() == Some(&line.id)).peekable();
            parted && marks.peek().is_some() && marks.all(wide)
        };
        let held = |everywhere: bool, n: usize, line: &Line| {
            let quantity = || plan.expected.get(&n).copied().unwrap_or_else(|| line.quantity());
            match whole {
                true if everywhere => quantity(),
                true if of_quote(line) => Decimal::ZERO,
                true if line.period.as_deref().unwrap_or_default() == anchor => quantity(),
                // Бессрочное из прошлого периода идёт и в этом.
                true if line.period.is_some() && line.selling_model.as_deref() == Some("Evergreen") && line.starts.as_deref() < starts => quantity(),
                false if line.parent_id.as_deref() == Some(&anchor) => line.own_quantity().1,
                _ => Decimal::ZERO,
            }
        };
        let present = |everywhere: bool| -> Decimal {
            let here = lines.iter().enumerate().filter(|(n, line)| line.product_id == product && Some(*n) != own);
            let counts = |a: &&Addition| {
                a.product == product && is_whole(&a.anchor) && (everywhere || (a.lasts_from.is_some() && a.lasts_from.as_deref() < starts))
            };
            here.map(|(n, line)| held(everywhere, n, line)).sum::<Decimal>()
                + plan.additions.iter().filter(counts).map(|a| number(a.body["quantity"].as_str().unwrap_or("0"))).sum::<Decimal>()
        };
        let (everything, outside) = (present(true), present(false));
        let present = |demand: &Demand| if demand.everywhere { everything } else { outside };
        let wanted = demands.iter().filter(|demand| options(demand).0).map(|demand| demand.amount - present(demand)).max();
        let wanted = wanted.unwrap_or_default().max(Decimal::ZERO);
        let short: Vec<usize> =
            demands.iter().filter(|demand| options(demand).0 && demand.amount > present(demand)).map(|demand| demand.rule).collect();
        let class = self.product(conn, &product).await?.1;
        let key = format!("{product}@{anchor}");
        let banned = plan.banned.get(&product).or_else(|| plan.banned.get(class.as_ref()?)).or_else(|| self.forbidden.get(&key)).cloned();
        // Сколько из нужного уже даёт своя строка.
        let mut own_amount = Decimal::ZERO;
        let mut adding = false;
        // Своя строка, которой не дали уйти: она в счёте, и Add её не заменит.
        let stuck = own.filter(|&n| wanted.is_zero() && self.blocked.contains_key(&lines[n].id));
        if let Some(n) = stuck {
            let line = &lines[n];
            own_amount = line.own_quantity().1;
            for mark in self.marks.iter().filter(|mark| mark.line.as_ref() == Some(&line.id)) {
                plan.stays(mark, &format!("it cannot be removed: {}", self.blocked[&line.id]));
            }
        } else if let Some(n) = own {
            if wanted.is_zero() {
                let line = &lines[n];
                let (marks, kept) =
                    std::mem::take(&mut self.marks).into_iter().partition(|mark: &Mark| mark.line.as_ref() == Some(&line.id));
                self.marks = kept;
                plan.expected.insert(n, Decimal::ZERO);
                plan.remove(n, self.rules[demands[0].rule].label.clone(), marks);
                return Ok(());
            }
            let (field, now) = lines[n].own_quantity();
            own_amount = now;
            if whole && !self.blocked.contains_key(&lines[n].id) {
                plan.expected.insert(n, wanted);
            }
            if now != wanted && claimed.insert((n, field.to_string())) {
                self.change(plan, lines, n, short[0], field, json!(wanted.to_string()), false);
            }
            for &rule in &short {
                if marked(&self.marks, rule).is_none() {
                    self.marks.push(self.mark(rule, &anchor, Some(lines[n].id.clone())));
                }
            }
        } else if banned.is_none() {
            adding = short.iter().any(|&rule| marked(&self.marks, rule).is_none());
        }
        let missing = demands.iter().filter(|demand| demand.amount > present(demand) + own_amount);
        let Some(loudest) = missing.max_by_key(|demand| (options(demand).1, std::cmp::Reverse(demand.rule))) else { return Ok(()) };
        let have = present(loudest) + own_amount;
        let first = loudest.first.map(|n| &lines[n]);
        let blamed = if whole { first.map(|line| line.id.clone()) } else { Some(anchor.clone()) };
        let name = self.product(conn, &product).await?.0;
        let rule = &self.rules[loudest.rule];
        let (add, must) = options(loudest);
        if let Some(ban) = banned {
            // Запрет сильнее: добавленное он убрал бы тут же.
            let level = if must { Level::Error } else if add { Level::Warning } else { Level::Info };
            let text = format!("\"{name}\" is needed but cannot be added: the rule \"{ban}\" forbids it");
            let about = Some(About::Product(product));
            plan.messages.push(Message { line: blamed, level, text, rule: rule.label.clone(), add: None, about });
            return Ok(());
        }
        let offer = self.offer(conn, &product, &anchor, first).await?;
        let amount = if adding { wanted } else { loudest.amount - have };
        let component = match places.get(anchor.as_str()) {
            Some(&bundle) => self.positions.get(&(lines[bundle].product_id.clone(), product.clone())).cloned().flatten(),
            None => None,
        };
        let reason = match &offer.entry {
            None => Some("it has no price in the price book of this quote".to_string()),
            Some(_) => offer.refusal.clone().or_else(|| self.blocked.get(&key).cloned()),
        };
        if let (true, Some(reason)) = (adding || offer.entry.is_none() || offer.refusal.is_some(), &reason) {
            // Предложение, которое не принять, никого не держит.
            let level = if adding || must { Level::Error } else { Level::Info };
            let text = format!("\"{name}\" is needed but cannot be added: {reason}");
            let about = Some(About::Product(product));
            plan.messages.push(Message { line: blamed, level, text, rule: rule.label.clone(), add: None, about });
            return Ok(());
        }
        if adding {
            let mut body = json!({ "quote_id": self.quote, "pricebook_entry_id": offer.entry });
            if whole {
                body["quantity"] = json!(amount.to_string());
                body["quote_group_id"] = json!(first.and_then(|line| line.group_id.as_ref()));
                for (field, value) in [("term", json!(offer.term)), ("start_date", json!(offer.start_date)), ("end_date", json!(offer.end_date))] {
                    if !value.is_null() {
                        body[field] = value;
                    }
                }
            } else {
                body[PARENT] = json!(anchor);
                body[COMPONENT] = json!(component);
                body[bundles::QUANTITY] = json!(amount.to_string());
            }
            let lasts_from = starts.filter(|_| offer.model.as_deref() == Some("Evergreen")).map(str::to_string);
            plan.additions.push(Addition { key, product, body, rules: short, anchor, lasts_from });
            return Ok(());
        }
        let text = || {
            let what = if amount == Decimal::ONE { format!("\"{name}\"") } else { format!("{amount} × \"{name}\"") };
            if must { format!("{what} is required") } else { format!("consider adding {what}") }
        };
        let level = if must { Level::Error } else { Level::Info };
        plan.messages.push(Message {
            line: blamed,
            level,
            text: rule.says(text),
            rule: rule.label.clone(),
            // Когда нужное добавит человек, свою строку правило уберёт, поэтому Add берёт и её количество.
            add: Some(json!({
                "product_id": product, "pricebook_entry_id": offer.entry, "quantity": (loudest.amount - if stuck.is_some() { have } else { present(loudest) }).to_string(),
                "parent": (!whole).then_some(&anchor), COMPONENT: component,
                "group": first.filter(|_| whole).and_then(|line| line.group_id.as_ref()),
                "term": offer.term, "start_date": offer.start_date, "end_date": offer.end_date,
            })),
            about: rule.names(About::Product(product)),
        });
        Ok(())
    }

    fn mark(&self, rule: usize, anchor: &str, line: Option<String>) -> Mark {
        let rule = &self.rules[rule];
        Mark { rule: rule.id.clone(), label: rule.label.clone(), anchor: anchor.to_string(), line, touched: false }
    }

    /// Имя и класс продукта.
    async fn product(&mut self, conn: &mut PgConnection, product: &str) -> Result<(String, Option<String>), ApiError> {
        if let Some(known) = self.products.get(product) {
            return Ok(known.clone());
        }
        let found: Option<(String, Option<String>)> =
            sqlx::query_as("SELECT name, product_class_id::text FROM crm.product WHERE id = $1").bind(product).fetch_optional(conn).await?;
        let found = found.unwrap_or_default();
        self.products.insert(product.to_string(), found.clone());
        Ok(found)
    }

    /// По какой цене и на какой срок встанет требуемый продукт. Срок — как у строки `first`, ради которой он нужен; у
    /// компонента он от бандла, и его ставит запись.
    async fn offer(
        &self,
        conn: &mut PgConnection,
        product: &str,
        anchor: &str,
        first: Option<&Line>,
    ) -> Result<Offer, ApiError> {
        if !is_whole(anchor) {
            let sql = "SELECT (crm.component_entry(l, $2)).id::text FROM crm.quote_line l WHERE l.id = $1";
            let entry = sqlx::query_scalar(sql).bind(anchor).bind(product).fetch_one(conn).await?;
            return Ok(Offer { entry, ..Offer::default() });
        }
        let found: Option<Offer> = sqlx::query_as(
            "SELECT e.id::text AS entry, e.selling_model::text AS model, d.term, d.start_date::text, d.end_date::text,
                    CASE WHEN d.message IS NOT NULL
                         THEN format('its price is per %s, and the term of \"%s\" is not a whole number of them: set the start date of that line',
                                     lower(e.billing_period::text), (SELECT name FROM crm.product WHERE id = l.product_id)) END AS refusal
               FROM crm.pricebook_entry e
               LEFT JOIN crm.quote_line l ON l.id = $5
               LEFT JOIN LATERAL crm.component_dates(l, e.selling_model::text, e.billing_period::text, NULL, NULL, NULL) d ON l.id IS NOT NULL
              WHERE e.id = crm.rule_entry($1, $2, $3, $4)",
        )
        .bind(self.quote)
        .bind(product)
        .bind(first.and_then(|line| line.selling_model.as_deref()))
        .bind(first.and_then(|line| line.billing_period.as_deref()))
        .bind(first.map(|line| line.id.as_str()))
        .fetch_optional(conn)
        .await?;
        Ok(found.unwrap_or_default())
    }

    // -----------------------------------------------------------------------
    // Сохранить
    // -----------------------------------------------------------------------

    /// Сохраняет правки круга. Не вышло — правка запоминается в `blocked`; при правке шапки (`header`) замороженной квоты это
    /// отказ, внутренняя ошибка.
    async fn apply(
        &mut self,
        conn: &mut PgConnection,
        run: &mut Run,
        lines: &[Line],
        plan: Plan,
        header: bool,
    ) -> Result<Result<(), ApiError>, ApiError> {
        let system = self.system.clone();
        let options = Options::partial(&system);
        let mut failures: Vec<(String, String, ApiError)> = Vec::new();
        let going: HashSet<&str> = plan.removals.iter().map(|removal| lines[removal.line].id.as_str()).collect();
        let above: HashMap<&str, &str> =
            lines.iter().filter_map(|line| Some((line.id.as_str(), line.parent_id.as_deref()?))).collect();
        // Со своим бандлом компонент уйдёт и так: верхний из тех, что убирают.
        let bundle_of = |id: &str| {
            let (mut next, mut top) = (above.get(id), None);
            while let Some(parent) = next {
                top = going.get(parent).or(top);
                next = above.get(parent);
            }
            top.copied()
        };
        let within = |id: &str| bundle_of(id).is_some();
        let mut left: HashSet<String> = HashSet::new();
        let (removals, inner): (Vec<Removal>, Vec<Removal>) =
            plan.removals.into_iter().partition(|removal| !within(&lines[removal.line].id));
        if !removals.is_empty() {
            let ids: Vec<String> = removals.iter().map(|removal| lines[removal.line].id.clone()).collect();
            let entries = batch::deletions(ids.clone());
            let results = bundles::save_parts(conn, run, &self.line, &options.to_delete(), &entries).await?;
            for ((removal, id), result) in removals.into_iter().zip(ids).zip(results) {
                match result {
                    Ok(_) => {
                        self.removed(&lines[removal.line], removal);
                        left.insert(id);
                    }
                    Err(error) => {
                        self.marks.extend(removal.marks);
                        failures.push((id, removal.label, error));
                    }
                }
            }
        }
        // Компонент, который правило убирало и само, назвать надо тоже: его бандл ушёл по другой причине.
        for removal in inner {
            let line = &lines[removal.line];
            if bundle_of(&line.id).is_some_and(|bundle| left.contains(bundle)) {
                self.removed(line, removal);
            } else {
                self.marks.extend(removal.marks);
            }
        }
        let changes: Vec<(usize, Change)> = plan
            .changes
            .into_iter()
            .filter(|(line, _)| !going.contains(lines[*line].id.as_str()) && !within(&lines[*line].id))
            .collect();
        if !changes.is_empty() {
            let entries: Vec<Entry> = changes
                .iter()
                .map(|(line, change)| {
                    let mut body = change.fields.clone();
                    if !change.attributes.is_empty() {
                        body.insert(ATTRIBUTES.to_string(), Value::Object(change.attributes.clone()));
                    }
                    Entry { id: Some(lines[*line].id.clone()), body: Value::Object(body) }
                })
                .collect();
            let results = bundles::save_parts(conn, run, &self.line, &options, &entries).await?;
            for ((line, change), result) in changes.into_iter().zip(results) {
                let id = &lines[line].id;
                match result {
                    Ok(_) => {
                        for rule in change.suggested {
                            self.marks.push(self.mark(rule, id, None));
                        }
                    }
                    Err(error) => failures.push((id.clone(), change.labels.into_iter().next().unwrap_or_default(), error)),
                }
            }
        }
        if !plan.additions.is_empty() {
            let results = if lines.len() + plan.additions.len() > MAX_LINES {
                let error = || Err(ApiError::bad_request("too_many_lines", format!("a quote can have at most {MAX_LINES} lines")));
                plan.additions.iter().map(|_| error()).collect()
            } else {
                let entries: Vec<Entry> = plan.additions.iter().map(|a| Entry { id: None, body: a.body.clone() }).collect();
                bundles::save_parts(conn, run, &self.line, &options, &entries).await?
            };
            for (addition, result) in plan.additions.into_iter().zip(results) {
                match result {
                    Ok(done) => {
                        self.fresh.insert(done.id.clone());
                        for rule in addition.rules {
                            // Строку, которую прежде удалили, правило B вернуло ради себя: теперь она нужна обоим. О прежнем
                            // продукте, который не дали удалить, правило помнит отдельно.
                            let mark = self.mark(rule, &addition.anchor, Some(done.id.clone()));
                            let other = |old: &Mark| {
                                lines.iter().any(|line| old.line.as_ref() == Some(&line.id) && line.product_id != addition.product)
                            };
                            self.marks.retain(|old| old.rule != mark.rule || old.anchor != mark.anchor || other(old));
                            self.marks.push(mark);
                        }
                    }
                    Err(error) => {
                        let label = self.rules[addition.rules[0]].label.clone();
                        failures.push((addition.key, label, error));
                    }
                }
            }
        }
        if let Some(everyones) = failures.iter().position(|(.., error)| quotes::is_everyones(error)) {
            return Err(failures.swap_remove(everyones).2);
        }
        let frozen = header && !failures.is_empty() && self.is_frozen(conn, run, lines).await?;
        for (key, label, error) in failures {
            let error = run.generic_for_user(conn, LINE_OBJECT.to_string(), error).await?.without_fields();
            if frozen {
                let message = format!("the change makes the rule \"{label}\" change the lines, and they cannot change: {}", error.message);
                return Ok(Err(ApiError { message, ..error }));
            }
            self.blocked.insert(key, error.message);
        }
        Ok(Ok(()))
    }

    /// Строки больше нет. Убрал её запрет — снимут его, и строка вернётся; до конца расчёта её не добавляют.
    fn removed(&mut self, line: &Line, removal: Removal) {
        let (own, kept) = std::mem::take(&mut self.marks).into_iter().partition(|mark: &Mark| mark.line.as_ref() == Some(&line.id));
        self.marks = kept;
        let Some((text, about)) = removal.notice else { return };
        if self.fresh.contains(&line.id) {
            for mark in own.into_iter().chain(removal.marks) {
                self.forbidden.insert(format!("{}@{}", line.product_id, mark.anchor), removal.label.clone());
            }
        }
        let message = Message { line: None, level: Level::Warning, text, rule: removal.label, add: None, about: Some(about) };
        self.notices.push((line.id.clone(), message));
    }

    /// Не дают ли правила проверки о самой квоте сохранить ни одной её строки, даже ничего в ней не меняя. Прочие отказы — о
    /// правке или о строке: черновик они сохранить не мешают.
    async fn is_frozen(&self, conn: &mut PgConnection, run: &mut Run, lines: &[Line]) -> Result<bool, ApiError> {
        let ids: Vec<String> = lines.iter().map(|line| line.id.clone()).collect();
        let Some(now) = rules::snapshots(conn, run, &self.line, &ids).await? else { return Ok(false) };
        let saved: Vec<Saved> = ids.iter().map(|id| Saved { id, old: now.get(id).map(String::as_str), approving: false }).collect();
        let fired = rules::failures_about(conn, run, &self.line, &saved, "quote_id").await?;
        Ok(!fired.is_empty() && fired.iter().all(|errors| !errors.is_empty()))
    }

    /// Почему только что сохранённой строки больше нет: правило убрало её или бандл, в котором она стояла.
    async fn removal_of(&self, conn: &mut PgConnection, line: &str) -> Result<Option<String>, ApiError> {
        if self.notices.is_empty() {
            return Ok(None);
        }
        let above: Vec<String> = sqlx::query_scalar(
            "WITH RECURSIVE above AS (
                 SELECT id, parent_line_id, 0 AS depth FROM crm.quote_line WHERE id = $1 AND is_deleted
                 UNION ALL
                 SELECT l.id, l.parent_line_id, a.depth + 1 FROM above a JOIN crm.quote_line l ON l.id = a.parent_line_id)
             SELECT id::text FROM above ORDER BY depth",
        )
        .bind(line)
        .fetch_all(conn)
        .await?;
        let notice = above.iter().find_map(|line| self.notices.iter().find(|(id, _)| id == line));
        Ok(notice.map(|(_, message)| message.text.clone()))
    }

    // -----------------------------------------------------------------------
    // Память о сработавшем
    // -----------------------------------------------------------------------

    async fn read_marks(&mut self, conn: &mut PgConnection) -> Result<(), ApiError> {
        let rows: Vec<(String, String, String, Option<String>, Option<Value>)> = sqlx::query_as(
            "SELECT s.rule_id::text, r.label, s.anchor, s.line_id::text, s.made
               FROM crm.quote_rule_state s JOIN crm.config_rule r ON r.id = s.rule_id
              WHERE s.quote_id = $1
                -- Строка ушла вместе со своей группой: от неё самой никто не отказывался.
                AND NOT EXISTS (SELECT 1 FROM crm.quote_line l JOIN crm.quote_group g ON g.id = l.quote_group_id
                                 WHERE l.id = s.line_id AND l.is_deleted AND g.is_deleted)
              ORDER BY r.position, r.label, s.anchor",
        )
        .bind(self.quote)
        .fetch_all(&mut *conn)
        .await?;
        let ids: Vec<&str> = rows.iter().filter_map(|(.., line, _)| line.as_deref()).collect();
        let now = self.fingerprints(conn, &ids).await?;
        let usual: Vec<(String, String)> = sqlx::query_as(
            "SELECT column_name, value FROM crm.picklist_value WHERE object_rel = 'crm.quote_line'::regclass AND is_default",
        )
        .fetch_all(conn)
        .await?;
        self.marks = rows
            .into_iter()
            .map(|(rule, label, anchor, line, made)| {
                let touched = line.as_ref().is_some_and(|line| {
                    made.is_none() || now.get(line).is_some_and(|now| made.as_ref().is_some_and(|made| !alike(made, now, &usual)))
                });
                Mark { rule, label, anchor, line, touched }
            })
            .collect();
        Ok(())
    }

    async fn save_marks(&self, conn: &mut PgConnection) -> Result<(), ApiError> {
        let ids: Vec<&str> = self.marks.iter().filter(|mark| !mark.touched).filter_map(|mark| mark.line.as_deref()).collect();
        let made = self.fingerprints(conn, &ids).await?;
        let rows: Vec<Value> = self
            .marks
            .iter()
            .map(|mark| {
                let made = mark.line.as_ref().filter(|_| !mark.touched).and_then(|line| made.get(line));
                json!({ "rule": mark.rule, "anchor": mark.anchor, "line": mark.line, "made": made })
            })
            .collect();
        sqlx::query("DELETE FROM crm.quote_rule_state WHERE quote_id = $1").bind(self.quote).execute(&mut *conn).await?;
        if !rows.is_empty() {
            sqlx::query(
                "INSERT INTO crm.quote_rule_state (quote_id, rule_id, anchor, line_id, made)
                 SELECT $1, (x ->> 'rule')::uuid, x ->> 'anchor', x ->> 'line', nullif(x -> 'made', 'null')
                   FROM jsonb_array_elements($2::jsonb) x",
            )
            .bind(self.quote)
            .bind(json!(rows))
            .execute(conn)
            .await?;
        }
        Ok(())
    }

    /// Какой строку сделали: поля, которые мог бы поменять человек, у неё и у её компонентов.
    async fn fingerprints(&self, conn: &mut PgConnection, ids: &[&str]) -> Result<HashMap<String, Value>, ApiError> {
        if ids.is_empty() {
            return Ok(HashMap::new());
        }
        let mut fields: Vec<&str> = self
            .line
            .fields
            .iter()
            .filter(|f| !f.read_only && !f.system && !PLACE_FIELDS.contains(&f.name.as_str()))
            .map(|f| f.name.as_str())
            .collect();
        // Свежая цена той же модели и даты, которые дала группа, — не правка строки, а другая модель — правка.
        fields.extend(["product_id", "selling_model", "billing_period"]);
        let rows: Vec<(String, Value)> = sqlx::query_as(
            "WITH RECURSIVE tree AS (
                 SELECT id AS top, id FROM crm.quote_line WHERE id = ANY ($1) AND NOT is_deleted
                 UNION ALL
                 SELECT t.top, l.id FROM tree t JOIN crm.quote_line l ON l.parent_line_id = t.id AND NOT l.is_deleted)
             SELECT t.top::text, jsonb_agg(
                        (SELECT jsonb_object_agg(e.key, e.value) FROM jsonb_each(to_jsonb(l)) e
                          WHERE e.key = ANY ($2) AND NOT (l.parent_line_id IS NOT NULL AND e.key = ANY ($3))
                            AND NOT (g.start_date IS NOT NULL AND e.key = 'start_date')
                            AND NOT (g.end_date IS NOT NULL AND e.key IN ('term', 'end_date')))
                        ORDER BY (l.id <> t.top), l.bundle_component_id, l.id)
               FROM tree t JOIN crm.quote_line l ON l.id = t.id LEFT JOIN crm.quote_group g ON g.id = l.quote_group_id GROUP BY t.top",
        )
        .bind(ids)
        .bind(fields)
        .bind(FROM_BUNDLE.to_vec())
        .fetch_all(conn)
        .await?;
        Ok(rows.into_iter().collect())
    }

    /// Записывает итог: ошибки — строкам и квоте, остальное — для редактора строк.
    async fn finish(self, conn: &mut PgConnection, lines: &[Line], plan: Plan, before: &Value) -> Result<(), ApiError> {
        let mut messages = plan.messages;
        // Убранное, что к концу расчёта вернулось, не убрано.
        let back = |message: &Message| match &message.about {
            Some(About::Product(product)) => lines.iter().any(|line| line.product_id == *product && self.fresh.contains(&line.id)),
            _ => false,
        };
        messages.extend(self.notices.into_iter().map(|(_, message)| message).filter(|message| !back(message)));
        // Сначала — что не даёт отправить.
        messages.sort_by(|a, b| b.level.partial_cmp(&a.level).unwrap_or(std::cmp::Ordering::Equal));
        let errors = |line: Option<&str>| -> Option<String> {
            let mut texts: Vec<String> = Vec::new();
            for message in messages.iter().filter(|m| m.level == Level::Error && m.line.as_deref() == line) {
                // Поле видят все, кому открыта квота: причину поломки правила показывает только [`shown`].
                let text = if matches!(message.about, Some(About::Broken)) { broken(&message.rule) } else { message.text.clone() };
                if !texts.contains(&text) {
                    texts.push(text);
                }
            }
            (!texts.is_empty()).then(|| texts.join("; "))
        };
        let wrong: Map<String, Value> =
            lines.iter().filter_map(|line| Some((line.id.clone(), json!(errors(Some(&line.id))?)))).collect();
        let broken_quote = errors(None);
        let mut missing = Map::new();
        for line in lines.iter().filter(|line| plan.hidden.contains_key(&line.id) || before["hidden"].get(&line.id).is_some()) {
            let hidden = plan.hidden.get(&line.id);
            let list = self.attributes.get(&attribute_key(line)).cloned().unwrap_or_default();
            let left: Vec<&str> = list
                .iter()
                .filter(|a| a.required && !a.hidden && line.attribute(&a.code).is_none())
                .filter(|a| !line.quantity().is_zero() && !hidden.is_some_and(|hidden| hidden.contains(&a.code)))
                .map(|a| a.label.as_str())
                .collect();
            let text = (!left.is_empty()).then(|| format!("Enter {}", left.join(", ")));
            missing.insert(line.id.clone(), json!(text));
        }
        let quiet = messages.is_empty()
            && plan.choices.is_empty()
            && plan.hidden.is_empty()
            && plan.products.is_empty()
            && plan.classes.is_empty()
            && plan.added.is_empty();
        let result = (!quiet).then(|| {
            let messages: Vec<Shown> = messages
                .into_iter()
                .map(|m| Shown { line_id: m.line, level: m.level, text: m.text, rule: m.rule, add: m.add, about: m.about })
                .collect();
            json!({
                "messages": messages, "choices": plan.choices, "hidden": plan.hidden,
                "unavailable": { "products": plan.products, "classes": plan.classes }, "added": plan.added,
            })
        });
        sqlx::query("SELECT crm.save_configuration($1, $2, $3, $4, $5)")
            .bind(self.quote)
            .bind(result)
            .bind(broken_quote)
            .bind(Value::Object(wrong))
            .bind(Value::Object(missing))
            .execute(conn)
            .await?;
        Ok(())
    }
}

impl Plan {
    /// Строка правилу больше не нужна. Если её уже убирает запрет, о своей строке правило не забудет и тогда.
    fn remove(&mut self, line: usize, label: String, marks: Vec<Mark>) {
        match self.removals.iter_mut().find(|removal| removal.line == line) {
            Some(removal) => removal.marks.extend(marks),
            None => self.removals.push(Removal { line, label, notice: None, marks }),
        }
    }

    /// Строка, которая правилу больше не нужна, осталась.
    fn stays(&mut self, mark: &Mark, why: &str) {
        self.messages.push(Message {
            line: mark.line.clone(),
            level: Level::Warning,
            text: format!("the rule \"{}\" no longer needs this line; {why}", mark.label),
            rule: mark.label.clone(),
            add: None,
            about: None,
        });
    }

    /// Ошибка у строки.
    fn complain(&mut self, line: &Line, rule: &Rule, text: String) {
        self.complain_about(line, rule, None, text);
    }

    /// Ошибка у строки, которая что-то называет, — если текст не дал само правило.
    fn complain_about(&mut self, line: &Line, rule: &Rule, about: Option<About>, text: String) {
        self.messages.push(Message { line: Some(line.id.clone()), level: Level::Error, text, rule: rule.label.clone(), add: None, about });
    }

    /// Оставляет в списке значений атрибута только подходящие.
    fn narrow(&mut self, line: &Line, attribute: &Attribute, fits: impl Fn(&str) -> bool) {
        let Some(options) = &attribute.options else { return };
        let left = self
            .choices
            .entry(line.id.clone())
            .or_default()
            .entry(attribute.code.clone())
            .or_insert_with(|| options.clone());
        left.retain(|value| fits(value));
    }
}

impl Rule {
    /// Что называет обычный текст; своё сообщение правила видят все.
    fn names(&self, about: About) -> Option<About> {
        self.message.is_none().then_some(about)
    }

    /// Сообщение правила, а если его нет — обычный текст действия.
    fn says(&self, usual: impl FnOnce() -> String) -> String {
        self.message.clone().unwrap_or_else(usual)
    }

    fn message(&self, line: Option<&Line>, level: Level, usual: impl FnOnce() -> String) -> Message {
        Message { line: line.map(|line| line.id.clone()), level, text: self.says(usual), rule: self.label.clone(), add: None, about: None }
    }
}

/// Та же ли это строка, что была. Удалённое поле — не правка, и новое тоже, пока в нём пусто или умолчание списка (`usual`).
fn alike(made: &Value, now: &Value, usual: &[(String, String)]) -> bool {
    let empty = |field: &str, value: &Value| match value {
        Value::Null | Value::Bool(false) => true,
        Value::String(text) => text.is_empty() || usual.iter().any(|(name, usual)| name == field && usual == text),
        _ => false,
    };
    let (Some(made), Some(now)) = (made.as_array(), now.as_array()) else { return made == now };
    made.len() == now.len()
        && made.iter().zip(now).all(|(made, now)| match (made.as_object(), now.as_object()) {
            (Some(made), Some(now)) => now.iter().all(|(field, value)| match made.get(field) {
                Some(made) => made == value,
                // Прежде их давала группа.
                None if DATES.contains(&field.as_str()) => true,
                None => empty(field, value),
            }),
            _ => made == now,
        })
}

/// Текст о правиле, которое не выполняется, без причины.
fn broken(label: &str) -> String {
    format!("the rule \"{label}\" does not work")
}

fn attribute_key(line: &Line) -> (String, String) {
    (line.product_id.clone(), line.component_id.clone().unwrap_or_default())
}

/// Значение строки таблицы, подошедшей точнее всех: больше совпавших ключей, при равенстве — левее.
fn best_row<'r>(rows: &'r [Row], found: &str) -> Option<&'r str> {
    let values: Vec<String> = serde_json::from_str(found).ok()?;
    rows.iter()
        .filter(|row| row.keys.iter().zip(&values).all(|(key, value)| key.is_empty() || key == value))
        .max_by_key(|row| {
            let exact: Vec<bool> = row.keys.iter().map(|key| !key.is_empty()).collect();
            (exact.iter().filter(|exact| **exact).count(), exact)
        })
        .map(|row| row.value.as_str())
}

/// Позиция состава бандла `bundle`, в которую встаёт этот продукт.
async fn position(conn: &mut PgConnection, bundle: &str, product: &str) -> Result<Option<String>, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT c.id::text FROM crm.bundle_component c JOIN crm.product p ON p.id = $2
          WHERE c.product_id = $1 AND NOT c.is_deleted AND (c.component_id = p.id OR c.component_class_id = p.product_class_id)
          ORDER BY c.component_id IS NULL, c.sort_order NULLS LAST, c.name LIMIT 1",
    )
    .bind(bundle)
    .bind(product)
    .fetch_optional(conn)
    .await?)
}

/// Копия квоты помнит то же, что исходная: `lines` — Id прежних строк и новых, `groups` — то же о группах.
pub async fn carry(conn: &mut PgConnection, from: &str, to: &str, lines: &[(&str, &str)], groups: &Map<String, Value>) -> Result<(), ApiError> {
    let known: Option<(Value, Option<String>)> = sqlx::query_as(
        "SELECT c.result, q.rule_error FROM crm.quote_configuration c JOIN crm.quote q ON q.id = c.quote_id WHERE c.quote_id = $1",
    )
    .bind(from)
    .fetch_optional(&mut *conn)
    .await?;
    let (old, new): (Vec<&str>, Vec<&str>) = lines.iter().copied().unzip();
    if let Some((result, error)) = known {
        let ids: HashMap<&str, &str> = lines.iter().copied().collect();
        // Полноту строки со скрытыми атрибутами запись посчитала, не зная о них; остальные верны и так.
        let wrong: Vec<(String, Option<String>, bool, Option<String>)> = sqlx::query_as(
            "SELECT u.new, o.rule_error, $3::jsonb ? u.old,
                    (SELECT 'Enter ' || string_agg(a.label, ', ' ORDER BY a.sort_order)
                       FROM crm.product_attributes(l.product_id, l.bundle_component_id) a
                      WHERE $3::jsonb ? u.old AND l.quantity <> 0 AND a.required AND NOT a.hidden
                        AND NOT ($3::jsonb -> u.old) ? a.code AND coalesce(l.attributes -> a.code, 'null') = 'null')
               FROM unnest($1::text[], $2::text[]) AS u (old, new)
               JOIN crm.quote_line o ON o.id = u.old
               JOIN crm.quote_line l ON l.id = u.new",
        )
        .bind(&old)
        .bind(&new)
        .bind(&result["hidden"])
        .fetch_all(&mut *conn)
        .await?;
        let errors: Map<String, Value> =
            wrong.iter().filter_map(|(id, error, ..)| Some((id.clone(), json!(error.as_ref()?)))).collect();
        let missing: Map<String, Value> =
            wrong.iter().filter(|(_, _, hidden, _)| *hidden).map(|(id, _, _, missing)| (id.clone(), json!(missing))).collect();
        sqlx::query("SELECT crm.save_configuration($1, $2, $3, $4, $5)")
            .bind(to)
            .bind(renamed(result, &ids))
            .bind(error)
            .bind(Value::Object(errors))
            .bind(Value::Object(missing))
            .execute(&mut *conn)
            .await?;
    }
    sqlx::query(
        "INSERT INTO crm.quote_rule_state (quote_id, rule_id, anchor, line_id, made)
         SELECT $2, s.rule_id, coalesce(a.new, p.place, s.anchor), l.new, s.made
           FROM crm.quote_rule_state s
           LEFT JOIN unnest($3::text[], $4::text[]) AS a (old, new) ON a.old = s.anchor
           LEFT JOIN unnest($3::text[], $4::text[]) AS l (old, new) ON l.old = s.line_id
          CROSS JOIN LATERAL (
                -- Группы, давшей периоду имя, могло уже не быть: тогда период говорит сама строка.
                SELECT coalesce(crm.period_place($5::jsonb ->> substr(s.anchor, 2)),
                                (SELECT crm.period_place(n.quote_group_id::text) FROM crm.quote_line n WHERE n.id = l.new AND s.anchor LIKE ':%'))) AS p (place)
          WHERE s.quote_id = $1 AND (s.anchor = '' OR p.place IS NOT NULL OR a.new IS NOT NULL)",
    )
    .bind(from)
    .bind(to)
    .bind(old)
    .bind(new)
    .bind(json!(groups))
    .execute(conn)
    .await?;
    Ok(())
}

/// Тот же итог с другими Id строк.
fn renamed(value: Value, ids: &HashMap<&str, &str>) -> Value {
    let id = |text: String| ids.get(text.as_str()).map_or(text, |new| new.to_string());
    match value {
        Value::String(text) => Value::String(id(text)),
        Value::Array(items) => Value::Array(items.into_iter().map(|item| renamed(item, ids)).collect()),
        Value::Object(fields) => Value::Object(fields.into_iter().map(|(key, item)| (id(key), renamed(item, ids))).collect()),
        value => value,
    }
}

/// Сообщения, которые написал администратор: переводу не подлежат. Без языка запроса не нужны.
pub async fn authored(conn: &mut PgConnection) -> Result<Vec<String>, ApiError> {
    if crate::language::code().is_none() {
        return Ok(Vec::new());
    }
    Ok(sqlx::query_scalar("SELECT message FROM crm.config_rule WHERE message IS NOT NULL UNION SELECT message FROM crm.validation_rule").fetch_all(conn).await?)
}

/// Итог правил глазами пользователя.
pub async fn shown(conn: &mut PgConnection, access: &Access, quote: &str) -> Result<Value, ApiError> {
    let mut result: Value = sqlx::query_scalar(
        "SELECT coalesce((SELECT result FROM crm.quote_configuration WHERE quote_id = $1),
                         '{\"messages\": [], \"choices\": {}, \"hidden\": {}, \"unavailable\": {\"products\": [], \"classes\": []}, \"added\": {}}')",
    )
    .bind(quote)
    .fetch_one(&mut *conn)
    .await?;
    let attributes = !access.field_hidden(LINE_OBJECT, ATTRIBUTES);
    if !attributes {
        result["choices"] = json!({});
        result["hidden"] = json!({});
    }
    // Поиск продукта отбирает по этим спискам: по закрытому полю он не вышел бы вовсе.
    let entry = |field: &str| access.can("pricebook_entry", Right::Read) && !access.field_hidden("pricebook_entry", field);
    let product = entry("product_id") && access.can("product", Right::Read);
    if !product {
        result["unavailable"]["products"] = json!([]);
    }
    if !product || access.field_hidden("product", "product_class_id") {
        result["unavailable"]["classes"] = json!([]);
    }
    let mut messages: Vec<Shown> = serde_json::from_value(result["messages"].take()).unwrap_or_default();
    // Продукт и цену, которых пользователь не видит, он не добавит, а закрытое обычный текст не назовёт.
    let adds = || messages.iter().filter_map(|m| m.add.as_ref());
    let entries: Vec<&str> = adds().filter_map(|add| add["pricebook_entry_id"].as_str()).collect();
    let named = messages.iter().filter_map(|m| if let Some(About::Product(product)) = &m.about { Some(product.as_str()) } else { None });
    let named: Vec<&str> = named.chain(adds().filter_map(|add| add["product_id"].as_str())).collect();
    let entries = visible(conn, access, "pricebook_entry", &entries).await?;
    let named = visible(conn, access, "product", &named).await?;
    let authored = authored(conn).await?;
    for message in &mut messages {
        let known = match &message.about {
            None => true,
            Some(About::Attributes) => attributes,
            Some(About::Product(product)) => named.contains(product),
            Some(About::Broken) => access.is_admin(),
        };
        if !known {
            message.text = match message.about {
                Some(About::Broken) => broken(&message.rule),
                _ => format!("the rule \"{}\" is not met", message.rule),
            };
        }
        let sees = |seen: &HashSet<String>, id: &Value| id.as_str().is_some_and(|id| seen.contains(id));
        let addable = |add: &Value| sees(&entries, &add["pricebook_entry_id"]) && sees(&named, &add["product_id"]);
        if !authored.contains(&message.text) {
            message.text = crate::language::composed(&message.text, &authored);
        }
        message.add = message.add.take().filter(addable);
        message.about = None;
    }
    result["messages"] = json!(messages);
    Ok(result)
}

/// Сообщение в сохранённом итоге.
#[derive(Serialize, Deserialize)]
struct Shown {
    line_id: Option<String>,
    level: Level,
    text: String,
    rule: String,
    add: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    about: Option<About>,
}

/// Какие из этих записей видит пользователь.
async fn visible(conn: &mut PgConnection, access: &Access, object: &str, ids: &[&str]) -> Result<HashSet<String>, ApiError> {
    if ids.is_empty() || !access.can(object, Right::Read) {
        return Ok(HashSet::new());
    }
    let sql = format!(
        "SELECT t.id::text FROM crm.{} t WHERE t.id = ANY ($1) AND NOT t.is_deleted AND {}",
        quote_ident(object),
        access.row_condition(object, Right::Read)
    );
    let ids: Vec<String> = sqlx::query_scalar(AssertSqlSafe(sql)).persistent(false).bind(ids).fetch_all(conn).await?;
    Ok(ids.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_most_exact_row_wins() {
        let row = |keys: [&str; 2], value: &str| Row { keys: keys.map(str::to_string).to_vec(), value: value.to_string() };
        let rows = [row(["", ""], "any"), row(["", "Red"], "red"), row(["X1", ""], "x1"), row(["X1", "Red"], "both")];
        let best = |keys: [&str; 2]| best_row(&rows, &json!(keys).to_string()).map(str::to_string);
        assert_eq!(best(["X1", "Red"]).as_deref(), Some("both"));
        assert_eq!(best(["X1", "Blue"]).as_deref(), Some("x1"));
        assert_eq!(best(["X2", "Red"]).as_deref(), Some("red"));
        assert_eq!(best(["", ""]).as_deref(), Some("any"));
        assert_eq!(best_row(&rows[3..], &json!(["X2", "Red"]).to_string()), None);
    }

    #[test]
    fn a_copy_names_its_own_lines() {
        let ids = HashMap::from([("a", "b")]);
        let old = json!({ "messages": [{ "line_id": "a", "add": { "parent": "a", "quantity": "1" } }], "added": { "a": "Cable" } });
        let new = json!({ "messages": [{ "line_id": "b", "add": { "parent": "b", "quantity": "1" } }], "added": { "b": "Cable" } });
        assert_eq!(renamed(old, &ids), new);
    }
}
