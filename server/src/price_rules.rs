//! Правила цены (MC-31, контракт — `docs/price-rules.md`): хранение, проверка при сохранении и примерка на
//! квотах. Считает по ним [`crate::quotes`] на ядре [`crate::pricing`].
//!
//! Ведёт их администратор и роль с правом «Manage Price Rules». Расчёт идёт с системным доступом, поэтому всё,
//! что правило называет, проверяется при сохранении — с правами того, кто сохраняет: сослаться на поле,
//! которое от него скрыто, нельзя.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use rust_decimal::Decimal;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{AssertSqlSafe, PgConnection};

use crate::access::{Access, Action};
use crate::auth::CurrentUser;
use crate::error::{ApiError, ApiJson, FieldError};
use crate::filter::{Filter, is_date};
use crate::meta::{FieldMeta, ObjectMeta, load_object, quote_ident};
use crate::pricing::{Base, Effect, FORMULA_PLACES, MAX_KEYS, Measure, Rule, RuleValue, Scope, Table, Tiers};
use crate::quotes::{self, LINE_OBJECT, QUOTE_OBJECT};
use crate::records::require_record;
use crate::rules::ClientTimeZone;
use crate::source::Source;
use crate::triggers::Run;
use crate::values::is_record_id;
use crate::counts::{self, CountBody};
use crate::{AppState, attributes, begin_as, config_rules, formula, price_procedures};

/// Строк в таблице одного правила.
const MAX_ROWS: usize = 20_000;
/// Правил всего: расчёт проверяет их все на каждой строке.
const MAX_RULES: i64 = 500;
/// Квот в одной примерке.
const MAX_QUOTES: usize = 20;
/// Ошибок строк таблицы в одном ответе.
pub(crate) const MAX_ROW_ERRORS: usize = 20;
/// Ссылок в пути к полю: `quote_id.account_id.region` — две.
const MAX_LINKS: usize = 5;
/// То, что расчёт сам и ставит: читай правило эти поля, каждый пересчёт давал бы новую цену.
const OUTCOME: [(&str, &str); 20] = [
    (LINE_OBJECT, "unit_price"),
    (LINE_OBJECT, "total_price"),
    // Их ставит база при записи строки: до неё там прошлый расчёт.
    (LINE_OBJECT, "net_discount"),
    (LINE_OBJECT, "list_amount"),
    (LINE_OBJECT, "net_amount"),
    (LINE_OBJECT, "total_cost"),
    (LINE_OBJECT, "margin"),
    (LINE_OBJECT, "margin_percent"),
    (LINE_OBJECT, "cost_missing"),
    (LINE_OBJECT, "price_error"),
    (LINE_OBJECT, "problem_count"),
    ("quote", "average_discount"),
    ("quote", "margin"),
    ("quote", "margin_percent"),
    ("quote", "discount_given"),
    ("quote", "discount_error"),
    ("quote_group", "discount_given"),
    ("quote_group", "discount_error"),
    ("opportunity_product", "unit_price"),
    ("opportunity_product", "total_price"),
];

// ---------------------------------------------------------------------------
// Действующие правила
// ---------------------------------------------------------------------------

/// Действующие сегодня правила по порядку, процедуры расчёта и поля, от которых всё это зависит.
#[derive(Default)]
pub struct Active {
    /// За самими правилами — условия шагов процедур ([`price_procedures::Step::gate`]).
    pub rules: Vec<Rule>,
    /// Последняя — стандартная.
    pub procedures: Vec<price_procedures::Procedure>,
    /// Поля самой строки: их правка меняет цену. Формулы и сводные поля раскрыты до своих слагаемых.
    pub line_fields: Vec<String>,
    /// То же у шапки.
    pub quote_fields: Vec<String>,
    /// То же у группы строк.
    pub group_fields: Vec<String>,
}

/// Прочитанные правила и отпечаток того, какими они тогда были.
pub struct Cached {
    stamp: String,
    active: Arc<Active>,
}

/// Правила, по которым считать. Строки таблиц расчёт читает отдельно, поэтому до конца транзакции правила
/// заняты от правки: иначе скидка одной версии сошлась бы со значениями другой. Блокировка, взятая внутри
/// отменённой точки сохранения, пропала вместе с ней — прочитанное раньше сверяется каждый раз.
pub async fn active(conn: &mut PgConnection, run: &mut Run) -> Result<Arc<Active>, ApiError> {
    lock_shared(conn).await?;
    let stamp: String = sqlx::query_scalar(
        "SELECT coalesce(string_agg(id::text || ' ' || xmin::text, ',' ORDER BY id), '')
           FROM (SELECT id, xmin FROM crm.price_rule UNION ALL SELECT id, xmin FROM crm.price_procedure) x",
    )
    .fetch_one(&mut *conn)
    .await?;
    if let Some(cached) = run.price_rules.as_ref().filter(|cached| cached.stamp == stamp) {
        return Ok(cached.active.clone());
    }
    let rows: Vec<StoredRule> = sqlx::query_as(
        "SELECT id::text, label, condition, counts, effect, base, value, best_of, is_last, rule_set FROM crm.price_rule
          WHERE is_active AND coalesce(valid_from <= crm.local_date(now()), true)
            AND coalesce(valid_to >= crm.local_date(now()), true)
          ORDER BY position, label",
    )
    .fetch_all(&mut *conn)
    .await?;
    let ids: Vec<String> = rows.iter().map(|r| r.id.clone()).collect();
    let sets: Vec<Option<String>> = rows.iter().map(|r| r.rule_set.clone()).collect();
    let rules = rows.into_iter().map(StoredRule::into_rule).collect::<Result<Vec<_>, _>>()?;
    let mut active = Active { rules, ..Active::default() };
    price_procedures::load(conn, &mut active, &sets).await?;
    if !ids.is_empty() || active.procedures.len() > 1 {
        let fields: Vec<(String, String)> = sqlx::query_as(
            "WITH named AS (
                 SELECT used_rel, used_column FROM crm.price_rule_field WHERE rule_id = ANY ($1::uuid[])
                 UNION
                 SELECT f.used_rel, f.used_column FROM crm.price_procedure_field f
                   JOIN crm.price_procedure p ON p.id = f.procedure_id WHERE p.is_active)
             SELECT DISTINCT c.relname::text, b.used_column
               FROM crm.fields_behind(ARRAY(SELECT used_rel FROM named ORDER BY used_rel::oid, used_column),
                                      ARRAY(SELECT used_column FROM named ORDER BY used_rel::oid, used_column)) b
               JOIN pg_class c ON c.oid = b.used_rel
               JOIN pg_attribute a ON a.attrelid = b.used_rel AND a.attname = b.used_column AND NOT a.attisdropped
              WHERE c.relname IN ('quote', 'quote_line', 'quote_group')
                -- Отметки о правке меняются при каждом сохранении.
                AND b.used_column NOT IN ('last_modified_date', 'last_modified_by_id', 'system_modstamp')
              ORDER BY 1, 2",
        )
        .bind(&ids)
        .fetch_all(conn)
        .await?;
        for (object, field) in fields {
            match object.as_str() {
                LINE_OBJECT => active.line_fields.push(field),
                "quote" => active.quote_fields.push(field),
                _ => active.group_fields.push(field),
            }
        }
    }
    let active = Arc::new(active);
    run.price_rules = Some(Cached { stamp, active: active.clone() });
    Ok(active)
}

#[derive(sqlx::FromRow)]
struct StoredRule {
    id: String,
    label: String,
    condition: Value,
    counts: Value,
    effect: String,
    base: String,
    value: Value,
    best_of: Option<String>,
    is_last: bool,
    rule_set: Option<String>,
}

impl StoredRule {
    fn into_rule(self) -> Result<Rule, ApiError> {
        let broken = |message: String| {
            ApiError::bad_request("invalid_rule", format!("price rule \"{}\": {message}", self.label))
        };
        let value: ValueBody = serde_json::from_value(self.value).map_err(|e| broken(e.to_string()))?;
        Ok(Rule {
            condition: Filter::conditions_from_json(self.condition).map_err(|e| broken(e.message))?,
            counts: counts::parse(self.counts).map_err(|e| broken(e.message))?,
            effect: serde_json::from_value::<EffectName>(json!(self.effect)).map_err(|e| broken(e.to_string()))?.into(),
            base: if self.base == "list" { Base::List } else { Base::Current },
            value: value.to_value().map_err(|e| broken(e.message))?,
            group: self.best_of,
            last: self.is_last,
            id: self.id,
            label: self.label.clone(),
        })
    }
}

// ---------------------------------------------------------------------------
// Правило в запросе
// ---------------------------------------------------------------------------

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "snake_case")]
enum EffectName {
    DiscountPercent,
    DiscountAmount,
    MarkupPercent,
    MarkupAmount,
    Price,
}

impl From<EffectName> for Effect {
    fn from(name: EffectName) -> Effect {
        match name {
            EffectName::DiscountPercent => Effect::DiscountPercent,
            EffectName::DiscountAmount => Effect::DiscountAmount,
            EffectName::MarkupPercent => Effect::MarkupPercent,
            EffectName::MarkupAmount => Effect::MarkupAmount,
            EffectName::Price => Effect::Price,
        }
    }
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "snake_case")]
enum BaseName {
    List,
    #[default]
    Current,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "snake_case")]
enum MeasureName {
    #[default]
    Quantity,
    Amount,
    Months,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "snake_case")]
enum ScopeName {
    #[default]
    Line,
    Product,
    Matching,
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "snake_case")]
enum TiersName {
    #[default]
    Whole,
    Steps,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum ValueBody {
    Number {
        value: Value,
    },
    Formula {
        expression: String,
    },
    Table {
        #[serde(default)]
        keys: Vec<String>,
        #[serde(default)]
        measure: MeasureName,
        #[serde(default)]
        scope: ScopeName,
        #[serde(default)]
        tiers: TiersName,
    },
}

impl ValueBody {
    fn to_value(&self) -> Result<RuleValue, ApiError> {
        Ok(match self {
            ValueBody::Number { value } => {
                RuleValue::Constant(decimal(value).ok_or_else(|| invalid("the value must be a number", "value"))?)
            }
            ValueBody::Formula { expression } => RuleValue::Formula(expression.clone()),
            ValueBody::Table { keys, measure, scope, tiers } => RuleValue::Table(Table {
                keys: keys.clone(),
                measure: match measure {
                    MeasureName::Quantity => Measure::Quantity,
                    MeasureName::Amount => Measure::Amount,
                    MeasureName::Months => Measure::Months,
                },
                scope: match scope {
                    ScopeName::Line => Scope::Line,
                    ScopeName::Product => Scope::Product,
                    ScopeName::Matching => Scope::Matching,
                },
                tiers: match tiers {
                    TiersName::Whole => Tiers::Whole,
                    TiersName::Steps => Tiers::Steps,
                },
            }),
        })
    }
}

/// Строка таблицы: значения ключей (Id или точное имя записи; пусто — «любое»), порог «от» и значение.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RowBody {
    #[serde(default)]
    keys: Vec<Option<String>>,
    #[serde(default)]
    from: Value,
    value: Value,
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
    /// Условие в формате фильтра; ни одного — правило действует на все строки.
    #[serde(default = "no_conditions")]
    condition: Value,
    /// Условия о составе квоты ([`crate::counts`]).
    #[serde(default)]
    counts: Vec<CountBody>,
    effect: EffectName,
    #[serde(default)]
    base: BaseName,
    value: ValueBody,
    /// Из правил с этим именем группы действует одно — самое выгодное клиенту.
    #[serde(default)]
    best_of: Option<String>,
    /// Набор: его может вызвать отдельный шаг процедуры расчёта.
    #[serde(default)]
    set: Option<String>,
    /// Сработало — следующие правила не смотрятся.
    #[serde(default)]
    last: bool,
    /// Строки таблицы целиком; нет — остаются прежние.
    #[serde(default)]
    rows: Option<Vec<RowBody>>,
}

pub(crate) fn no_conditions() -> Value {
    json!({ "conditions": [] })
}

pub(crate) fn invalid(message: impl Into<String>, field: &str) -> ApiError {
    ApiError::bad_request("validation_failed", message).with_field(field)
}

/// Число из JSON или текста; дальше триллиона и мельче шести знаков цены не бывает.
pub(crate) fn decimal(value: &Value) -> Option<Decimal> {
    let number: Decimal = match value {
        Value::String(text) => text.trim().parse().ok()?,
        Value::Number(number) => number.to_string().parse().ok()?,
        _ => return None,
    };
    let number = number.normalize();
    (number.abs() <= Decimal::from(1_000_000_000_000_i64) && number.scale() <= 6).then_some(number)
}

/// Проверенное правило.
struct Definition {
    label: String,
    best_of: Option<String>,
    set: Option<String>,
    valid_from: Option<String>,
    valid_to: Option<String>,
    condition: Value,
    value: Value,
    /// Поля, которые правило называет, вместе со ссылками по пути: (объект, поле).
    used: BTreeSet<(String, String)>,
    /// `None` — строки таблицы остаются прежними.
    rows: Option<Vec<Row>>,
}

/// Строка таблицы, готовая к записи.
#[derive(Serialize)]
struct Row {
    keys: Vec<String>,
    from: String,
    value: String,
}

pub(crate) fn text(value: &Option<String>) -> Option<String> {
    value.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(str::to_string)
}

impl EffectName {
    fn is_percent_off(self) -> bool {
        self == EffectName::DiscountPercent
    }

    fn check(self, value: Decimal) -> Result<(), &'static str> {
        if value < Decimal::ZERO {
            Err("the value cannot be negative: choose a markup or a discount instead")
        } else if self.is_percent_off() && value > Decimal::ONE_HUNDRED {
            Err("a discount cannot be more than 100%")
        } else {
            Ok(())
        }
    }
}

impl RuleBody {
    /// `id` — правило, которое заменяют.
    async fn check(&self, conn: &mut PgConnection, access: &Access, id: Option<&str>) -> Result<Definition, ApiError> {
        let label = self.label.trim().to_string();
        if !(1..=80).contains(&label.chars().count()) {
            return Err(invalid("the name must have 1 to 80 characters", "label"));
        }
        let best_of = text(&self.best_of);
        if best_of.as_ref().is_some_and(|name| name.chars().count() > 80) {
            return Err(invalid("the group name can have at most 80 characters", "best_of"));
        }
        let set = text(&self.set);
        if set.as_ref().is_some_and(|name| name.chars().count() > 80) {
            return Err(invalid("the name of a set can have at most 80 characters", "set"));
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

        let obj = load_object(conn, LINE_OBJECT).await?;
        let mut used = BTreeSet::new();
        check_condition(conn, access, &obj, &self.condition, &mut used).await?;
        counts::check(conn, access, &obj, &obj, &self.counts, &mut used).await?;

        let mut rows = None;
        let value = match &self.value {
            ValueBody::Number { value } => {
                let value = decimal(value).ok_or_else(|| {
                    invalid("the value must be a number with at most 6 digits after the point", "value")
                })?;
                self.effect.check(value).map_err(|message| invalid(message, "value"))?;
                json!({ "kind": "number", "value": value.to_string() })
            }
            ValueBody::Formula { expression } => {
                let compiled =
                    formula::compile(conn, LINE_OBJECT, expression, "decimal", Some(FORMULA_PLACES)).await?;
                for (object, field) in compiled.used() {
                    if access.field_hidden(object, field) || !access.can(object, Action::Read) {
                        return Err(ApiError::bad_request("invalid_formula", format!("unknown field \"{field}\""))
                            .with_field("formula"));
                    }
                }
                used.extend(compiled.used().iter().cloned());
                json!({ "kind": "formula", "expression": expression })
            }
            ValueBody::Table { keys, measure, scope, tiers } => {
                let fields = self.check_table(conn, access, &obj, keys, *measure, *scope, *tiers, &mut used).await?;
                if let Some(sent) = &self.rows {
                    let held = held_keys(conn, "price_rule", "r.value -> 'keys'", id).await?;
                    rows = Some(self.check_rows(conn, access, &fields, sent, *tiers, &held).await?);
                }
                serde_json::to_value(&self.value).map_err(|e| ApiError::bad_request("invalid_body", e.to_string()))?
            }
        };
        if !matches!(self.value, ValueBody::Table { .. }) {
            if self.rows.as_ref().is_some_and(|rows| !rows.is_empty()) {
                return Err(invalid("only a rule with a table has rows", "rows"));
            }
            rows = Some(Vec::new());
        }
        refuse_circle(conn, &used).await?;
        Ok(Definition { label, best_of, set, valid_from, valid_to, condition: self.condition.clone(), value, used, rows })
    }

    /// Устройство таблицы. Ответ — поля её ключей.
    #[allow(clippy::too_many_arguments)]
    async fn check_table(
        &self,
        conn: &mut PgConnection,
        access: &Access,
        obj: &ObjectMeta,
        keys: &[String],
        measure: MeasureName,
        scope: ScopeName,
        tiers: TiersName,
        used: &mut BTreeSet<(String, String)>,
    ) -> Result<Vec<KeyField>, ApiError> {
        if measure == MeasureName::Months && scope != ScopeName::Line {
            return Err(invalid("the term is counted for each line on its own", "scope"));
        }
        if tiers == TiersName::Steps && measure != MeasureName::Quantity {
            return Err(invalid("only tiers by quantity can be split: every unit goes to its own tier", "tiers"));
        }
        key_fields(conn, access, obj, keys, used).await
    }

    /// Строки таблицы: ключи — к виду, в котором их сравнит расчёт.
    async fn check_rows(
        &self,
        conn: &mut PgConnection,
        access: &Access,
        fields: &[KeyField],
        sent: &[RowBody],
        tiers: TiersName,
        held: &HashMap<String, HashSet<String>>,
    ) -> Result<Vec<Row>, ApiError> {
        if sent.len() > MAX_ROWS {
            return Err(invalid(format!("a table can have at most {MAX_ROWS} rows"), "rows"));
        }
        let mut errors = RowErrors::default();
        let keys: Vec<&[Option<String>]> = sent.iter().map(|row| row.keys.as_slice()).collect();
        let (columns, unknown) = key_columns(conn, access, fields, &keys, held, &mut errors).await?;
        let mut rows = Vec::with_capacity(sent.len());
        let mut seen: HashMap<(Vec<String>, String), usize> = HashMap::new();
        for (index, row) in sent.iter().enumerate() {
            let from = match &row.from {
                Value::Null => Some(Decimal::ZERO),
                Value::String(text) if text.trim().is_empty() => Some(Decimal::ZERO),
                value => decimal(value).filter(|n| *n >= Decimal::ZERO),
            };
            let value = decimal(&row.value);
            match (from, value) {
                (None, _) => errors.fail(index, "\"from\" must be a number, zero or more".into()),
                (_, None) => errors.fail(index, "the value must be a number".into()),
                (Some(from), Some(value)) => {
                    if let Err(message) = self.effect.check(value) {
                        errors.fail(index, message.into());
                    }
                    if tiers == TiersName::Steps && !from.is_integer() {
                        errors.fail(index, "tiers that split the quantity start at whole numbers".into());
                    }
                    let keys: Vec<String> = columns.iter().map(|column| column[index].clone()).collect();
                    let (from, value) = (from.to_string(), value.to_string());
                    // У строки с неизвестным ключом сравнивать нечего.
                    if !unknown.contains(&index)
                        && let Some(first) = seen.insert((keys.clone(), from.clone()), index)
                    {
                        errors.fail(index, format!("it repeats row {}", first + 1));
                    }
                    rows.push(Row { keys, from, value });
                }
            }
        }
        errors.finish(rows)
    }
}

/// Поля, с которыми сравниваются колонки таблицы.
pub(crate) async fn key_fields(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    keys: &[String],
    used: &mut BTreeSet<(String, String)>,
) -> Result<Vec<KeyField>, ApiError> {
    if keys.len() > MAX_KEYS {
        return Err(invalid(format!("a table takes at most {MAX_KEYS} columns"), "keys"));
    }
    let mut fields: Vec<KeyField> = Vec::with_capacity(keys.len());
    for path in keys {
        if fields.iter().any(|known| known.path == *path) {
            return Err(invalid(format!("\"{path}\" is in the table twice"), "keys"));
        }
        let (object, field) = walk(conn, access, obj, path, used).await?;
        let allowed = matches!(
            field.field_type.as_str(),
            "id" | "text" | "picklist" | "checkbox" | "integer" | "decimal" | "date" | "autonumber" | "lookup" | "masterdetail"
        );
        if !allowed {
            return Err(invalid(format!("\"{path}\" cannot be a column of a table"), "keys"));
        }
        fields.push(KeyField { path: path.clone(), object, field });
    }
    Ok(fields)
}

/// Ошибки строк таблицы: все сразу, но не больше [`MAX_ROW_ERRORS`].
#[derive(Default)]
pub(crate) struct RowErrors(Vec<(usize, FieldError)>);

impl RowErrors {
    pub(crate) fn fail(&mut self, row: usize, message: String) {
        let error = FieldError { message: format!("row {}: {message}", row + 1), field: Some("rows".into()), authored: false, rule: None };
        self.0.push((row, error));
    }

    pub(crate) fn finish<T>(self, rows: T) -> Result<T, ApiError> {
        let mut errors = self.0;
        if errors.is_empty() {
            return Ok(rows);
        }
        errors.sort_by_key(|(row, _)| *row);
        let mut errors: Vec<FieldError> = errors.into_iter().map(|(_, error)| error).collect();
        let more = errors.len().saturating_sub(MAX_ROW_ERRORS);
        errors.truncate(MAX_ROW_ERRORS);
        if more > 0 {
            errors.push(FieldError { message: format!("and {more} more"), field: Some("rows".into()), authored: false, rule: None });
        }
        Err(ApiError::several("validation_failed", errors))
    }
}

/// Ключи строк — к виду, в котором их сравнит расчёт: по списку на колонку. Второе — строки, где есть неизвестный ключ.
pub(crate) async fn key_columns(
    conn: &mut PgConnection,
    access: &Access,
    fields: &[KeyField],
    rows: &[&[Option<String>]],
    held: &HashMap<String, HashSet<String>>,
    errors: &mut RowErrors,
) -> Result<(Vec<Vec<String>>, HashSet<usize>), ApiError> {
    let mut unknown = HashSet::new();
    let mut columns: Vec<Vec<String>> = Vec::with_capacity(fields.len());
    for (index, key) in fields.iter().enumerate() {
        let values: Vec<&str> =
            rows.iter().map(|keys| keys.get(index).and_then(Option::as_deref).unwrap_or("").trim()).collect();
        let known = key.known(conn, access, &values).await?;
        let mut column = Vec::with_capacity(rows.len());
        for (row, value) in values.iter().enumerate() {
            let message = match known.get(*value) {
                _ if value.is_empty() => {
                    column.push(String::new());
                    continue;
                }
                Some(Ok(key)) => {
                    column.push(key.clone());
                    continue;
                }
                // Уже в таблице: запись могли удалить или закрыть, а правило надо уметь сохранить.
                None if held.get(&key.path).is_some_and(|keys| keys.contains(*value)) => {
                    column.push(value.to_string());
                    continue;
                }
                Some(Err(message)) => message.clone(),
                None => format!("\"{value}\" is not a value of {}", key.path),
            };
            errors.fail(row, message);
            unknown.insert(row);
            column.push(String::new());
        }
        columns.push(column);
    }
    for (row, keys) in rows.iter().enumerate().filter(|(_, keys)| keys.len() > fields.len()) {
        errors.fail(row, format!("the table has {} key columns, the row has {}", fields.len(), keys.len()));
    }
    Ok((columns, unknown))
}

/// Ключи, которые уже стоят в таблице правила, — по колонкам.
///
/// `rules` — таблица правил, `keys` — выражение с путями колонок у правила `r`.
pub(crate) async fn held_keys(
    conn: &mut PgConnection,
    rules: &str,
    keys: &str,
    id: Option<&str>,
) -> Result<HashMap<String, HashSet<String>>, ApiError> {
    let sql = format!(
        "SELECT k.path, array_agg(DISTINCT v.key)
           FROM crm.{rules} r
          CROSS JOIN LATERAL jsonb_array_elements_text({keys}) WITH ORDINALITY AS k (path, n)
           JOIN crm.{rules}_row w ON w.rule_id = r.id
          CROSS JOIN LATERAL (SELECT (ARRAY[w.key1, w.key2, w.key3, w.key4])[k.n]) AS v (key)
          WHERE r.id::text = $1 AND v.key <> ''
          GROUP BY k.path"
    );
    let found: Vec<(String, Vec<String>)> = sqlx::query_as(AssertSqlSafe(sql))
    .bind(id)
    .fetch_all(conn)
    .await?;
    Ok(found.into_iter().map(|(path, keys)| (path, keys.into_iter().collect())).collect())
}

/// Поле, с которым сравнивается колонка таблицы.
pub(crate) struct KeyField {
    pub(crate) path: String,
    pub(crate) object: String,
    pub(crate) field: FieldMeta,
}

impl KeyField {
    /// Чему равны присланные значения: сам ключ или почему его нет. Значения, которого здесь нет вовсе,
    /// у поля не бывает.
    pub(crate) async fn known(
        &self,
        conn: &mut PgConnection,
        access: &Access,
        values: &[&str],
    ) -> Result<HashMap<String, Result<String, String>>, ApiError> {
        let wanted: HashSet<&str> = values.iter().copied().filter(|v| !v.is_empty()).collect();
        let wanted: Vec<&str> = wanted.into_iter().collect();
        let mut known = HashMap::new();
        if let Some(target) = &self.field.references {
            access.require(target, Action::Read)?;
            // Имя повторяется — которую из записей имели в виду, неизвестно.
            let sql = format!(
                "SELECT w.value, min(t.id::text), count(*) FROM unnest($1::text[]) AS w (value)
                   JOIN crm.{} t ON t.id = w.value OR lower(t.name) = lower(w.value)
                  WHERE NOT t.is_deleted AND {} GROUP BY w.value",
                quote_ident(target),
                access.condition(target, Action::Read)
            );
            let found: Vec<(String, String, i64)> =
                sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(&wanted).fetch_all(conn).await?;
            for (value, id, count) in found {
                let key = if count == 1 {
                    Ok(id)
                } else {
                    Err(format!("there are {count} records named \"{value}\": use the record id"))
                };
                known.insert(value, key);
            }
            return Ok(known);
        }
        if self.object == attributes::ATTR && self.field.field_type == "picklist" {
            let found: Vec<(String, String)> = sqlx::query_as(
                "SELECT w.value, o FROM unnest($1::text[]) AS w (value)
                   JOIN crm.attribute a ON a.code = $2 AND NOT a.is_deleted
                  CROSS JOIN LATERAL unnest(crm.text_lines(a.options)) o
                  WHERE lower(o) = lower(w.value) ORDER BY o = w.value",
            )
            .bind(&wanted)
            .bind(&self.field.name)
            .fetch_all(conn)
            .await?;
            return Ok(found.into_iter().map(|(value, stored)| (value, Ok(stored))).collect());
        }
        if self.field.field_type == "picklist" {
            let found: Vec<(String, String)> = sqlx::query_as(
                "SELECT w.value, p.value FROM unnest($1::text[]) AS w (value)
                   JOIN crm.picklist_value p ON lower(p.value) = lower(w.value)
                  WHERE p.object_rel = ('crm.' || quote_ident($2))::regclass AND p.column_name = $3",
            )
            .bind(&wanted)
            .bind(&self.object)
            .bind(&self.field.name)
            .fetch_all(conn)
            .await?;
            return Ok(found.into_iter().map(|(value, stored)| (value, Ok(stored))).collect());
        }
        for value in wanted {
            let key = match self.field.field_type.as_str() {
                "integer" | "decimal" => value.parse::<Decimal>().ok().map(|n| n.normalize().to_string()),
                "checkbox" => match value.to_lowercase().as_str() {
                    "true" | "yes" | "1" => Some("true".into()),
                    "false" | "no" | "0" => Some("false".into()),
                    _ => None,
                },
                "date" => is_date(value).then(|| value.to_string()),
                _ => Some(value.to_string()),
            };
            if let Some(key) = key {
                known.insert(value.to_string(), Ok(key));
            }
        }
        Ok(known)
    }
}

/// Проверяет условие правила или процедуры на записи `obj` и запоминает поля, которые оно называет. Негодное
/// обнаружится сейчас, а не при каждом расчёте.
pub(crate) async fn check_condition(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    condition: &Value,
    used: &mut BTreeSet<(String, String)>,
) -> Result<(), ApiError> {
    let condition = Filter::conditions_from_json(condition.clone())?;
    if condition.is_personal() {
        let message = "the price cannot depend on who calculates it: compare with a user instead of \"me\"";
        return Err(ApiError::bad_request("invalid_filter", message));
    }
    let mut source = Source::new(obj, access).deep();
    for path in condition.fields() {
        walk(conn, access, obj, path, used).await?;
        source.connect(conn, path).await?;
    }
    condition.to_sql(&source, "UTC", &mut Vec::new())?;
    condition.check_values(&source)
}

/// Идёт по пути `quote_id.account_id.region` глазами пользователя и запоминает поля по дороге. Ответ —
/// последнее поле и его объект.
pub(crate) async fn walk(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    path: &str,
    used: &mut BTreeSet<(String, String)>,
) -> Result<(String, FieldMeta), ApiError> {
    let unknown = || ApiError::bad_request("unknown_field", format!("unknown field \"{path}\"")).with_field(path);
    let names: Vec<&str> = path.split('.').collect();
    if names.len() > MAX_LINKS + 1 {
        return Err(ApiError::bad_request("unknown_field", format!("\"{path}\" goes through too many links")).with_field(path));
    }
    let mut next: Option<ObjectMeta> = None;
    for (index, name) in names.iter().enumerate() {
        let current = next.as_ref().unwrap_or(obj);
        if *name == attributes::ATTR && attributes::has(current) {
            if access.field_hidden(&current.name, attributes::FIELD) || index + 2 != names.len() {
                return Err(unknown());
            }
            used.insert((current.name.clone(), attributes::FIELD.to_string()));
            let values = attributes::values_object(conn).await?;
            let field = values.field(names[index + 1]).cloned().ok_or_else(unknown)?;
            return Ok((values.name, field));
        }
        // «Когда смотрели» у каждого своё, а цена от того, кто её считает, не зависит.
        let own = matches!(*name, "last_viewed_date" | "last_referenced_date");
        let field = current
            .field(name)
            .filter(|f| !own && !access.field_hidden(&current.name, &f.name))
            .ok_or_else(unknown)?;
        used.insert((current.name.clone(), field.name.clone()));
        if index + 1 == names.len() {
            return Ok((current.name.clone(), field.clone()));
        }
        let target = field.references.clone().ok_or_else(unknown)?;
        access.require(&target, Action::Read).map_err(|e| e.with_field(path))?;
        next = Some(load_object(conn, &target).await?);
    }
    Err(unknown())
}

pub(crate) fn split(used: &BTreeSet<(String, String)>) -> (Vec<String>, Vec<String>) {
    used.iter().map(|(object, field)| (format!("crm.{}", quote_ident(object)), field.clone())).unzip()
}

/// Правило не читает цену, которую само и меняет, — ни прямо, ни через формулу или сводное поле.
pub(crate) async fn refuse_circle(conn: &mut PgConnection, used: &BTreeSet<(String, String)>) -> Result<(), ApiError> {
    refuse_reading(conn, used, &OUTCOME, "the price that rules set").await
}

/// Правило не читает ничего из `outcome`. `what` — как это назвать в отказе.
pub(crate) async fn refuse_reading(
    conn: &mut PgConnection,
    used: &BTreeSet<(String, String)>,
    outcome: &[(&str, &str)],
    what: &str,
) -> Result<(), ApiError> {
    for (object, field) in used {
        let behind: Vec<(String, String)> = sqlx::query_as(
            "SELECT c.relname::text, b.used_column
               FROM crm.fields_behind(ARRAY[('crm.' || quote_ident($1))::regclass], ARRAY[$2]) b
               JOIN pg_class c ON c.oid = b.used_rel",
        )
        .bind(object)
        .bind(field)
        .fetch_all(&mut *conn)
        .await?;
        if behind.iter().any(|(o, f)| outcome.contains(&(o.as_str(), f.as_str()))) {
            return Err(ApiError::bad_request(
                "circular_rule",
                format!("\"{field}\" depends on {what}, so a rule cannot use it"),
            )
            .with_field(field));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

/// Вправе ли пользователь вести правила цены.
pub(crate) async fn require_manager(conn: &mut PgConnection, user: &CurrentUser) -> Result<(), ApiError> {
    let allowed: bool = sqlx::query_scalar("SELECT crm.manages_pricing($1)").bind(&user.id).fetch_one(conn).await?;
    if allowed { Ok(()) } else { Err(ApiError::forbidden("your roles do not allow you to manage price rules")) }
}

/// Правки правил идут по очереди: порядок у них общий. Расчёты цен ([`lock_shared`]) они пережидают. С правкой
/// формул — тоже по очереди ([`circular`] видит все правила), но сама правка формулы этой блокировки не берёт:
/// она пересобирает представления, которые расчёт прочёл раньше, чем занял правила, и вышел бы круг.
pub(crate) async fn lock(conn: &mut PgConnection) -> Result<(), ApiError> {
    formula::lock(conn).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('crm.price_rule'))").execute(conn).await?;
    Ok(())
}

/// Правила не меняются, пока по ним считают; друг другу расчёты не мешают.
async fn lock_shared(conn: &mut PgConnection) -> Result<(), ApiError> {
    sqlx::query("SELECT pg_advisory_xact_lock_shared(hashtext('crm.price_rule'))").execute(conn).await?;
    Ok(())
}

/// Правило или процедура, которые после правки формулы читают то, что сами и ставят: цену, а правило состава — и свои ошибки.
pub async fn circular(conn: &mut PgConnection) -> Result<Option<String>, ApiError> {
    let set = OUTCOME.into_iter().map(|(object, field)| (object, field, true));
    let set = set.chain(config_rules::OUTCOME.into_iter().map(|(object, field)| (object, field, false)));
    let (mut objects, mut fields, mut every) = (Vec::new(), Vec::new(), Vec::new());
    for (object, field, everyones) in set {
        objects.push(object);
        fields.push(field);
        every.push(everyones);
    }
    Ok(sqlx::query_scalar(
        "SELECT r.name FROM (
                SELECT format('price rule \"%s\"', p.label) AS name, array_agg(f.used_rel) AS rels, array_agg(f.used_column) AS columns, false AS configures
                  FROM crm.price_rule p JOIN crm.price_rule_field f ON f.rule_id = p.id GROUP BY p.id
                UNION ALL
                SELECT format('price procedure \"%s\"', p.label), array_agg(f.used_rel), array_agg(f.used_column), false
                  FROM crm.price_procedure p JOIN crm.price_procedure_field f ON f.procedure_id = p.id GROUP BY p.id
                UNION ALL
                SELECT format('configuration rule \"%s\"', p.label), array_agg(f.used_rel), array_agg(f.used_column), true
                  FROM crm.config_rule p JOIN crm.config_rule_field f ON f.rule_id = p.id GROUP BY p.id) r
          WHERE EXISTS (SELECT 1 FROM crm.fields_behind(r.rels, r.columns) b JOIN pg_class c ON c.oid = b.used_rel
                          JOIN unnest($1::text[], $2::text[], $3::bool[]) AS o (object, field, every)
                            ON o.object = c.relname AND o.field = b.used_column AND (o.every OR r.configures))
          ORDER BY r.name DESC LIMIT 1",
    )
    .bind(objects)
    .bind(fields)
    .bind(every)
    .fetch_optional(conn)
    .await?)
}

fn not_found(id: &str) -> ApiError {
    ApiError::not_found(format!("price rule \"{id}\" not found"))
}

const RULE_JSON: &str = "jsonb_build_object(
    'id', r.id, 'label', r.label, 'position', r.position, 'active', r.is_active,
    'valid_from', r.valid_from, 'valid_to', r.valid_to, 'condition', r.condition, 'counts', r.counts, 'effect', r.effect, 'base', r.base,
    'value', r.value, 'best_of', r.best_of, 'set', r.rule_set, 'last', r.is_last, 'last_modified_date', r.last_modified_date,
    'last_modified_by', (SELECT u.name FROM crm.app_user u WHERE u.id = r.last_modified_by_id),
    'row_count', (SELECT count(*) FROM crm.price_rule_row w WHERE w.rule_id = r.id))";

/// Есть ли среди полей `[[объект, поле], …]` скрытое от пользователя.
pub(crate) fn names_hidden(access: &Access, used: &Value) -> bool {
    used.as_array().into_iter().flatten().any(|pair| {
        let (object, field) = (pair[0].as_str().unwrap_or_default(), pair[1].as_str().unwrap_or_default());
        access.field_hidden(object, field) || !access.can(object, Action::Read)
    })
}

/// Правила по порядку; `id` — одно из них. У правила, которое называет скрытое от пользователя поле, нет
/// условия и значения (`"locked": true`): по ним поле и его значения были бы видны.
async fn read(conn: &mut PgConnection, access: &Access, id: Option<&str>) -> Result<Vec<Value>, ApiError> {
    let sql = format!(
        "SELECT {RULE_JSON}, coalesce((SELECT jsonb_agg(jsonb_build_array(c.relname, f.used_column))
                                         FROM crm.price_rule_field f JOIN pg_class c ON c.oid = f.used_rel
                                        WHERE f.rule_id = r.id), '[]')
           FROM crm.price_rule r WHERE $1::text IS NULL OR r.id::text = $1 ORDER BY r.position, lower(r.label)"
    );
    let rows: Vec<(Value, Value)> = sqlx::query_as(AssertSqlSafe(sql)).bind(id).fetch_all(conn).await?;
    Ok(rows
        .into_iter()
        .map(|(mut rule, used)| {
            let hidden = names_hidden(access, &used);
            rule["locked"] = json!(hidden);
            if hidden {
                rule["condition"] = Value::Null;
                rule["counts"] = Value::Null;
                rule["value"] = Value::Null;
            }
            rule
        })
        .collect())
}

/// Правило, которое пользователь видит целиком.
async fn read_open(conn: &mut PgConnection, access: &Access, id: &str) -> Result<Value, ApiError> {
    let rule = read(conn, access, Some(id)).await?.pop().ok_or_else(|| not_found(id))?;
    if rule["locked"] == json!(true) {
        return Err(ApiError::forbidden("this rule uses fields that are hidden from you: ask your administrator"));
    }
    Ok(rule)
}

/// `GET /api/price-rules`.
pub async fn list(State(state): State<AppState>, user: CurrentUser) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_manager(&mut tx, &user).await?;
    let access = Access::load(&mut tx, &user).await?;
    Ok(Json(json!({ "rules": read(&mut tx, &access, None).await? })))
}

/// Строки таблицы с именами записей, на которые ссылаются ключи `keys`. `by_id` — записи, которых по имени не найти: имя
/// носит ещё одна или запись в корзине.
pub(crate) async fn with_names(
    conn: &mut PgConnection,
    access: &Access,
    obj: &ObjectMeta,
    keys: &[String],
    rows: Value,
) -> Result<Value, ApiError> {
    let mut names: BTreeMap<String, String> = BTreeMap::new();
    let mut by_id: BTreeSet<String> = BTreeSet::new();
    for (index, path) in keys.iter().enumerate() {
        let (_, field) = walk(conn, access, obj, path, &mut BTreeSet::new()).await?;
        let Some(target) = field.references else { continue };
        let ids: BTreeSet<&str> = rows
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| row["keys"][index].as_str())
            .filter(|id| is_record_id(id))
            .collect();
        let table = quote_ident(&target);
        let sql = format!(
            "SELECT x.id, x.name, x.is_deleted OR x.namesakes > 1
               FROM (SELECT t.id::text, t.name, t.is_deleted,
                            count(*) FILTER (WHERE NOT t.is_deleted) OVER (PARTITION BY lower(t.name)) AS namesakes
                       FROM crm.{table} t
                      WHERE lower(t.name) IN (SELECT lower(o.name) FROM crm.{table} o WHERE o.id = ANY ($1)) AND {}) x
              WHERE x.id = ANY ($1)",
            access.condition(&target, Action::Read)
        );
        let found: Vec<(String, String, bool)> = sqlx::query_as(AssertSqlSafe(sql))
            .persistent(false)
            .bind(ids.into_iter().collect::<Vec<_>>())
            .fetch_all(&mut *conn)
            .await?;
        for (id, name, ambiguous) in found {
            if ambiguous {
                by_id.insert(id.clone());
            }
            names.insert(id, name);
        }
    }
    Ok(json!({ "rows": rows, "names": names, "by_id": by_id }))
}

/// `GET /api/price-rules/{id}/rows` — строки таблицы ([`with_names`]).
pub async fn rows(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_manager(&mut tx, &user).await?;
    let access = Access::load(&mut tx, &user).await?;
    let rule = read_open(&mut tx, &access, &id).await?;
    let keys: Vec<String> = serde_json::from_value(rule["value"]["keys"].clone()).unwrap_or_default();
    let columns: Vec<String> = (1..=keys.len().min(MAX_KEYS)).map(|n| format!("w.key{n}")).collect();
    let sql = format!(
        "SELECT coalesce(jsonb_agg(jsonb_build_object('keys', jsonb_build_array({}), 'from', w.quantity_from::text,
                                                      'value', w.value::text)
                                   ORDER BY w.key1, w.key2, w.key3, w.key4, w.quantity_from), '[]')
           FROM crm.price_rule_row w WHERE w.rule_id::text = $1",
        columns.join(", ")
    );
    let rows: Value = sqlx::query_scalar(AssertSqlSafe(sql)).bind(&id).fetch_one(&mut *tx).await?;
    let obj = load_object(&mut tx, LINE_OBJECT).await?;
    Ok(Json(with_names(&mut tx, &access, &obj, &keys, rows).await?))
}

/// Записывает правило; `id` нет — новое, в конец списка. Ответ — его Id. Перед ним — [`lock`].
async fn save(
    conn: &mut PgConnection,
    user: &CurrentUser,
    access: &Access,
    id: Option<&str>,
    body: &RuleBody,
) -> Result<String, ApiError> {
    if let Some(id) = id {
        let old = read_open(conn, access, id).await?;
        let new = match &body.value {
            ValueBody::Table { keys, .. } => json!(keys),
            _ => Value::Null,
        };
        // Без самих строк их ключи означали бы уже другие поля.
        if !new.is_null() && body.rows.is_none() && old["row_count"] != json!(0) && old["value"]["keys"] != new {
            return Err(invalid("the columns of the table have changed: send its rows too", "rows"));
        }
    }
    let rule = body.check(conn, access, id).await?;
    if id.is_some() && rule.rows.is_none() {
        // Прежние строки должны подходить и к новому действию.
        let worst: Option<String> = sqlx::query_scalar(
            "SELECT max(value)::text FROM crm.price_rule_row WHERE rule_id::text = $1",
        )
        .bind(id)
        .fetch_one(&mut *conn)
        .await?;
        let whole: bool = sqlx::query_scalar(
            "SELECT NOT EXISTS (SELECT 1 FROM crm.price_rule_row WHERE rule_id::text = $1 AND quantity_from <> trunc(quantity_from))",
        )
        .bind(id)
        .fetch_one(&mut *conn)
        .await?;
        if let Some(value) = worst.and_then(|v| v.parse().ok()) {
            body.effect.check(value).map_err(|message| invalid(format!("the rows of the table: {message}"), "rows"))?;
        }
        if !whole && matches!(body.value, ValueBody::Table { tiers: TiersName::Steps, .. }) {
            return Err(invalid("tiers that split the quantity start at whole numbers", "rows"));
        }
    }
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM crm.price_rule").fetch_one(&mut *conn).await?;
    if id.is_none() && count >= MAX_RULES {
        return Err(ApiError::bad_request("too_many_rules", format!("there can be at most {MAX_RULES} price rules")));
    }
    let sql = match id {
        None => {
            "INSERT INTO crm.price_rule (label, is_active, valid_from, valid_to, condition, effect, base, value, best_of,
                                         is_last, last_modified_by_id, rule_set, counts, position)
             VALUES ($1, $2, $3::date, $4::date, $5, $6, $7, $8, $9, $10, $11, $13, $14,
                     (SELECT coalesce(max(position), 0) + 1 FROM crm.price_rule))
             RETURNING id::text, $12::text"
        }
        Some(_) => {
            "UPDATE crm.price_rule
                SET label = $1, is_active = $2, valid_from = $3::date, valid_to = $4::date, condition = $5, effect = $6,
                    base = $7, value = $8, best_of = $9, is_last = $10, last_modified_by_id = $11, rule_set = $13, counts = $14,
                    last_modified_date = now()
              WHERE id::text = $12 RETURNING id::text, $12::text"
        }
    };
    let (id, _): (String, Option<String>) = sqlx::query_as(sql)
        .bind(&rule.label)
        .bind(body.active)
        .bind(&rule.valid_from)
        .bind(&rule.valid_to)
        .bind(&rule.condition)
        .bind(json!(body.effect).as_str())
        .bind(json!(body.base).as_str())
        .bind(&rule.value)
        .bind(&rule.best_of)
        .bind(body.last)
        .bind(&user.id)
        .bind(id)
        .bind(&rule.set)
        .bind(json!(body.counts))
        .fetch_one(&mut *conn)
        .await
        .map_err(|e| {
            if e.as_database_error().and_then(|e| e.constraint()) == Some("price_rule_label_key") {
                let text = format!("a price rule named \"{}\" already exists", rule.label);
                return ApiError::conflict("duplicate_value", text).with_field("label");
            }
            e.into()
        })?;
    let (rels, columns) = split(&rule.used);
    sqlx::query("DELETE FROM crm.price_rule_field WHERE rule_id = $1::uuid").bind(&id).execute(&mut *conn).await?;
    sqlx::query(
        "INSERT INTO crm.price_rule_field (rule_id, used_rel, used_column)
         SELECT $1::uuid, u.rel::regclass, u.col FROM unnest($2::text[], $3::text[]) AS u (rel, col)",
    )
    .bind(&id)
    .bind(rels)
    .bind(columns)
    .execute(&mut *conn)
    .await?;
    if let Some(rows) = &rule.rows {
        sqlx::query("DELETE FROM crm.price_rule_row WHERE rule_id = $1::uuid").bind(&id).execute(&mut *conn).await?;
        sqlx::query(
            "INSERT INTO crm.price_rule_row (rule_id, key1, key2, key3, key4, quantity_from, value)
             SELECT $1::uuid, coalesce(x -> 'keys' ->> 0, ''), coalesce(x -> 'keys' ->> 1, ''),
                    coalesce(x -> 'keys' ->> 2, ''), coalesce(x -> 'keys' ->> 3, ''),
                    (x ->> 'from')::numeric, (x ->> 'value')::numeric
               FROM jsonb_array_elements($2::jsonb) AS x",
        )
        .bind(&id)
        .bind(json!(rows))
        .execute(&mut *conn)
        .await?;
    }
    Ok(id)
}

/// `POST /api/price-rules`.
pub async fn create(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<RuleBody>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_manager(&mut tx, &user).await?;
    let access = Access::load(&mut tx, &user).await?;
    lock(&mut tx).await?;
    let id = save(&mut tx, &user, &access, None, &body).await?;
    let rule = read_open(&mut tx, &access, &id).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(rule)))
}

/// `PUT /api/price-rules/{id}` — заменяет правило целиком; строки таблицы — если они присланы.
pub async fn replace(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
    ApiJson(body): ApiJson<RuleBody>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_manager(&mut tx, &user).await?;
    let access = Access::load(&mut tx, &user).await?;
    lock(&mut tx).await?;
    save(&mut tx, &user, &access, Some(&id), &body).await?;
    let rule = read_open(&mut tx, &access, &id).await?;
    tx.commit().await?;
    Ok(Json(rule))
}

/// `DELETE /api/price-rules/{id}`. Цены квот не меняются до следующей их правки.
pub async fn delete(
    State(state): State<AppState>,
    user: CurrentUser,
    Path(id): Path<String>,
) -> Result<StatusCode, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_manager(&mut tx, &user).await?;
    let access = Access::load(&mut tx, &user).await?;
    lock(&mut tx).await?;
    read_open(&mut tx, &access, &id).await?;
    sqlx::query("DELETE FROM crm.price_rule WHERE id::text = $1").bind(&id).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OrderBody {
    pub(crate) ids: Vec<String>,
}

impl OrderBody {
    /// Те ли это записи, что есть сейчас, — все и по одному разу.
    pub(crate) fn lists(&self, known: &[String]) -> bool {
        self.ids.len() == known.len() && self.ids.iter().collect::<HashSet<_>>() == known.iter().collect::<HashSet<_>>()
    }
}

/// `PUT /api/price-rules/order` — порядок применения: Id всех правил.
pub async fn reorder(
    State(state): State<AppState>,
    user: CurrentUser,
    ApiJson(body): ApiJson<OrderBody>,
) -> Result<Json<Value>, ApiError> {
    let mut tx = begin_as(&state.db, &user.id).await?;
    require_manager(&mut tx, &user).await?;
    let access = Access::load(&mut tx, &user).await?;
    lock(&mut tx).await?;
    let known: Vec<String> = sqlx::query_scalar("SELECT id::text FROM crm.price_rule").fetch_all(&mut *tx).await?;
    if !body.lists(&known) {
        return Err(ApiError::conflict("rules_changed", "the list of price rules has changed: reload it and try again"));
    }
    sqlx::query(
        "UPDATE crm.price_rule r SET position = x.n FROM unnest($1::text[]) WITH ORDINALITY AS x (id, n) WHERE r.id::text = x.id",
    )
    .bind(&body.ids)
    .execute(&mut *tx)
    .await?;
    let rules = read(&mut tx, &access, None).await?;
    tx.commit().await?;
    Ok(Json(json!({ "rules": rules })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrialBody {
    /// Правило, которое правят; нет — новое.
    #[serde(default)]
    id: Option<String>,
    rule: RuleBody,
    quotes: Vec<String>,
}

/// `POST /api/price-rules/try` — чем стали бы цены квот, если включить правило; ничего не сохраняет.
///
/// «Было» — по правилам, действующим сейчас, а не то, что записано в квоте: разница — от одного этого правила.
/// Прайсовые цены — те, что в строках.
pub async fn try_out(
    State(state): State<AppState>,
    user: CurrentUser,
    ClientTimeZone(zone): ClientTimeZone,
    ApiJson(mut body): ApiJson<TrialBody>,
) -> Result<Json<Value>, ApiError> {
    let mut trial = Trial::start(&state, &user, &zone, body.quotes).await?;
    // Правило примеряют и до его срока, и выключенным.
    body.rule.active = true;
    (body.rule.valid_from, body.rule.valid_to) = (None, None);
    save(&mut trial.tx, &user, &trial.access, body.id.as_deref(), &body.rule).await?;
    trial.finish().await
}

/// Примерка: цены квот до правки и после неё. Правка между [`Trial::start`] и [`Trial::finish`] записывается и пропадает
/// вместе с транзакцией; сохранять квоты примерка не мешает, поэтому блокировки правил не берёт.
pub(crate) struct Trial<'a> {
    pub tx: sqlx::Transaction<'static, sqlx::Postgres>,
    pub access: Access,
    user: &'a CurrentUser,
    zone: &'a str,
    quotes: Vec<String>,
    before: Vec<quotes::Quoted>,
}

impl<'a> Trial<'a> {
    pub async fn start(
        state: &AppState,
        user: &'a CurrentUser,
        zone: &'a str,
        mut quotes: Vec<String>,
    ) -> Result<Self, ApiError> {
        if quotes.is_empty() || quotes.len() > MAX_QUOTES {
            return Err(invalid(format!("choose 1 to {MAX_QUOTES} quotes"), "quotes"));
        }
        let mut tx = begin_as(&state.db, &user.id).await?;
        require_manager(&mut tx, user).await?;
        let access = Access::load(&mut tx, user).await?;
        access.require(LINE_OBJECT, Action::Read)?;
        let closed = ["list_price", "unit_price", "total_price", "discount_percent", "discount_amount"];
        if closed.iter().any(|field| access.field_hidden(LINE_OBJECT, field)) || access.field_hidden(QUOTE_OBJECT, "total") {
            return Err(ApiError::forbidden("the prices of quotes are hidden from you"));
        }
        let quote = load_object(&mut tx, QUOTE_OBJECT).await?;
        quotes.sort();
        quotes.dedup();
        for id in &quotes {
            require_record(&mut tx, &access, &quote, id, Action::Read, false).await?;
        }
        let before = quotes::quoted(&mut tx, &mut Run::new(user).in_time_zone(zone), &quotes).await?;
        Ok(Trial { tx, access, user, zone, quotes, before })
    }

    /// Ответ примерки.
    pub async fn finish(self) -> Result<Json<Value>, ApiError> {
        let Trial { mut tx, access, user, zone, quotes, before } = self;
        let after = quotes::quoted(&mut tx, &mut Run::new(user).in_time_zone(zone), &quotes).await?;

        // Чего пользователь не видит в самих записях, не показывает и примерка.
        let open = |object: &str, field: &str, value: &str| {
            if access.field_hidden(object, field) { "NULL".to_string() } else { value.to_string() }
        };
        let products = if access.can("product", Action::Read) && !access.field_hidden(LINE_OBJECT, "product_id") {
            access.condition("product", Action::Read)
        } else {
            "false".to_string()
        };
        let sql = format!(
            "SELECT l.id::text, jsonb_build_object('id', l.id, 'name', l.name, 'product', t.name, 'quantity', {}, 'term', {},
                                               'start_date', {}, 'end_date', {},
                                                   'list_price', l.list_price::text)
               FROM crm.quote_line l LEFT JOIN crm.product t ON t.id = l.product_id AND {products}
              WHERE l.quote_id = ANY ($1) AND NOT l.is_deleted",
            open(LINE_OBJECT, "quantity", "l.quantity::text"),
            open(LINE_OBJECT, "term", "l.term"),
            open(LINE_OBJECT, "start_date", "l.start_date"),
            open(LINE_OBJECT, "end_date", "l.end_date"),
        );
        let facts: Vec<(String, Value)> =
            sqlx::query_as(AssertSqlSafe(sql)).persistent(false).bind(&quotes).fetch_all(&mut *tx).await?;
        let facts: HashMap<String, Value> = facts.into_iter().collect();
        let sql = format!(
            "SELECT id::text, jsonb_build_object('id', id, 'name', name, 'status', {}, 'currency', {})
               FROM crm.quote WHERE id = ANY ($1) ORDER BY name, id",
            open(QUOTE_OBJECT, "status", "status"),
            open(QUOTE_OBJECT, "currency", "currency"),
        );
        let headers: Vec<(String, Value)> = sqlx::query_as(AssertSqlSafe(sql))
            .persistent(false)
        .bind(&quotes)
        .fetch_all(&mut *tx)
        .await?;
        tx.rollback().await?;

        let show = |price: &Result<Option<quotes::LinePrice>, ApiError>| match price {
            Ok(Some(price)) => {
                let steps = if quotes::shown_steps(&access, &price.steps) { price.steps.clone() } else { json!([]) };
                json!({ "unit_price": price.columns["unit_price"], "total_price": price.columns["total_price"], "steps": steps })
            }
            Ok(None) => Value::Null,
            Err(error) => json!({ "error": error.message }),
        };
        let total = |lines: &[quotes::Quoted], quote: &str| {
            let own = lines.iter().filter(|line| line.quote_id == quote);
            let sum = own.map(|line| match &line.price {
                Ok(Some(price)) => price.columns["total_price"].as_str()?.parse::<Decimal>().ok(),
                Ok(None) => Some(Decimal::ZERO),
                Err(_) => None,
            });
            sum.sum::<Option<Decimal>>().map(|sum| sum.to_string())
        };
        let answer: Vec<Value> = headers
            .into_iter()
            .map(|(id, mut header)| {
                header["before"] = json!(total(&before, &id));
                header["after"] = json!(total(&after, &id));
                let lines = before.iter().zip(&after).filter(|(line, _)| line.quote_id == id).map(|(was, now)| {
                    let mut line = facts.get(&was.line_id).cloned().unwrap_or_default();
                    line["before"] = show(&was.price);
                    line["after"] = show(&now.price);
                    line
                });
                header["lines"] = lines.collect();
                header
            })
            .collect();
        Ok(Json(json!({ "quotes": answer })))
    }
}
