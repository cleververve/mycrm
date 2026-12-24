//! Правила состава (MC-36, контракт — `docs/config-rules.md`): хранение и проверка при сохранении. Выполняет их
//! [`crate::configurator`].
//!
//! Ведёт их администратор. Устройство — как у правил цены ([`crate::price_rules`]): порядок, условие, таблица, поля, от
//! которых правило зависит.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::Access;
use crate::auth::CurrentUser;
use crate::counts::{self, Count, CountBody, Within};
use crate::error::{ApiError, ApiJson};
use crate::filter::{Filter, is_date};
use crate::meta::{ObjectMeta, load_object, quote_ident};
use crate::price_rules::{
    KeyField, OrderBody, RowErrors, check_condition, decimal, held_keys, invalid, key_columns, key_fields, no_conditions,
    refuse_circle, refuse_reading, split, text, walk, with_names,
};
use crate::quotes::{LINE_OBJECT, QUOTE_OBJECT};
use crate::triggers::Run;
use crate::{AppState, attributes, begin_as, formula};

const MAX_RULES: i64 = 500;
const MAX_ROWS: usize = 5000;
/// Продуктов и классов в одном запрете, значений в одном ограничении.
const MAX_NAMED: usize = 200;
/// Знаков после точки у числа из формулы.
const FORMULA_PLACES: i32 = 6;
/// Что ставят сами правила: читать этого они не могут.
pub(crate) const OUTCOME: [(&str, &str); 4] = [
    (LINE_OBJECT, "rule_error"),
    (LINE_OBJECT, "problem_count"),
    (QUOTE_OBJECT, "rule_error"),
    (QUOTE_OBJECT, "configuration_problems"),
];

/// О чём правило.
#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Line,
    Quote,
}

/// На что приходится количество требуемого продукта.
#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Default, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Per {
    #[default]
    Quote,
    Line,
    Unit,
}

/// Куда встаёт требуемый продукт.
#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Default, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Place {
    #[default]
    Quote,
    Bundle,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, PartialOrd, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    Info,
    Warning,
    Error,
}

fn one() -> Value {
    json!("1")
}

fn yes() -> bool {
    true
}

/// Действие правила; что значат поля — в `docs/config-rules.md`.
#[derive(Deserialize, Serialize, Clone)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Require {
        product_id: String,
        #[serde(default = "one")]
        quantity: Value,
        #[serde(default)]
        per: Per,
        #[serde(default)]
        place: Place,
        #[serde(default = "yes")]
        add: bool,
        #[serde(default)]
        must: bool,
    },
    Forbid {
        #[serde(default)]
        products: Vec<String>,
        #[serde(default)]
        classes: Vec<String>,
        #[serde(default)]
        remove: bool,
    },
    Limit {
        attribute: String,
        values: Vec<String>,
        #[serde(default)]
        except: bool,
    },
    Hide {
        attribute: String,
    },
    Allow {
        keys: Vec<String>,
    },
    Set {
        field: String,
        value: SetValue,
        #[serde(default)]
        suggest: bool,
    },
    Message {
        level: Level,
    },
}

/// Откуда берётся значение, которое ставит правило.
#[derive(Deserialize, Serialize, Clone)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SetValue {
    Value {
        value: Value,
    },
    Path {
        path: String,
    },
    Formula {
        expression: String,
    },
    Table {
        keys: Vec<String>,
    },
    Sum {
        within: Within,
        #[serde(default = "no_conditions")]
        condition: Value,
        #[serde(default)]
        field: Option<String>,
    },
}

/// Поле строки, которое ставит правило.
pub const QUANTITY: &str = "quantity";

/// Код атрибута из пути `attr.<code>` самой строки.
pub fn own_attribute(path: &str) -> Option<&str> {
    path.strip_prefix(attributes::ATTR)?.strip_prefix('.')
}

/// Строка таблицы: ключи (пусто — «любое») и значение, если правило его ставит.
pub struct Row {
    pub keys: Vec<String>,
    pub value: String,
}

/// Действующее правило.
pub struct Rule {
    pub id: String,
    pub label: String,
    pub scope: Scope,
    pub condition: Filter,
    pub counts: Vec<Count>,
    pub action: Action,
    pub message: Option<String>,
    pub rows: Vec<Row>,
}

/// Действующие сегодня правила по порядку.
#[derive(Default)]
pub struct Active {
    pub rules: Vec<Rule>,
    /// Поля шапки, правка которых запускает правила.
    pub quote_fields: Vec<String>,
    /// То же у группы строк.
    pub group_fields: Vec<String>,
}

/// Прочитанные правила и отпечаток того, какими они тогда были.
pub struct Cached {
    stamp: String,
    active: Arc<Active>,
}

/// Правила, по которым сейчас приводить квоты. Заняты от правки до конца транзакции — как [`crate::price_rules::active`].
pub async fn active(conn: &mut PgConnection, run: &mut Run) -> Result<Arc<Active>, ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock_shared(hashtext('crm.config_rule'))").execute(&mut *conn).await?;
    let stamp: String =
        sqlx::query_scalar("SELECT coalesce(string_agg(id::text || ' ' || xmin::text, ',' ORDER BY id), '') FROM crm.config_rule")
            .fetch_one(&mut *conn)
            .await?;
    if let Some(cached) = run.config_rules.as_ref().filter(|cached| cached.stamp == stamp) {
        return Ok(cached.active.clone());
    }
    let mut active = Active::default();
    if !stamp.is_empty() {
        let stored: Vec<StoredRule> = sqlx::query_as(
            "SELECT r.id::text, r.label, r.scope, r.condition, r.counts, r.action, r.message,
                    (SELECT coalesce(jsonb_agg(jsonb_build_array(w.key1, w.key2, w.key3, w.key4, coalesce(w.value, ''))), '[]')
                       FROM crm.config_rule_row w WHERE w.rule_id = r.id)
               FROM crm.config_rule r
              WHERE r.is_active AND coalesce(r.valid_from <= crm.local_date(now()), true)
                AND coalesce(r.valid_to >= crm.local_date(now()), true)
              ORDER BY r.position, r.label",
        )
        .fetch_all(&mut *conn)
        .await?;
        active.rules = stored.into_iter().map(into_rule).collect::<Result<_, _>>()?;
        let ids: Vec<&str> = active.rules.iter().map(|r| r.id.as_str()).collect();
        let fields: Vec<(String, String)> = sqlx::query_as(
            "WITH named AS (SELECT DISTINCT used_rel, used_column FROM crm.config_rule_field WHERE rule_id = ANY ($1::uuid[]))
             SELECT DISTINCT c.relname::text, b.used_column
               FROM crm.fields_behind(ARRAY(SELECT used_rel FROM named ORDER BY used_rel::oid, used_column),
                                      ARRAY(SELECT used_column FROM named ORDER BY used_rel::oid, used_column)) b
               JOIN pg_class c ON c.oid = b.used_rel
               JOIN pg_attribute a ON a.attrelid = b.used_rel AND a.attname = b.used_column AND NOT a.attisdropped
              WHERE c.relname IN ('quote', 'quote_group')
                -- Отметки о правке меняются при каждом сохранении.
                AND b.used_column NOT IN ('last_modified_date', 'last_modified_by_id', 'system_modstamp')
              ORDER BY 1, 2",
        )
        .bind(ids)
        .fetch_all(conn)
        .await?;
        let (quote, group): (Vec<_>, Vec<_>) = fields.into_iter().partition(|(object, _)| object == "quote");
        active.quote_fields = quote.into_iter().map(|(_, field)| field).collect();
        active.group_fields = group.into_iter().map(|(_, field)| field).collect();
    }
    let active = Arc::new(active);
    run.config_rules = Some(Cached { stamp, active: active.clone() });
    Ok(active)
}

type StoredRule = (String, String, String, Value, Value, Value, Option<String>, Value);

fn into_rule((id, label, scope, condition, counts, action, message, rows): StoredRule) -> Result<Rule, ApiError> {
    let broken = |message: String| ApiError::bad_request("invalid_rule", format!("configuration rule \"{label}\": {message}"));
    let action: Action = serde_json::from_value(action).map_err(|e| broken(e.to_string()))?;
    let width = action.keys().map_or(0, <[String]>::len);
    let rows: Vec<[String; 5]> = serde_json::from_value(rows).map_err(|e| broken(e.to_string()))?;
    let rows = rows
        .into_iter()
        .map(|[a, b, c, d, value]| Row { keys: [a, b, c, d].into_iter().take(width).collect(), value })
        .collect();
    Ok(Rule {
        scope: if scope == "quote" { Scope::Quote } else { Scope::Line },
        condition: Filter::conditions_from_json(condition).map_err(|e| broken(e.message))?,
        counts: counts::parse(counts).map_err(|e| broken(e.message))?,
        id,
        action,
        message,
        rows,
        label,
    })
}

impl Action {
    /// Колонки таблицы правила, если она у него есть.
    pub fn keys(&self) -> Option<&[String]> {
        match self {
            Action::Allow { keys } | Action::Set { value: SetValue::Table { keys }, .. } => Some(keys),
            _ => None,
        }
    }

    /// Читает или ставит правило атрибуты самой строки.
    pub fn of_attributes(&self) -> bool {
        match self {
            Action::Limit { .. } | Action::Hide { .. } => true,
            Action::Allow { keys } => keys.iter().any(|path| own_attribute(path).is_some()),
            Action::Set { field, .. } => own_attribute(field).is_some(),
            _ => false,
        }
    }
}

// ---------------------------------------------------------------------------
// Проверка при сохранении
// ---------------------------------------------------------------------------

/// Строка таблицы в запросе.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RowBody {
    #[serde(default)]
    keys: Vec<Option<String>>,
    #[serde(default)]
    value: Option<Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuleBody {
    label: String,
    #[serde(default)]
    active: bool,
    #[serde(default)]
    valid_from: Option<String>,
    #[serde(default)]
    valid_to: Option<String>,
    scope: Scope,
    #[serde(default = "no_conditions")]
    condition: Value,
    #[serde(default)]
    counts: Vec<CountBody>,
    action: Action,
    #[serde(default)]
    message: Option<String>,
    /// Строки таблицы целиком; нет — остаются прежние.
    #[serde(default)]
    rows: Option<Vec<RowBody>>,
}

/// Проверенное правило.
struct Definition {
    label: String,
    valid_from: Option<String>,
    valid_to: Option<String>,
    action: Action,
    message: Option<String>,
    used: BTreeSet<(String, String)>,
    /// `[ключ1, …, ключ4, значение]`; `None` — строки таблицы остаются прежними.
    rows: Option<Vec<Value>>,
}

/// Значение JSON — тем текстом, каким его пишут в таблице.
fn as_text(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.trim().to_string(),
        value => value.to_string(),
    }
}

impl RuleBody {
    /// `id` — правило, которое заменяют.
    async fn check(&self, conn: &mut PgConnection, access: &Access, id: Option<&str>) -> Result<Definition, ApiError> {
        let label = self.label.trim().to_string();
        if !(1..=80).contains(&label.chars().count()) {
            return Err(invalid("the name must have 1 to 80 characters", "label"));
        }
        let message = text(&self.message);
        if message.as_ref().is_some_and(|message| message.chars().count() > 255) {
            return Err(invalid("the message can have at most 255 characters", "message"));
        }
        let (valid_from, valid_to) = (text(&self.valid_from), text(&self.valid_to));
        for (date, field) in [(&valid_from, "valid_from"), (&valid_to, "valid_to")] {
            if date.as_deref().is_some_and(|date| !is_date(date)) {
                return Err(invalid("use a date: YYYY-MM-DD", field));
            }
        }
        if let (Some(from), Some(to)) = (&valid_from, &valid_to)
            && from > to
        {
            return Err(invalid("the rule ends before it starts", "valid_to"));
        }
        let line = load_object(conn, LINE_OBJECT).await?;
        let quote = load_object(conn, QUOTE_OBJECT).await?;
        let owner = if self.scope == Scope::Line { &line } else { &quote };
        let mut used = BTreeSet::new();
        check_condition(conn, access, owner, &self.condition, &mut used).await?;
        counts::check(conn, access, &line, owner, &self.counts, &mut used).await?;
        let mut action = self.action.clone();
        let mut fields = Vec::new();
        let mut target = None;
        if self.scope == Scope::Quote && !matches!(action, Action::Require { .. } | Action::Forbid { .. } | Action::Message { .. }) {
            return Err(invalid("this action is about a line: let the rule look at every line", "scope"));
        }
        match &mut action {
            Action::Require { product_id, quantity, per, place, .. } => {
                hold(conn, "product", std::slice::from_ref(product_id), "product_id").await?;
                let number = decimal(quantity).filter(|n| *n > Decimal::ZERO);
                *quantity = json!(number.ok_or_else(|| invalid("the quantity must be more than zero", "quantity"))?.to_string());
                if self.scope == Scope::Quote && (*per != Per::Quote || *place == Place::Bundle) {
                    return Err(invalid("a rule about the whole quote adds a line to the quote itself", "action"));
                }
                if *place == Place::Bundle {
                    *per = Per::Quote;
                }
            }
            Action::Forbid { products, classes, .. } => {
                if self.scope == Scope::Quote && products.is_empty() && classes.is_empty() {
                    return Err(invalid("choose what cannot be sold", "products"));
                }
                for (object, ids, field) in [("product", products, "products"), ("product_class", classes, "classes")] {
                    ids.sort();
                    ids.dedup();
                    if ids.len() > MAX_NAMED {
                        return Err(invalid(format!("choose at most {MAX_NAMED}"), field));
                    }
                    hold(conn, object, ids, field).await?;
                }
            }
            Action::Limit { attribute, values, .. } => {
                let field = attribute_field(conn, access, &line, attribute, &mut used).await?;
                if field.field.field_type != "picklist" {
                    return Err(invalid("only an attribute with a list of values can be limited", "attribute"));
                }
                if values.is_empty() || values.len() > MAX_NAMED {
                    return Err(invalid(format!("choose from 1 to {MAX_NAMED} values"), "values"));
                }
                let sent: Vec<&str> = values.iter().map(|value| value.trim()).collect();
                let known = field.known(conn, access, &sent).await?;
                let mut kept = Vec::with_capacity(sent.len());
                for value in sent {
                    match known.get(value) {
                        Some(Ok(value)) if !kept.contains(value) => kept.push(value.clone()),
                        Some(Ok(_)) => {}
                        _ => return Err(invalid(format!("\"{value}\" is not a value of {}", field.field.label), "values")),
                    }
                }
                *values = kept;
            }
            Action::Hide { attribute } => {
                attribute_field(conn, access, &line, attribute, &mut used).await?;
            }
            Action::Allow { keys } => {
                if keys.is_empty() {
                    return Err(invalid("choose what goes together", "keys"));
                }
                hold_attributes(conn, keys).await?;
                fields = key_fields(conn, access, &line, keys, &mut used).await?;
            }
            Action::Set { field, value, suggest } => {
                let set = if field == QUANTITY {
                    if *suggest {
                        return Err(invalid("only an attribute can be suggested: a line always has a quantity", "suggest"));
                    }
                    let quantity = line.field(QUANTITY).cloned().ok_or_else(|| invalid("unknown field", "field"))?;
                    KeyField { path: field.clone(), object: LINE_OBJECT.to_string(), field: quantity }
                } else {
                    attribute_field(conn, access, &line, field, &mut used).await.map_err(|e| e.with_field("field"))?
                };
                match value {
                    SetValue::Value { value } => *value = json!(settable(conn, access, &set, &as_text(value)).await?),
                    SetValue::Path { path } => {
                        walk(conn, access, &line, path, &mut used).await?;
                    }
                    SetValue::Formula { expression } => {
                        let (kind, places) = match set.field.field_type.as_str() {
                            "decimal" | "integer" => ("decimal", Some(FORMULA_PLACES)),
                            "checkbox" => ("checkbox", None),
                            "date" => ("date", None),
                            _ => ("text", None),
                        };
                        let compiled = formula::compile(conn, LINE_OBJECT, expression, kind, places).await?;
                        used.extend(compiled.used().iter().cloned());
                    }
                    SetValue::Table { keys } => {
                        if keys.is_empty() {
                            return Err(invalid("choose the columns of the table", "keys"));
                        }
                        hold_attributes(conn, keys).await?;
                        fields = key_fields(conn, access, &line, keys, &mut used).await?;
                    }
                    SetValue::Sum { within, condition, field } => {
                        if !matches!(set.field.field_type.as_str(), "decimal" | "integer") {
                            return Err(invalid("only a number can be a sum", "field"));
                        }
                        counts::check_within(&line, *within, "value")?;
                        check_condition(conn, access, &line, condition, &mut used).await?;
                        if let Some(field) = field.as_ref().filter(|field| !field.is_empty()) {
                            counts::check_number(conn, access, &line, field, "value", &mut used).await?;
                        }
                    }
                }
                target = Some(set);
            }
            Action::Message { .. } => {
                if message.is_none() {
                    return Err(invalid("enter the message", "message"));
                }
            }
        }
        let rows = match (action.keys(), &self.rows) {
            (None, Some(rows)) if !rows.is_empty() => return Err(invalid("only a rule with a table has rows", "rows")),
            (None, _) => Some(Vec::new()),
            (Some(_), None) => None,
            (Some(_), Some(sent)) => Some(check_rows(conn, access, &fields, target.as_ref(), sent, id).await?),
        };
        if let Some((_, field)) = used.iter().find(|(object, field)| OUTCOME.contains(&(object.as_str(), field.as_str()))) {
            let message = format!("\"{field}\" is what the rules set, so a rule cannot use it");
            return Err(ApiError::bad_request("circular_rule", message).with_field(field));
        }
        refuse_reading(conn, &used, &OUTCOME, "what the rules set").await?;
        refuse_circle(conn, &used).await?;
        Ok(Definition { label, valid_from, valid_to, action, message, used, rows })
    }
}

/// Записи, которые называет правило: они есть и до его сохранения никуда не денутся.
async fn hold(conn: &mut PgConnection, object: &str, ids: &[String], field: &str) -> Result<(), ApiError> {
    let sql = format!("SELECT id::text FROM crm.{} WHERE id = ANY ($1) AND NOT is_deleted ORDER BY id FOR SHARE", quote_ident(object));
    let found: Vec<String> = sqlx::query_scalar(AssertSqlSafe(sql)).bind(ids).fetch_all(conn).await?;
    match ids.iter().find(|id| !found.contains(id)) {
        Some(id) => Err(invalid(format!("record \"{id}\" not found"), field)),
        None => Ok(()),
    }
}

/// Значения списков этих атрибутов не поменяются, пока правило сохраняется. Пути — «attr.color», «parent_line_id.attr.color».
async fn hold_attributes(conn: &mut PgConnection, paths: &[String]) -> Result<(), ApiError> {
    let codes: Vec<&str> = paths.iter().filter_map(|path| path.rsplit_once("attr.").map(|(_, code)| code)).collect();
    sqlx::query("SELECT 1 FROM crm.attribute WHERE code = ANY ($1) AND NOT is_deleted ORDER BY id FOR SHARE").bind(codes).execute(conn).await?;
    Ok(())
}

/// Атрибут самой строки по пути `attr.<code>`.
async fn attribute_field(
    conn: &mut PgConnection,
    access: &Access,
    line: &ObjectMeta,
    path: &str,
    used: &mut BTreeSet<(String, String)>,
) -> Result<KeyField, ApiError> {
    if own_attribute(path).is_none() {
        return Err(invalid("choose an attribute of the line: attr.<code>", "attribute"));
    };
    hold_attributes(conn, &[path.to_string()]).await?;
    let (object, field) = walk(conn, access, line, path, used).await?;
    Ok(KeyField { path: path.to_string(), object, field })
}

/// Значение, которое можно поставить этому полю.
async fn settable(conn: &mut PgConnection, access: &Access, field: &KeyField, value: &str) -> Result<String, ApiError> {
    if value.is_empty() {
        return Err(invalid("enter the value", "value"));
    }
    let known = field.known(conn, access, &[value]).await?.remove(value);
    match known {
        Some(Ok(value)) if possible(field, &value) => Ok(value),
        _ => Err(invalid(format!("\"{value}\" is not a value of {}", field.field.label), "value")),
    }
}

fn possible(field: &KeyField, value: &str) -> bool {
    field.path != QUANTITY || value.parse::<Decimal>().is_ok_and(|n| n >= Decimal::ZERO)
}

/// Строки таблицы: ключи — к виду, в котором их сравнит выполнение, значения — к виду поля.
async fn check_rows(
    conn: &mut PgConnection,
    access: &Access,
    fields: &[KeyField],
    target: Option<&KeyField>,
    sent: &[RowBody],
    id: Option<&str>,
) -> Result<Vec<Value>, ApiError> {
    if sent.len() > MAX_ROWS {
        return Err(invalid(format!("a table can have at most {MAX_ROWS} rows"), "rows"));
    }
    let held = held_keys(conn, "config_rule", "coalesce(r.action -> 'keys', r.action -> 'value' -> 'keys')", id).await?;
    let mut errors = RowErrors::default();
    let keys: Vec<&[Option<String>]> = sent.iter().map(|row| row.keys.as_slice()).collect();
    let (columns, unknown) = key_columns(conn, access, fields, &keys, &held, &mut errors).await?;
    for (key, column) in fields.iter().zip(&columns) {
        if let Some(object @ ("product" | "product_class")) = key.field.references.as_deref() {
            let ids: BTreeSet<&String> = column.iter().filter(|id| !id.is_empty()).collect();
            hold(conn, object, &ids.into_iter().cloned().collect::<Vec<_>>(), "rows").await?;
        }
    }
    let values: Vec<String> = sent.iter().map(|row| row.value.as_ref().map(as_text).unwrap_or_default()).collect();
    let known = match target {
        Some(target) => target.known(conn, access, &values.iter().map(String::as_str).collect::<Vec<_>>()).await?,
        None => HashMap::new(),
    };
    let mut rows = Vec::with_capacity(sent.len());
    let mut seen: HashMap<Vec<String>, usize> = HashMap::new();
    for (index, value) in values.iter().enumerate() {
        let value = match (target, known.get(value)) {
            (None, _) if value.is_empty() => String::new(),
            (None, _) => {
                errors.fail(index, "this table has no values, only keys".into());
                continue;
            }
            (Some(target), Some(Ok(value))) if possible(target, value) => value.clone(),
            (Some(target), _) => {
                errors.fail(index, format!("\"{value}\" is not a value of {}", target.field.label));
                continue;
            }
        };
        let keys: Vec<String> = columns.iter().map(|column| column[index].clone()).collect();
        if !unknown.contains(&index)
            && let Some(first) = seen.insert(keys.clone(), index)
        {
            errors.fail(index, format!("it repeats row {}", first + 1));
        }
        rows.push(json!({ "keys": keys, "value": target.map(|_| value) }));
    }
    errors.finish(rows)
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

/// Правки правил идут по очереди и пережидают сохранения квот ([`active`]).
async fn lock(conn: &mut PgConnection) -> Result<(), ApiError> {
    formula::lock(conn).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('crm.config_rule'))").execute(conn).await?;
    Ok(())
}

fn not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("configuration rule \"{id}\" not found"))
}

/// Правила по порядку; `id` — одно из них. `names` — имена продуктов и классов, которые правило называет.
async fn read(conn: &mut PgConnection, id: Option<&str>) -> Result<Vec<Value>, ApiError> {
    Ok(sqlx::query_scalar(
        "SELECT jsonb_build_object(
                    'id', r.id, 'label', r.label, 'position', r.position, 'active', r.is_active, 'valid_from', r.valid_from,
                    'valid_to', r.valid_to, 'scope', r.scope, 'condition', r.condition, 'counts', r.counts, 'action', r.action,
                    'message', r.message, 'last_modified_date', r.last_modified_date,
                    'last_modified_by', (SELECT u.name FROM crm.app_user u WHERE u.id = r.last_modified_by_id),
                    'row_count', (SELECT count(*) FROM crm.config_rule_row w WHERE w.rule_id = r.id),
                    'names', (SELECT coalesce(jsonb_object_agg(x.id, x.name), '{}')
                                FROM (SELECT id::text, name FROM crm.product
                                       WHERE id = r.action ->> 'product_id' OR r.action -> 'products' ? id
                                      UNION ALL SELECT id::text, name FROM crm.product_class WHERE r.action -> 'classes' ? id) x))
           FROM crm.config_rule r WHERE $1::text IS NULL OR r.id::text = $1 ORDER BY r.position, lower(r.label)",
    )
    .bind(id)
    .fetch_all(conn)
    .await?)
}

async fn read_one(conn: &mut PgConnection, id: &str) -> Result<Value, ApiError> {
    read(conn, Some(id)).await?.pop().ok_or_else(|| not_found(id))
}

/// `GET /api/config-rules`.
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    Ok(Json(json!({ "rules": read(&mut tx, None).await? })))
}

/// `GET /api/config-rules/{id}/rows` — строки таблицы ([`with_names`]).
pub async fn rows(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    let rule = read_one(&mut tx, &id).await?;
    let action: Action =
        serde_json::from_value(rule["action"].clone()).map_err(|e| ApiError::bad_request("invalid_rule", e.to_string()))?;
    let keys = action.keys().unwrap_or_default();
    let columns: Vec<String> = (1..=keys.len()).map(|n| format!("w.key{n}")).collect();
    let sql = format!(
        "SELECT coalesce(jsonb_agg(jsonb_build_object('keys', jsonb_build_array({}), 'value', w.value)
                                   ORDER BY w.key1, w.key2, w.key3, w.key4), '[]')
           FROM crm.config_rule_row w WHERE w.rule_id::text = $1",
        columns.join(", ")
    );
    let rows: Value = sqlx::query_scalar(AssertSqlSafe(sql)).bind(&id).fetch_one(&mut *tx).await?;
    let line = load_object(&mut tx, LINE_OBJECT).await?;
    Ok(Json(with_names(&mut tx, &access, &line, keys, rows).await?))
}

/// Пишет правило; `id` — то, которое заменяют. Ответ — Id.
async fn save(
    conn: &mut PgConnection,
    user: &CurrentUser,
    access: &Access,
    id: Option<&str>,
    body: &RuleBody,
) -> Result<String, ApiError> {
    if let Some(id) = id {
        let old = read_one(conn, id).await?;
        let table = |action: &Value| match &action["keys"] {
            Value::Null => action["value"]["keys"].clone(),
            keys => keys.clone(),
        };
        let new = json!(body.action);
        // Без самих строк их ключи и значения означали бы уже другое.
        let other = table(&old["action"]) != table(&new) || old["action"]["field"] != new["field"];
        if body.action.keys().is_some() && body.rows.is_none() && old["row_count"] != json!(0) && other {
            return Err(invalid("the columns of the table have changed: send its rows too", "rows"));
        }
    }
    let rule = body.check(conn, access, id).await?;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.config_rule").fetch_one(&mut *conn).await?;
    if id.is_none() && count >= MAX_RULES {
        return Err(ApiError::bad_request("too_many_rules", format!("there can be at most {MAX_RULES} configuration rules")));
    }
    let sql = match id {
        None => {
            "INSERT INTO crm.config_rule (label, is_active, valid_from, valid_to, scope, condition, counts, action, message,
                                          last_modified_by_id, position)
             VALUES ($1, $2, $3::date, $4::date, $5, $6, $7, $8, $9, $10,
                     (SELECT coalesce(max(position), 0) + 1 FROM crm.config_rule))
             RETURNING id::text, $11::text"
        }
        Some(_) => {
            "UPDATE crm.config_rule
                SET label = $1, is_active = $2, valid_from = $3::date, valid_to = $4::date, scope = $5, condition = $6,
                    counts = $7, action = $8, message = $9, last_modified_by_id = $10, last_modified_date = now()
              WHERE id::text = $11 RETURNING id::text, $11::text"
        }
    };
    let (id, _): (String, Option<String>) = sqlx::query_as(sql)
        .bind(&rule.label)
        .bind(body.active)
        .bind(&rule.valid_from)
        .bind(&rule.valid_to)
        .bind(json!(body.scope).as_str())
        .bind(&body.condition)
        .bind(json!(body.counts))
        .bind(json!(rule.action))
        .bind(&rule.message)
        .bind(&user.id)
        .bind(id)
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| {
            if e.as_database_error().and_then(|e| e.constraint()) == Some("config_rule_label_key") {
                let text = format!("a configuration rule named \"{}\" already exists", rule.label);
                return ApiError::conflict("duplicate_value", text).with_field("label");
            }
            e.into()
        })?;
    let (rels, columns) = split(&rule.used);
    sqlx::query("DELETE FROM crm.config_rule_field WHERE rule_id = $1::uuid").bind(&id).execute(&mut *conn).await?;
    sqlx::query(
        "INSERT INTO crm.config_rule_field (rule_id, used_rel, used_column)
         SELECT $1::uuid, u.rel::regclass, u.col FROM unnest($2::text[], $3::text[]) AS u (rel, col)",
    )
    .bind(&id)
    .bind(rels)
    .bind(columns)
    .execute(&mut *conn)
    .await?;
    if let Some(rows) = &rule.rows {
        sqlx::query("DELETE FROM crm.config_rule_row WHERE rule_id = $1::uuid").bind(&id).execute(&mut *conn).await?;
        sqlx::query(
            "INSERT INTO crm.config_rule_row (rule_id, key1, key2, key3, key4, value)
             SELECT $1::uuid, coalesce(x -> 'keys' ->> 0, ''), coalesce(x -> 'keys' ->> 1, ''),
                    coalesce(x -> 'keys' ->> 2, ''), coalesce(x -> 'keys' ->> 3, ''), x ->> 'value'
               FROM jsonb_array_elements($2::jsonb) AS x",
        )
        .bind(&id)
        .bind(json!(rows))
        .execute(&mut *conn)
        .await?;
    }
    Ok(id)
}

/// `POST /api/config-rules`.
pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<RuleBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    lock(&mut tx).await?;
    let id = save(&mut tx, &user, &access, None, &body).await?;
    let rule = read_one(&mut tx, &id).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(rule)))
}

/// `PUT /api/config-rules/{id}` — заменяет правило целиком; строки таблицы — если они присланы.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<RuleBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    let access = Access::load(&mut tx, &user).await?;
    lock(&mut tx).await?;
    save(&mut tx, &user, &access, Some(&id), &body).await?;
    let rule = read_one(&mut tx, &id).await?;
    tx.commit().await?;
    Ok(Json(rule))
}

/// `DELETE /api/config-rules/{id}`. Строки, которые правило добавило, остаются в квотах обычными.
pub async fn delete(State(state): State<AppState>, user: CurrentUser, Path(id): Path<String>) -> Result<StatusCode, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    lock(&mut tx).await?;
    read_one(&mut tx, &id).await?;
    sqlx::query("DELETE FROM crm.config_rule WHERE id::text = $1").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `PUT /api/config-rules/order` — порядок: Id всех правил.
pub async fn reorder(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<OrderBody>,
) -> Result<Json<Value>, ApiError> {
    user.require_admin()?;
    let mut tx = begin_as(&state.db, &user.id).await?;
    lock(&mut tx).await?;
    let known: Vec<String> = sqlx::query_scalar("SELECT id::text FROM crm.config_rule").fetch_all(&mut *tx).await?;
    if !body.lists(&known) {
        return Err(ApiError::conflict("rules_changed", "the list of configuration rules has changed: reload it and try again"));
    }
    sqlx::query("UPDATE crm.config_rule r SET position = x.n FROM unnest($1::text[]) WITH ORDINALITY AS x (id, n) WHERE r.id::text = x.id")
        .bind(&body.ids)
        .execute(&mut *tx)
        .await?;
    let rules = read(&mut tx, None).await?;
    tx.commit().await?;
    Ok(Json(json!({ "rules": rules })))
}
