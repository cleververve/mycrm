//! Фильтр списка записей: условия из запроса -> `WHERE`.
//!
//! Параметр `filter` — JSON:
//! `{"logic": "and"|"or", "conditions": [{"field", "op", "value"}]}`.
//!
//! В условиях правил проверки и видимости на форме вместо `logic` бывает `expression` —
//! выражение по номерам условий, `1 AND (2 OR 3)`: [`crate::condition_logic`]. Фильтр
//! списка его не принимает.
//!
//! Имена полей берутся из реестра, значения уходят в базу только параметрами.
//! `field` — поле объекта либо, через точку, поле записи, на которую он
//! ссылается: `account_id.industry`, см. [`crate::source`].
//!
//! Набор операций зависит от типа поля:
//!
//! - текст: `contains`, `not_contains`, `eq`, `ne`, `starts_with`, `ends_with` (без учёта регистра);
//! - число, дата, дата со временем: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`;
//! - флажок: `eq`;
//! - пиклист: `eq`, `ne`, `in`, `not_in`;
//! - мультипиклист: `in` (есть хотя бы одно из значений), `not_in` (нет ни одного);
//! - ссылка и Id: `eq`, `ne`, `in`, `not_in` (до [`MAX_IDS`] значений);
//! - ссылка на пользователя: ещё и `me` — тот, кто смотрит список (без `value`);
//! - все, кроме флажка: `empty`, `not_empty` (без `value`).
//!
//! Отрицания (`ne`, `not_contains`, `not_in`) подходят и записям с пустым полем.
//! Дата со временем сравнивается по дню в часовом поясе клиента.
//!
//! Значением даты бывает не только день, но и период, который отсчитывается от
//! сегодняшнего дня при каждом запросе:
//!
//! - `today`, `yesterday`, `tomorrow`;
//! - `this_`, `last_` и `next_` с `week`, `month`, `quarter`, `year`; неделя начинается с понедельника;
//! - `last_n_days:30`, `next_n_days:30` — столько дней вместе с сегодняшним.
//!
//! `eq` — день попадает в период, `ne` — не попадает, `lt` и `gt` — раньше его
//! начала и позже конца, `lte` и `gte` включают и сам период.

use serde::{Deserialize, Deserializer};
use serde_json::Value;

use crate::condition_logic::Tree;
use crate::error::ApiError;
use crate::meta::FieldMeta;
use crate::source::Source;

#[derive(Deserialize, Clone, Copy, Default)]
#[serde(rename_all = "snake_case")]
enum Logic {
    #[default]
    And,
    Or,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Condition {
    field: String,
    op: String,
    #[serde(default)]
    value: Value,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Filter {
    #[serde(default, deserialize_with = "present")]
    logic: Option<Logic>,
    conditions: Vec<Condition>,
    #[serde(default, deserialize_with = "present")]
    expression: Option<String>,
    /// Разобранное `expression`.
    #[serde(skip)]
    tree: Option<Tree>,
}

/// Ключ есть — значит, со значением: `null` — ошибка, а не отсутствие ключа. Условия
/// хранятся такими, какими пришли, и `null` остался бы в базе.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(value: D) -> Result<Option<T>, D::Error> {
    T::deserialize(value).map(Some)
}

fn invalid_filter(message: impl std::fmt::Display) -> ApiError {
    ApiError::bad_request("invalid_filter", format!("invalid filter: {message}"))
}

impl Filter {
    pub fn parse(json: &str) -> Result<Self, ApiError> {
        serde_json::from_str::<Self>(json).map_err(invalid_filter)?.without_expression()
    }

    pub fn from_json(value: Value) -> Result<Self, ApiError> {
        serde_json::from_value::<Self>(value).map_err(invalid_filter)?.without_expression()
    }

    /// Одно условие: у поля-списка это значение; `None` — никакого.
    pub fn is(field: &str, value: Option<String>) -> Self {
        let op = if value.is_some() { "eq" } else { "empty" }.to_string();
        let condition = Condition { field: field.to_string(), op, value: value.map_or(Value::Null, Value::String) };
        Filter { conditions: vec![condition], ..Filter::default() }
    }

    fn without_expression(self) -> Result<Self, ApiError> {
        match self.expression {
            Some(_) => Err(invalid_filter("\"expression\" is only for validation rules and form visibility")),
            None => Ok(self),
        }
    }

    /// Условия правила проверки или видимости: у них бывает и `expression`.
    pub fn conditions_from_json(value: Value) -> Result<Self, ApiError> {
        let mut filter: Self = serde_json::from_value(value).map_err(invalid_filter)?;
        if let Some(expression) = &filter.expression {
            if filter.logic.is_some() {
                return Err(invalid_filter("use either \"logic\" or \"expression\", not both"));
            }
            let tree = Tree::parse(expression, filter.conditions.len())
                .map_err(|e| ApiError::bad_request("invalid_filter", format!("condition logic: {e}")))?;
            filter.tree = Some(tree);
        }
        Ok(filter)
    }

    /// Условий нет: такой фильтр подходит любой записи.
    pub fn is_empty(&self) -> bool {
        self.conditions.is_empty()
    }

    /// Период, в который попадает поле у всех подошедших записей («этот квартал»); `None` — такого условия нет.
    pub(crate) fn period_of(&self, field: &str) -> Option<&str> {
        let all = self.tree.is_none() && (self.conditions.len() < 2 || matches!(self.logic(), Logic::And));
        let condition = self.conditions.iter().find(|c| all && c.field == field && c.op == "eq")?;
        condition.value.as_str().filter(|value| value.starts_with(|c: char| c.is_alphabetic()))
    }

    /// Проверяет значения, которые база приводит к типу поля только при выполнении
    /// запроса: числа и даты. Фильтр списка узнаёт о негодном значении от базы, а
    /// правило проверки — при сохранении, иначе оно ломало бы каждую запись объекта.
    pub fn check_values(&self, source: &Source) -> Result<(), ApiError> {
        for condition in &self.conditions {
            let Some((_, field)) = source.column(&condition.field) else { continue };
            if matches!(condition.op.as_str(), "empty" | "not_empty" | "changed" | "unchanged") {
                continue;
            }
            match field.field_type.as_str() {
                "integer" | "decimal" => {
                    let text = condition.text(&condition.value)?;
                    if !is_number(&text) {
                        return Err(condition.invalid(format!("\"{text}\" is not a number")));
                    }
                }
                "date" | "datetime" => {
                    let text = condition.text(&condition.value)?;
                    // Период проверит `to_sql`: он начинается с буквы.
                    if !text.starts_with(|c: char| c.is_alphabetic()) && !is_date(&text) {
                        return Err(condition.invalid(format!("\"{text}\" is not a date: use YYYY-MM-DD")));
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// Поля, по которым отбирают условия.
    pub fn fields(&self) -> impl Iterator<Item = &str> {
        self.conditions.iter().map(|c| c.field.as_str())
    }

    /// Зависит ли отбор от того, кто смотрит: операция «это я».
    pub fn is_personal(&self) -> bool {
        self.conditions.iter().any(|c| c.op == "me")
    }

    /// Проверяют ли такое правило в этот момент. Удаление и возврат из корзины правило должно
    /// назвать само: остальные написаны о сохранении.
    pub fn applies_to(&self, moment: Moment) -> bool {
        match moment.operator() {
            Some(op) => self.asks(&[op]),
            // «Удаляется И …» при сохранении не выполнится: незачем и узнавать остальное.
            None => self.expression.is_some() || matches!(self.logic, Some(Logic::Or)) || !self.asks(&["deleted", "restored"]),
        }
    }

    /// Спрашивает ли правило о записи одно из `ops`: `needs_approval`, `invoiced`, `pack_used`.
    pub fn asks(&self, ops: &[&str]) -> bool {
        self.conditions.iter().any(|c| c.field == RECORD && ops.contains(&c.op.as_str()))
    }

    /// Выражение для `WHERE` над `source`, к которому уже подключены поля условий. Значения добавляются в `binds`: параметр `$n` — это `binds[n - 1]`.
    pub fn to_sql(
        &self,
        source: &Source,
        time_zone: &str,
        binds: &mut Vec<String>,
    ) -> Result<String, ApiError> {
        self.to_sql_in(source, time_zone, binds, None)
    }

    /// То же для правила проверки: ещё и условия о прежних значениях и новизне
    /// записи, см. [`Saving`].
    pub fn to_rule_sql(
        &self,
        source: &Source,
        time_zone: &str,
        binds: &mut Vec<String>,
        saving: &Saving,
    ) -> Result<String, ApiError> {
        self.to_sql_in(source, time_zone, binds, Some(saving))
    }

    fn to_sql_in(
        &self,
        source: &Source,
        time_zone: &str,
        binds: &mut Vec<String>,
        saving: Option<&Saving>,
    ) -> Result<String, ApiError> {
        if self.conditions.is_empty() {
            return Ok("true".to_string());
        }
        let mut parts = Vec::with_capacity(self.conditions.len());
        for condition in &self.conditions {
            if let Some(sql) = saving.map(|s| condition.saving_sql(source, s)).transpose()?.flatten() {
                parts.push(format!("({sql})"));
                continue;
            }
            let (column, field) = source.column(&condition.field).ok_or_else(|| {
                ApiError::bad_request(
                    "unknown_field",
                    format!("unknown filter field \"{}\"", condition.field),
                )
                .with_field(&condition.field)
            })?;
            parts.push(format!("({})", condition.to_sql(&column, field, time_zone, binds)?));
        }
        Ok(match &self.tree {
            Some(tree) => tree.to_sql(&parts),
            None => format!("({})", parts.join(self.glue())),
        })
    }

    /// Отбирает ли фильтр записи с одной ссылкой (связанный список: `account_id eq …`) среди
    /// обязательных условий: `is_reference` — поле объекта, хранящее Id другой записи.
    pub fn by_reference(&self, is_reference: impl Fn(&str) -> bool) -> bool {
        matches!(self.logic(), Logic::And)
            && self.conditions.iter().any(|c| c.op == "eq" && is_reference(&c.field))
    }

    fn logic(&self) -> Logic {
        self.logic.unwrap_or_default()
    }

    /// Чем соединены условия в SQL: ` AND ` или ` OR ` (у фильтра без `expression`).
    pub fn glue(&self) -> &'static str {
        match self.logic() {
            Logic::And => " AND ",
            Logic::Or => " OR ",
        }
    }
}

/// Сохраняемая запись в правиле проверки: где её прежние значения и как узнать
/// новую. Условия правил, которых нет в фильтре списка:
///
/// - `{"field": "<поле>", "op": "changed"}` — правка меняет значение своего поля
///   объекта; у новой записи — никогда; `unchanged` — обратное;
/// - `{"field": "$record", "op": "new"}` — запись создаётся; `existing` — правится;
///   `deleted` — удаляется; `restored` — возвращается из корзины. Прежних значений у двух
///   последних нет: ни одно поле не изменилось;
/// - `{"field": "$record", "op": "needs_approval"}` — запись ждёт согласования
///   ([`crate::approvals::needing`]);
/// - `invoiced` и `pack_used` — по заказу выставлен счёт; из его предоплаченного пакета уже брали.
pub struct Saving {
    /// Псевдоним строки с прежними значениями: `o.stage`.
    pub old: String,
    /// Выражение: истинно, когда запись создаётся.
    pub is_new: String,
    /// Строка запроса с тем, что о записи узнали заранее: `{"needs_approval": true, …}`.
    pub facts: String,
    pub moment: Moment,
}

/// Что происходит с записью, когда её проверяют правила.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Moment {
    Save,
    Delete,
    /// Возврат из корзины.
    Restore,
}

impl Moment {
    /// Условие, без которого правило в этот момент не проверяют; у сохранения такого нет.
    fn operator(self) -> Option<&'static str> {
        match self {
            Moment::Save => None,
            Moment::Delete => Some("deleted"),
            Moment::Restore => Some("restored"),
        }
    }
}

/// Имя записи в условиях правил: `{"field": "$record", "op": "new"}`.
pub const RECORD: &str = "$record";

/// Число так, как его поймёт `numeric`: `-12`, `3.5`, `.5`.
fn is_number(text: &str) -> bool {
    let digits = text.strip_prefix(['+', '-']).unwrap_or(text);
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    !(whole.is_empty() && fraction.is_empty())
        && whole.bytes().all(|b| b.is_ascii_digit())
        && fraction.bytes().all(|b| b.is_ascii_digit())
}

/// Существующий день `YYYY-MM-DD`.
pub(crate) fn is_date(text: &str) -> bool {
    let parts: Vec<&str> = text.split('-').collect();
    let [y, m, d] = parts[..] else { return false };
    let number = |part: &str, len: usize| {
        (part.len() == len && part.bytes().all(|b| b.is_ascii_digit())).then(|| part.parse::<u32>().ok()).flatten()
    };
    let (Some(y), Some(m), Some(d)) = (number(y, 4), number(m, 2), number(d, 2)) else { return false };
    let leap = y.is_multiple_of(4) && (!y.is_multiple_of(100) || y.is_multiple_of(400));
    let days = match m {
        2 if leap => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return false,
    };
    y >= 1 && (1..=days).contains(&d)
}

/// Столько записей и в одной пачке: связанные читают сразу для всей.
const MAX_IDS: usize = 200;

/// Больше дней в `last_n_days` и `next_n_days` не бывает.
const MAX_PERIOD_DAYS: u32 = 9999;

/// Границы периода — выражения SQL: первый день и день после последнего.
/// `today` — выражение с сегодняшней датой. `None` — такого периода нет.
pub fn period_bounds(period: &str, today: &str) -> Option<(String, String)> {
    let days = |from: i64, to: i64| Some((format!("({today} + {from})"), format!("({today} + {to})")));
    match period {
        "today" => return days(0, 1),
        "yesterday" => return days(-1, 0),
        "tomorrow" => return days(1, 2),
        _ => {}
    }
    if let Some((name, count)) = period.split_once(':') {
        let count = i64::from(count.parse::<u32>().ok().filter(|n| (1..=MAX_PERIOD_DAYS).contains(n))?);
        return match name {
            "last_n_days" => days(1 - count, 1),
            "next_n_days" => days(0, count),
            _ => None,
        };
    }
    let (which, unit) = period.split_once('_')?;
    let shift = match which {
        "last" => -1,
        "this" => 0,
        "next" => 1,
        _ => return None,
    };
    let length = match unit {
        "week" => "1 week",
        "month" => "1 month",
        "quarter" => "3 months",
        "year" => "1 year",
        _ => return None,
    };
    let bound = |n: i32| format!("(date_trunc('{unit}', {today}::timestamp) + {n} * interval '{length}')::date");
    Some((bound(shift), bound(shift + 1)))
}

fn bind(binds: &mut Vec<String>, value: String) -> String {
    binds.push(value);
    format!("${}::text", binds.len())
}

impl Condition {
    /// Условие о сохраняемой записи; `None` — обычное условие фильтра.
    fn saving_sql(&self, source: &Source, saving: &Saving) -> Result<Option<String>, ApiError> {
        if self.field == RECORD {
            let sql = match self.op.as_str() {
                "deleted" | "restored" => (saving.moment.operator() == Some(self.op.as_str())).to_string(),
                "new" | "existing" if saving.moment != Moment::Save => "false".to_string(),
                "new" => saving.is_new.clone(),
                "existing" => format!("NOT {}", saving.is_new),
                "needs_approval" | "invoiced" | "pack_used" => format!("({} ->> '{}')::boolean", saving.facts, self.op),
                _ => {
                    let error = format!(
                        "unknown operator \"{}\": use \"new\", \"existing\", \"deleted\", \"restored\", \"needs_approval\", \"invoiced\" or \"pack_used\"",
                        self.op
                    );
                    return Err(self.invalid(error));
                }
            };
            if !self.value.is_null() {
                return Err(self.invalid(format!("operator \"{}\" takes no value", self.op)));
            }
            return Ok(Some(sql));
        }
        if !matches!(self.op.as_str(), "changed" | "unchanged") {
            return Ok(None);
        }
        if self.field.contains('.') {
            return Err(self.invalid(format!("operator \"{}\" applies only to fields of the record itself", self.op)));
        }
        if !self.value.is_null() {
            return Err(self.invalid(format!("operator \"{}\" takes no value", self.op)));
        }
        let (column, field) = source.column(&self.field).ok_or_else(|| {
            ApiError::bad_request("unknown_field", format!("unknown filter field \"{}\"", self.field))
                .with_field(&self.field)
        })?;
        let old = format!("{}.{}", saving.old, crate::meta::quote_ident(&field.name));
        let changed = if saving.moment != Moment::Save {
            "false".to_string()
        } else {
            format!("NOT {} AND {column} IS DISTINCT FROM {old}", saving.is_new)
        };
        Ok(Some(if self.op == "changed" { changed } else { format!("NOT ({changed})") }))
    }

    fn invalid(&self, message: impl std::fmt::Display) -> ApiError {
        ApiError::bad_request("invalid_filter", format!("filter by \"{}\": {message}", self.field))
            .with_field(&self.field)
    }

    /// Одиночное значение условия в виде текста; к типу поля его приводит база.
    fn text(&self, value: &Value) -> Result<String, ApiError> {
        match value {
            Value::String(s) if !s.is_empty() => Ok(s.clone()),
            Value::Number(n) => Ok(n.to_string()),
            _ => Err(self.invalid(format!("operator \"{}\" needs a value", self.op))),
        }
    }

    /// Непустой список значений как массив `text[]` из отдельных параметров.
    fn text_array(&self, binds: &mut Vec<String>) -> Result<String, ApiError> {
        let values = self.value.as_array().filter(|v| !v.is_empty()).ok_or_else(|| {
            self.invalid(format!("operator \"{}\" needs a list of values", self.op))
        })?;
        let params = values
            .iter()
            .map(|v| Ok(bind(binds, self.text(v)?)))
            .collect::<Result<Vec<_>, ApiError>>()?;
        Ok(format!("ARRAY[{}]", params.join(", ")))
    }

    /// Сравнение дня `column` с датой или с периодом, см. [`period_bounds`].
    fn date_sql(
        &self,
        kind: &str,
        column: &str,
        comparison: &str,
        time_zone: &str,
        binds: &mut Vec<String>,
    ) -> Result<String, ApiError> {
        let value = self.text(&self.value)?;
        // Дата начинается с цифры, период — с буквы.
        let is_period = value.starts_with(|c: char| c.is_alphabetic());
        let zone = if is_period || kind == "datetime" { bind(binds, time_zone.to_string()) } else { String::new() };
        let day = match kind {
            "datetime" => format!("({column} AT TIME ZONE {zone})::date"),
            _ => column.to_string(),
        };
        if !is_period {
            return Ok(format!("{day} {comparison} {}::date", bind(binds, value)));
        }
        let today = format!("(now() AT TIME ZONE {zone})::date");
        let (start, end) = period_bounds(&value, &today).ok_or_else(|| {
            self.invalid(format!(
                "unknown period \"{value}\"; use a date, today, yesterday, tomorrow, this_, last_ or next_ with \
                 week, month, quarter or year, last_n_days:N or next_n_days:N with N from 1 to {MAX_PERIOD_DAYS}"
            ))
        })?;
        Ok(match self.op.as_str() {
            "eq" => format!("{day} >= {start} AND {day} < {end}"),
            "ne" => format!("NOT coalesce({day} >= {start} AND {day} < {end}, false)"),
            "gt" => format!("{day} >= {end}"),
            "lte" => format!("{day} < {end}"),
            // `lt` и `gte` отсчитываются от первого дня.
            _ => format!("{day} {comparison} {start}"),
        })
    }

    fn to_sql(
        &self,
        column: &str,
        field: &FieldMeta,
        time_zone: &str,
        binds: &mut Vec<String>,
    ) -> Result<String, ApiError> {
        let kind = field.field_type.as_str();
        let op = self.op.as_str();

        if matches!(op, "empty" | "not_empty") && kind != "checkbox" {
            if !self.value.is_null() {
                return Err(self.invalid(format!("operator \"{op}\" takes no value")));
            }
            let empty = match kind {
                "text" | "textarea" | "autonumber" | "picklist" => {
                    format!("coalesce({column}, '') = ''")
                }
                "multipicklist" => format!("coalesce(cardinality({column}), 0) = 0"),
                _ => format!("{column} IS NULL"),
            };
            return Ok(if op == "empty" { empty } else { format!("NOT ({empty})") });
        }

        if op == "me" && field.references.as_deref() == Some("app_user") {
            if !self.value.is_null() {
                return Err(self.invalid("operator \"me\" takes no value"));
            }
            return Ok(format!("{column} = crm.current_user_id()"));
        }

        let sql = match (kind, op) {
            ("text" | "textarea" | "autonumber", _) => {
                let column = format!("lower({column})");
                let mut value = || Ok::<_, ApiError>(format!("lower({})", bind(binds, self.text(&self.value)?)));
                match op {
                    "contains" => format!("position({} in {column}) > 0", value()?),
                    "not_contains" => format!("coalesce(position({} in {column}), 0) = 0", value()?),
                    "eq" => format!("{column} = {}", value()?),
                    "ne" => format!("{column} IS DISTINCT FROM {}", value()?),
                    "starts_with" => format!("starts_with({column}, {})", value()?),
                    "ends_with" => {
                        let value = value()?;
                        format!("right({column}, length({value})) = {value}")
                    }
                    _ => return Err(self.unknown_operator(kind)),
                }
            }
            ("integer" | "decimal" | "date" | "datetime", _) => {
                let comparison = match op {
                    "eq" => "=",
                    "ne" => "IS DISTINCT FROM",
                    "gt" => ">",
                    "gte" => ">=",
                    "lt" => "<",
                    "lte" => "<=",
                    _ => return Err(self.unknown_operator(kind)),
                };
                match kind {
                    "integer" | "decimal" => {
                        format!("{column} {comparison} {}::numeric", bind(binds, self.text(&self.value)?))
                    }
                    _ => self.date_sql(kind, column, comparison, time_zone, binds)?,
                }
            }
            ("checkbox", "eq") => {
                let value = self
                    .value
                    .as_bool()
                    .ok_or_else(|| self.invalid("the value must be true or false"))?;
                format!("{column} = {value}")
            }
            ("picklist" | "lookup" | "masterdetail" | "id", "eq") => {
                format!("{column} = {}", bind(binds, self.text(&self.value)?))
            }
            ("picklist" | "lookup" | "masterdetail" | "id", "ne") => {
                format!("{column} IS DISTINCT FROM {}", bind(binds, self.text(&self.value)?))
            }
            ("lookup" | "masterdetail" | "id", "in" | "not_in") if self.value.as_array().is_some_and(|ids| ids.len() > MAX_IDS) => {
                return Err(self.invalid(format!("at most {MAX_IDS} values")));
            }
            ("picklist" | "lookup" | "masterdetail" | "id", "in") => format!("{column} = ANY({})", self.text_array(binds)?),
            ("picklist" | "lookup" | "masterdetail" | "id", "not_in") => {
                format!("NOT coalesce({column} = ANY({}), false)", self.text_array(binds)?)
            }
            ("multipicklist", "in") => format!("{column} && {}", self.text_array(binds)?),
            ("multipicklist", "not_in") => {
                format!("NOT coalesce({column} && {}, false)", self.text_array(binds)?)
            }
            _ => return Err(self.unknown_operator(kind)),
        };
        Ok(sql)
    }

    fn unknown_operator(&self, kind: &str) -> ApiError {
        self.invalid(format!("operator \"{}\" does not apply to a {kind} field", self.op))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Отбор по ссылке — только обязательное условие «равно» на поле-ссылку.
    #[test]
    fn a_reference_is_recognized_only_as_a_required_equality() {
        let by = |json: &str| Filter::parse(json).unwrap().by_reference(|f| f == "account_id");
        assert!(by(r#"{"conditions": [{"field": "name", "op": "ne"}, {"field": "account_id", "op": "eq", "value": "1"}]}"#));
        assert!(!by(r#"{"logic": "or", "conditions": [{"field": "account_id", "op": "eq", "value": "1"}]}"#));
        assert!(!by(r#"{"conditions": [{"field": "account_id", "op": "ne", "value": "1"}]}"#));
        assert!(!by(r#"{"conditions": [{"field": "name", "op": "eq", "value": "1"}]}"#));
    }
}
